/** Plan and execute an operation signed by the engine vault. Shared by the
 * panel's terminal API (vault sessions) and the Telegram bot, so both run the
 * same reservations, automation pauses, review hash and TP/SL/follow arming. */
import { quoteSwap } from "./jupiter";
import { network, rpc } from "./meteora";
import { createOperation } from "./execution";
import { attachExitProtection, previewPositionExit } from "./exit-preview";
import { ownerKeepMints, stampKeepDecision } from "./owner-keep-list";
import { preparePositionCommand } from "./position-command";
import {
  pauseForManualExecution,
  withManualAutomationPause,
} from "./manual-automation-pause";
import { assertVaultUnlocked, newVaultPosition } from "./server-wallet";
import {
  executeStoredOperation,
  reviewHash as operationReviewHash,
} from "./server-execution";
import { armOpeningPositionExit, resumePositionExit } from "./position-exit";
import { armOpeningFollower } from "./range-follow";
import {
  armOpeningDual,
  discardUnsignedOpeningDual,
} from "./auto-grid-dual-arm";
import { assertAutoGridDualEnabled } from "./auto-grid-dual-flag";
import { armOpeningFeesAbove } from "./fees-above-engine";
import {
  assertOperationQuote,
  assertUsdcInputAllowed,
  assertUsdcInputPreflight,
  assertAutoGridAllows,
  assertUsdcOpeningAtSubmit,
  isDollarSaleSwap,
  keepAutoGridToken,
} from "./auto-grid-guard";
import { operationQuote } from "./quote";
import { discardUnsignedOpeningFollower } from "./opening-discard";
import { requestClosureCheck } from "./rule-closure-signal";
import { AutomationPausedError, automationPaused } from "./automation-safety";
import { get, replace, zapChildOperations } from "./store";
import {
  exitOnlySells,
  exitRuleGone,
  positionExitId,
} from "./position-exit-access";
import { operationNeverSigned, recoveryJobActive } from "./operation-state";
import { assertPositionExitAttemptsResolved } from "./position-exit-resolution";
import { openingRunEnded, openingRunStarted } from "./opening-runs";
import { exitHeldByOwner, exitSaleStanding, markExitHold } from "./exit-hold";
import {
  EXIT_HELD_BY_OWNER,
  EXIT_RESUMED_BY_OWNER,
} from "./position-exit-policy";
import type {
  JupiterOrigin,
  Operation,
  OperationInput,
  PositionExitRule,
} from "./types";
import { logSwallowed } from "./diagnostic-log";

export async function planVaultOperation(
  input: OperationInput,
  wallet: string,
  grant: string,
  requestKey: string,
  /** `jupiterOrigin`: who a swap's quote is counted for (quota accounting);
   * `sweepId`: the wallet sweep a swap belongs to (`details.sweepId`);
   * `sweepAuto`: that sweep is the automatic one (`details.sweepAuto`);
   * `replan`: the bot's automatic re-plan of a refused opening (its review
   * checks wait for nothing, execution.ts);
   * `autoGrid`: the close of a position whose Auto Grid the caller ended just
   * before ("Fechar e vender", engine-exit-position.ts; execution.ts marks
   * it `details.autoGrid`);
   * `sellMint`: that close sells this token although the 🔒 list keeps it:
   * the owner's "Fechar e vender" of an Auto Grid whose token another live
   * Auto Grid still holds (the list keeps it for that one, so the wallet
   * sweep never sells what that one has in the wallet; this Zap Out sells
   * only what its own withdrawal received, sized from its receipts). */
  options: {
    jupiterOrigin?: JupiterOrigin;
    sweepId?: string;
    sweepAuto?: boolean;
    replan?: boolean;
    autoGrid?: boolean;
    sellMint?: string;
  } = {},
) {
  assertVaultUnlocked(grant, wallet);
  if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(requestKey))
    throw new Error("Identificador de solicitação inválido.");
  // The dollar world's entry check (a RefusalError, pt-BR), before the
  // request is reserved and before an opening gets its key from the vault.
  // createOperation judges every input again once the pool is read.
  await assertUsdcInputPreflight(input, wallet);
  const build = async () => {
    // The owner's "🔒 Não vender" list of this instant is written on the
    // plan of an exit that sells (kept-tokens.ts): reviewed with it, hashed
    // with it, and not read again. The request's own hash stays on what
    // was asked: a repeated request gets the plan it already has.
    const preparedInput = await stampKeepDecision(
      { ...input },
      wallet,
      ownerKeepMints,
      { sell: options.sellMint },
    );
    if (input.action === "open")
      preparedInput.position = await newVaultPosition(grant, wallet);
    if (input.action === "swap") {
      const swap = await quoteSwap(preparedInput, wallet, undefined, {
        persist: false,
        ...(options.jupiterOrigin ? { origin: options.jupiterOrigin } : {}),
      });
      // Before it is saved and reviewed: the review hash covers the details.
      if (options.sweepId) swap.details.sweepId = options.sweepId;
      if (options.sweepId && options.sweepAuto) swap.details.sweepAuto = true;
      return swap;
    }
    const preview = preparedInput.zapOut
      ? await previewPositionExit(preparedInput, wallet)
      : undefined;
    let op = await createOperation(preparedInput, wallet, preview, {
      persist: false,
      vaultPlan: true,
      ...(options.replan ? { replan: true } : {}),
      ...(options.autoGrid ? { autoGrid: true } : {}),
    });
    if (preview) op = attachExitProtection(op, op.exitPreview || preview);
    return op;
  };
  return preparePositionCommand(
    input,
    wallet,
    network,
    requestKey,
    build,
    {},
    input.position && input.action !== "open"
      ? (work) =>
          withManualAutomationPause(wallet, input.position!, network, work)
      : undefined,
  );
}

