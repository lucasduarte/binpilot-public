import { SOL } from "./tokens";
import {
  mirrored,
  realRange,
  viewBin,
  viewPreviewBins,
  viewPair,
  viewPositionBins,
  viewSnapshot,
} from "./grid-mirror";
import { headroomEdge } from "./headroom";
import { RefusalError } from "./refusal";
import {
  FOLLOW_REPEAT_FREE,
  nextRefusal,
  refusalKey,
  repeatDelayMs,
  repeatNoticeDue,
  repeatNoticeText,
  type RefusalStreak,
} from "./follow-repeat";
import {
  QUOTE_DECIMALS,
  assertStoredQuoteMatches,
  quoteOfPool,
  ruleQuote,
} from "./quote";
import { proveExpired } from "./transaction-rpc";
import {
  withRpcExecutionPriority,
  withRpcMonitorPriority,
} from "./rpc-scheduler";
import { withoutHistoryOrigin } from "./history-capture";
import { get, list, replace } from "./store";
import { readOwnedPositionAccounts, rpc, network } from "./meteora";
import { assertVaultUnlocked } from "./server-wallet";
import { reconcile } from "./execution";
import { cancelOperation } from "./operation-recovery";
import { followExitAmountY, followSnapshot } from "./follow-rebalance";
import {
  firstBinAbovePrice,
  followClockSchedule,
  followFallbackMs,
  followBuildBin,
  followOutMinutes,
  followThresholdPercent,
  followWakeRelevant,
  type FollowOutClock,
  type FollowDecision,
  type FollowWakeBand,
} from "./range-follow-policy";
import { binPrice } from "./math";
import { poolInfo } from "./meteora";
import {
  GridBlockPlanRefused,
  gridBlockAmounts,
  planGridBlocks,
  type GridBlockPlan,
} from "./auto-grid-blocks";
import {
  AUTO_GRID_REBUILD_MINUTES_MAX,
  AUTO_GRID_WIDTH_MIN,
  autoGridEpisodeReserveLamports,
  autoGridTriggerPoolText,
  autoGridStrategy,
  gridName,
  pauseReasonOf,
  withAutoGridShape,
  type AutoGridShape,
  type AutoGridSettings,
  type AutoGridState,
} from "./auto-grid-policy";
import { autoGridSettingsSchema } from "./validation";
import {
  FollowMonitorScheduler,
  activeIdWakeFilter,
  followPollDelay,
  sharedAccountObserver,
} from "./range-follow-monitor";
import {
  estimateFollowMoveCostLamports,
  FOLLOW_BUDGET_EXHAUSTED,
  followCostReservation,
} from "./range-follow-budget";
import { followMoveHoldUntil } from "./range-follow-policy";
import { estimatedTipLamports } from "./transaction-delivery";
import { assertAutomationAllowed } from "./automation-safety";
import { requestClosureCheck } from "./rule-closure-signal";
import { logSwallowed } from "./diagnostic-log";
import { withLogContext } from "./log-context";
import { noteRefusal } from "./operation-log";
import {
  REBALANCE_NOW_PREVIEW_MAX_AGE_MS,
  REBALANCE_NOW_TTL_MS,
  REBALANCE_NOW_WAIT_MS,
  rebalanceNowDriftRefusal,
  rebalanceNowHoldRefusal,
  rebalanceNowPriceRefusal,
  rebalanceNowRuleRefusal,
  rebalancePreviewOf,
  type RebalanceNowActor,
  type RebalancePreview,
} from "./rebalance-now";
import { operationEverSigned } from "./operation-state";
import { followQuoteRefusal, followStopNotice } from "./range-follow-access";
import { settleWithin } from "./range-follow-monitor";
import { settleFollowBudget } from "./range-follow-settle";
import {
  followTriggerSchema,
  isFollowWaitingText,
} from "./range-follow-trigger";
import type { FollowTrigger, Operation, RangeFollowRule } from "./types";
import { abandonedOpeningRemoved } from "./range-follow-activate";
import { readGridBins, wideGrid } from "./range-follow-grid-episode";
import {
  FARMING_MESSAGE,
  HOLE_WATCHING_MESSAGE,
  LEGACY_LOCK_PAUSE,
  VAULT_WAIT_MESSAGE,
  createGridRebalance,
  followNotice,
  RETRIES_ALONE,
  legacyFollowFailurePause,
  stateMessage,
  watchingMessage,
} from "./range-follow-notices";
import { resumeAutoGrid } from "./range-follow-resume";
import {
  type FollowRead,
  FollowReadError,
  type Job,
  type RebalanceNowRequest,
  active,
  idFor,
  jobs,
  reading,
  rebalancePreviews,
  stamp,
  update,
} from "./range-follow-state";
import { tick } from "./range-follow-tick";

export {
  followFailureText,
  priceMovedBeforeSigning,
  priceRaceDelayMs,
  PRICE_RACE_NOTICE_AT,
  PRICE_RACE_WINDOW_MS,
  PRICE_RACE_MIN_ATTEMPTS,
  FOLLOW_TOO_LARGE_PAUSE_AT,
  FOLLOW_AMOUNT_RACES_MAX,
  GAP_CHANGED_TITLE,
  SAME_PLACE_TITLE,
  FOLLOW_RESHAPE_EPISODE_REASON,
  legacyFollowFailurePause,
  followPaidLamports,
} from "./range-follow-notices";
export {
  resumeAutoGrid,
  resumeFollowerAfterManualOperation,
} from "./range-follow-resume";
export {
  enableRangeFollower,
  previewAutoGridActivation,
  enableAutoGrid,
  armOpeningFollower,
  rearmFollowerAfterEndedOpening,
} from "./range-follow-activate";

/** A rule that must not act because of its world is paused with the reason
 * (the owner's withdrawals stay possible elsewhere), logged and told once
 * (the usual stop notice: one per stop, deduplicated by the notifier). */
export async function pauseForWorld(
  rule: RangeFollowRule,
  refusal: NonNullable<ReturnType<typeof followQuoteRefusal>>,
) {
  noteRefusal("range-follow", `world-${refusal.kind}`, {
    rule: rule.id,
    position: rule.position,
    pool: rule.pool,
    message: refusal.reason,
    storedQuote: rule.quote ?? "SOL",
    derivedQuote: quoteOfPool(rule),
  });
  await pauseRangeFollower(rule.wallet, rule.position, refusal.reason);
  followStopNotice(
    rule,
    refusal.kind === "off"
      ? "pausado: pools em dólar desligadas"
      : "pausado: moeda inconsistente na regra",
    [refusal.reason],
  );
}
/** Entry points that load a rule to act on it (preview/rebalance now,
 * resume, settings): refuses with the reason when its world forbids it. A
 * quote mismatch also pauses the rule (nothing acts on it, whoever asks). */
