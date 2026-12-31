import { countOf } from "./plural";
import { createHash } from "node:crypto";
import {
  PublicKey,
  VersionedTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  registerExecutionWake,
  removeExecutionWake,
} from "./transaction-observer";
import { get, replace, appendAudit } from "./store";
import { rpc, poolClient, newPoolAddress, programId } from "./meteora";
import {
  reconcile,
  prepareOpeningBatch,
  submitOpeningBatch,
  advanceApprovedOperation,
} from "./execution";
import { assertVaultUnlocked, signVaultTransactions } from "./server-wallet";
import {
  canPositionExitBroadcast,
  positionExitId,
} from "./position-exit-access";
import { exitHeldByOwner, markExitHold } from "./exit-hold";
import { operationFailedUndone } from "./operation-state";
import { EXIT_REVIEW_BY_OWNER } from "./position-exit-policy";
import { automationPaused, exitAutomationPaused } from "./automation-safety";
import {
  approvedPriorityCapLamports,
  protectiveCapLamports,
  protectiveLamportRefusal,
} from "./protective-priority";
import { budgetFellShort } from "./transaction-optimization";
import { notify } from "./notify";
import { attentionFooter, operationResumable } from "./telegram-menu";
import type {
  Operation,
  PositionExitRule,
  RangeFollowRule,
  RecoveryPauseCause,
} from "./types";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { InsufficientOperationFunds } from "./operation-funding";
import { jitoTipTransfer } from "./transaction-delivery";
import { assertV1Execution, refreshV1Wire } from "./transaction-v1-wire";
import { advanceZapOut, zapOutAmounts, ZapOutPause } from "./zap-out";
import { hasIsolatedOpen, isolatedOpen } from "./sale-isolated-state";
import { keptLines } from "./kept-tokens";
import {
  FOLLOW_RETRIES_TEXT,
  amountSlippageError,
  followMoveRefusedText,
  followSidesHalfRefusedText,
  priceMovedError,
  followSidesHalfStopped,
  followerRecordFresh,
  holdOpeningAttention,
  type HeldNotice,
  type HeldOutcome,
  priceMovedOpeningText,
  priceMovedRangeText,
  stepSent,
  unholdOpeningAttention,
  watchedOpening,
} from "./opening-reanchor";
import { rememberOpeningHold } from "./opening-hold";
import { isLadderSale, isProtectiveSale } from "./protective-sale";
import {
  nextTransientStreak,
  transientRpcFailure,
  type TransientStreak,
} from "./transient-failure";
import { isFeesAboveClaim, isFeesAboveSale } from "./fees-above-policy";
import { openingEndsItself } from "./opening-aftermath";
import {
  EXPIRY_UNPROVEN,
  expiryEntry,
  ExpiryUnproven,
  isContextLag,
  proveExpired,
  SimulationRejected,
  type ExpiryEntry,
} from "./transaction-rpc";
import {
  assertAtomicZapQuoteFresh,
  AtomicZapQuoteExpired,
  atomicZapSigningScope,
} from "./atomic-zap-expiry";
import { logSwallowed } from "./diagnostic-log";
import { reshapeRetryEnabled } from "./reshape-build-retry";

export const maxRenewals = 3;
/** Signed by "taxas ao sair por cima" (its claim, or the sale of what it
 * collected): an automation's signatures, stopped by the global pause. */
export const FEES_ABOVE_NOT_RENEWED =
  "Coleta não confirmada a tempo: a automação desiste desta tentativa (sem renovar).";
/** The same for the withdrawal of a step of the TP em escada. */
export const TP_LADDER_NOT_RENEWED =
  "Retirada do degrau não confirmada a tempo: a escada desiste desta tentativa (sem renovar) e tenta de novo depois.";
/** The same for the deposit that reinvests fees. */
export const FEES_REINVEST_NOT_RENEWED =
  "Reinvestimento das taxas não confirmado a tempo: a automação desiste desta tentativa (sem renovar); o que não entrou fica na carteira.";
const notRenewed = (op: Operation) =>
  op.input.action === "remove"
    ? TP_LADDER_NOT_RENEWED
    : op.input.action === "add"
      ? FEES_REINVEST_NOT_RENEWED
      : FEES_ABOVE_NOT_RENEWED;
const ownedByFeesAbove = (op: Operation) =>
  isFeesAboveClaim(op) || isFeesAboveSale(op);
/** The Auto Grid dual's own move or rebalance (auto-grid-dual-follower.ts):
 * an automation's signatures like the Auto Grid's, held by the global pause
 * and waiting for the vault. Its opening is the owner's and is neither. */
const ownedByDual = (op: Operation) =>
  !!op.input.autoGridDual && op.input.autoGridDual.kind !== "open";
/** The dual's rebalance cut in two sides, one side LANDED and the other failed
 * for a final reason that is not the price (the price is covered by the check
 * in `followerReportsPause`), nothing still on its way: the dual's follower
 * reads the position and redoes the missing side by itself
 * (`halfRebalance`, within seconds), so the pause of this operation needs
 * nothing from the owner and "Resolver pendência" would only stop it. The
 * Auto Grid's `followSidesHalfStopped` for the dual's own input. */
function dualSidesHalfStopped(op: Operation) {
  if (op.input.action !== "reshape" || op.input.reshapeMode !== "sides")
    return false;
  if (op.reshapeContinuation) return false;
  const failed = op.steps.filter((step) => step.status === "failed");
  return (
    failed.length > 0 &&
    op.steps.some((step) => step.status === "confirmed") &&
    !op.steps.some((step) => ["submitted", "unknown"].includes(step.status)) &&
    failed.every(
      (step) =>
        !(step.signature || step.submittedAt) || step.failureFinalizedAt,
    )
  );
}
/** The global pause holds the renewals and sends of an automation's
 * operation (signatures it would make), never a manual one's. A TP/SL exit
 * only under the owner's pause: an automatic trip leaves it selling
 * (automation-safety). */
async function heldByGlobalPause(op: Operation, wallet: string) {
  if (op.input.followRuleId || ownedByFeesAbove(op) || ownedByDual(op))
    return automationPaused(wallet);
  if (op.input.exitRuleId) return exitAutomationPaused(wallet);
  return false;
}
type Job = {
  grant: string;
  wallet: string;
  intent: string;
  timer?: ReturnType<typeof setTimeout>;
  /** Last time this job refreshed its record's liveness stamp (ms). */
  stampedAt?: number;
  until: number;
  errors: number;
  /** A protective exit failing on the provider (transient-failure.ts):
   * kept out of `errors` (the job's deadline bounds it); it sets the
   * backoff and the deadline's message. */
  transient?: TransientStreak;
  /** Cycles in a row that only waited on an RPC behind (an expiry proof
   * with no verdict, a read below the context slot): the deadline's
   * message only, never when it pauses. */
  lag?: TransientStreak;
};
/** What a cycle waited on without an answer (recoveryCycle fills it): a
 * signature whose expiry the RPC cannot prove yet, from a node behind. */
export type RecoveryWaits = {
  noVerdict?: boolean;
  approvedReshapeWire?: string;
  replannedIntent?: string;
  claimRetrySignature?: () => boolean;
};
const streakMinutes = (streak: TransientStreak) =>
  Math.max(1, Math.round((Date.now() - streak.since) / 60_000));
const globalState = globalThis as unknown as {
  binpilotRecoveryJobs?: Map<string, Job>;
  binpilotRecoveryTicks?: Set<Promise<void>>;
};
const jobs = (globalState.binpilotRecoveryJobs ??= new Map());
/** Ticks still running: stopping or forgetting a job does not interrupt the
 * cycle it is in. */
const ticks = (globalState.binpilotRecoveryTicks ??= new Set());
/** Resolves once no recovery tick is running (tests wait for it before they
 * swap their fake RPC back). */
export async function recoveryTicksSettled() {
  while (ticks.size) await Promise.allSettled([...ticks]);
}
function forgetJob(id: string) {
  removeExecutionWake(id);
  jobs.delete(id);
}
/** The engine is stopping (engine-runtime.ts stop(), right before it locks
 * the vault): every job of this process lets go of its operation without
 * writing anything, so the record stays "running" with its recent liveness
 * stamp and the next start resumes it (recovery-restart.ts) or its rule's
 * job does. Left ticking, a job's next tick would read the locked vault and
 * pause a manual operation for good ("cofre bloqueado"). A tick already
 * running finishes its cycle, waited for up to `timeoutMs`. Returns how
 * many jobs were stopped and whether no tick is left running. */
