import {
  appendAudit,
  get,
  list,
  create,
  operationsForPositions,
  replace,
  replaceAndCreateRecord,
  zapChildOperations,
} from "./store";
import type { AuditInput } from "./audit-model";
import { withoutHistoryOrigin } from "./history-capture";
import { network, readKnownPositions, rpc } from "./meteora";
import { poolIndexRecord } from "./pool-warnings";
import { assertVaultUnlocked } from "./server-wallet";
import { createOperation, reconcile } from "./execution";
import { protectivePriorityKind } from "./protective-priority";
import { executeStoredOperation, reviewHash } from "./server-execution";
import {
  cancelOperation,
  isRecoveryActive,
  stopRecovery,
} from "./operation-recovery";
import { attachExitProtection, previewPositionExit } from "./exit-preview";
import { stampKeepDecision } from "./owner-keep-list";
import { runtimeSettings } from "./runtime-config";
import {
  pauseForPositionExit,
  type pauseForManualOperation,
} from "./range-follow";
import {
  FollowMonitorScheduler,
  activeIdWakeFilter,
  alignedDelay,
  settleWithin,
  sharedAccountObserver,
} from "./range-follow-monitor";
import {
  EXIT_OBSERVATION_SHARE_MS,
  isProtectiveExit,
} from "./position-exit-policy";
import { exitHeldByOwner, exitPauseKindOf } from "./exit-hold";
import {
  assertExitAutomationAllowed,
  automationPaused,
  observePoolTvl,
  recordRealizedPnl,
  type RealizedEntry,
} from "./automation-safety";
import { notify, type NotificationEvent } from "./notify";
import {
  withRpcExecutionPriority,
  withRpcMonitorPriority,
} from "./rpc-scheduler";
import { positionExitId } from "./position-exit-access";
import { requestClosureCheck } from "./rule-closure-signal";
import {
  positionExitCompletionProof,
  verifiedPositionExitCompletion,
  type PositionExitCompletionProof,
} from "./position-exit-completion";
import {
  assertPositionExitAttemptsLapsed,
  assertPositionExitAttemptsResolved,
} from "./position-exit-resolution";
import { transientRpcFailure } from "./transient-failure";
import { quickMarketCap } from "./market-cap-lookup";
import { monitorTrail, logSwallowed } from "./diagnostic-log";
import { noteRefusal } from "./operation-log";
import { PROTECTIVE_MAX_SLIPPAGE_BPS } from "./protective-sale";
import {
  chargeUnconfirmedExit,
  holdExitCostPair,
  exitCostTipLamports,
  measureExitCost,
  type ExitCostOutcome,
  type ExitCostRequest,
} from "./exit-cost";
import { realizedExitPnl, type RealizedExitPnl } from "./realized-exit-pnl";
import type {
  Operation,
  Pool,
  Position,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import {
  type Monitor,
  type Job,
  ExitRefusedError,
} from "./position-exit-types";
import { active, previewSummary } from "./position-exit-helpers";
import type { ExitService, ExitServiceState } from "./position-exit-context";
import { createExitNotices } from "./position-exit-notices";
import { createExitSettle } from "./position-exit-settle";
import { createExitCommands } from "./position-exit-commands";
import { createExitReading } from "./position-exit-reading";
import { createExitWaits } from "./position-exit-waits";
import { createExitFollow } from "./position-exit-follow";
import { createExitRetry } from "./position-exit-retry";
import { createExitTick } from "./position-exit-tick";
export { ExitRefusedError } from "./position-exit-types";
export {
  ENDED_OPENING_GRACE_MS,
  FEE_DECAY_NOT_CONFIRMED,
  FEE_CLAIM_IN_FLIGHT,
  FEE_CLAIM_WAIT_ERROR_MS,
  EXIT_WAITS_CANCELLED,
  EXIT_WAITS_PENDING,
  EXIT_HELD_NOTICE_MS,
  POSITION_UNSEEN_NOTICE_MS,
  POSITION_UNSEEN_MESSAGE,
  EXIT_REALIZED_NOTICE_TIMEOUT_MS,
  PAIR_NOTICE_GROUP_MS,
  PAIR_NOTICE_LINES,
  EXIT_COSTS_UNPROVEN_AFTER_MS,
  FOLLOW_PAUSE_MAX_AGE_MS,
  EXIT_SALE_DOUBT,
  EXIT_SALE_UNREAD,
  EXIT_SALE_DOUBT_REMINDER_MS,
  EXIT_COMPLETED_UNPROVEN,
  EXIT_COMPLETED_ONLY_RENT,
  EXIT_UNPROVABLE_AFTER_MS,
  EXIT_UNPROVABLE,
  EXIT_IMPLAUSIBLE_AUDIT_MS,
  TAKE_PROFIT_HELD_NOTICE_AFTER_MS,
  TAKE_PROFIT_HELD_NOTICE_EVERY_MS,
  PNL_UNAVAILABLE_NOTICE_AFTER_MS,
  exitKindLabels,
} from "./position-exit-texts";
export {
  exitTriggersText,
  validFeeDecayBaseline,
  soldOnLadderLines,
  unsoldLines,
} from "./position-exit-helpers";

export type Observation = {
  positions: Position[];
  observedAt: number;
  currentSlot: number;
  /** Positions the read requested; a cached copy serves only these. */
  covers?: string[];
};
export type ObserveRequest = {
  /** Never reuse a settled or in-flight read (pre-execution check). */
  fresh?: boolean;
  positions?: string[];
  /** Only a snapshot whose read started at or after this time is acceptable. */
  notBefore?: number;
};
const runtime = globalThis as unknown as {
  binpilotPositionExitJobs?: Map<string, Job>;
  binpilotPositionExitObserve?: (
    wallet: string,
    request?: ObserveRequest,
  ) => Promise<Observation>;
};

/** Next TP/SL fallback read: on the wallet's shared wall-clock grid, but never
 * later than `fallbackMs` (the policy bound). A grid point closer than 2 s is
 * not skipped by a whole interval: the read runs 2 s later instead and, within
 * EXIT_OBSERVATION_SHARE_MS, still joins the snapshot taken at that point. */
/** A reading on the grid is not started this close to the end of the backoff
 * of a take profit's build: the reading at that end comes first. */
const TAKE_PROFIT_HOLD_CLEAR_MS = 2_000;
export function exitPollDelay(fallbackMs: number, now: number) {
  const aligned = alignedDelay(fallbackMs, now, 2000);
  return aligned <= fallbackMs ? aligned : 2000;
}

/** One position snapshot per wallet shared by all of its TP/SL rules for
 * `ttlMs`. Concurrent reads are joined. A fresh request (the check right before
 * execution) always starts a new read and never returns a cached snapshot;
 * it reads only the positions it asks for (`only`), and that narrower
 * snapshot never replaces a wider one.
 * The policy still judges age from the snapshot's original observedAt. */
export function createObservationCache(options: {
  read: (
    wallet: string,
    positions: string[],
    only: boolean,
  ) => Promise<Observation>;
  now?: () => number;
  ttlMs?: number;
}) {
  const now = options.now ?? Date.now;
  const ttl = Math.min(options.ttlMs ?? EXIT_OBSERVATION_SHARE_MS, 30_000);
  const settled = new Map<string, Observation>();
  const pending = new Map<
    string,
    { startedAt: number; reading: Promise<Observation> }
  >();
  const covers = (o: Observation, wanted: string[]) =>
    !o.covers || wanted.every((p) => o.covers!.includes(p));
  const remember = (wallet: string, o: Observation, only: boolean) => {
    const previous = settled.get(wallet);
    if (previous && previous.observedAt > o.observedAt) return;
    // A narrower snapshot never replaces a wider one: the wallet's other
    // rules would each read again.
    if (only && previous && !(previous.covers && covers(o, previous.covers)))
      return;
    settled.delete(wallet);
    settled.set(wallet, o);
    while (settled.size > 100) settled.delete(settled.keys().next().value!);
  };
  return async (
    wallet: string,
    request: ObserveRequest = {},
  ): Promise<Observation> => {
    const wanted = [...new Set(request.positions || [])];
    const notBefore = request.notBefore ?? -Infinity;
    if (!request.fresh) {
      const cached = settled.get(wallet);
      const age = cached ? now() - cached.observedAt : Infinity;
      if (
        cached &&
        age >= 0 &&
        age <= ttl &&
        cached.observedAt >= notBefore &&
        covers(cached, wanted)
      )
        return structuredClone(cached);
      const inflight = pending.get(wallet);
      if (inflight && inflight.startedAt >= notBefore) {
        const joined = await inflight.reading;
        if (covers(joined, wanted)) return structuredClone(joined);
      }
    }
    const startedAt = now();
    const only = !!request.fresh && wanted.length > 0;
    const reading = options.read(wallet, wanted, only);
    if (!request.fresh) pending.set(wallet, { startedAt, reading });
    try {
      const result = await reading;
      remember(wallet, result, only);
      return structuredClone(result);
    } finally {
      if (pending.get(wallet)?.reading === reading) pending.delete(wallet);
    }
  };
}

/** Targeted read of every active rule's position for this wallet: one
 * getMultipleAccounts (no getProgramAccounts/getBalance/getSlot), so all
 * rules of the wallet evaluate one snapshot. A fresh check (`only`: right
 * before an exit executes, or as an opening ends) reads just its own. */
export function exitObservationRead(
  io: { list: typeof list; read: typeof readKnownPositions } = {
    list,
    read: readKnownPositions,
  },
) {
  return async (
    wallet: string,
    positions: string[],
    only: boolean,
  ): Promise<Observation> => {
    const rules = only
      ? []
      : await io.list<PositionExitRule>("position-exit", wallet);
    const addresses = [
      ...new Set([
        ...positions,
        ...rules
          .filter((rule) => rule.network === network && active(rule))
          .map((rule) => rule.position),
      ]),
    ];
    const observedAt = Date.now();
    const result = await io.read(wallet, addresses, {
      includeHistory: true,
    });
    return {
      positions: result.positions,
      observedAt,
      currentSlot: result.contextSlot,
      covers: addresses,
    };
  };
}

export type PositionExitDependencies = {
  get: typeof get;
  list: typeof list;
  /** Operations of these positions only (absent: filtered from `list`). */
  positionOperations?: typeof operationsForPositions;
  /** Zap Out conversions of one operation (absent: filtered from `list`). */
  zapChildren?: typeof zapChildOperations;
  create: typeof create;
  replace: typeof replace;
  commit: typeof replaceAndCreateRecord;
  network: string;
  now: () => number;
  assert: typeof assertVaultUnlocked;
  ready?: () => void;
  observe: (wallet: string, request?: ObserveRequest) => Promise<Observation>;
  build: (
    rule: PositionExitRule,
    kind: PositionExitTriggerKind,
  ) => Promise<Operation>;
  execute: (op: Operation, grant: string) => Promise<Operation>;
  reconcile: (op: Operation) => Promise<Operation>;
  completed: (op: Operation) => Promise<boolean>;
  resolve: (op: Operation) => Promise<void>;
  /** No signed byte of `op` can land any more (every blockhash it may carry
   * expired at the finalized height): what `conflict` falls back on when
   * the full proof (`resolve`) cannot be had. Throws while one still can.
   * Absent: such an operation is waited for. */
  lapsed?: (op: Operation) => Promise<void>;
  recoveryActive: typeof isRecoveryActive;
  stop: typeof stopRecovery;
  cancel: typeof cancelOperation;
  pauseFollow: typeof pauseForManualOperation;
  schedule: (
    run: () => Promise<void>,
    nextFallback?: () => number,
    dueIn?: () => number | undefined,
  ) => Monitor;
  watch?: (rule: PositionExitRule, wake: () => void) => () => void;
  /** Identity of the connection `watch` subscribes on (the current RPC): a
   * change moves the subscriptions on the next evaluation. */
  connection?: () => unknown;
  /** The global pause as it holds the TP/SL: rejects (throws) under the
   * owner's pause. An automatic trip (loss, TVL drain) does not: protection
   * stays armed under it (automation-safety). */
  allowed?: (wallet: string) => Promise<void>;
  /** Any global pause, an automatic trip included: a follower a trigger
   * paused is not given back under it. Absent: only `allowed` says. */
  followHeld?: (wallet: string) => Promise<boolean>;
  /** A monitor read did not find the position: request a closure check
   * (which still needs on-chain proof before ending the rule). */
  positionMissing?: (wallet: string, position: string) => void;
  /** Fire-and-forget side channels; they never affect the exit lifecycle. */
  notify?: (event: NotificationEvent) => void;
  /** Token market cap (USD) for range notices; absent = notices in prices,
   * emitted synchronously. */
  marketCap?: (mint: string) => Promise<number | undefined>;
  recordRealized?: (wallet: string, entries: RealizedEntry[]) => void;
  observeTvl?: (
    wallet: string,
    pool: string,
    tvl: number,
    pair?: string,
  ) => void;
  /** The pool's Meteora index record (fees by window, TVL), for the
   * fee-decay exit: the cached data API read (20 s), bounded in time; null
   * or undefined when there is none. Absent: that exit never fires.
   * `fresh`: a read of its own, never the cached record (the
   * pre-execution confirmation). */
  poolRecord?: (
    pool: string,
    options?: { fresh?: boolean },
  ) => Promise<Pool | null | undefined>;
  /** One diagnostic line per evaluation (what was read, what was decided).
   * Best effort: it never affects the lifecycle. */
  trail?: (fields: Record<string, unknown>) => void;
  /** Durable record of a trigger that did not become an operation. */
  audit?: (input: AuditInput) => Promise<void>;
  /** Sale quote of one position reading, for rules that judge by the
   * realizable PnL. Never throws; absent = those rules use the reference
   * PnL. It owns the Jupiter budget of these quotes. */
  exitCost?: (request: ExitCostRequest) => Promise<ExitCostOutcome>;
  /** Tip assumed per withdrawal transaction in the estimated exit cost. */
  tip?: () => number;
  /** An exit was built for a trigger of the realizable value and not
   * confirmed: its preview quotes count in the budget of these quotes. */
  chargeBuild?: (position: Position) => void;
  /** A quote crossed a protective limit by the realizable value alone: room
   * for its second quote is kept in that budget until `until`. */
  holdPair?: (position: Position, until: number) => void;
  /** What the receipts of a finished exit prove when `completed` says no:
   * `costsUnproven` ends it as sold with its result not proven, after
   * EXIT_COSTS_UNPROVEN_AFTER_MS. Absent: such an exit keeps waiting. */
  completionProof?: (op: Operation) => Promise<PositionExitCompletionProof>;
  /** Realized result of a completed exit, from its verified receipts, for
   * the completion notice; absent or undefined = the notice says the number
   * is the trigger's estimate. */
  realized?: (op: Operation) => Promise<RealizedExitPnl | undefined>;
  /** How long the completion notice waits for `realized` (default
   * EXIT_REALIZED_NOTICE_TIMEOUT_MS). */
  realizedTimeoutMs?: number;
};

/** Unsigned close + Zap Out for a rule whose trigger was observed. The chain
 * and quote readers are parameters so the decision is testable offline. */
export async function buildExit(
  rule: PositionExitRule,
  kind: PositionExitTriggerKind,
  io: {
    preview: typeof previewPositionExit;
    create: typeof createOperation;
    protect: typeof attachExitProtection;
    wait: (ms: number) => Promise<void>;
    /** The owner's "🔒 Não vender" list now (absent: the stored one). */
    keep?: (wallet: string) => Promise<readonly string[]>;
  } = {
    preview: previewPositionExit,
    create: createOperation,
    protect: attachExitProtection,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
) {
  // The list is read here, at the trigger, and written on the exit: what
  // is marked now stays in the wallet when this exit withdraws, whatever
  // the owner marks or releases while it runs (kept-tokens.ts).
  const input = await stampKeepDecision(
    {
      action: "close" as const,
      pool: rule.pool,
      position: rule.position,
      exitRuleId: rule.id,
      zapOut: true,
      slippageBps: rule.config.slippageBps,
      priorityFeeLamports: rule.config.priorityFeeLamports,
      zapMaxPriceImpactBps: rule.config.maxPriceImpactBps,
    },
    rule.wallet,
    io.keep,
  );
  let preview = await io.preview(input, rule.wallet);
  // A quote that failed to arrive (rate limit, timeout) is not a token
  // outside the limits: ask once more before giving up its floor.
  if (
    isProtectiveExit(kind) &&
    preview.tokens.some(
      (token) => token.status === "blocked" && token.unavailable,
    )
  ) {
    await io.wait(400);
    preview = await io.preview(input, rule.wallet);
  }
  const blocked = preview.status !== "ready" || !!preview.blockedTokens;
  // Withdrawing has no price impact; only the sale is subject to limits. A
  // protective exit therefore leaves the pool even when a token cannot be
  // sold inside them now: the conversion quotes again after the withdrawal
  // and a token still outside the limits stays in the wallet, paused.
  if (blocked && !isProtectiveExit(kind)) {
    // The quoted values against the limits, for the timeline (never throws).
    noteRefusal("exit", "sale-outside-limits", {
      rule: rule.id,
      position: rule.position,
      pool: rule.pool,
      trigger: kind,
      expected: { status: "ready", blockedTokens: 0 },
      read: previewSummary(preview),
      tolerance: {
        slippageBps: rule.config.slippageBps,
        maxPriceImpactBps: rule.config.maxPriceImpactBps,
      },
    });
    throw new ExitRefusedError(
      "Há token sem rota de saída dentro dos limites. A posição permanece aberta; revise o Zap Out.",
      previewSummary(preview),
    );
  }
  const operation = await io.create(
    // The atomic exit, when it fits, withdraws and sells in one transaction
    // at this quote's own minimum. In two steps, a protective sale is never
    // bound by the price of this instant: the Zap Out gives each attempt its
    // own fresh quote, slippage and impact limit (protective-sale), whatever
    // minimum is recorded here. The take profit sells the same way: what
    // it gives back in a fall is accepted, a token left unsold is not.
    input,
    rule.wallet,
    preview,
    // Stop loss, trailing and out of range may bid their own priority
    // total (protective-priority.ts); nothing changes while it is not set.
    {
      persist: false,
      ...(protectivePriorityKind(kind) ? { protective: true } : {}),
    },
  );
  // The preview kept in the operation names each blocked token and why.
  operation.details.exitTrigger = kind;
  // The ceiling of the sale's ladder: a take profit sells on it too.
  operation.details.exitMaxSlippageBps =
    rule.config.protectiveMaxSlippageBps ?? PROTECTIVE_MAX_SLIPPAGE_BPS;
  if (blocked) operation.details.exitBlockedTokens = preview.blockedTokens;
  return io.protect(operation, operation.exitPreview || preview);
}

const defaults: PositionExitDependencies = {
  get,
  list,
  // Each tick checks this position's operations, never the whole history.
  positionOperations: operationsForPositions,
  zapChildren: zapChildOperations,
  create,
  replace,
  commit: replaceAndCreateRecord,
  network,
  now: Date.now,
  assert: assertVaultUnlocked,
  ready: () => {
    if (network !== "mainnet-beta" || !runtimeSettings().jupiterApiKey)
      throw new Error(
        "TP/SL automático exige mainnet e chave Jupiter configurada para converter a saída em SOL.",
      );
  },
  observe: (wallet, request) => {
    const observe = (runtime.binpilotPositionExitObserve ||=
      createObservationCache({ read: exitObservationRead() }));
    // The pre-execution check gates a close: it competes as execution work.
    return request?.fresh
      ? withRpcExecutionPriority(() => observe(wallet, request))
      : observe(wallet, request);
  },
  build: (rule, kind) => withRpcExecutionPriority(() => buildExit(rule, kind)),
  execute: (op, grant) =>
    withRpcExecutionPriority(() =>
      executeStoredOperation(op.id, op.wallet, grant, reviewHash(op)),
    ),
  reconcile: (op) => reconcile(op, false, { hydrate: false }),
  completed: verifiedPositionExitCompletion,
  completionProof: positionExitCompletionProof,
  resolve: async (op) =>
    assertPositionExitAttemptsResolved(await reconcile(op, false)),
  lapsed: (op) => assertPositionExitAttemptsLapsed(op),
  recoveryActive: isRecoveryActive,
  stop: stopRecovery,
  cancel: cancelOperation,
  pauseFollow: pauseForPositionExit,
  allowed: (wallet) => assertExitAutomationAllowed(wallet),
  followHeld: (wallet) => automationPaused(wallet),
  positionMissing: (wallet, position) =>
    requestClosureCheck(wallet, [position]),
  notify,
  marketCap: (mint) => quickMarketCap(mint),
  recordRealized: recordRealizedPnl,
  observeTvl: observePoolTvl,
  poolRecord: (pool, options) =>
    poolIndexRecord(pool, { fresh: options?.fresh === true }),
  trail: (fields) => monitorTrail().record("exit-monitor", fields),
  audit: appendAudit,
  exitCost: (request) => measureExitCost(request),
  tip: exitCostTipLamports,
  chargeBuild: (position) => chargeUnconfirmedExit(position),
  holdPair: (position, until) => holdExitCostPair(position, until),
  realized: async (op) => {
    if (!op.input.position) return undefined;
    const related = await operationsForPositions(op.wallet, [
      op.input.position,
    ]);
    const children = (
      await Promise.all(
        related.map((parent) => zapChildOperations(op.wallet, parent.id)),
      )
    ).flat();
    return realizedExitPnl(op, [...related, ...children]);
  },
  // Monitor reads outrank dashboard/background reads, never execution/sends.
  schedule: (run, nextFallback, dueIn) =>
    // The monitor's own readings: never under the bot update or panel
    // request that armed it (operation history origin).
    new FollowMonitorScheduler(
      () => withoutHistoryOrigin(() => withRpcMonitorPriority(run)),
      {
        minimumMs: 5000,
        fallbackMs: 10000,
        nextFallback,
        dueIn,
      },
    ),
  // Shared with range-follow; pair notifications wake only on a new active bin
  // (busy pools change on every swap). Position changes always wake.
  watch: (rule, wake) =>
    sharedAccountObserver().watch(
      rpc(),
      [rule.pool, rule.position],
      wake,
      activeIdWakeFilter(rule.pool),
    ),
  connection: () => rpc(),
};

/** A pause of the provider's: written so (`pauseKind`), or, from before the
 * kind existed, a message that is a provider failure, written in the last
 * day (older ones the owner has had the time to see and leave as they are). */
const LEGACY_TECHNICAL_PAUSE_MS = 24 * 3_600_000;
export function technicalExitPause(
  rule: Pick<PositionExitRule, "pauseKind" | "message" | "updatedAt">,
  now: number,
) {
  if (rule.pauseKind) return rule.pauseKind === "technical";
  return (
    exitPauseKindOf(rule.message) !== "owner" &&
    transientRpcFailure(new Error(rule.message)) &&
    now - Date.parse(rule.updatedAt) < LEGACY_TECHNICAL_PAUSE_MS
  );
}
const EXIT_TECHNICAL_RESUMED =
  "Retomando a saída que tinha sido pausada por instabilidade do RPC.";

// Dependencies keep the lifecycle executable in tests without a vault, network
// writes or even an RPC connection. Only grants held in memory can authorize it.
export function createPositionExitService(
  d: PositionExitDependencies,
  jobs = new Map<string, Job>(),
) {
  const stamp = () => new Date(d.now()).toISOString();
  /** Side channels must never break or delay the lifecycle. */
  const emit = (event: NotificationEvent) => {
    try {
      d.notify?.(event);
    } catch (error) {
      logSwallowed("position-exit:emit", error);
      /* best effort */
    }
  };
  const record = async (input: AuditInput) => {
    try {
      await d.audit?.(input);
    } catch (error) {
      logSwallowed("position-exit:record", error);
      /* best effort */
    }
  };
  const idFor = (wallet: string, position: string) =>
    positionExitId(d.network, wallet, position);
  const positionOperations = async (wallet: string, position: string) =>
    d.positionOperations
      ? d.positionOperations(wallet, [position])
      : (await d.list<Operation>("operation", wallet)).filter(
          (op) => op.input.position === position,
        );
  const zapChildren = async (wallet: string, parent: string) =>
    d.zapChildren
      ? d.zapChildren(wallet, parent)
      : (await d.list<Operation>("operation", wallet)).filter(
          (op) => op.details.zapParentId === parent,
        );
  async function update(
    before: PositionExitRule,
    patch: Partial<PositionExitRule>,
  ) {
    const after = { ...before, ...patch, updatedAt: stamp() };
    // The record of a follower pause to give back lives only while the rule
    // watches: a pause (the owner's, the global one, an interrupted exit), a
    // switch-off or an exit ends it, whoever writes that state.
    if (
      patch.state !== undefined &&
      patch.state !== "watching" &&
      !("followPause" in patch)
    )
      delete after.followPause;
    // Whose pause it is lives only while it is paused.
    if (
      patch.state !== undefined &&
      patch.state !== "paused" &&
      !("pauseKind" in patch)
    )
      delete after.pauseKind;
    // A run of readings held, or without the position, belongs to the state
    // it was seen in: a pause, a resume, an arming or an exit ends it.
    if (patch.state !== undefined && patch.state !== before.state) {
      if (!("evaluationHeld" in patch)) delete after.evaluationHeld;
      if (!("positionUnseen" in patch)) delete after.positionUnseen;
    }
    return (await d.replace(
      "position-exit",
      before.id,
      before.wallet,
      before,
      after,
    ))
      ? after
      : null;
  }
  /** Time left of the backoff of a take profit's build, as a delay for the
   * scheduler; undefined with none running. */
  const holdEndsIn = (job: Job) =>
    job.takeProfitHold !== undefined && d.now() < job.takeProfitHold
      ? Math.max(200, job.takeProfitHold - d.now())
      : undefined;
  function detach(id: string) {
    const job = jobs.get(id);
    job?.scheduler?.stop();
    job?.unwatch?.();
    jobs.delete(id);
    if (job) service.leavesBlind(job);
  }
  function attach(rule: PositionExitRule, grant: string) {
    // A rule set again while it cannot be read is still blind.
    const before = jobs.get(rule.id);
    const blind = before?.blind;
    if (before) before.blind = undefined;
    detach(rule.id);
    const job: Job = { grant, busy: false, errors: 0, blind };
    jobs.set(rule.id, job);
    // Rules of one wallet share the wall-clock grid, so their fallback reads
    // coincide and are served by one shared snapshot.
    job.scheduler = d.schedule(
      () => tick(rule.id, job),
      // A pending retry is due at its own time, not at the next grid point
      // (which would come before it and waste the read).
      () => {
        if (job.retryAt !== undefined)
          return Math.max(200, job.retryAt - d.now());
        const grid = exitPollDelay(job.fallbackMs ?? 10000, d.now());
        // While the build of a take profit backs off, the reading at the
        // end of the backoff (the one a retry that held every reading back
        // would take) is always taken, at its own time, whatever pace the
        // readings in between set. A grid point just before it gives way to
        // it: that reading must not be found still running.
        const hold = holdEndsIn(job);
        return hold === undefined || grid < hold - TAKE_PROFIT_HOLD_CLEAR_MS
          ? grid
          : hold;
      },
      // A notification that arrives meanwhile does not put that reading off.
      () => holdEndsIn(job),
    );
    watch(rule, job);
  }
  /** Account notifications on the current RPC. After an RPC change in the
   * panel the next evaluation subscribes on the new endpoint and releases
   * the old one (as range-follow does). */
  function watch(rule: PositionExitRule, job: Job) {
    if (!d.watch) return;
    const connection = d.connection?.();
    if (job.unwatch && job.connection === connection) return;
    job.unwatch?.();
    job.connection = connection;
    job.unwatch = d.watch(rule, () => {
      if (jobs.get(rule.id) !== job) return;
      job.wokenAt ??= d.now();
      job.scheduler?.wake();
    });
  }
  async function readRule(wallet: string, position: string) {
    return d.get<PositionExitRule>(
      "position-exit",
      idFor(wallet, position),
      wallet,
    );
  }
  async function readPosition(
    rule: Pick<PositionExitRule, "wallet" | "position" | "pool">,
    fresh = false,
    notBefore?: number,
  ) {
    const observation = await d.observe(rule.wallet, {
      fresh,
      positions: [rule.position],
      ...(notBefore !== undefined ? { notBefore } : {}),
    });
    const position = observation.positions.find(
      (p) => p.address === rule.position && p.pool.address === rule.pool,
    );
    return { ...observation, position };
  }
  async function listRules(wallet: string) {
    return (await d.list<PositionExitRule>("position-exit", wallet))
      .filter((rule) => rule.network === d.network && !rule.endedAt)
      .map((rule) =>
        active(rule) && !jobs.has(rule.id)
          ? {
              ...rule,
              runtimeWaiting: true,
              message:
                "TP/SL habilitado. Aguardando o cofre; a retomada é automática após desbloquear.",
            }
          : rule,
      );
  }
  /** Engine stop: release every job without touching a rule, then wait
   * (bounded) for evaluations in flight, before the vault is locked. */
  async function detachAll(timeoutMs = 10_000) {
    const running = [...jobs.values()].flatMap((job) =>
      job.busy && job.idle ? [job.idle] : [],
    );
    // Stopping is no news of what could not be read.
    for (const job of jobs.values()) job.blind = undefined;
    for (const id of [...jobs.keys()]) detach(id);
    try {
      flushPairNotices(true);
    } catch {
      /* the service is stopping */
    }
    return settleWithin(running, timeoutMs);
  }
  // ---- the modules ------------------------------------------------------------
  /** The helpers above and the ones of every module (position-exit-*.ts),
   * which reach each other through `service`. Every module is created
   * here, before any rule is evaluated. */
  const service = {
    d,
    jobs,
    stamp,
    emit,
    record,
    idFor,
    positionOperations,
    zapChildren,
    update,
    holdEndsIn,
    detach,
    attach,
    watch,
    readRule,
    readPosition,
  } satisfies ExitServiceState as ExitService;
  Object.assign(
    service,
    createExitNotices(service),
    createExitSettle(service),
    createExitCommands(service),
    createExitReading(service),
    createExitWaits(service),
    createExitFollow(service),
    createExitRetry(service),
    createExitTick(service),
  );
  const {
    completedNotice,
    configure,
    arm,
    rearmAfterEndedOpening,
    pause,
    disable,
    resume,
    pauseForManual,
    flushPairNotices,
    tick,
  } = service;
  return {
    restore: async (wallet: string, grant: string) => {
      d.assert(grant, wallet);
      for (let saved of await d.list<PositionExitRule>(
        "position-exit",
        wallet,
      )) {
        if (saved.network !== d.network) continue;
        // A completion whose notice was never handed over (the process
        // stopped while it waited for the realized result): sent now.
        if (saved.state === "completed" && saved.completionNoticePending) {
          const op = saved.pendingOperation
            ? await d
                .get<Operation>("operation", saved.pendingOperation, wallet)
                .catch(
                  (error) => (
                    logSwallowed(
                      "position-exit:createPositionExitService#1",
                      error,
                    ),
                    null
                  ),
                )
            : null;
          completedNotice(saved, op, true);
          continue;
        }
        // Only the exact legacy vault-lock pause is auto-migrated. User pauses,
        // manual-operation pauses and execution failures must remain untouched.
        if (
          saved.state === "paused" &&
          saved.message === "Cofre bloqueado. Desbloqueie e retome o TP/SL."
        ) {
          const migrated = await update(saved, {
            state: saved.pendingOperation
              ? "exiting"
              : saved.openingOperation
                ? "arming"
                : "watching",
            message: "Cofre desbloqueado. Retomando o TP/SL salvo.",
          });
          if (!migrated) continue;
          saved = migrated;
        }
        // A committed exit paused because the provider failed (an older
        // release did so after ten minutes): its linked exit goes on, as it
        // would in this release. The owner's pauses and the ones to review
        // stay paused.
        if (
          saved.state === "paused" &&
          saved.pendingOperation &&
          technicalExitPause(saved, d.now())
        ) {
          const op = await d
            .get<Operation>("operation", saved.pendingOperation, wallet)
            .catch(
              (error) => (
                logSwallowed(
                  "position-exit:createPositionExitService#2",
                  error,
                ),
                null
              ),
            );
          if (op && !op.cancelledAt && !exitHeldByOwner(op)) {
            const resumed = await update(saved, {
              state: "exiting",
              message: EXIT_TECHNICAL_RESUMED,
            });
            if (!resumed) continue;
            saved = resumed;
          }
        }
        if (!active(saved)) continue;
        const existing = jobs.get(saved.id);
        if (existing) {
          try {
            d.assert(existing.grant, wallet);
            continue;
          } catch {
            detach(saved.id);
          }
        }
        const fresh = await d.get<PositionExitRule>(
          "position-exit",
          saved.id,
          wallet,
        );
        d.assert(grant, wallet);
        if (
          fresh &&
          active(fresh) &&
          !jobs.has(fresh.id) &&
          JSON.stringify(fresh) === JSON.stringify(saved)
        ) {
          attach(fresh, grant);
          const restored = jobs.get(fresh.id);
          if (restored) restored.restorePending = true;
        }
      }
    },
    jobStatus: (id: string) => {
      const job = jobs.get(id);
      return {
        attached: !!job,
        busy: job?.busy ?? false,
        errors: job?.errors ?? 0,
        lastStartedAt: job?.lastStartedAt,
        lastFinishedAt: job?.lastFinishedAt,
      };
    },
    configure,
    arm,
    rearmAfterEndedOpening,
    pause,
    resume,
    disable,
    list: listRules,
    pauseForManual,
    cycle: async (id: string) => {
      const job = jobs.get(id);
      if (job) await tick(id, job);
    },
    detach,
    detachAll,
    jobs,
  };
}

const service = createPositionExitService(
  defaults,
  (runtime.binpilotPositionExitJobs ||= new Map()),
);
export const listPositionExits = service.list;
export const restorePositionExits = service.restore;
export const positionExitJob = service.jobStatus;
export const configurePositionExit = service.configure;
export const armOpeningPositionExit = service.arm;
export const rearmPositionExitAfterEndedOpening =
  service.rearmAfterEndedOpening;
export const pausePositionExit = service.pause;
export const resumePositionExit = service.resume;
export const disablePositionExit = service.disable;
export const pausePositionExitForManualOperation = service.pauseForManual;
/** Stop scheduling and release the websocket observers of one rule. */
export const detachPositionExit = service.detach;
export const detachAllPositionExits = service.detachAll;