export async function assertRuleWorld(rule: RangeFollowRule) {
  const refusal = followQuoteRefusal(rule);
  if (!refusal) return;
  if (refusal.kind === "mismatch") await pauseForWorld(rule, refusal);
  throw new RefusalError("limit", refusal.reason);
}
/** A refused simulation in the owner's words; the program's error stays in
 * the operations log. */
const SIMULATION_REFUSED = "Simulação recusada antes da assinatura";
const plainRefusal = (reason: string) =>
  !reason.startsWith(SIMULATION_REFUSED)
    ? reason
    : /"Custom"\s*:\s*600[34]\b/.test(reason)
      ? "O preço mudou no envio. Nada foi assinado."
      : "A rede recusou a simulação. Nada foi assinado.";
/** Keep the rule enabled. Never unlink an unresolved operation or assume
 * an error means a signed transaction failed. Only new builds back off. */
export async function retryFailure(
  job: Job,
  rule: RangeFollowRule,
  reason: string,
  delay?: number,
  /** Set when the failure is a build refusal with nothing signed: the step
   * that failed. The same one in a row is a standing condition (below). */
  step?: string,
  /** `quiet`: the rule's message and backoff only, no notice (another
   * service is about to tell the owner). */
  options: { quiet?: boolean } = {},
) {
  if (jobs.get(rule.id) !== job) return;
  const now = Date.now();
  const streak = step
    ? (job.refusal = nextRefusal(job.refusal, refusalKey(step, reason), now))
    : ((job.refusal = undefined), undefined);
  const base = Math.min(120_000, 10_000 * 2 ** Math.min(job.errors, 4));
  const delayMs = delay ?? (streak ? repeatDelayMs(streak, base, now) : base);
  job.errors++;
  const message = `Acompanhamento ativo: ${reason} Nova verificação automática; não precisa retomar manualmente.`;
  const changed = await update(rule, {
    message,
    retryAfter: new Date(Date.now() + delayMs).toISOString(),
  });
  if (!changed) return;
  if (rule.state !== "watching") {
    job.retryAt = Date.now() + Math.min(delayMs, 30_000);
    job.fallbackMs = Math.min(delayMs, 30_000);
  }
  if (options.quiet) return;
  if (streak && streak.count > FOLLOW_REPEAT_FREE) {
    // A refusal that repeats tells nothing new every 10 minutes: its notices
    // are the limited ones (at most one per 6 hours; the long one is an
    // attention notice).
    repeatNotice(rule, streak, reason, now);
    return;
  }
  if (Date.now() - (job.failureNoticeAt ?? -Infinity) >= 10 * 60_000) {
    job.failureNoticeAt = Date.now();
    if (streak) streak.noticedAt = now;
    followNotice(
      rule,
      "follow-failed",
      // A retry also follows a move that landed: "não saiu" only for what
      // really did not go out.
      reason.startsWith(SIMULATION_REFUSED)
        ? "Acompanhar: o movimento não saiu"
        : "Acompanhar: conferindo de novo",
      [
        plainRefusal(reason),
        rule.pendingOperation
          ? "Conferindo a transação anterior antes de qualquer novo envio."
          : "Vou tentar de novo.",
      ],
      undefined,
      {
        level: "warning",
        subject: `${rule.position}:retry:${Math.floor(Date.now() / 600_000)}`,
        ...RETRIES_ALONE,
      },
    );
  }
}
/** The owner's notice for a refusal that repeats (follow-repeat.ts): at most
 * one per 6 hours, the long one an attention notice. */
function repeatNotice(
  rule: RangeFollowRule,
  streak: RefusalStreak,
  reason: string,
  now: number,
) {
  const kind = repeatNoticeDue(streak, now);
  if (!kind) return;
  streak.noticedAt = now;
  if (kind === "stuck") streak.stuckAt = now;
  const text = repeatNoticeText(kind, streak, reason, now);
  followNotice(rule, "follow-failed", text.title, text.details, undefined, {
    level: kind === "stuck" ? "error" : "warning",
    subject: `${rule.position}:${kind}:${Math.floor(now / 3_600_000)}`,
  });
}
/** End the owner's "Rebalancear agora" request of this job: the one waiting
 * for it is told why (`reason`) unless its operation already left. */
export function endRebalanceNow(
  job: Job,
  request: RebalanceNowRequest,
  reason: string,
) {
  if (!request.settled) {
    request.settled = true;
    request.reject(reason);
  }
  if (job.rebalanceNow === request) job.rebalanceNow = undefined;
}
export const rebalanceNowWaiting = (job: Job) =>
  !!job.rebalanceNow &&
  !job.rebalanceNow.started &&
  !job.rebalanceNow.settled &&
  Date.now() <= job.rebalanceNow.expiresAt;