export const EXIT_UNDER_WAY_REFUSAL =
  "O TP/SL desta posição está saindo agora. Aguarde a saída terminar antes de executar esta revisão.";
/** The position's TP/SL is in the middle of its exit: it fired ("exiting")
 * and its exit is still being built, or a recovery of this process works on
 * it (or on a sale of it), or one of their signatures can still land: a
 * current step signed or sent whose blockhash is still valid, or an earlier
 * attempt that was sent and is still valid. A manual review executed now
 * would pause that exit and cancel it under a withdrawal that can still
 * land, and nothing would sell what it withdrew. A rule paused or disabled,
 * a cancelled exit, and the copies a renewal kept of steps it replaced
 * unsent never count (the TP/SL's own pause still proves what they left,
 * position-exit.ts). With no block height to compare, the exit's proof on
 * chain decides. Read only. */
export async function exitUnderWay(
  op: Operation,
  d: {
    height: () => Promise<number>;
    resolve: (op: Operation) => Promise<void>;
  } = {
    height: () => rpc().getBlockHeight("confirmed"),
    resolve: assertPositionExitAttemptsResolved,
  },
) {
  const rule = await get<PositionExitRule>(
    "position-exit",
    positionExitId(op.network, op.wallet, op.input.position!),
    op.wallet,
  );
  if (!rule || rule.endedAt || rule.state !== "exiting") return false;
  // Fired, its exit not linked yet: it is being built and signed now.
  if (!rule.pendingOperation) return true;
  const exit = await get<Operation>(
    "operation",
    rule.pendingOperation,
    op.wallet,
  );
  if (!exit || exit.cancelledAt) return false;
  const operations = [
    exit,
    ...(await zapChildOperations(op.wallet, exit.id)),
  ].filter((candidate) => !candidate.cancelledAt);
  if (operations.some((candidate) => recoveryJobActive(candidate.id)))
    return true;
  const signatures = operations.flatMap((candidate) => [
    ...candidate.steps.filter(
      (step) =>
        !!step.signature &&
        ["signed", "submitted", "unknown"].includes(step.status),
    ),
    ...(candidate.previousAttempts ?? []).filter(
      (step) => !!step.signature && !!step.submittedAt,
    ),
  ]);
  if (!signatures.length) return false;
  let height: number | undefined;
  try {
    height = await d.height();
  } catch (error) {
    logSwallowed("vault-commands:exitUnderWay#1", error);
    /* proven on chain below */
  }
  if (!Number.isSafeInteger(height)) {
    try {
      for (const candidate of operations) await d.resolve(candidate);
      return false;
    } catch (error) {
      logSwallowed("vault-commands:exitUnderWay#2", error);
      return true;
    }
  }
  return signatures.some((step) => step.lastValidBlockHeight >= height!);
}

