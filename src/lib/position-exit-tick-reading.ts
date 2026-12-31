import {
  evaluatePositionExit,
  isProtectiveExit,
  nextLevelState,
  nextOutOfRangeState,
  positionLevelCrossed,
  positionRangeSide,
  type PositionExitDecision,
} from "./position-exit-policy";
import { formatPercent, rememberPair } from "./notify";
import { rangeNoticeDetails } from "./range-alerts";
import { logSwallowed } from "./diagnostic-log";
import {
  REALIZABLE_PERSIST_MAX_MS,
  REALIZABLE_PERSIST_MIN_MS,
} from "./realizable-pnl";
import type {
  PositionExitRule,
  PositionExitTriggerKind,
  Position,
} from "./types";
import type { TickRun } from "./position-exit-types";
import {
  poolDropPatch,
  heldTakeProfitPatch,
  takeProfitHeldNotice,
  pnlUnavailablePatch,
  pnlUnavailableNotice,
  observedFields,
} from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** The reading of a watching rule (position-exit-tick.ts, tick): the grace,
 * the follower pause taken up, the conflict check, the chain read beside
 * the fee-decay pool read, the range notices, the realizable quote and the
 * decision, with what it observed and whether a protective trigger seen by
 * the realizable value alone persisted. Undefined when the evaluation ends
 * here. */