/** The request the next grid observation honours: an expired one is ended. */
export function liveRebalanceNow(job: Job) {
  const request = job.rebalanceNow;
  if (!request) return undefined;
  if (Date.now() <= request.expiresAt) return request;
  endRebalanceNow(
    job,
    request,
    "O pedido de rebalancear agora expirou sem ser enviado. Peça de novo.",
  );
  return undefined;
}
export function detach(id: string) {
  const job = jobs.get(id);
  if (job) {
    if (job.rebalanceNow)
      endRebalanceNow(
        job,
        job.rebalanceNow,
        job.rebalanceNow.sending
          ? "O acompanhamento foi pausado ou desligado durante o envio: o rebalanceamento pode ter saído. Confira o card da posição antes de pedir de novo."
          : "O acompanhamento foi pausado ou desligado; nada foi enviado.",
      );
    clearTimeout(job.timer);
    job.scheduler?.stop();
    job.unwatch?.();
  }
  jobs.delete(id);
}
// One getMultipleAccounts over [pair, position, clock, bin arrays] (mints are
// cached) instead of DLMM.create + getPosition, shared by every follower and
// TP/SL of the wallet reading at the same instant. Each observation reads the
// chain; the builder still reads fresh state itself. Periodic reads wait up
// to 100 ms for the others; a wake or a user action never waits.
export async function readPosition(
  rule: Pick<RangeFollowRule, "pool" | "position" | "wallet" | "quote"> & {
    solSide?: "x";
  },
  immediate = true,
  /** False only for a rule that does not exist yet (enableRangeFollower,
   * which judges the pool's world itself). */
  checkQuote = true,
): Promise<FollowRead> {
  // Only the RPC read itself is transient; what it proves (another owner,
  // another pool) counts toward the pause like any logic failure.
  const read = await reading(() =>
    readOwnedPositionAccounts(rule.wallet, [rule.position], { immediate }),
  );
  if (read.foreign.includes(rule.position))
    throw new Error("A posição não pertence ao cofre.");
  const pool = read.groups.get(rule.pool);
  const position = pool?.lbPairPositionsData.find(
    (p) => p.publicKey.toBase58() === rule.position,
  );
  if (!pool || !position) {
    // Only a hint: the closure check proves absence at finalized commitment.
    if (read.missing.includes(rule.position))
      requestClosureCheck(rule.wallet, [rule.position]);
    if (read.groups.size)
      throw new Error("A posição não pertence à pool acompanhada.");
    // Absent from this read: a lagging node recovers on the next one, and
    // the closure check proves a real closure (the rule then ends).
    throw new FollowReadError(
      new Error(`Position account ${rule.position} not found`),
    );
  }
  const tokenX = {
    mint: pool.tokenX.publicKey.toBase58(),
    decimals: pool.tokenX.mint.decimals,
  };
  const tokenY = {
    mint: pool.tokenY.publicKey.toBase58(),
    decimals: pool.tokenY.mint.decimals,
  };
  if (checkQuote) {
    // The world the pool really is, against the one the rule was written
    // with: the two worlds are never mixed (a mismatch counts toward the
    // pause like any logic failure, and nothing is moved).
    assertStoredQuoteMatches(
      rule.quote,
      quoteOfPool({ mintX: tokenX.mint, mintY: tokenY.mint }),
      "a regra de acompanhamento",
    );
    if (rule.quote === "USDC" && tokenY.decimals !== QUOTE_DECIMALS.USDC)
      throw new RefusalError(
        "limit",
        "A pool em dólar (USDC) não tem 6 casas decimais no ativo de cotação. Nada foi alterado.",
      );
  }
  // An Auto Grid of a SOL-TOKEN pool reads the pool in its mirrored view
  // (grid-mirror.ts): bins negated, X the token and Y SOL.
  if (mirrored(rule) && tokenX.mint !== SOL)
    throw new Error(
      "A regra espelhada (SOL-TOKEN) não confere com a pool: o SOL não é o primeiro token.",
    );
  const [viewX, viewY] = viewPair(rule, tokenX, tokenY);
  return {
    slot: read.slot,
    snapshot: viewSnapshot(
      rule,
      followSnapshot(
        position.positionData,
        pool.lbPair.activeId,
        pool.lbPair.binStep,
      ),
    ),
    exitAmountY: () =>
      followExitAmountY(
        viewPositionBins(rule, position.positionData),
        pool.lbPair.binStep,
      ),
    tokenX: viewX,
    tokenY: viewY,
  };
}
/** Wake band and adaptive fallback after a watching observation. */
export function scheduleFromObservation(
  rule: RangeFollowRule,
  job: Job,
  chain: FollowRead,
  decision: FollowDecision,
  /** The time trigger's clock at this observation (off: not running). */
  clock: FollowOutClock = { running: false, due: false },
) {
  const { snapshot } = chain;
  const now = Date.now();
  // The price ceiling of the rule's own world (SOL, or US$ per token).
  const ceiling =
    ruleQuote(rule) === "USDC"
      ? rule.limits?.maxPriceQuote
      : rule.limits?.maxPriceSol;
  const priceBin = ceiling
    ? firstBinAbovePrice(
        ceiling,
        snapshot.binStep,
        chain.tokenX.decimals,
        chain.tokenY.decimals,
        (bin) =>
          binPrice(
            bin,
            snapshot.binStep,
            chain.tokenX.decimals,
            chain.tokenY.decimals,
          ),
      )
    : undefined;
  const cooldown = decision === "move" ? followMoveHoldUntil(rule) : undefined;
  // While farming, only an exit above (or a price limit) can change anything.
  // A due move held by pending farm rewards waits for the owner to collect
  // them, which changes the position account (always watched).
  const held = decision === "move" && snapshot.hasRewards;
  const band: FollowWakeBand =
    decision === "farming"
      ? {
          enterAt: -Infinity,
          moveAt: Math.min(rule.maxBin + 1, priceBin ?? Infinity),
          farming: true,
        }
      : held
        ? { enterAt: rule.maxBin, moveAt: priceBin ?? Infinity, farming: true }
        : {
            enterAt: rule.maxBin,
            moveAt: Math.min(
              followBuildBin(rule, snapshot.binStep),
              priceBin ?? Infinity,
            ),
            ...(cooldown !== undefined && cooldown > now
              ? { quietUntil: cooldown }
              : {}),
          };
  // The pace of the HTTP reads is the one of the band above: the time
  // trigger adds its wake edges and one read at its deadline, which
  // decides on what it sees then (followClockSchedule).
  const scheduled = followClockSchedule(
    rule,
    band,
    followFallbackMs(
      snapshot.activeId,
      band,
      now,
      Date.parse(rule.limitExpiresAt || ""),
    ),
    clock,
  );
  job.wakeBand = scheduled.band;
  job.fallbackMs = scheduled.fallbackMs;
}
/** Stop scheduling and release the websocket observers of one rule. */
export const detachRangeFollower = (id: string) => detach(id);
export async function listRangeFollowers(wallet: string) {
  return (await list<RangeFollowRule>("range-follow", wallet))
    .filter((r) => (!r.network || r.network === network) && !r.endedAt)
    .map((r) =>
      active(r) && !jobs.has(r.id)
        ? {
            ...r,
            state: "paused" as const,
            // Not a durable pause: the supervisor attaches it again.
            message:
              "Acompanhamento habilitado. Aguardando o cofre; a retomada é automática após desbloquear.",
          }
        : r,
    );
}
// A paused/cancelled signature may still land. Do not start another intent until
// it is finalized, or its blockhash has expired at finalized commitment.
export async function settlePending(rule: RangeFollowRule) {
  const operationId = rule.pendingOperation || rule.openingOperation;
  if (!operationId) return;
  let op = await get<Operation>("operation", operationId, rule.wallet);
  if (!op)
    throw new Error(
      "Registro da transação ausente. Confira o histórico antes de retomar.",
    );
  op = await reconcile(op, false, { hydrate: false });
  const sent = op.steps.filter((s) => s.signature && s.submittedAt);
  if (!sent.length) return;
  // Finalized height before history (proveExpired); a lookup failure throws.
  const verdicts = await proveExpired(
    rpc(),
    sent.map((s) => ({
      signature: s.signature!,
      lastValidBlockHeight: s.lastValidBlockHeight,
      buildContextSlot: s.buildContextSlot,
    })),
  );
  if (
    verdicts.some((verdict) =>
      verdict === "expired"
        ? false
        : !verdict || verdict.confirmationStatus !== "finalized",
    )
  )
    throw new Error(
      "A transação anterior ainda pode confirmar. Aguarde antes de retomar ou alterar a posição.",
    );
}
export async function pauseRangeFollower(
  wallet: string,
  position: string,
  message = "Acompanhamento pausado por você.",
  /** Who pauses, when it is not the owner or an operation (the rule's
   * `pausedBy`). */
  pausedBy?: RangeFollowRule["pausedBy"],
) {
  const id = idFor(wallet, position);
  detach(id);
  for (let attempt = 0; attempt < 8; attempt++) {
    const rule = await get<RangeFollowRule>("range-follow", id, wallet);
    if (!rule) return null;
    // Already this pause: no write, so a recorded manual pause still matches
    // exactly when its operation settles (manual-automation-pause).
    if (
      rule.state === "paused" &&
      rule.message === message &&
      rule.pausedBy === pausedBy &&
      !rule.pendingOperation
    )
      return rule;
    // Without `pausedBy` the write drops whatever mark was there (update).
    // The time trigger's clock does not run through a pause, whoever
    // gives the rule back and however (a record put back as it was too).
    const changed = await update(rule, {
      state: "paused",
      message,
      ...(pausedBy ? { pausedBy } : {}),
      // An Auto Grid remembers when it stopped watching (resumeAutoGrid).
      ...(rule.grid && rule.state !== "paused"
        ? { grid: { ...rule.grid, pausedAt: stamp() } }
        : {}),
      ...(rule.outMs !== undefined ||
      rule.outSeenAt !== undefined ||
      rule.outBackSince !== undefined
        ? {
            outMs: undefined,
            outSeenAt: undefined,
            outBackSince: undefined,
          }
        : {}),
    });
    if (!changed) continue;
    if (changed.pendingOperation) {
      const pending = await get<Operation>(
        "operation",
        changed.pendingOperation,
        wallet,
      );
      if (pending && pending.status !== "completed") {
        try {
          await cancelOperation(pending.id, wallet);
        } catch (e) {
          if (
            (await get<Operation>("operation", pending.id, wallet))?.status !==
            "completed"
          )
            throw e;
        }
      }
    }
    return changed;
  }
  throw new Error("O acompanhamento mudou. Atualize e tente novamente.");
}
/** "↩ Desfazer" of a pause: the same rule back to watching (baseline,
 * budget and limits kept, no re-baseline), only while it is still exactly
 * the paused record `paused` (CAS) and had no move in flight. */