export async function stopRecoveryJobs(timeoutMs = 10_000) {
  let stopped = 0;
  const release = () => {
    for (const [id, job] of jobs) {
      clearTimeout(job.timer);
      forgetJob(id);
      stopped++;
    }
  };
  release();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    recoveryTicksSettled().then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  // A job attached meanwhile (a request finishing late) lets go too.
  release();
  return { stopped, settled };
}
export function isRecoveryActive(id: string) {
  return jobs.has(id);
}
export function recoveryStatus(op: Operation) {
  if (op.recovery?.state === "running" && !jobs.has(op.id))
    return {
      ...op,
      recovery: {
        ...op.recovery,
        state: "paused" as const,
        message:
          "A recuperação não está ativa neste servidor. Desbloqueie o cofre e retome a operação pelo histórico.",
      },
    };
  return op;
}
export function operationIntent(op: Operation) {
  // A dynamic Jito tip is approved up to its cap: the amount (and how it was
  // chosen) may change on renewal, the transport, region and cap may not.
  // An atomic Zap Out is never renewed and its review shows no ceiling: its
  // tip stays bound as built.
  const tipCap =
    op.delivery?.transport === "jito" &&
    op.delivery.tipCapLamports &&
    op.details.v1Execution !== true &&
    !op.details.atomicZap
      ? BigInt(op.delivery.tipCapLamports)
      : undefined;
  return createHash("sha256")
    .update(
      JSON.stringify({
        wallet: op.wallet,
        network: op.network,
        input: op.input,
        // Only a protective withdrawal has one (protective-priority.ts): the
        // total its budgets are checked against below is part of the intent.
        protectivePriorityCapLamports: protectiveCapLamports(op),
        delivery:
          tipCap !== undefined
            ? {
                transport: op.delivery!.transport,
                jitoRegion: op.delivery!.jitoRegion,
                tipCapLamports: op.delivery!.tipCapLamports,
              }
            : op.delivery,
        messages: op.steps.map((step, index) => {
          const tx = VersionedTransaction.deserialize(
            Buffer.from(step.transaction, "base64"),
          );
          if (index === 0 && op.details.v1Execution === true) {
            assertV1Execution(op, step.transaction);
            // Unlike a legacy budget, the native config and the exact tip
            // are part of the intent. Only lifetime and signatures can vary.
            return {
              v1: refreshV1Wire(step.transaction, PublicKey.default.toBase58()),
            };
          }
          if (tx.version === 1) throw new Error("V1 fora do plano autorizado.");
          tx.message.recentBlockhash = "11111111111111111111111111111111";
          if (op.details.optimizedExecution && op.input.action !== "swap") {
            const compute = tx.message.staticAccountKeys.findIndex((key) =>
              key.equals(ComputeBudgetProgram.programId),
            );
            let units = 0,
              price = 0n,
              unitDirectives = 0,
              priceDirectives = 0;
            const business = tx.message.compiledInstructions.filter((ix) => {
              if (ix.programIdIndex !== compute || ![2, 3].includes(ix.data[0]))
                return true;
              if (ix.data[0] === 2) {
                units = Buffer.from(ix.data).readUInt32LE(1);
                unitDirectives++;
              } else {
                price = Buffer.from(ix.data).readBigUInt64LE(1);
                priceDirectives++;
              }
              return false;
            });
            if (
              unitDirectives !== 1 ||
              priceDirectives > 1 ||
              units < 1 ||
              units > 1400000 ||
              BigInt(units) * price >
                BigInt(approvedPriorityCapLamports(op)) * 1000000n
            )
              throw new Error("Orçamento excede os limites aprovados.");
            // CU directives may change static-key ordering during compilation.
            // Compare actual account identities/privileges, never numeric indices.
            const identities = [
              ...tx.message.staticAccountKeys.map((key) => key.toBase58()),
              ...tx.message.addressTableLookups.flatMap((entry) =>
                [...entry.writableIndexes].map(
                  (index) => `alt:${entry.accountKey.toBase58()}:${index}`,
                ),
              ),
              ...tx.message.addressTableLookups.flatMap((entry) =>
                [...entry.readonlyIndexes].map(
                  (index) => `alt:${entry.accountKey.toBase58()}:${index}`,
                ),
              ),
            ];
            const account = (index: number) => ({
              key: identities[index],
              signer: tx.message.isAccountSigner(index),
              writable: tx.message.isAccountWritable(index),
            });
            const last = business.at(-1);
            const tip =
              tipCap !== undefined && last
                ? jitoTipTransfer(tx.message, last)
                : undefined;
            const tipFree = tip !== undefined && tip > 0n && tip <= tipCap!;
            return JSON.stringify({
              payer: op.wallet,
              signers: tx.message.staticAccountKeys
                .slice(0, tx.message.header.numRequiredSignatures)
                .map((key) => key.toBase58())
                .sort(),
              instructions: [
                ...(tipFree ? business.slice(0, -1) : business).map((ix) => ({
                  program: account(ix.programIdIndex),
                  accounts: [...ix.accountKeyIndexes].map(account),
                  data: bs58.encode(ix.data),
                })),
                ...(tipFree ? [{ tip: "jito" }] : []),
              ],
            });
          }
          return Buffer.from(tx.message.serialize()).toString("base64");
        }),
      }),
    )
    .digest("hex");
}
/** The follower's own notice already covers this pause: its move was
 * refused by the price (with nothing moved, or with one side of a rebalance
 * cut in two sides done and the other refused: the follower redoes what is
 * left by itself, within seconds), and the rule is still waiting
 * for this very operation. Its next evaluation says what happened and
 * whether it tries again or stopped (range-follow), so "Operação precisa de
 * atenção" would be a second, alarming notice of the same event. */
export async function followerReportsPause(op: Operation) {
  // A block of the owner's "Redistribuir por blocos": its episode's job says
  // what became of it, tries again by itself or stops with its own notice
  // and the exact amounts (reshape-episode.ts). The block's own pause would
  // be a second notice of the same event.
  if (op.input.reshapeBlock) {
    const parent = await get<Operation>(
      "operation",
      op.input.reshapeBlock.operation,
      op.wallet,
    ).catch(
      (error) => (
        logSwallowed("operation-recovery:followerReportsPause#2", error),
        null
      ),
    );
    return !!parent?.reshapeEpisode;
  }
  // The Auto Grid dual's follower says the same for its own move or
  // rebalance refused by the price (auto-grid-dual-follower.ts).
  if (ownedByDual(op)) {
    if (
      !op.steps.some(
        (step) =>
          step.status === "failed" &&
          (priceMovedError(step.error) || amountSlippageError(step.error)),
      ) &&
      !dualSidesHalfStopped(op)
    )
      return false;
    const dual = op.input.autoGridDual;
    const rule = await get<{ state?: string; pendingOperation?: string }>(
      "auto-grid-dual",
      dual && dual.kind !== "open" ? dual.ruleId : "",
      op.wallet,
    ).catch(
      (error) => (
        logSwallowed("operation-recovery:followerReportsPause#1", error),
        null
      ),
    );
    return rule?.state === "moving" && rule.pendingOperation === op.id;
  }
  if (
    !op.input.followRuleId ||
    !(
      priceMovedRangeText(op) ||
      followSidesHalfStopped(op) ||
      renewalRefusedByPrice(op)
    )
  )
    return false;
  const rule = await get<RangeFollowRule>(
    "range-follow",
    op.input.followRuleId,
    op.wallet,
  ).catch(
    (error) => (
      logSwallowed("operation-recovery:followerReportsPause", error),
      null
    ),
  );
  return rule?.state === "moving" && rule.pendingOperation === op.id;
}
export function renewalRefusedByPrice(
  op: Pick<Operation, "input" | "steps" | "recovery">,
) {
  const message =
    op.recovery?.state === "paused" ? (op.recovery.message ?? "") : "";
  return (
    (op.input.action === "reshape" || op.input.action === "reposition") &&
    message.startsWith(SIMULATION_REFUSED) &&
    (priceMovedError(message) || amountSlippageError(message)) &&
    !op.steps.some((step) =>
      ["confirmed", "submitted", "unknown"].includes(step.status),
    )
  );
}
const SIMULATION_REFUSED = "Simulação recusada antes da assinatura";
/** The pause of a TP/SL's exit that failed with nothing of it done: its
 * rule gives it up and builds another by itself, or pauses and says that
 * the protection is off (position-exit-retry.ts `rebuildRevertedExit`). */
const undoneExit = (op: Operation): { cause?: RecoveryPauseCause } =>
  op.input.exitRuleId && operationFailedUndone(op) ? { cause: "failed" } : {};
/** The TP/SL that owns this exit goes on with it by itself and says so in
 * its own words (position-exit-tick-operation.ts): the pause is no verdict
 * on the plan (`recovery.cause`), the rule is still waiting for this very
 * operation, and the owner did not hold its sale. "Operação precisa de
 * atenção", with its buttons, would ask the owner for what the bot is
 * already doing. */