/** Whether an execution of this operation is running in this process (the
 * follower armed before an opening's send is removed after a failure only
 * when none is: one may be signing it right now). */
export { openingRunning } from "./opening-runs";
export async function executeVaultOperation(
  id: string,
  wallet: string,
  grant: string,
  reviewHash: string,
  /** `automatic`: the automatic resume of a paused Zap Out is pressing
   * "Retomar", not the owner: it never lifts a hold of his (exit-hold.ts),
   * and never sells the rest of an exit nothing proves the system paused. */
  options: { automatic?: boolean } = {},
) {
  const saved = await get<Operation>("operation", id, wallet);
  if (!saved || operationReviewHash(saved) !== reviewHash)
    throw new Error("A operação mudou. Atualize antes de executar.");
  // Before anything is paused or armed: the stored world agrees with the
  // mints, and a dollar-world plan still passes the switches (the owner may
  // have turned the world off since). A plan already signed is only being
  // followed up (reconciled), never blocked here: the send itself checks
  // again before anything new is signed (execution.ts).
  if (!saved.steps.some((step) => step.signature)) {
    assertOperationQuote(saved);
    // (A dollar-world SALE is a swap into USDC: the pool rules below are
    // about pool operations; a sale is judged where it starts, and by the
    // swap guard of its transaction.)
    if (operationQuote(saved) === "USDC" && !isDollarSaleSwap(saved)) {
      assertUsdcInputAllowed(saved.input);
      // The caps again, against what is committed NOW, before the opening's
      // follower is armed (plans made earlier all saw the same empty book).
      await assertUsdcOpeningAtSubmit(saved, wallet);
    }
  }
  // Before any pause: a review cancelled meanwhile (expired, replaced) must
  // not stop the TP/SL or follower its cancel gave back.
  if (saved.cancelledAt)
    throw new Error(
      "Operação cancelada. Prepare uma nova operação para continuar.",
    );
  // The Auto Grid's guard ran when this plan was made; one switched on over
  // the position since (range-follow enableAutoGrid) refuses here what it
  // does not allow (a sale, a manual move or redistribution of its range),
  // before anything is paused or signed. A plan already signed is only being
  // followed up.
  if (!saved.steps.some((step) => step.signature))
    await assertAutoGridAllows(saved.input, wallet);
  // The rule that owned this exit is gone (archived with its closed
  // position, or removed) and only the sale is left: it runs as the
  // operation it is, with its own locks and sale policy. The rule's resume
  // would refuse it forever.
  const exitRule = saved.input.exitRuleId
    ? await get<PositionExitRule>(
        "position-exit",
        saved.input.exitRuleId,
        wallet,
      )
    : null;
  const orphanSale =
    !!saved.input.position && exitOnlySells(saved) && exitRuleGone(exitRule);
  const ownExit = !!saved.input.exitRuleId && !orphanSale;
  // Executed by hand on the position: its TP/SL and follower are paused
  // first (below). Only its sale is left ("Retomar venda", "Retomar Zap
  // Out"): it never touches the position again, nor its TP/SL (an exit in
  // flight) or follower.
  const pausesAutomations =
    !ownExit &&
    !!saved.input.position &&
    saved.input.action !== "open" &&
    saved.input.action !== "reposition" &&
    saved.status !== "completed";
  // Before anything is written or paused: an exit of the TP/SL under way
  // is never cancelled under it by an older review.
  if (pausesAutomations && (await exitUnderWay(saved)))
    throw new Error(EXIT_UNDER_WAY_REFUSAL);
  if (options.automatic) {
    if (
      exitHeldByOwner(saved) ||
      (orphanSale && exitSaleStanding(saved, exitRule) !== "system")
    )
      throw new Error(EXIT_HELD_BY_OWNER);
  } else if (
    orphanSale ||
    // A sale the owner took over from its TP/SL and now executes himself.
    (exitHeldByOwner(saved) && !saved.input.exitRuleId)
  ) {
    // The owner pressed "Retomar" on a sale no rule drives: that is his
    // decision, and it ends a hold of his (with a rule, the rule's resume
    // does it). Checked before anything is written: only an unlocked vault
    // of this wallet speaks for him.
    assertVaultUnlocked(grant, wallet);
    await markExitHold(
      { get, replace },
      saved.id,
      wallet,
      { owner: false, reason: EXIT_RESUMED_BY_OWNER },
      { byOwner: true },
    );
  }
  if (ownExit && saved.input.position) {
    await resumePositionExit(wallet, saved.input.position, grant, {
      automatic: options.automatic,
    });
    if (saved.input.action === "close")
      requestClosureCheck(wallet, [saved.input.position]);
    return (await get<Operation>("operation", saved.id, wallet))!;
  }
  // Recorded with the plan's pause: completion resumes what it paused. A
  // stopped reshape in blocks ("Retomar o resto") takes it only once it is
  // written running (reshape-episode.ts runReshapeEpisode): while it is
  // stopped the services cycle gives its pause back, so one taken here could
  // be handed back in the middle of its start.
  if (pausesAutomations && saved.reshapeEpisode?.state !== "paused")
    await pauseForManualExecution(saved);
  // The opening itself is manual, but it would arm automations: refuse it
  // up front instead of opening a position without its requested guard.
  if (
    saved.input.action === "open" &&
    (saved.input.exitTrigger ||
      saved.input.followRange ||
      saved.input.autoGridDual) &&
    (await automationPaused(wallet))
  )
    throw new AutomationPausedError(
      "Pausa global das automações ativa. Desative a pausa ou abra a posição sem TP/SL e sem acompanhamento.",
    );
  // Persist the opt-in before any opening broadcast, including attempts
  // whose HTTP response fails after the provider has accepted the bytes.
  await armOpeningPositionExit(saved, grant);
  // "Taxas ao sair por cima" chosen in the opening review: it moves nothing
  // by being armed, so the global pause does not refuse the opening.
  await armOpeningFeesAbove(saved);
  // The follower (an Auto Grid's too) is persisted before the first
  // broadcast, like the TP/SL above: a process that dies, or a vault that
  // locks, between the send and its return never leaves a position opened
  // without the automation it asked for. Armed on the reviewed plan, it
  // waits for the opening to land ("arming"). Before the Auto Grid's token
  // is kept: an Auto Grid ended meanwhile then sees this one and keeps the
  // token (endAutoGrid).
  await armOpeningFollower(saved, grant);
  // The Auto Grid dual's own rule, the same way (auto-grid-dual-arm.ts): armed
  // before the first broadcast, only while the dual is switched on.
  if (saved.input.autoGridDual && !saved.steps.some((step) => step.signature))
    assertAutoGridDualEnabled();
  await armOpeningDual(saved);
  openingRunStarted(id);
  let op: Operation;
  try {
    // Auto Grid (its plan, 3.7): the token joins "🔒 Não vender" before the
    // opening is sent; a list that cannot be read or is full refuses it.
    await keepAutoGridToken(saved);
    op = await executeStoredOperation(id, wallet, grant, reviewHash);
  } catch (error) {
    // Stopped with nothing signed, and no other execution of it running
    // here: the follower armed above would wait forever for an opening
    // that cannot land. Removed (a new attempt arms it again), and the
    // Auto Grid's token leaves 🔒 if this opening put it there.
    if (openingRunEnded(id) === 0) {
      await discardUnsignedOpeningFollower(id, wallet).catch(
        (error) => (
          logSwallowed("vault-commands:executeVaultOperation", error),
          undefined
        ),
      );
      if (saved.input.autoGridDual && operationNeverSigned(saved))
        await discardUnsignedOpeningDual(saved).catch(
          (error) => (
            logSwallowed("vault-commands:executeVaultOperation#1", error),
            undefined
          ),
        );
    }
    throw error;
  }
  openingRunEnded(id);
  await armOpeningFollower(op, grant);
  await armOpeningDual(op);
  await armOpeningPositionExit(op, grant);
  // A terminal close: check its rules now (deferred while it settles).
  if (op.input.action === "close" && op.input.position)
    requestClosureCheck(wallet, [op.input.position]);
  return op;
}