export async function restorePausedRangeFollower(
  wallet: string,
  grant: string,
  paused: RangeFollowRule,
) {
  // An Auto Grid ("↩ Desfazer" in the bot) settles and re-reads first.
  if (paused.grid) return resumeAutoGrid(wallet, grant, paused.position);
  assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  await assertRuleWorld(paused);
  if (
    paused.wallet !== wallet ||
    paused.state !== "paused" ||
    paused.pendingOperation ||
    paused.endedAt
  )
    throw new Error("Este acompanhamento não pode ser religado assim.");
  // The time trigger's clock does not run through a pause: it starts again
  // at the first observation that sees the price out.
  // Turned on again by the owner: a run of refused sends starts over.
  const {
    refusedSends: _refusedSends,
    refusedAt: _refusedAt,
    unlandedRun: _unlandedRun,
    pausedBy: _pausedBy,
    outMs: _outMs,
    outSeenAt: _outSeenAt,
    outBackSince: _outBackSince,
    ...unmarked
  } = paused;
  const restored: RangeFollowRule = {
    ...unmarked,
    state: "watching",
    message: paused.inRangeSince ? FARMING_MESSAGE : watchingMessage(unmarked),
    updatedAt: stamp(),
  };
  assertVaultUnlocked(grant, wallet);
  if (!(await replace("range-follow", paused.id, wallet, paused, restored)))
    throw new Error("O acompanhamento mudou. Atualize e tente novamente.");
  attach(restored, grant);
  return restored;
}
/** Change when an ACTIVE rule moves and the distance it keeps, without
 * pausing it: the baseline, the limits, the budget and the count of moves
 * stay. Only while it watches (a move in flight was built with the old
 * values; a paused rule takes new ones when it is turned on again). The
 * time trigger's clock starts over, so nothing fires only because a value
 * was edited: the next observation decides with the new rule. */
export async function updateRangeFollowerTrigger(
  wallet: string,
  position: string,
  trigger: FollowTrigger,
) {
  trigger = followTriggerSchema.parse(trigger);
  await assertAutomationAllowed(wallet);
  const id = idFor(wallet, position);
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  if (!rule || rule.endedAt || !active(rule))
    throw new Error("O acompanhamento desta posição não está ligado.");
  await assertRuleWorld(rule);
  // An Auto Grid's rebuild rule is its own (updateAutoGridSettings): the
  // follower's percent, minutes and distance never change it.
  if (rule.grid)
    throw new Error(
      `Posição em ${gridName(rule.grid)}: ajuste o gatilho e o refazer da faixa pelo controle do ${gridName(rule.grid)} no painel.`,
    );
  if (rule.state !== "watching" || rule.pendingOperation)
    throw new RefusalError(
      "pending",
      "Há um movimento ou depósito em andamento nesta posição. Tente de novo quando ele terminar.",
    );
  const next = {
    thresholdPercent: trigger.thresholdPercent ?? followThresholdPercent(rule),
    outMinutes: trigger.outMinutes ?? followOutMinutes(rule),
    gap: trigger.gap ?? rule.gap,
  };
  const changed = {
    ...rule,
    ...next,
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
  };
  const updated = await update(rule, {
    thresholdPercent: next.thresholdPercent,
    outMinutes: next.outMinutes || undefined,
    gap: next.gap,
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
    // A due move waiting on the old values is judged again.
    triggerSince: undefined,
    ...(isFollowWaitingText(rule.message) ||
    rule.message === HOLE_WATCHING_MESSAGE
      ? { message: watchingMessage(changed) }
      : {}),
  });
  if (!updated)
    throw new Error("O acompanhamento mudou. Atualize e tente novamente.");
  const job = jobs.get(id);
  if (job) {
    job.clock = undefined;
    job.woken = true;
    job.scheduler?.wake();
  }
  return updated;
}
/** Change an Auto Grid's trigger and rebuild rule with the position open
 * (3.8), without pausing it (a new trigger is always the price trigger): the book, the cycles and the reference of the
 * trigger stay. Only while it watches (an operation in flight was built
 * with the old values). The width needs another operation (it redistributes
 * the position over another range): not here. */