async function exitRuleTakesPause(op: Operation) {
  if (!op.input.exitRuleId || !op.recovery?.cause || exitHeldByOwner(op))
    return false;
  const rule = await get<PositionExitRule>(
    "position-exit",
    op.input.exitRuleId,
    op.wallet,
  ).catch(
    (error) => (
      logSwallowed("operation-recovery:exitRuleTakesPause", error),
      null
    ),
  );
  return rule?.state === "exiting" && rule.pendingOperation === op.id;
}
/** The first line of an attention notice: a DLMM move refused in simulation
 * by the price is said in words, the program's error stays in the record. */
function attentionMessage(op: Pick<Operation, "input">, message: string) {
  if (
    (op.input.action === "reshape" || op.input.action === "reposition") &&
    message.startsWith(SIMULATION_REFUSED) &&
    (priceMovedError(message) || amountSlippageError(message))
  )
    return `O preço andou além da tolerância antes da assinatura: a simulação foi recusada e nada foi enviado (${amountSlippageError(message) ? "6003" : "6004"}).`;
  return message;
}
/** The follower is settling this operation right now (it reports the pause,
 * the record is fresh): the owner's "Resolver pendência" or "Cancelar" would
 * only pause the follower, so they are held back with a word instead. */
export async function followerSettling(op: Operation, now = Date.now()) {
  if (op.cancelledAt) return false;
  if (!followerRecordFresh(op, now)) return false;
  return followerReportsPause(op);
}
/** The pause text of a failure the price caused: the facts, and the retry
 * only when the follower is waiting for this very operation to retry it
 * (followerReportsPause); otherwise the owner's notice stays and must not
 * promise one. Undefined: not that failure. */
async function pausedByPriceText(op: Operation) {
  const half = followSidesHalfRefusedText(op);
  const text = priceMovedOpeningText(op) ?? half;
  if (!text) return undefined;
  return (followMoveRefusedText(op) || (half && !op.input.rebalanceNow)) &&
    (await followerReportsPause(op))
    ? `${text} ${FOLLOW_RETRIES_TEXT}`
    : text;
}
async function setState(
  op: Operation,
  state: "running" | "paused" | "stopped",
  message: string,
  /** `quiet`: no attention notice (the caller tells it, grouped). `cause`:
   * why it paused, when the pause is no verdict on the plan
   * (RecoveryPauseCause). */
  options: { quiet?: boolean; cause?: RecoveryPauseCause } = {},
) {
  if (op.cancelledAt) return op;
  const before = structuredClone(op);
  op.recovery = {
    state,
    renewals: op.recovery?.renewals || 0,
    message,
    at: new Date().toISOString(),
    ...(state === "paused" && options.cause ? { cause: options.cause } : {}),
  };
  if (op.zapOut && op.zapOut.state !== "completed" && state !== "running") {
    op.zapOut.state = "paused";
    op.zapOut.message = message;
  }
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  if (
    state === "paused" &&
    !options.quiet &&
    before.recovery?.state !== "paused" &&
    !(await followerReportsPause(op)) &&
    // Its TP/SL goes on with the exit and says so itself.
    !(await exitRuleTakesPause(op)) &&
    // Its rule ends the claim and says what became of it (fees-above.ts).
    !isFeesAboveClaim(op) &&
    // An opening the price stopped half way is ended by the engine itself,
    // which then tells how the position stands (opening-aftermath.ts). The
    // job pausing it is still registered here and ends with this pause: it
    // renews nothing any more.
    !openingEndsItself(op, () => false) &&
    // An opening refused by the price with NOTHING confirmed that the bot is
    // about to plan again by itself: the follow-up sends this notice only
    // when the attempt is left open (opening-reanchor.ts).
    !holdAttention(op, message)
  )
    notifyAttention(op, message);
  return op;
}
/** How often a running job renews its record's liveness stamp. Well under
 * the window the engine start trusts it for (recovery-restart.ts). */
const LIVENESS_REFRESH_MS = 60_000;
/** A job that is alive says so on its record, even while it only waits (a
 * signature not yet sent, a step lagging, a protective sale between steps):
 * `recovery.at` is otherwise written on state changes and renewals only, and
 * an engine restart would read a healthy quiet recovery as an old one. One
 * local write at most a minute, nothing on the network; a concurrent change
 * of the record wins (the compare-and-swap fails and nothing is written). */
async function refreshLiveness(id: string, job: Job) {
  const now = Date.now();
  if (now - (job.stampedAt ?? 0) < LIVENESS_REFRESH_MS) return;
  job.stampedAt = now;
  try {
    const current = await get<Operation>("operation", id, job.wallet);
    if (
      !current ||
      current.cancelledAt ||
      current.recovery?.state !== "running"
    )
      return;
    const before = structuredClone(current);
    current.recovery = { ...current.recovery, at: new Date(now).toISOString() };
    await replace("operation", id, job.wallet, before, current);
  } catch (error) {
    logSwallowed("operation-recovery:refreshLiveness", error);
    // A stamp never affects the recovery itself.
  }
}
/** A recovery left "running" by a process that is gone (an engine restart)
 * and not resumed by this one (recovery-restart.ts): paused with `message`
 * and told like any other pause, so whatever waits for the operation (the
 * TP/SL or follower asked for with an opening) sees it interrupted. Only
 * while the stored record still says "running" and no job of this process
 * owns it; the record as it is stored is returned. Nothing is signed. */
export async function pauseOrphanedRecovery(
  id: string,
  wallet: string,
  message: string,
  /** `quiet`: no attention notice of its own (the caller sends one for
   * several at once). */
  options: { quiet?: boolean } = {},
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const op = await get<Operation>("operation", id, wallet);
    if (!op || op.cancelledAt || op.recovery?.state !== "running") return op;
    if (jobs.has(id)) return op;
    const after = await setState(op, "paused", message, options);
    if (after.recovery?.state !== "running" || after.cancelledAt) return after;
  }
  return get<Operation>("operation", id, wallet);
}
/** A recovery that paused (deadline, errors, an expiry it could not prove)
 * on an operation a later reconcile proved completed and verified: the
 * confirmation came late and nothing is left to recover. Stopped as done,
 * without a notice; any other operation is returned as it is. */
export async function closeLandedRecovery(op: Operation) {
  if (
    op.cancelledAt ||
    op.status !== "completed" ||
    !op.verified ||
    op.recovery?.state !== "paused" ||
    (op.input.zapOut && op.zapOut?.state !== "completed")
  )
    return op;
  return setState(op, "stopped", "Operação concluída e conferida.");
}
/** Hold the notice of this pause for the bot's follow-up, when it is the
 * one that plans the opening again (opening-reanchor.ts), and put the hold
 * on record in the same turn: the process may die, or the follow-up never
 * conclude, and the owner is still told how the opening ended
 * (opening-hold.ts). False: not that case, the caller sends the notice. */
function holdAttention(op: Operation, message: string) {
  const send: HeldNotice = (final) =>
    notifyAttention(op, message, notify, final);
  const watched = watchedOpening(op.id);
  if (!holdOpeningAttention(op, send)) return false;
  void rememberOpeningHold({
    opId: op.id,
    wallet: op.wallet,
    pool: op.input.pool,
    message,
    label: watched.label ?? op.summary,
    heldAt: Date.now(),
    chain: [...(watched.previous ?? []), op.id],
    ...(watched.card ? { card: watched.card } : {}),
  }).catch(() => {
    // Not on record: held only in memory it could be lost with the process.
    // Sent now, as it was before any hold, unless the follow-up already has
    // it (and then tells what became of the opening).
    if (unholdOpeningAttention(op.id, send)) send();
  });
  return true;
}
/** The notice of a recovery that just paused. */
export function notifyAttention(
  op: Operation,
  message: string,
  send: typeof notify = notify,
  /** What became of an opening the bot closed by itself (it was planned
   * again and given up, or its result could not be shown): told as it
   * ended, with no button over an operation that is already closed. */
  final?: HeldOutcome,
) {
  if (final)
    return send({
      // Good news is not "attention": told like an automation that armed
      // itself (never silenced, delivered with new attempts).
      type: final.level === "info" ? "automation-armed" : "operation-attention",
      wallet: op.wallet,
      pool: op.input.pool,
      level: final.level,
      title: final.title.slice(0, 160),
      details: final.details.filter(Boolean),
      subject: `opening-outcome:${op.id}`,
    });
  send({
    type: "operation-attention",
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    level: "warning",
    title: `Operação precisa de atenção: ${op.summary}`.slice(0, 160),
    details: attentionDetails(op, message),
    buttonDetails: attentionDetails(op, message, true),
    // A step that was never sent (signed with its batch, or refused in
    // simulation after the signature) has no transaction to look at.
    signature: [...op.steps].reverse().find(stepSent)?.signature,
    subject: op.id,
    operation: {
      id: op.id,
      zapOut: !!op.input.zapOut,
      // With tokens still in a temporary account of an isolated sale the
      // review of the conversions is not available yet: only "Retomar".
      zapPaused:
        op.status === "completed" &&
        !!op.input.zapOut &&
        op.zapOut?.state !== "completed" &&
        !hasIsolatedOpen(op),
      resumable: operationResumable(op),
    },
  });
}
/** The body of the "operation needs attention" notice. The reason is cut
 * short: the channels drop details from the end when the text is too long,
 * and what stayed in the wallet must not be what goes. */