export async function readTickDecision(service: ExitService, run: TickRun) {
  const { d, jobs, stamp, emit, update, readPosition } = service;
  const { id, job, trace, wokenAt } = run;
  let rule: PositionExitRule | null = run.rule!;
  // Armed by itself moments ago (an opening ended as partial): nothing
  // is evaluated, so nothing can be sold, before the grace is over.
  const graceUntil = Date.parse(rule.armedGraceUntil || "");
  if (graceUntil > d.now()) {
    trace.outcome = "armed-grace";
    job.retryAt = graceUntil;
    job.fallbackMs = graceUntil - d.now();
    return;
  }
  // A follower pause of an earlier trigger that this job does not know
  // of (a restart in between): taken up, to be given back below.
  trace.step = "follow-pause";
  rule = run.rule = await service.syncFollowPause(rule, job);
  if (jobs.get(id) !== job) return;
  trace.step = "conflict-check";
  const blocked = await service.conflict(rule);
  if (blocked) {
    trace.outcome = "blocked";
    trace.reason = blocked;
    await service.hold(rule, blocked, {
      lastCheckedAt: stamp(),
      lastPnlPercent: undefined,
    });
    return;
  }
  if (rule.evaluationHeld) {
    rule = run.rule = await update(rule, { evaluationHeld: undefined });
    if (!rule) return;
  }
  trace.step = "read";
  const readStartedAt = d.now();
  // The pool reading of the fee-decay exit runs beside the chain read
  // (it never throws; nothing when the rule has no such exit). Whether
  // it is done by the time the chain read is, is noted: a protective
  // exit does not wait for it (below).
  const feeRead = service.feeDecayReading(rule, rule.feeDecayStreak);
  let feeSettled: Awaited<typeof feeRead> | undefined;
  void feeRead
    .then((reading) => (feeSettled = reading))
    .catch((error) => logSwallowed("position-exit:tick.feeRead", error));
  // After that grace, never a snapshot taken during it.
  const first = await readPosition(
    rule,
    false,
    Number.isFinite(graceUntil)
      ? Math.max(wokenAt ?? -Infinity, graceUntil)
      : wokenAt,
  );
  trace.readMs = d.now() - readStartedAt;
  Object.assign(trace, observedFields(first, rule.config));
  trace.step = "evaluate";
  if (jobs.get(id) !== job) return;
  if (!first.position) {
    trace.outcome = "position-missing";
    await service.unseen(rule);
    return;
  }
  run.read = true;
  if (rule.positionUnseen) {
    rule = run.rule = await update(rule, { positionUnseen: undefined });
    if (!rule) return;
  }
  // Range status is chain data from the same snapshot: it drives the
  // out-of-range timer and the "saiu/voltou da faixa" notices even while
  // the PnL is still being verified.
  const side = positionRangeSide(first.position);
  const rangeState = {
    ...nextOutOfRangeState(rule, side, d.now()),
    // The levels of the token's price: the same snapshot, the same count.
    ...nextLevelState(
      rule,
      positionLevelCrossed(rule.config, first.position),
      d.now(),
    ),
  };
  const observed = {
    peakPercent: rule.peakPercent,
    realizablePeakPercent: rule.realizablePeakPercent,
    realizablePeakCandidate: rule.realizablePeakCandidate,
    realizableMinCost: rule.realizableMinCost,
    watchSince: rule.watchSince,
    takeProfitHeld: rule.takeProfitHeld,
    poolDropSince: rule.poolDropSince,
    poolDropSlot: rule.poolDropSlot,
    poolDropSeenAt: rule.poolDropSeenAt,
    realizableDropSince: rule.realizableDropSince,
    realizableDropSlot: rule.realizableDropSlot,
    realizableDropSeenAt: rule.realizableDropSeenAt,
    ...rangeState,
  };
  // No protective trigger depends on the fee-decay count (that exit is
  // ordinary and judged last). With the pool read still out (a slow
  // index, up to its timeout), a reading the reference PnL already
  // decides as protective is judged without it, at once: that read is
  // not taken into the count and is read again at the next tick (from
  // the index cache it filled meanwhile).
  const fee: Awaited<typeof feeRead> =
    feeSettled ??
    (rule.config.feeDecay &&
    isProtectiveExit(
      evaluatePositionExit(
        rule.config,
        first.position,
        {
          observedAt: first.observedAt,
          now: d.now(),
          currentSlot: first.currentSlot,
        },
        observed,
      ).kind,
    )
      ? { patch: {}, streak: rule.feeDecayStreak }
      : await feeRead);
  if (jobs.get(id) !== job) return;
  if (rule.config.feeDecay)
    trace.feeDecay = {
      count: fee.streak?.count ?? 0,
      ...(fee.patch.feeDecayReading ?? {}),
    };
  rememberPair(rule.pool, first.position.pool.name);
  try {
    d.observeTvl?.(
      rule.wallet,
      rule.pool,
      first.position.pool.tvl,
      first.position.pool.name,
    );
  } catch {
    /* best effort */
  }
  if (rule.lastInRange !== undefined && rule.lastInRange !== !side) {
    // Captured now: `rule` is reassigned before an async notice runs.
    const position = first.position;
    const { wallet, pool, position: address } = rule;
    const lastPnl = rule.lastPnlPercent;
    // With the option on the last PnL may be any of three measures.
    const lastMeasure = !rule.config.realizablePnl
      ? ""
      : rule.lastPnlBasis === "realizable"
        ? " (pelo valor realizável)"
        : rule.lastPnlBasis === "estimated"
          ? " (estimativa do valor realizável)"
          : " (pelo preço de referência)";
    const notice = (marketCap?: number) =>
      emit({
        type: side ? "range-exit" : "range-enter",
        wallet,
        pool,
        pair: position.pool.name,
        position: address,
        level: side ? "warning" : "info",
        title: side ? "Posição saiu da faixa" : "Posição voltou para a faixa",
        details: [
          rangeNoticeDetails(position, side, marketCap),
          lastPnl !== undefined
            ? `Último PnL${lastMeasure}: ${formatPercent(lastPnl)}`
            : "",
        ],
      });
    // The market cap lookup never delays the exit evaluation below.
    if (d.marketCap)
      void d
        .marketCap(position.pool.x.mint)
        .catch(
          (error) => (logSwallowed("position-exit:tick#3", error), undefined),
        )
        .then(notice);
    else notice();
  }
  const tracked = { ...observed, feeDecayStreak: fee.streak };
  // Taken before the quote: waiting for it must not age the reading.
  const judgedAt = d.now();
  const firstQuote: Record<string, unknown> = {};
  if (rule.config.realizablePnl) trace.realizableQuote = firstQuote;
  const firstRealizable = await service.realizableFor(
    rule,
    job,
    { ...first, position: first.position },
    tracked,
    false,
    firstQuote,
    judgedAt,
  );
  if (jobs.get(id) !== job) return;
  const decision = service.takeProfitNow(
    job,
    evaluatePositionExit(
      rule.config,
      first.position,
      {
        observedAt: first.observedAt,
        now: service.judgeAt(judgedAt),
        currentSlot: first.currentSlot,
      },
      tracked,
      firstRealizable,
    ),
    firstRealizable,
  );
  service.noteImplausible(rule, job, decision, firstRealizable);
  Object.assign(
    trace,
    observedFields(first, rule.config, decision, {
      state: { ...tracked, ...rangeState },
      now: d.now(),
    }),
  );
  const monitorPatch: Partial<PositionExitRule> = {
    ...rangeState,
    ...fee.patch,
    rangeObservedAt: stamp(),
    lastInRange: !side,
    ...(decision.peakPercent !== undefined
      ? { peakPercent: decision.peakPercent }
      : {}),
    ...(decision.realizablePeakPercent !== undefined
      ? { realizablePeakPercent: decision.realizablePeakPercent }
      : {}),
    ...(rule.config.realizablePnl && decision.kind !== "unavailable"
      ? {
          realizablePeakCandidate: decision.realizablePeakCandidate,
          realizableMinCost: decision.realizableMinCost,
        }
      : {}),
    // A reading that got no quote keeps the count of a pool-only drop
    // while its estimate still shows the drop: the policy says so.
    ...poolDropPatch(decision),
    ...heldTakeProfitPatch(rule, decision, d.now()),
    ...pnlUnavailablePatch(rule, decision, d.now()),
  };
  // Set by the patch only when a notice is due on this reading.
  if (monitorPatch.takeProfitHeldNotifiedAt !== undefined)
    emit(takeProfitHeldNotice(rule, first.position, decision, d.now()));
  if (monitorPatch.pnlUnavailableNotifiedAt !== undefined)
    emit(
      pnlUnavailableNotice(
        rule,
        first.position,
        decision,
        monitorPatch.pnlUnavailableSince!,
        d.now(),
      ),
    );
  // Protection by the realizable value alone (the reference has not
  // crossed) needs the limit crossed by two quoted readings 15 to 30 s
  // apart: one quote, or two from the same instant, close nothing. The
  // first crossing is remembered and the reading goes on as a wait; a
  // quoted reading that does not cross forgets it. A value with nothing
  // to sell is exact and needs no second reading. The reference PnL is
  // never held back by this.
  const byRealizableAlone = (verdict: PositionExitDecision) =>
    verdict.basis === "realizable" && isProtectiveExit(verdict.kind);
  const firstQuotedAt =
    decision.realizablePercent !== undefined
      ? firstRealizable?.measure?.quotedAt
      : undefined;
  let persisted = false;
  let persisting: { kind: PositionExitTriggerKind; inMs: number } | undefined;
  if (rule.config.realizablePnl && firstQuotedAt !== undefined) {
    const memory = (job.exitCost ||= {});
    if (!byRealizableAlone(decision)) memory.protective = undefined;
    else {
      const gap = memory.protective
        ? firstQuotedAt - memory.protective.at
        : undefined;
      if (
        gap !== undefined &&
        gap >= REALIZABLE_PERSIST_MIN_MS &&
        gap <= REALIZABLE_PERSIST_MAX_MS
      )
        persisted = true;
      else {
        if (gap === undefined || gap < 0 || gap > REALIZABLE_PERSIST_MAX_MS) {
          memory.protective = {
            kind: decision.kind as PositionExitTriggerKind,
            at: firstQuotedAt,
          };
          service.holdPair(first.position, firstQuotedAt);
        }
        persisting = {
          kind: decision.kind as PositionExitTriggerKind,
          inMs: Math.max(
            0,
            memory.protective!.at + REALIZABLE_PERSIST_MIN_MS - d.now(),
          ),
        };
      }
    }
  } else if (byRealizableAlone(decision)) persisted = true;
  return {
    first: first as typeof first & { position: Position },
    fee,
    tracked,
    monitorPatch,
    decision,
    firstRealizable,
    persisted,
    persisting,
    byRealizableAlone,
  };
}
/** What readTickDecision hands to the phases after it. */
export type TickReading = NonNullable<
  Awaited<ReturnType<typeof readTickDecision>>
>;
/** A decision past holdTickDecision, which ended every evaluation whose
 * decision is a wait or a reading without a PnL: a trigger. */
export type TriggerDecision = PositionExitDecision & {
  kind: PositionExitTriggerKind;
};