export async function updateAutoGridSettings(
  wallet: string,
  position: string,
  patch: Partial<
    Pick<
      AutoGridSettings,
      | "triggerPercent"
      | "triggerMode"
      | "rebuildAbovePercent"
      | "rebuildAboveMinutes"
      | "hysteresisBins"
    > & {
      /** The shape from the next deposit on (absent: kept); "bidask" is
       * stored as absent. */
      shape: AutoGridShape;
    }
  >,
) {
  // A trigger the owner sets here is the price trigger, whatever mode the
  // rule had: a legacy rule leaves its old meaning only this way (the mode
  // alone, without a value, would give the old number a new meaning).
  if (patch.triggerMode !== undefined && patch.triggerPercent === undefined)
    throw new Error("Informe o gatilho em preço junto com o modo.");
  // A page that was open before this rule (it offered 10..90 of the distance
  // to the edge) sends a trigger without the mode: refused, never read as a
  // price trigger.
  if (patch.triggerPercent !== undefined && patch.triggerMode !== "price")
    throw new Error("Atualize a página: o gatilho agora é em preço.");
  await assertAutomationAllowed(wallet);
  const id = idFor(wallet, position);
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  if (!rule?.grid || rule.endedAt)
    throw new Error("Esta posição não tem Auto Grid.");
  await assertRuleWorld(rule);
  if (rule.state === "moving" || rule.pendingOperation || rule.grid.episode)
    throw new RefusalError(
      "pending",
      "Há um rebalanceamento em andamento nesta posição. Tente de novo quando ele terminar.",
    );
  const { shape, ...fields } = patch;
  const merged = { ...rule.grid.settings, ...fields };
  const parsed = autoGridSettingsSchema.parse(
    shape === undefined ? merged : withAutoGridShape(merged, shape),
  );
  // A small trigger (1-4%) has to be at least AUTO_GRID_TRIGGER_MIN_BINS bins
  // in this pool (autoGridTriggerFitsPool): the bin step is read from the
  // chain, and only when the owner changes the trigger to a small one (any
  // other adjustment, and a rule that keeps its trigger, never depend on it).
  if (
    patch.triggerPercent !== undefined &&
    patch.triggerPercent !== rule.grid.settings.triggerPercent &&
    patch.triggerPercent < AUTO_GRID_WIDTH_MIN
  ) {
    let binStep: number;
    try {
      binStep = (await readPosition(rule)).snapshot.binStep;
    } catch {
      throw new Error(
        "Não consegui ler o passo da pool agora para conferir o gatilho pequeno. Tente de novo em instantes; nada foi alterado.",
      );
    }
    const problem = autoGridTriggerPoolText(patch.triggerPercent, binStep);
    if (problem) throw new Error(problem);
  }
  // Histerese 0 is off: stored as absent, like a rule that never had it.
  const { hysteresisBins, ...rest } = parsed;
  const settings: AutoGridSettings = hysteresisBins
    ? { ...rest, hysteresisBins }
    : rest;
  // Turned off: the direction it kept is dropped, so turning it on again
  // never measures from a rebalance of long ago.
  const { lastDirection: _kept, ...withoutDirection } = rule.grid;
  void _kept;
  const updated = await update(rule, {
    grid: {
      ...(hysteresisBins || rule.grid.lastDirection === undefined
        ? rule.grid
        : withoutDirection),
      settings,
    },
    // The follower's copy of the shape (its moves read the settings:
    // followStrategy).
    strategy: autoGridStrategy(settings),
    thresholdPercent: settings.rebuildAbovePercent,
    outMinutes: settings.rebuildAboveMinutes || undefined,
    // The time trigger's clock starts over with the new rule.
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
    triggerSince: undefined,
    // The owner changed the configuration: the redistribution under the
    // floor is armed again (a mark never stays for good behind his change).
    belowFloorDone: undefined,
  });
  if (!updated)
    throw new Error(
      `O ${gridName(rule.grid)} mudou. Atualize e tente novamente.`,
    );
  const job = jobs.get(id);
  if (job) {
    job.clock = undefined;
    job.woken = true;
    job.scheduler?.wake();
  }
  return updated;
}
/** The engine command `auto-grid-rebuild-minutes` (engine-rebuild-minutes.ts):
 * changes ONLY `grid.settings.rebuildAboveMinutes` (and the follower's copy
 * `outMinutes` that derives from it) of one open rule, by compare-and-swap.
 * Unlike "Ajustar" (updateAutoGridSettings) it does NOT start anything over:
 * the time clock (`outMs`, `outSeenAt`, `outBackSince`), `triggerSince`,
 * `belowFloorDone`, the half-rebalance mark, the anchor, `lastBin`, the book,
 * the counters and the state stay exactly as they are, so a rule that has
 * already been above the top for longer than the new wait rebuilds on its
 * next look, and a rule under the floor that already redistributed is not
 * armed to do it again. A rule moving right now is refused (nothing written).
 * Wakes the follower afterwards. Returns the rule as written; a rule already
 * at the value is returned untouched (no write). */
export async function setAutoGridRebuildMinutes(
  wallet: string,
  position: string,
  minutes: number,
) {
  if (
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > AUTO_GRID_REBUILD_MINUTES_MAX
  )
    throw new Error(
      `Minutos de 0 a ${AUTO_GRID_REBUILD_MINUTES_MAX} (0 desliga).`,
    );
  const id = idFor(wallet, position);
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  if (!rule?.grid || rule.endedAt || rule.grid.endedAt)
    throw new Error("Esta posição não tem Auto Grid.");
  if (rule.state === "moving" || rule.pendingOperation)
    throw new RefusalError(
      "pending",
      "Há um rebalanceamento em andamento nesta posição. Tente de novo quando ele terminar.",
    );
  if (rule.grid.settings.rebuildAboveMinutes === minutes) return rule;
  const updated = await update(rule, {
    grid: {
      ...rule.grid,
      settings: { ...rule.grid.settings, rebuildAboveMinutes: minutes },
    },
    outMinutes: minutes || undefined,
  });
  if (!updated)
    throw new Error(
      `O ${gridName(rule.grid)} mudou. Atualize e tente novamente.`,
    );
  // Wake the follower so it looks at the rule with the new wait; its clock
  // memory (`job.clock`) is kept.
  const job = jobs.get(id);
  if (job) {
    job.woken = true;
    job.scheduler?.wake();
  }
  return updated;
}
/** What "Rebalancear agora" checks before the preview and before the request
 * (the refusals, in pt-BR): the rule active and idle, its job watching it,
 * no request already armed, the follower's interval after a landing (never
 * its failure backoffs: rebalanceNowHoldRefusal), and a fresh read with the
 * price not above the top (under the floor only a position of token alone
 * passes) and some liquidity. */
async function rebalanceNowChecks(wallet: string, position: string) {
  const id = idFor(wallet, position);
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  const refusal = rebalanceNowRuleRefusal(rule);
  if (refusal)
    throw rule?.state === "moving" || rule?.pendingOperation
      ? new RefusalError("pending", refusal)
      : new Error(refusal);
  const live = rule as RangeFollowRule;
  await assertRuleWorld(live);
  const name = gridName(live.grid);
  const job = jobs.get(id);
  if (!job)
    throw new Error(
      `O ${name} não está sendo vigiado agora (o motor acabou de iniciar ou o cofre está travado). Tente de novo em instantes.`,
    );
  const armed = job.rebalanceNow;
  if (armed && Date.now() <= armed.expiresAt)
    throw new RefusalError(
      "pending",
      "Já há um pedido de rebalancear agora em andamento nesta posição.",
    );
  const hold = rebalanceNowHoldRefusal(live, Date.now());
  if (hold) throw new Error(hold);
  let chain: FollowRead;
  try {
    chain = await readPosition(live);
  } catch {
    throw new Error(
      "Não foi possível ler a posição agora. Nada foi enviado; tente de novo.",
    );
  }
  const price = rebalanceNowPriceRefusal(live, chain.snapshot);
  if (price) throw new RefusalError("market", price);
  return { rule: live, job, chain };
}
/** The preview of "Rebalancear agora": the build and the simulation the
 * follower does for its own rebalance, at the price now, without storing or
 * signing anything. Refuses like the request itself would. */