export function attentionDetails(
  op: Operation,
  message: string,
  /** The notice carries its buttons (Telegram, the owner's chat): the way
   * out is named by them, not by the panel. */
  buttons = false,
) {
  const first = attentionMessage(op, message);
  return [
    first.length > 600 ? `${first.slice(0, 600)}…` : first,
    op.steps.some((step) => step.status === "confirmed")
      ? `Parcial: ${op.steps.filter((step) => step.status === "confirmed").length} de ${countOf(op.steps.length, "etapa", "etapas")} com confirmação.`
      : "",
    ...leftInWallet(op, buttons),
    ...(buttons ? [attentionFooter(op)].filter(Boolean) : []),
  ];
}
/** The notice is sent after the pause is saved: a record this cannot read
 * must not turn the pause into an error. */
function leftInWallet(op: Operation, buttons: boolean) {
  try {
    return pendingZapTokens(op, buttons);
  } catch (error) {
    logSwallowed("operation-recovery:leftInWallet", error);
    return [
      `A liquidez já foi retirada e pode haver tokens desta retirada na carteira: ${buttons ? "toque em 🔎 Ver operação, abaixo" : "veja no painel, em Histórico → esta operação"}.`,
    ];
  }
}
/** A token amount for a phone: cut, never rounded up to more than there is,
 * and never "0" for something that is there. */
function noticeAmount(amount: string) {
  if (!/^\d+(\.\d+)?$/.test(amount)) return "quantidade não lida";
  const [whole, fraction = ""] = amount.split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  if (/^0+$/.test(whole) && !kept)
    return /[1-9]/.test(fraction) ? "<0.000001" : "0";
  const grouped = whole
    .replace(/^0+(?=\d)/, "")
    .replace(/\B(?=(\d{3})+$)/g, ",");
  return kept ? `${grouped}.${kept}` : grouped;
}
/** What a paused Zap Out left in the wallet, for the notice: the amounts come
 * from the withdrawal's receipts, never from the wallet balance, and nothing
 * is read from the network. A token with an attempt on record is never said
 * to be unsold: that attempt may have been sent and may still confirm. */
export function pendingZapTokens(op: Operation, buttons = false) {
  if (
    !op.input.zapOut ||
    op.status !== "completed" ||
    op.zapOut?.state === "completed"
  )
    return [];
  const recorded = op.zapOut?.tokens || [];
  let tokens = op.zapOut?.version === 2 ? recorded : undefined;
  if (!tokens) {
    // Paused before the sizing, or a record older than exact amounts: the
    // receipts say what was withdrawn, the old record what was already
    // sold or tried.
    let withdrawn: typeof recorded | null = null;
    try {
      withdrawn = zapOutAmounts(op);
    } catch (error) {
      logSwallowed("operation-recovery:pendingZapTokens", error);
      /* told below as "amounts not checked" */
    }
    if (!withdrawn)
      return [
        `A liquidez já foi retirada e os tokens recebidos estão na carteira. As quantidades não puderam ser conferidas agora: ${buttons ? "toque em 🔎 Ver operação, abaixo" : "veja no painel, em Histórico → esta operação"}.`,
      ];
    tokens = withdrawn.map((token) => {
      const old = recorded.find((t) => t.mint === token.mint);
      return {
        ...token,
        completed: old?.completed,
        operationId: old?.operationId,
        paused: old?.paused,
      };
    });
  }
  const pending = tokens.filter((token) => !token.completed);
  if (!pending.length) return [];
  const name = (mint: string) => {
    const short = `${mint.slice(0, 4)}…${mint.slice(-4)}`;
    const raw =
      op.details.tokenX === mint
        ? op.details.symbolX
        : op.details.tokenY === mint
          ? op.details.symbolY
          : undefined;
    // The symbol is written by whoever created the token: one line, whole
    // characters, nothing that reads as another line of the notice.
    const symbol = [
      ...(typeof raw === "string" ? raw : "")
        .replace(/[\p{C}\s]+/gu, " ")
        .trim(),
    ]
      .slice(0, 12)
      .join("");
    // The mint first: a symbol that reads as a secret ("token:") makes the
    // channels' redaction drop whatever follows it.
    return symbol ? `${short} (${symbol})` : short;
  };
  const line = (token: (typeof pending)[number]) =>
    `• ${noticeAmount(token.amount)} de ${name(token.mint)}`;
  const listed = (group: typeof pending) => [
    ...group.slice(0, 5).map(line),
    ...(group.length > 5 ? [`… e mais ${group.length - 5}`] : []),
  ];
  // An attempt on record: the one being prepared, or those of an isolated
  // sale that the network has not settled.
  const attempted = (token: (typeof pending)[number]) =>
    !!token.operationId ||
    !!token.isolated?.landed ||
    !!token.isolated?.txs.some((tx) => tx.kind === "sale" && !tx.result);
  const uncertain = pending.filter(attempted);
  const standing = pending.filter((token) => !attempted(token));
  // Not in the wallet's own account yet: in the temporary one of the
  // isolated sale, on their way back.
  const temporary = pending.filter(isolatedOpen);
  // The sale of collected fees never touched the liquidity.
  const done = isFeesAboveSale(op)
    ? "As taxas já foram coletadas; a posição não foi tocada."
    : "A liquidez já foi retirada.";
  return [
    ...(standing.length
      ? [`${done} Ficaram na carteira, sem vender:`, ...listed(standing)]
      : [done]),
    ...(uncertain.length
      ? [
          "Com tentativa de venda registrada (pode ter sido enviada; confira o saldo antes de vender de novo):",
          ...listed(uncertain),
        ]
      : []),
    ...(temporary.length
      ? [
          `${temporary.length === 1 ? "O token está" : `${temporary.length} tokens estão`} numa conta temporária da própria carteira (venda de proteção isolada) e ${temporary.length === 1 ? "volta" : "voltam"} para a conta normal sozinho${temporary.length === 1 ? "" : "s"} com o cofre desbloqueado${temporary.some((token) => token.isolated?.noVerdictSince) ? ", assim que a rede voltar a confirmar o estado (pode já ter voltado: confira o saldo)" : ""}; a conta temporária é fechada em seguida.`,
        ]
      : []),
    // Not part of what is left to sell: kept by the owner's mark, as
    // written on this operation.
    ...keptLines(op),
    temporary.length
      ? // The review of the conversions answers "not yet" in this state:
        // it is not offered (nor is its button: notifyAttention).
        `Para vender: espere os tokens voltarem para a conta normal (acontece sozinho) e então ${buttons ? "toque em ▶️ Retomar, abaixo" : "retome a operação no painel"}; a revisão das conversões só fica disponível depois disso. Se vender por fora, não retome esta operação.`
      : buttons
        ? // Resuming a sale on the ladder goes on in steps, not inside the
          // limits approved before.
          `Para vender: toque em 💱 Revisar conversões (cotação nova) ou ▶️ Retomar${isLadderSale(op) ? " (segue em degraus, com tolerância maior)" : ""}, abaixo. Se vender por fora, não retome esta operação.`
        : "Para vender: no painel, Histórico → esta operação → revisar as conversões restantes. Se vender por fora, não retome esta operação.",
  ];
}
/** A sale on the ladder is running (a protective exit, a take profit, a
 * manual Zap Out): its own ladder decides when it ends and says why. */
export function protectiveSaleUnderWay(op: Operation | null | undefined) {
  return (
    !!op &&
    !op.cancelledAt &&
    op.status === "completed" &&
    op.zapOut?.state === "swapping" &&
    isLadderSale(op)
  );
}
/** Past its deadline, a job is kept only by a protective sale under way, and
 * only for one more hour: the ladder ends well inside it, and nothing runs
 * forever. */