export async function previewRebalanceNow(
  wallet: string,
  position: string,
): Promise<RebalancePreview> {
  await assertAutomationAllowed(wallet);
  const { rule, job } = await rebalanceNowChecks(wallet, position);
  assertVaultUnlocked(job.grant, wallet);
  if (wideGrid(rule)) return previewWideRebalance(rule);
  const op = await withRpcExecutionPriority(() =>
    createGridRebalance(
      {
        action: "reshape",
        pool: rule.pool,
        position: rule.position,
        followRuleId: rule.id,
        strategy: autoGridStrategy(rule.grid?.settings),
        reshapeMode: "full",
        // Real bins (a SOL-TOKEN grid's rule is mirrored: grid-mirror.ts).
        ...realRange(rule, { minBin: rule.minBin, maxBin: rule.maxBin }),
        slippageBps: 100,
        priorityFeeLamports: rule.priorityFeeLamports,
        rebalanceNow: true,
      },
      wallet,
      {},
      { persist: false },
    ),
  );
  const shown = op.reshapePreview;
  const binStep = Number(op.details.binStep);
  if (!shown?.bins.length || !Number.isFinite(binStep))
    throw new Error("A prévia do rebalanceamento não saiu. Tente de novo.");
  let reserved: string | undefined;
  try {
    reserved = followCostReservation(op).toString();
  } catch {
    reserved = undefined;
  }
  const preview = rebalancePreviewOf({
    // Carries the rule's world (quote, mints): the texts say US$ for a
    // dollar-world rule and are the ones they always were for SOL.
    rule: rule as RangeFollowRule & { grid: AutoGridState },
    // In the rule's view (mirrored for a SOL-TOKEN grid: grid-mirror.ts):
    // X the token, Y SOL, the bins and the active bin mirrored.
    bins: viewPreviewBins(rule, shown.bins),
    activeBin: viewBin(rule, shown.active),
    binStep,
    ...(() => {
      const [decimalsX, decimalsY] = viewPair(
        rule,
        Number(op.details.decimalsX),
        Number(op.details.decimalsY),
      );
      return { decimalsX, decimalsY };
    })(),
    symbolX: String(
      viewPair(rule, op.details.symbolX, op.details.symbolY)[0] ?? "token",
    ),
    // A range the compute limit refuses whole goes as its two sides: the
    // owner reads that before he confirms, with the fees of both.
    sides: op.input.reshapeMode === "sides",
    cost: {
      feesLamports: estimateFollowMoveCostLamports({
        priorityFeeLamports: op.input.priorityFeeLamports,
        tipLamports: op.delivery?.tipLamports ?? 0,
        transactions: op.steps.length,
      }).toString(),
      rentSol: Number(op.details.rentEstimateSol) || 0,
      ...(reserved ? { reservedLamports: reserved } : {}),
    },
  });
  rebalancePreviews.set(rule.id, preview);
  while (rebalancePreviews.size > 100)
    rebalancePreviews.delete(rebalancePreviews.keys().next().value!);
  return preview;
}
/** The preview of a wide grid's rebalance (auto-grid-blocks.ts): the plan the
 * follower would start with at the price of now, read and computed, nothing
 * built, stored or signed. Its bins after are the one Bid-Ask of the plan;
 * its cost is every block, and the budget it reserves every block and one
 * more round of them. */
async function previewWideRebalance(
  rule: RangeFollowRule,
): Promise<RebalancePreview> {
  const read = await withRpcExecutionPriority(() => readGridBins(rule));
  let plan: GridBlockPlan;
  try {
    plan = planGridBlocks({
      bins: read.bins,
      current: read.range,
      // Real bins (a SOL-TOKEN grid's rule is mirrored: grid-mirror.ts).
      target: realRange(rule, { minBin: rule.minBin, maxBin: rule.maxBin }),
      active: read.active,
      binStep: read.binStep,
      shape: autoGridStrategy(rule.grid?.settings),
      emptyEdge: headroomEdge(rule),
    });
  } catch (error) {
    if (error instanceof GridBlockPlanRefused)
      throw new RefusalError("market", error.message);
    throw error;
  }
  const after = new Map<number, { x: bigint; y: bigint }>();
  for (const step of plan.steps)
    if (step.add)
      for (const [bin, amount] of gridBlockAmounts(
        plan.target,
        step.add,
        read.active,
        read.binStep,
      ))
        after.set(bin, amount);
  const bins = [];
  for (let binId = read.range.minBin; binId <= read.range.maxBin; binId++) {
    const before = read.bins.get(binId) ?? { x: 0n, y: 0n };
    const planned = after.get(binId) ?? { x: 0n, y: 0n };
    bins.push({
      binId,
      beforeXRaw: before.x.toString(),
      beforeYRaw: before.y.toString(),
      afterXRaw: planned.x.toString(),
      afterYRaw: planned.y.toString(),
    });
  }
  const blocks = Math.max(1, plan.steps.filter((s) => !s.skip).length);
  const tip = estimatedTipLamports();
  let symbolX = "token";
  try {
    // The grid's token: Y in a SOL-TOKEN pool.
    const info = await poolInfo(rule.pool);
    symbolX = (mirrored(rule) ? info.y.symbol : info.x.symbol) || symbolX;
  } catch (error) {
    logSwallowed("range-follow:previewWideRebalance", error);
  }
  const [decimalsX, decimalsY] = viewPair(rule, read.decimalsX, read.decimalsY);
  const preview = rebalancePreviewOf({
    rule: rule as RangeFollowRule & { grid: AutoGridState },
    // In the rule's view (grid-mirror.ts).
    bins: viewPreviewBins(rule, bins),
    activeBin: viewBin(rule, read.active),
    binStep: read.binStep,
    decimalsX,
    decimalsY,
    symbolX,
    blocks,
    cost: {
      feesLamports: estimateFollowMoveCostLamports({
        priorityFeeLamports: rule.priorityFeeLamports,
        tipLamports: tip,
        transactions: blocks,
      }).toString(),
      rentSol: 0,
      reservedLamports: autoGridEpisodeReserveLamports(
        blocks,
        rule.priorityFeeLamports,
        tip,
      ).toString(),
    },
  });
  rebalancePreviews.set(rule.id, preview);
  while (rebalancePreviews.size > 100)
    rebalancePreviews.delete(rebalancePreviews.keys().next().value!);
  return preview;
}
/** "Rebalancear agora" confirmed: the follower's own grid rebalance, now,
 * whatever its trigger says. The request lives on the rule's job (memory
 * only); the next observation takes it through the same build, simulation,
 * budget, link to the rule, send and landing as a rebalance the trigger asks
 * for, and this resolves once the operation was sent. A refusal at any step
 * ends the request with its reason; nothing is retried behind the owner's
 * back, except the follower's own retry of a send the program refused
 * because the price moved. `previewActive`: the active bin of the preview he
 * confirmed (refused if the price moved too far since). */
export async function rebalanceNow(
  wallet: string,
  grant: string,
  position: string,
  options: { actor: RebalanceNowActor; previewActive: number },
) {
  assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  const { rule, job, chain } = await rebalanceNowChecks(wallet, position);
  assertVaultUnlocked(job.grant, wallet);
  // Only what the owner saw is confirmed: the preview must exist, be at the
  // active bin he confirmed and be recent.
  const shown = rebalancePreviews.get(rule.id);
  if (
    !Number.isSafeInteger(options.previewActive) ||
    !shown ||
    shown.activeBin !== options.previewActive ||
    Date.now() - Date.parse(shown.builtAt) > REBALANCE_NOW_PREVIEW_MAX_AGE_MS
  )
    throw new RefusalError(
      "market",
      "Não há uma prévia recente deste rebalanceamento. Abra a prévia de novo antes de confirmar.",
    );
  // The rule moved on since the preview (the follower rebalanced, even at
  // the same bin): what the owner read no longer describes the position.
  if (
    shown.referenceFrom !== rule.grid!.lastBin ||
    shown.rebalances !== rule.grid!.rebalances
  ) {
    rebalancePreviews.delete(rule.id);
    throw new RefusalError(
      "market",
      "A posição mudou desde a prévia (houve outro rebalanceamento). Nada foi enviado; abra a prévia de novo.",
    );
  }
  const drift = rebalanceNowDriftRefusal(
    options.previewActive,
    chain.snapshot.activeId,
    chain.snapshot.binStep,
  );
  if (drift) throw new RefusalError("market", drift);
  let resolve!: (operation: string) => void;
  let reject!: (message: string) => void;
  const done = new Promise<string>((ok, no) => {
    resolve = ok;
    reject = (message) => no(new Error(message));
  });
  const now = Date.now();
  const request: RebalanceNowRequest = {
    actor: options.actor,
    requestedAt: now,
    expiresAt: now + REBALANCE_NOW_TTL_MS,
    previewActive: options.previewActive,
    preview: shown,
    started: false,
    settled: false,
    resolve,
    reject,
  };
  // Checked and set without an await between: two requests never both arm,
  // and never on a job that was replaced while this one was prepared.
  if (jobs.get(rule.id) !== job)
    throw new Error(
      "O acompanhamento mudou enquanto o pedido era preparado. Nada foi enviado; tente de novo.",
    );
  if (job.rebalanceNow && Date.now() <= job.rebalanceNow.expiresAt)
    throw new RefusalError(
      "pending",
      "Já há um pedido de rebalancear agora em andamento nesta posição.",
    );
  // A preview confirms once: the same confirm sent again finds none.
  rebalancePreviews.delete(rule.id);
  job.rebalanceNow = request;
  job.woken = true;
  job.scheduler?.wake();
  const timer = setTimeout(() => {
    if (!request.started)
      endRebalanceNow(
        job,
        request,
        "O motor não pegou o pedido a tempo; nada foi enviado. Tente de novo.",
      );
  }, REBALANCE_NOW_WAIT_MS);
  timer.unref?.();
  try {
    const operation = await done;
    return {
      operation,
      rule: await get<RangeFollowRule>("range-follow", rule.id, wallet),
    };
  } finally {
    clearTimeout(timer);
  }
}
/** The follower paused around a manual plan (manual-automation-pause). */
export const MANUAL_PAUSE_MESSAGE =
  "Pausado para uma operação manual nesta posição.";
/** What that pause says once the owner was told that it stays: by the
 * settlement of the plan that could not give it back, or because it was
 * found with nothing left to give it back (manual-automation-pause). It
 * says only what is known of it. */
export const MANUAL_PAUSE_STUCK =
  "Pausado para uma operação nesta posição e não religado. Religue quando quiser.";
export const EXIT_FOLLOW_PAUSE =
  "Pausado pelo TP/SL: gatilho atingido nesta posição.";
/** What that pause says once the TP/SL found it could not give the
 * follower back (position-exit restoreFollow) and told the owner. */
export const EXIT_FOLLOW_PAUSE_KEPT =
  "Pausado pelo TP/SL: o gatilho não virou saída e o acompanhamento não pôde ser devolvido ao que era. Religue quando quiser.";
export async function pauseForManualOperation(
  wallet: string,
  position: string,
) {
  const rule = await get<RangeFollowRule>(
    "range-follow",
    idFor(wallet, position),
    wallet,
  );
  if (!rule) return;
  const paused = active(rule)
    ? await pauseRangeFollower(wallet, position, MANUAL_PAUSE_MESSAGE)
    : rule;
  if (paused) await settlePending(paused);
}
/** A follower that shows the pause a trigger of the TP/SL wrote (below). */
export const isExitFollowPause = (
  rule:
    | Pick<RangeFollowRule, "state" | "pausedBy" | "message" | "endedAt">
    | null
    | undefined,
) =>
  !!rule &&
  rule.state === "paused" &&
  !rule.endedAt &&
  // The text as well: a writer that copies the record into another pause
  // (several modules write followers) changes the message, not the mark. A
  // record from before the mark existed has the text alone.
  rule.message === EXIT_FOLLOW_PAUSE &&
  (rule.pausedBy === undefined || rule.pausedBy === "exit-trigger");
/** The TP/SL's pause of the follower when its trigger fires. It says whose
 * it is, in the record (`pausedBy`) and in the words the owner reads, also
 * when the follower is ALREADY paused for an operation (a plan under
 * review, the claim of "taxas ao sair por cima"). That pause is recorded
 * to be given back when its operation settles (manual-automation-pause),
 * which could be in the middle of the exit; rewritten here it is the
 * TP/SL's own, and only the TP/SL gives it back, when no exit comes of the
 * trigger (position-exit restoreFollow). */