export const PROTECTIVE_SALE_EXTENSION_MS = 60 * 60_000;
export function protectiveSaleHoldsJob(
  op: Operation | null | undefined,
  until: number,
  now: number,
) {
  return (
    protectiveSaleUnderWay(op) && now <= until + PROTECTIVE_SALE_EXTENSION_MS
  );
}
/** Errors a job carries after one more failed cycle. Six pause it; a
 * protective sale under way is held just below that, at the backed-off pace,
 * so a provider failing outside the quote does not stop the sale (its ladder
 * and the job's bounded deadline do). */
export const RECOVERY_ERRORS_TO_PAUSE = 6;
export function recoveryErrorsAfterFailure(
  errors: number,
  op: Operation | null | undefined,
) {
  return errors >= RECOVERY_ERRORS_TO_PAUSE && protectiveSaleUnderWay(op)
    ? RECOVERY_ERRORS_TO_PAUSE - 2
    : errors;
}
export async function stopRecovery(id: string, wallet: string) {
  const op = await get<Operation>("operation", id, wallet);
  if (!op) throw new Error("Operação não encontrada.");
  const job = jobs.get(id);
  if (job?.wallet === wallet) {
    clearTimeout(job.timer);
    forgetJob(id);
  }
  return setState(
    op,
    "stopped",
    "Novas assinaturas automáticas interrompidas. Transações já enviadas ainda podem confirmar.",
  );
}
/** The owner interrupts it himself (to review what is left to sell). The
 * exit of a TP/SL keeps that as his decision (exit-hold.ts): its rule may
 * be gone, and a stop alone would look like the rule's own. */
export async function stopRecoveryByOwner(id: string, wallet: string) {
  const op = await stopRecovery(id, wallet);
  if (!op.input.exitRuleId) return op;
  return (
    (await markExitHold(
      { get, replace },
      id,
      wallet,
      { owner: true, reason: EXIT_REVIEW_BY_OWNER },
      { byOwner: true },
    )) ?? op
  );
}
/** `onlyIf`: checked on the exact record the compare-and-swap replaces (an
 * automatic release cancels only what is still abandoned); false returns it
 * untouched. `byOwner`: the owner's own "Cancelar" (`cancelledBy`), which no
 * automation takes for an interruption to build again. `reason`: why an
 * automation gave it up (`cancelReason`). */
export async function cancelOperation(
  id: string,
  wallet: string,
  options: {
    onlyIf?: (op: Operation) => boolean;
    byOwner?: boolean;
    reason?: Operation["cancelReason"];
  } = {},
) {
  // Retry only the compare-and-swap, never a transaction. A confirmation may
  // arrive concurrently; preserve it rather than overwriting chain progress.
  for (let attempt = 0; attempt < 8; attempt++) {
    const op = await get<Operation>("operation", id, wallet);
    if (!op) throw new Error("Operação não encontrada.");
    if (op.cancelledAt) return op;
    if (options.onlyIf && !options.onlyIf(op)) return op;
    if (
      op.status === "completed" &&
      (!op.input.zapOut || op.zapOut?.state === "completed")
    )
      throw new Error("Esta operação já foi concluída.");
    const before = structuredClone(op);
    op.cancelledAt = new Date().toISOString();
    if (options.byOwner) op.cancelledBy = "owner";
    else if (options.reason) op.cancelReason = options.reason;
    // Stopping the conversion cannot undo a completed withdrawal or hide its
    // closed-position PnL. cancelledAt still blocks every further broadcast.
    op.status =
      op.status === "completed" && op.input.zapOut ? "completed" : "cancelled";
    if (op.zapOut && op.zapOut.state !== "completed") {
      op.zapOut.state = "paused";
      op.zapOut.message =
        "Zap Out cancelado. Tokens não convertidos permanecem na carteira; swaps já enviados ainda podem confirmar.";
    }
    op.recovery = {
      state: "stopped",
      renewals: op.recovery?.renewals || 0,
      message:
        "Etapas restantes canceladas. Transações já enviadas ainda podem confirmar; o acompanhamento continua sem novos envios. As etapas confirmadas não são desfeitas.",
    };
    if (!(await replace("operation", id, wallet, before, op))) continue;
    const job = jobs.get(id);
    if (job?.wallet === wallet) {
      clearTimeout(job.timer);
      forgetJob(id);
    }
    // A manual plan never executed gives back the TP/SL/follower it paused.
    await import("./manual-automation-pause")
      .then((m) => m.releaseManualPause(op))
      .catch(
        (error) => (
          logSwallowed("operation-recovery:cancelOperation#1", error),
          undefined
        ),
      );
    // An opening ended as partial: the follower and the TP/SL asked for
    // with it, paused when it paused, are armed on the position as it
    // landed (their jobs do it; nothing is sent here).
    if (op.input.action === "open" && op.input.position) {
      if (op.input.followRange)
        await import("./range-follow")
          .then((m) => m.rearmFollowerAfterEndedOpening(op))
          .catch(
            (error) => (
              logSwallowed("operation-recovery:cancelOperation#2", error),
              undefined
            ),
          );
      if (op.input.exitTrigger)
        await import("./position-exit")
          .then((m) => m.rearmPositionExitAfterEndedOpening(op))
          .catch(
            (error) => (
              logSwallowed("operation-recovery:cancelOperation#3", error),
              undefined
            ),
          );
    }
    return op;
  }
  throw new Error(
    "A operação mudou durante o cancelamento. Atualize e tente novamente.",
  );
}
/** Which of the automations asked for with an opening that was ended as
 * partial are back on: going back to arming, or already armed on the
 * position as it landed. Read from the stored rules themselves (the lists
 * show a rule whose job is not attached yet as paused); a rule its owner
 * paused stays paused and is not named. Nothing is changed here. */
export async function endedOpeningAutomations(op: Operation) {
  const none = { follow: false, tpsl: false };
  const position = op.input.position;
  if (op.input.action !== "open" || !position || !op.cancelledAt) return none;
  const on = (
    rule: { state: string; openingOperation?: string; endedAt?: string } | null,
  ) =>
    !!rule &&
    !rule.endedAt &&
    rule.openingOperation === op.id &&
    ["arming", "watching"].includes(rule.state);
  const [follow, tpsl] = await Promise.all([
    op.input.followRange
      ? get<RangeFollowRule>(
          "range-follow",
          `${op.wallet}:${position}`,
          op.wallet,
        ).then(on)
      : false,
    op.input.exitTrigger
      ? get<PositionExitRule>(
          "position-exit",
          positionExitId(op.network, op.wallet, position),
          op.wallet,
        ).then(on)
      : false,
  ]);
  return { follow, tpsl };
}
async function recoverExistingPool(op: Operation) {
  const address = String(op.details.pool);
  if (
    (await newPoolAddress(
      op.input.tokenX!,
      op.input.tokenY!,
      op.input.preset!,
    )) !== address
  )
    throw new Error("O endereço da pool difere do plano.");
  const account = await rpc().getAccountInfo(
    new PublicKey(address),
    "finalized",
  );
  if (!account) return null;
  if (!account.owner.equals(programId))
    throw new Error("A conta encontrada não é uma pool Meteora.");
  const pool = await poolClient(address);
  if (
    ![
      pool.lbPair.tokenXMint.toBase58(),
      pool.lbPair.tokenYMint.toBase58(),
    ].includes(op.input.tokenX!) ||
    ![
      pool.lbPair.tokenXMint.toBase58(),
      pool.lbPair.tokenYMint.toBase58(),
    ].includes(op.input.tokenY!) ||
    pool.lbPair.binStep !== op.details.binStep
  )
    throw new Error(
      "A pool encontrada não corresponde ao par e preset revisados.",
    );
  const before = structuredClone(op);
  op.status = "completed";
  op.verified = true;
  op.details.recoveredExistingPool = true;
  op.recovery = {
    state: "stopped",
    renewals: op.recovery?.renewals || 0,
    message:
      "Pool já existente e conferida na rede. Não foi criada novamente; nenhuma confirmação de transação foi inventada.",
  };
  if (!(await replace("operation", op.id, op.wallet, before, op))) return null;
  return op;
}
// Only transient infrastructure failures are retried after a finalized failure.
// Slippage, balance, custom program errors and invalid instructions require review.
function transientFailure(error: unknown) {
  return [
    "AccountInUse",
    "WouldExceedMaxBlockCostLimit",
    "WouldExceedMaxAccountCostLimit",
    "WouldExceedAccountDataBlockLimit",
  ].includes(String(error));
}
/** proveExpired, or undefined when the provider's history cannot prove an
 * absence (ExpiryUnproven): permanent for this provider, so the caller
 * pauses with its reason instead of retrying it as an RPC failure. */
async function expiryVerdicts(entries: ExpiryEntry[]) {
  try {
    return await proveExpired(rpc(), entries);
  } catch (error) {
    if (error instanceof ExpiryUnproven) return undefined;
    throw error;
  }
}
export async function recoveryCycle(
  id: string,
  wallet: string,
  grant: string,
  intent: string,
  waits: RecoveryWaits = {},
) {
  const noVerdict = () => void (waits.noVerdict = true);
  async function tryPriceRetry(failed: Operation) {
    if (!waits.approvedReshapeWire || failed.input.action !== "reshape") return;
    const { retryCandidate, retryReshape6004, RESHAPE_RETRY_REVIEW } =
      await import("./reshape-price-recovery");
    if (
      !retryCandidate(failed, waits.approvedReshapeWire) ||
      operationIntent(failed) !== intent
    )
      return;
    const { ReshapeResolutionPending } = await import("./reshape-requote");
    try {
      const next = await retryReshape6004(
        failed,
        waits.approvedReshapeWire,
        () => assertVaultUnlocked(grant, wallet),
      );
      // This CAS alone may change the intent of the live job. The next
      // cycle runs the usual preparation, funding and signing checks.
      waits.replannedIntent = operationIntent(next);
      return next;
    } catch (error) {
      if (error instanceof ReshapeResolutionPending) {
        if (failed.recovery?.message === error.message) return failed;
        return setState(failed, "running", error.message);
      }
      return setState(failed, "paused", RESHAPE_RETRY_REVIEW);
    }
  }
  let op = await get<Operation>("operation", id, wallet);
  if (!op || op.cancelledAt || op.recovery?.state !== "running") return op;
  assertVaultUnlocked(grant, wallet);
  // Global pause: renewals of automation-initiated operations are signatures
  // the automation would make; manual operations keep recovering.
  if (await heldByGlobalPause(op, wallet))
    return setState(
      op,
      "paused",
      "Pausa global das automações ativa. Revise e retome a operação quando desativar a pausa.",
    );
  if (operationIntent(op) !== intent)
    return setState(
      op,
      "paused",
      "O plano mudou. Revise antes de executar novamente.",
    );
  if (
    op.status === "completed" &&
    op.input.zapOut &&
    op.zapOut?.state !== "completed"
  )
    return advanceZapOut(op, grant);
  if (op.status === "completed")
    return setState(op, "stopped", "Operação concluída e conferida.");
  op = await reconcile(op, false, { hydrate: false, noVerdict });
  if (op.cancelledAt) return op;
  if (
    op.status === "completed" &&
    op.input.zapOut &&
    op.zapOut?.state !== "completed"
  )
    return advanceZapOut(op, grant);
  if (op.status === "completed")
    return setState(
      op,
      "stopped",
      "Transações confirmadas. Conferência final da conta em andamento quando necessária.",
    );
  const next = op.steps.find((step) => step.status !== "confirmed");
  if (!next) return op;
  if (["submitted", "unknown"].includes(next.status)) {
    // Past its validity, but the provider's history cannot prove that it
    // never landed (reconcile): nothing can replace it. Said, not retried.
    if (next.error === EXPIRY_UNPROVEN)
      return setState(op, "paused", EXPIRY_UNPROVEN);
    if (
      op.details.atomicZap &&
      op.details.atomicZapBroadcastSignature !== next.signature
    ) {
      try {
        assertAtomicZapQuoteFresh(op);
      } catch (error) {
        if (!(error instanceof AtomicZapQuoteExpired)) throw error;
        // Keep the signature observable; no first provider request passed the
        // quote gate, so it must not turn into a stale first broadcast now.
        return setState(op, "paused", error.message, {
          cause: "atomic-quote",
        });
      }
    }
    return advanceApprovedOperation(op);
  }
  if (
    op.input.action === "swap" ||
    op.input.action === "burn" ||
    op.input.action === "limit-order"
  )
    return setState(op, "paused", "Esta ação precisa de uma nova revisão.");
  try {
    assertAtomicZapQuoteFresh(op);
  } catch (error) {
    if (!(error instanceof AtomicZapQuoteExpired)) throw error;
    return setState(op, "paused", error.message, { cause: "atomic-quote" });
  }
  // Refresh unsigned tails early. Reshape signatures, even locally unsent,
  // require finalized resolution before replacement below.
  const freshTail =
    !next.submittedAt && ["signed", "ready"].includes(next.status);
  const priceRetry = op.details.reshape6004Retry === true;
  if (next.status === "signed") {
    const height = await rpc().getBlockHeight("confirmed");
    if (
      height + 25 < next.lastValidBlockHeight &&
      (!op.details.optimizedExecution ||
        next.metrics?.optimizedAt ||
        op.input.exitRuleId)
    ) {
      const advanced = await advanceApprovedOperation(op, height);
      const rejected = advanced.steps.find(
        (step) => step.status !== "confirmed",
      );
      if (
        rejected?.status === "failed" &&
        !rejected.submittedAt &&
        /Simulação recusada/.test(rejected.error || "") &&
        !/BlockhashNotFound|AccountInUse/.test(rejected.error || "") &&
        !isContextLag(rejected.error) &&
        !protectiveLamportRefusal(advanced, rejected) &&
        !budgetFellShort(rejected)
      ) {
        const retry = await tryPriceRetry(advanced);
        if (retry) return retry;
        return setState(
          advanced,
          "paused",
          (await pausedByPriceText(advanced)) ?? rejected.error!,
          undoneExit(advanced),
        );
      }
      return advanced;
    }
  }
  // Multiple bundle signatures can have different outcomes after a skipped
  // slot. Reconcile every submitted remainder before replacing any of them.
  if ((op.bundle && next.submittedAt) || op.details.parallelOpening) {
    const sent = op.steps.filter(
      (s) => s.status !== "confirmed" && s.submittedAt && s.signature,
    );
    const verdicts = await expiryVerdicts(sent.map(expiryEntry));
    if (!verdicts) return setState(op, "paused", EXPIRY_UNPROVEN);
    // Every sibling must be resolved before any verdict, in any order: a
    // failed chunk never stops the observation of one still in flight.
    if (
      verdicts.some(
        (verdict) =>
          verdict !== "expired" &&
          (!verdict ||
            !verdict.err ||
            verdict.confirmationStatus !== "finalized"),
      )
    ) {
      if (verdicts.includes(null)) noVerdict();
      return op;
    }
    if (
      verdicts.some(
        (verdict) => verdict !== "expired" && !transientFailure(verdict!.err),
      )
    )
      return setState(
        op,
        "paused",
        "Uma transação do bundle falhou no programa. Confira a posição antes de retomar.",
      );
  }
  if (op.input.action === "create-pool") {
    const existing = await recoverExistingPool(op);
    if (existing) return existing;
  }
  // The claim of "taxas ao sair por cima" is one round of signatures, never
  // renewed: while it is renewed (minutes) a stop loss of the position would
  // be waiting for it. Its rule ends it and sells what did confirm.
  if (isFeesAboveClaim(op) && !next.submittedAt)
    return setState(op, "stopped", notRenewed(op));
  // Only replacing a signature spends a renewal. A tail never sent
  // (refreshed early, or short of the budget measured with the queue) costs
  // none, nor does a step whose renewal already
  // cleared its signature and then failed to prepare (an RPC failure) before
  // signing another one: retrying that preparation replaces nothing.
  const spends =
    !freshTail &&
    !budgetFellShort(next) &&
    op.steps.some((step) => step.status !== "confirmed" && !!step.signature);
  if (spends && (op.recovery?.renewals || 0) >= maxRenewals)
    return setState(
      op,
      "paused",
      "Limite de três renovações atingido. Confira a rede e execute novamente após revisão.",
      { cause: "renewals" },
    );
  // Prove the old signature cannot succeed before replacing it. A processed
  // or confirmed signature is never discarded, even beyond the expiry height.
  if (next.submittedAt && next.signature) {
    const verdicts = await expiryVerdicts([expiryEntry(next)]);
    if (!verdicts) return setState(op, "paused", EXPIRY_UNPROVEN);
    const [verdict] = verdicts;
    const status = verdict === "expired" ? null : verdict;
    if (status && !status.err) {
      const previous = structuredClone(op);
      next.status = ["confirmed", "finalized"].includes(
        status.confirmationStatus || "",
      )
        ? "confirmed"
        : "submitted";
      next.error = undefined;
      if (!(await replace("operation", id, wallet, previous, op)))
        return (await get<Operation>("operation", id, wallet))!;
      return op;
    }
    if (
      status?.err &&
      (status.confirmationStatus !== "finalized" ||
        !transientFailure(status.err))
    ) {
      if (status.confirmationStatus !== "finalized") return op;
      // Recorded on the step itself: "paused" alone does not prove it (a
      // recovery also pauses on a deadline or on repeated read errors).
      const previous = structuredClone(op);
      next.status = "failed";
      next.error ||= JSON.stringify(status.err);
      next.failureFinalizedAt = new Date().toISOString();
      if (!(await replace("operation", id, wallet, previous, op)))
        return (await get<Operation>("operation", id, wallet))!;
      const retry = await tryPriceRetry(op);
      if (retry) return retry;
      return setState(
        op,
        "paused",
        // Named when it is the price leaving the tolerance: the notice then
        // says what was (not) deposited instead of "check it".
        (await pausedByPriceText(op)) ??
          "Falha do programa confirmada. Confira saldo, faixa e slippage; os limites não serão alterados automaticamente.",
        undoneExit(op),
      );
    }
    if (verdict === null) {
      noVerdict();
      return op;
    }
  } else if (
    next.status === "failed" &&
    !/BlockhashNotFound|AccountInUse/.test(next.error || "") &&
    !protectiveLamportRefusal(op, next) &&
    !budgetFellShort(next)
  ) {
    const retry = await tryPriceRetry(op);
    if (retry) return retry;
    return setState(
      op,
      "paused",
      (await pausedByPriceText(op)) ??
        "A simulação recusou a operação. Corrija a causa e revise o plano; nenhuma etapa posterior foi enviada.",
      undoneExit(op),
    );
  }
  if (
    priceRetry &&
    (next.signature ||
      !waits.claimRetrySignature ||
      !reshapeRetryEnabled() ||
      (await automationPaused(wallet)))
  )
    return setState(
      op,
      "paused",
      "Nova tentativa do reshape indisponível ou já utilizada. Revise a posição.",
    );
  if (op.input.action === "reshape") {
    const { assertStoredReshapeAttemptsResolved, ReshapeResolutionPending } =
      await import("./reshape-requote");
    try {
      await assertStoredReshapeAttemptsResolved(op);
    } catch (error) {
      return setState(
        op,
        error instanceof ReshapeResolutionPending ? "running" : "paused",
        error instanceof Error
          ? error.message
          : "Não foi possível comprovar as assinaturas anteriores. Revise o histórico.",
      );
    }
  }
  if (op.input.exitRuleId || op.input.manualReposition) {
    const {
      assertPositionExitAttemptsResolved,
      PositionExitResolutionPending,
    } = await import("./position-exit-resolution");
    try {
      op = await reconcile(op, false, { noVerdict });
      if (op.cancelledAt || op.status === "completed") return op;
      await assertPositionExitAttemptsResolved(op);
    } catch (error) {
      const pending = error instanceof PositionExitResolutionPending;
      // The provider failed (429, timeout): nothing is known about the old
      // signature. The recovery asks again at its own pace.
      if (!pending && transientRpcFailure(error)) throw error;
      return setState(
        op,
        pending ? "running" : "paused",
        error instanceof Error
          ? error.message
          : "Não foi possível conferir as tentativas anteriores da saída.",
      );
    }
  }
  // Its sent transaction is proven failed or expired: the same rule.
  if (isFeesAboveClaim(op)) return setState(op, "stopped", notRenewed(op));
  const before = structuredClone(op);
  op.previousAttempts ??= [];
  for (const step of op.steps.filter((s) => s.status !== "confirmed")) {
    if (
      step.signature &&
      (step.submittedAt ||
        op.input.action === "reshape" ||
        op.input.manualReposition ||
        op.input.exitRuleId) &&
      !op.previousAttempts.some(
        (attempt) => attempt.signature === step.signature,
      )
    )
      op.previousAttempts.push(structuredClone(step));
    // This is a definitively failed/expired attempt. Keep its signature and
    // eventual fee in previousAttempts while preparing only the remaining work.
    step.signature = undefined;
    step.submittedAt = undefined;
    step.lastBroadcastAt = undefined;
    step.broadcastAttempts = undefined;
    step.error = undefined;
    step.status = "expired";
    step.simulation = "pending";
    const tx = VersionedTransaction.deserialize(
      Buffer.from(step.transaction, "base64"),
    );
    step.transaction =
      tx.version === 1
        ? refreshV1Wire(step.transaction, tx.message.recentBlockhash)
        : Buffer.from(
            new VersionedTransaction(tx.message).serialize(),
          ).toString("base64");
  }
  op.recovery = {
    state: "running",
    renewals: (op.recovery?.renewals || 0) + (spends ? 1 : 0),
    message: freshTail
      ? "Atualizando a validade das transações ainda não enviadas. As etapas confirmadas estão preservadas."
      : "Renovando somente as etapas pendentes, preservando contas, capital, faixa, slippage e taxas aprovadas.",
    at: new Date().toISOString(),
  };
  if (!(await replace("operation", id, wallet, before, op)))
    return (await get<Operation>("operation", id, wallet))!;
  let prepared: Operation;
  try {
    prepared = await prepareOpeningBatch(id, wallet, {
      vaultSigner: true,
      deferChecksUntilSigned: !priceRetry,
    });
  } catch (error) {
    if (!(error instanceof SimulationRejected)) throw error;
    // Preparation can observe a newer confirmation/cancellation. Pause the
    // current record without restoring an earlier queue or replaying its head.
    const current = (await get<Operation>("operation", id, wallet)) || op;
    return setState(current, "paused", error.message);
  }
  if (operationIntent(prepared) !== intent)
    return setState(
      prepared,
      "paused",
      "As instruções mudaram. É necessária uma nova revisão.",
    );
  assertVaultUnlocked(grant, wallet);
  const remaining = prepared.steps.filter((s) => s.status !== "confirmed");
  const signStarted = performance.now();
  assertAtomicZapQuoteFresh(prepared);
  if (!(await canPositionExitBroadcast(prepared)))
    return setState(
      prepared,
      "paused",
      "TP/SL pausado ou outra saída automática está em andamento.",
    );
  // The global pause can be activated while the renewal was being prepared.
  if (await heldByGlobalPause(prepared, wallet))
    return setState(
      prepared,
      "paused",
      "Pausa global das automações ativa. Revise e retome a operação quando desativar a pausa.",
    );
  if (priceRetry) {
    const { sameRetryCost, RESHAPE_RETRY_REVIEW } = await import(
      "./reshape-price-recovery"
    );
    if (
      !reshapeRetryEnabled() ||
      (await automationPaused(wallet)) ||
      prepared.cancelledAt ||
      prepared.recovery?.state !== "running" ||
      prepared.previousAttempts?.length !== 1 ||
      prepared.steps.length !== 1 ||
      prepared.delivery?.tipLamports !== prepared.details.reshape6004Tip ||
      !sameRetryCost(prepared.previousAttempts[0], prepared.steps[0])
    )
      return setState(prepared, "paused", RESHAPE_RETRY_REVIEW);
    const latest = await get<Operation>("operation", id, wallet);
    if (
      !latest ||
      latest.cancelledAt ||
      latest.recovery?.state !== "running" ||
      latest.steps[0]?.transaction !== prepared.steps[0].transaction
    )
      return latest;
    assertVaultUnlocked(grant, wallet);
    if (!waits.claimRetrySignature?.())
      return setState(prepared, "paused", RESHAPE_RETRY_REVIEW);
  }
  const signed = await signVaultTransactions(
    grant,
    wallet,
    remaining.map((s) => s.transaction),
    prepared.input.position,
    // An atomic Zap Out's only transaction (atomic-zap.ts composed its
    // swap leg under the Jupiter route checks or the DLMM route guard),
    // its Zap held to that route.
    prepared.details.v1Execution === true
      ? { v1Operation: prepared }
      : atomicZapSigningScope(prepared),
  );
  assertVaultUnlocked(grant, wallet);
  return submitOpeningBatch(id, wallet, signed, true, {
    deferChecksUntilSigned: true,
    signMs: Math.round(performance.now() - signStarted),
  });
}
export async function startRecovery(
  op: Operation,
  grant: string,
  approvedReshapeWire?: string,
) {
  op = (await get<Operation>("operation", op.id, op.wallet)) || op;
  if (
    !grant ||
    op.cancelledAt ||
    op.input.action === "swap" ||
    // A dust burn and a venda na rede are never renewed nor re-signed
    // (dust-burn.ts, limit-sale.ts).
    op.input.action === "burn" ||
    op.input.action === "limit-order" ||
    (op.status === "completed" &&
      (!op.input.zapOut || op.zapOut?.state === "completed"))
  )
    return op;
  assertVaultUnlocked(grant, op.wallet);
  const previous = jobs.get(op.id);
  clearTimeout(previous?.timer);
  const job: Job = {
    grant,
    wallet: op.wallet,
    intent: operationIntent(op),
    until: Date.now() + 10 * 60000,
    errors: 0,
  };
  jobs.set(op.id, job);
  // Only this job can spend the approval, once, after its own successful
  // CAS. A restart can observe a signed retry but cannot sign an unsigned one.
  let promotedIntent: string | undefined;
  let busy = false,
    wakeRequested = false;
  registerExecutionWake(op.id, () => {
    if (jobs.get(op.id) !== job) return;
    if (busy) {
      wakeRequested = true;
      return;
    }
    clearTimeout(job.timer);
    job.timer = setTimeout(
      () =>
        void tick().catch(
          (error) => (
            logSwallowed("operation-recovery:startRecovery#1", error),
            forgetJob(op.id)
          ),
        ),
      0,
    );
    job.timer.unref();
  });
  op = await setState(
    op,
    "running",
    "Recuperação automática ativa: reenvio da mesma assinatura e até três renovações das etapas pendentes. Falhas do programa exigem revisão.",
  );
  async function tick() {
    if (busy) {
      wakeRequested = true;
      return;
    }
    busy = true;
    let work: Promise<void> | undefined;
    try {
      // A recovery job carries a signed, approved operation: its reads and
      // simulations outrank monitors and dashboards (sends bypass anyway).
      work = withRpcExecutionPriority(runTick);
      ticks.add(work);
      await work;
    } finally {
      if (work) ticks.delete(work);
      busy = false;
      if (wakeRequested && jobs.get(op.id) === job) {
        wakeRequested = false;
        clearTimeout(job.timer);
        job.timer = setTimeout(
          () =>
            void tick().catch(
              (error) => (
                logSwallowed("operation-recovery:tick", error),
                forgetJob(op.id)
              ),
            ),
          0,
        );
        job.timer.unref();
      }
    }
  }
  async function runTick() {
    if (jobs.get(op.id) !== job) return;
    let vaultLocked = false;
    try {
      assertVaultUnlocked(job.grant, job.wallet);
    } catch {
      vaultLocked = true;
    }
    let current: Operation | null | undefined;
    let overdue = Date.now() > job.until;
    if (overdue && !vaultLocked) {
      // A protective sale ends by its own ladder (which says why it stopped
      // and keeps the tokens' state): the job's deadline must not cut its
      // last step short. Bounded all the same.
      current = await get<Operation>("operation", op.id, job.wallet);
      if (jobs.get(op.id) !== job) return;
      if (protectiveSaleHoldsJob(current, job.until, Date.now()))
        overdue = false;
    }
    if (vaultLocked || overdue) {
      current ??= await get<Operation>("operation", op.id, job.wallet);
      if (jobs.get(op.id) !== job) return;
      // The exit/follow rule owns the durable authorization. Losing its
      // ephemeral vault grant (lock, engine stop) must not convert it into a
      // manual execution pause: the rule's job resumes it after the unlock.
      const waitForUnlock =
        vaultLocked &&
        !!(
          current?.input.exitRuleId ||
          current?.input.followRuleId ||
          (current && ownedByDual(current))
        );
      if (current?.recovery?.state === "running")
        await setState(
          current,
          waitForUnlock ? "running" : "paused",
          waitForUnlock
            ? `${current.input.exitRuleId ? "TP/SL" : "Acompanhar"} aguardando desbloqueio do cofre para continuar a operação salva.`
            : !vaultLocked && job.transient
              ? `Recuperação pausada por tempo limite: RPC instável há ${streakMinutes(job.transient)} min (${job.transient.count} falhas seguidas). Confira o RPC e retome pelo histórico.`
              : !vaultLocked && job.lag
                ? `Recuperação pausada por tempo limite: RPC atrasado há ${streakMinutes(job.lag)} min (${job.lag.count} ${job.lag.count === 1 ? "leitura" : "leituras"} sem veredito). Confira o RPC e retome pelo histórico.`
                : "Recuperação pausada por tempo limite ou cofre bloqueado. Desbloqueie e revise para continuar.",
          // The deadline of a provider that kept failing or lagging says
          // nothing about the plan: the TP/SL that owns the exit goes on
          // with it (position-exit-tick-operation.ts).
          !vaultLocked && (job.transient || job.lag)
            ? { cause: "provider" }
            : {},
        );
      forgetJob(op.id);
      return;
    }
    await refreshLiveness(op.id, job);
    try {
      const waits: RecoveryWaits = { approvedReshapeWire };
      if (promotedIntent === job.intent)
        waits.claimRetrySignature = () => {
          if (
            jobs.get(op.id) !== job ||
            promotedIntent !== job.intent ||
            Date.now() > job.until
          )
            return false;
          promotedIntent = undefined;
          return true;
        };
      const result = await recoveryCycle(
        op.id,
        job.wallet,
        job.grant,
        job.intent,
        waits,
      );
      if (waits.replannedIntent) {
        job.intent = promotedIntent = waits.replannedIntent;
        approvedReshapeWire = undefined;
      }
      job.errors = 0;
      job.transient = undefined;
      job.lag = waits.noVerdict
        ? nextTransientStreak(job.lag, Date.now())
        : undefined;
      if (!result || result.recovery?.state !== "running") {
        forgetJob(op.id);
        return;
      }
    } catch (error) {
      await appendAudit({
        wallet: job.wallet,
        category: "operation",
        level: "warning",
        operation: op.id,
        position: op.input.position,
        message: "Recuperação: falha de verificação / nova tentativa.",
        data: {
          error: error instanceof Error ? error.message : "Erro desconhecido",
          failures: job.errors + 1,
        },
      });
      if (isContextLag(error)) {
        // A confirmed predecessor may be ahead of this RPC node. Keep its
        // signature and wait; never consume a renewal or turn lag into failure.
        job.errors = 0;
        job.lag = nextTransientStreak(job.lag, Date.now());
        if (jobs.get(op.id) === job) {
          job.timer = setTimeout(
            () =>
              void tick().catch(
                (error) => (
                  logSwallowed("operation-recovery:runTick#1", error),
                  forgetJob(op.id)
                ),
              ),
            1000,
          );
          job.timer.unref();
        }
        return;
      }
      if (
        error instanceof InsufficientOperationFunds ||
        error instanceof SimulationRejected ||
        error instanceof AtomicZapQuoteExpired ||
        error instanceof ZapOutPause
      ) {
        const current = await get<Operation>("operation", op.id, job.wallet);
        if (current?.recovery?.state === "running")
          await setState(
            current,
            "paused",
            error.message,
            error instanceof AtomicZapQuoteExpired
              ? { cause: "atomic-quote" }
              : {},
          );
        forgetJob(op.id);
        return;
      }
      // The exit of a TP/SL is not stopped for good by a provider failing
      // for a while (429, timeout, a node behind): those back off apart
      // from the six errors, until the job's deadline, the ten minutes an
      // exit waits on the provider here (transient-failure.ts); its rule
      // then goes on with it. A take profit's exit too: the pause of its
      // operation pauses the rule, and with it the stop loss of the same
      // position. Any other error counts as always.
      if (
        (isProtectiveSale(op) || !!op.input.exitRuleId) &&
        transientRpcFailure(error)
      )
        job.transient = nextTransientStreak(job.transient, Date.now());
      else job.errors++;
      // A protective sale under way is not paused by a provider that fails
      // outside the quote either (an RPC read, the proof of an expiry): it
      // keeps trying at the backed-off pace until its own ladder, or the
      // job's deadline, ends it.
      if (job.errors >= 6) {
        const selling = await get<Operation>("operation", op.id, job.wallet);
        job.errors = recoveryErrorsAfterFailure(job.errors, selling);
      }
      if (job.errors >= 6) {
        const current = await get<Operation>("operation", op.id, job.wallet);
        if (current?.recovery?.state === "running")
          await setState(
            current,
            "paused",
            "Não foi possível recuperar após seis verificações. Confira o RPC e retome pelo histórico.",
          );
        forgetJob(op.id);
        return;
      }
    }
    if (jobs.get(op.id) === job) {
      job.timer = setTimeout(
        () =>
          void tick().catch(
            (error) => (
              logSwallowed("operation-recovery:runTick#2", error),
              forgetJob(op.id)
            ),
          ),
        Math.min(30000, 750 * 2 ** (job.errors + (job.transient?.count ?? 0))),
      );
      job.timer.unref();
    }
  }
  job.timer = setTimeout(
    () =>
      void tick().catch(
        (error) => (
          logSwallowed("operation-recovery:startRecovery#2", error),
          forgetJob(op.id)
        ),
      ),
    250,
  );
  job.timer.unref();
  return op;
}