export async function pauseForPositionExit(wallet: string, position: string) {
  const rule = await get<RangeFollowRule>(
    "range-follow",
    idFor(wallet, position),
    wallet,
  );
  if (!rule) return;
  const paused =
    active(rule) ||
    (rule.state === "paused" &&
      !rule.endedAt &&
      rule.message === MANUAL_PAUSE_MESSAGE)
      ? await pauseRangeFollower(
          wallet,
          position,
          EXIT_FOLLOW_PAUSE,
          "exit-trigger",
        )
      : rule;
  if (paused) await settlePending(paused);
}
export function attach(rule: RangeFollowRule, grant: string) {
  detach(rule.id);
  // Monitor reads outrank dashboard/background reads; the reposition build
  // and send below run at execution priority.
  const scheduler = new FollowMonitorScheduler(
    () =>
      // The follower's own ticks: never under the bot update or panel
      // request that attached it (operation history origin).
      withoutHistoryOrigin(() =>
        withLogContext({ rule: rule.id, position: rule.position }, () =>
          withRpcMonitorPriority(() => tick(rule.id, job)),
        ),
      ),
    {
      // On the wall-clock grid shared with TP/SL: monitors of the wallet
      // reading at the same instant share one getMultipleAccounts.
      nextFallback: () => followPollDelay(job.fallbackMs ?? 10000, Date.now()),
    },
  );
  const job: Job = {
    grant,
    busy: false,
    errors: 0,
    timer: scheduler.timer,
    scheduler,
  };
  job.timer.unref();
  jobs.set(rule.id, job);
}
export function observe(rule: RangeFollowRule, job: Job) {
  const connection = rpc();
  if (job.observerConnection === connection) return;
  job.unwatch?.();
  job.observerConnection = connection;
  job.unwatch = sharedAccountObserver().watch(
    connection,
    [rule.pool, rule.position],
    () => {
      if (jobs.get(rule.id) !== job) return;
      job.woken = true;
      job.scheduler?.wake();
    },
    // Busy pools notify on every swap. Wake only when the active bin changed
    // into a zone where this follower would enter, exit above (farming), move
    // or hit a price limit.
    // The band is in the rule's view (mirrored for a SOL-TOKEN Auto Grid:
    // grid-mirror.ts); the account's active bin is the pool's own.
    activeIdWakeFilter(rule.pool, (activeId) =>
      followWakeRelevant(job.wakeBand, viewBin(rule, activeId)),
    ),
  );
}

export function rangeFollowerJob(id: string) {
  const job = jobs.get(id);
  return {
    attached: !!job,
    busy: job?.busy ?? false,
    errors: job?.errors ?? 0,
    lastStartedAt: job?.lastStartedAt,
    lastFinishedAt: job?.lastFinishedAt,
  };
}

/** Engine stop: release every job without touching a rule, then wait
 * (bounded) for observations in flight, before the vault is locked. */
export async function detachAllRangeFollowers(timeoutMs = 10_000) {
  const running = [...jobs.values()].flatMap((job) =>
    job.busy && job.idle ? [job.idle] : [],
  );
  for (const id of [...jobs.keys()]) detach(id);
  return settleWithin(running, timeoutMs);
}

/** State to heal a rule an older release paused for a reason that no longer
 * holds (the vault locked under its job, or the worst-case budget count);
 * undefined keeps it paused (a move was cancelled with signatures, or its
 * outcome is unknown). */
async function lockPauseHeal(rule: RangeFollowRule) {
  if (rule.pendingOperation) {
    const op = await get<Operation>(
      "operation",
      rule.pendingOperation,
      rule.wallet,
    );
    if (!op) return undefined;
    // A landed move is verified by the next tick (same as a restart).
    if (op.status === "completed" && op.verified && !op.cancelledAt)
      return { state: "moving" as const };
    return op.cancelledAt && !operationEverSigned(op)
      ? { state: "watching" as const, pendingOperation: undefined }
      : undefined;
  }
  if (rule.openingOperation) {
    const op = await get<Operation>(
      "operation",
      rule.openingOperation,
      rule.wallet,
    );
    if (!op || op.cancelledAt) return undefined;
    // Never baselined (paused while arming): the arming tick reads the
    // landed deposit, as on a restart.
    if (
      op.status !== "completed" ||
      !op.verified ||
      (rule.amountY === "0" && !rule.moves)
    )
      return { state: "arming" as const };
  }
  return { state: "watching" as const };
}

/** Restore only previously enabled rules; never resets budgets or paused states. */
export async function restoreRangeFollowers(wallet: string, grant: string) {
  assertVaultUnlocked(grant, wallet);
  for (let saved of await list<RangeFollowRule>("range-follow", wallet)) {
    if (jobs.has(saved.id)) continue;
    const legacyLockPause =
      saved.state === "paused" &&
      saved.message === LEGACY_LOCK_PAUSE &&
      !saved.endedAt;
    // The send gate's budget pause, also of a grid in the middle of a
    // rebalance in blocks (its message then says what is in the wallet).
    const budgetPause =
      saved.state === "paused" &&
      pauseReasonOf(saved.message) === FOLLOW_BUDGET_EXHAUSTED &&
      !saved.endedAt;
    const failurePause = legacyFollowFailurePause(saved);
    if (!active(saved) && !legacyLockPause && !budgetPause && !failurePause)
      continue;
    let ruleNetwork = saved.network;
    if (!ruleNetwork) {
      const operationId = saved.pendingOperation || saved.openingOperation;
      if (operationId)
        ruleNetwork = (await get<Operation>("operation", operationId, wallet))
          ?.network;
    }
    // Legacy rules without a provable network require explicit resume.
    if (ruleNetwork !== network) continue;
    if (legacyLockPause || failurePause) {
      // One-time heal (CAS): the message never comes back once rewritten.
      const heal = await lockPauseHeal(saved);
      if (!heal) continue;
      const healed = await update(saved, {
        ...heal,
        message: stateMessage({ ...saved, ...heal }),
      });
      if (!healed) continue;
      saved = healed;
    }
    if (budgetPause) {
      // Older releases counted finished moves at their worst case: heal once
      // (CAS) only when their real cost frees budget. The move re-checks the
      // budget before it is built or sent, so a real exhaustion pauses again.
      const settled = await settleFollowBudget(saved, (operationId) =>
        get<Operation>("operation", operationId, wallet),
      );
      if (settled === saved.budgetReservations) continue;
      const heal = await lockPauseHeal(saved);
      if (!heal) continue;
      const healed = await update(saved, {
        ...heal,
        budgetReservations: settled,
        message: stateMessage({ ...saved, ...heal }),
      });
      if (!healed) continue;
      saved = healed;
    }
    const fresh = await get<RangeFollowRule>("range-follow", saved.id, wallet);
    assertVaultUnlocked(grant, wallet);
    // Once at restore too: an opening the stopped process never sent.
    if (fresh && (await abandonedOpeningRemoved(fresh))) continue;
    if (
      fresh &&
      active(fresh) &&
      !jobs.has(fresh.id) &&
      JSON.stringify(fresh) === JSON.stringify(saved)
    ) {
      // The vault wait is over: show what the rule is doing again.
      const current =
        fresh.message === VAULT_WAIT_MESSAGE
          ? ((await update(fresh, { message: stateMessage(fresh) })) ?? fresh)
          : fresh;
      if (jobs.has(current.id)) continue;
      attach(current, grant);
      const restored = jobs.get(current.id);
      if (restored) restored.restorePending = true;
    }
  }
}
