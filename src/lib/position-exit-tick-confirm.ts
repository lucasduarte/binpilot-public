import { auditText } from "./audit-model";
import {
  evaluatePositionExit,
  PROTECTIVE_RETRY_MS,
  isProtectiveExit,
  nextLevelState,
  nextOutOfRangeState,
  positionLevelCrossed,
  positionRangeSide,
} from "./position-exit-policy";
import { formatPercent } from "./notify";
import {
  REALIZABLE_UNCONFIRMED_RESET_MS,
  realizableRetryDelayMs,
} from "./realizable-pnl";
import type {
  PositionExitRule,
  PositionExitTriggerKind,
  Position,
} from "./types";
import type { TickRun } from "./position-exit-types";
import { FEE_DECAY_NOT_CONFIRMED, exitKindLabels } from "./position-exit-texts";
import { poolDropPatch, observedFields } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";
import { basisPatch, watchingMessage } from "./position-exit-reading";
import type {
  TickReading,
  TriggerDecision,
} from "./position-exit-tick-reading";

/** The exit built for a trigger and confirmed by a fresh chain read
 * (position-exit-tick.ts, tick): a trigger the confirmation does not see,
 * or sees as another class of exit, is written back and the plan dropped.
 * The plan and its confirmation; undefined when the evaluation ends here. */
export async function confirmTickTrigger(
  service: ExitService,
  run: TickRun,
  reading: TickReading,
) {
  const { d, jobs, stamp, record, update, holdEndsIn, readPosition } = service;
  const { id, job, trace, followPause } = run;
  const rule = run.rule!;
  const triggered = run.triggered!;
  const {
    first,
    fee,
    tracked,
    monitorPatch,
    firstRealizable,
    persisted,
    byRealizableAlone,
  } = reading;
  // holdTickDecision ended every evaluation whose decision is no trigger.
  const decision = reading.decision as TriggerDecision;
  trace.step = "build";
  const buildStartedAt = d.now();
  const op = await d.build(rule, decision.kind);
  trace.buildMs = d.now() - buildStartedAt;
  trace.operation = op.id;
  if (jobs.get(id) !== job) return;
  trace.step = "confirm-read";
  // Pre-execution check: always a new chain read, never a shared snapshot.
  // The fees cooling down are confirmed by a pool read of their own,
  // beside it: the count stands only if that read still meets the
  // condition (never throws). Only that exit reads it and only it
  // counts the fees: any other trigger is confirmed as with the option
  // off. It never waits for the index, and its confirming reading
  // cannot turn it into a fee-decay exit no fresh read confirmed (a
  // stop loss whose confirming reading has no verified PnL stays a
  // pending stop loss and is retried, never sold as an ordinary exit).
  const feeDecayExit = decision.kind === "fee-decay";
  const freshFeeRead = feeDecayExit
    ? service.feeDecayReading({ ...rule, ...fee.patch }, fee.streak, true)
    : undefined;
  const fresh = await readPosition(rule, true);
  const freshFee = freshFeeRead ? await freshFeeRead : undefined;
  if (jobs.get(id) !== job) return;
  if (!fresh.position)
    throw new Error("A posição mudou durante a preparação da saída.");
  // The fresh read must confirm the condition on its own: a side change
  // restarts the out-of-range timer, and the peak only ratchets on
  // verified readings.
  const freshRange = {
    ...nextOutOfRangeState(
      { ...tracked, ...monitorPatch },
      positionRangeSide(fresh.position),
      d.now(),
    ),
    ...nextLevelState(
      { ...tracked, ...monitorPatch },
      positionLevelCrossed(rule.config, fresh.position),
      d.now(),
    ),
  };
  const freshState = {
    peakPercent: monitorPatch.peakPercent ?? rule.peakPercent,
    realizablePeakPercent:
      monitorPatch.realizablePeakPercent ?? rule.realizablePeakPercent,
    realizablePeakCandidate:
      decision.realizablePeakCandidate ?? rule.realizablePeakCandidate,
    realizableMinCost: decision.realizableMinCost ?? rule.realizableMinCost,
    watchSince: rule.watchSince,
    takeProfitHeld: rule.takeProfitHeld,
    // The persistence of a pool-only drop, as the first reading left it.
    poolDropSince: decision.poolDropSince,
    poolDropSlot: decision.poolDropSlot,
    poolDropSeenAt: decision.poolDropSeenAt,
    realizableDropSince: decision.realizableDropSince,
    realizableDropSlot: decision.realizableDropSlot,
    realizableDropSeenAt: decision.realizableDropSeenAt,
    feeDecayStreak: freshFee?.streak,
    ...freshRange,
  };
  // With the option on, a trigger only the realizable value can confirm
  // needs a quote of its own: the one that fired it belongs to the first
  // reading, and a single bad quote must not close a position. A
  // protective trigger the reference PnL confirms asks for no quote.
  const checkedAt = d.now();
  const freshRealizable = await service.realizableFor(
    rule,
    job,
    { ...fresh, position: fresh.position },
    freshState,
    true,
    rule.config.realizablePnl ? (trace.confirmationQuote = {}) : {},
    checkedAt,
    // A take profit the quote log fired is confirmed by that log: no
    // quote was due for it, and none is asked.
    !!decision.takeProfitQuoteMissing,
  );
  if (jobs.get(id) !== job) return;
  const checked = service.takeProfitNow(
    job,
    evaluatePositionExit(
      rule.config,
      fresh.position,
      {
        observedAt: fresh.observedAt,
        now: service.judgeAt(checkedAt),
        currentSlot: fresh.currentSlot,
      },
      freshState,
      freshRealizable,
    ),
    freshRealizable,
    // The pair was complete before the exit was built: it stays the
    // protective exit it is.
    persisted,
  );
  service.noteImplausible(rule, job, checked, freshRealizable);
  trace.confirmation = observedFields(fresh, rule.config, checked, {
    state: freshState,
    now: d.now(),
  });
  trace.step = "commit";
  const freshPatch: Partial<PositionExitRule> = {
    ...freshRange,
    ...fee.patch,
    ...freshFee?.patch,
    ...basisPatch(rule, checked, freshRealizable),
    rangeObservedAt: stamp(),
    lastInRange: !positionRangeSide(fresh.position),
    ...(checked.peakPercent !== undefined
      ? { peakPercent: checked.peakPercent }
      : freshState.peakPercent !== undefined
        ? { peakPercent: freshState.peakPercent }
        : {}),
    ...(checked.realizablePeakPercent !== undefined
      ? { realizablePeakPercent: checked.realizablePeakPercent }
      : freshState.realizablePeakPercent !== undefined
        ? { realizablePeakPercent: freshState.realizablePeakPercent }
        : {}),
    ...(rule.config.realizablePnl
      ? {
          realizablePeakCandidate:
            checked.kind === "unavailable"
              ? freshState.realizablePeakCandidate
              : checked.realizablePeakCandidate,
          realizableMinCost:
            checked.kind === "unavailable"
              ? freshState.realizableMinCost
              : checked.realizableMinCost,
        }
      : {}),
    ...poolDropPatch(checked),
  };
  // With the option on the confirmation is never looser than with it
  // off: a protective trigger the confirming reading sees by the
  // realizable value alone counts only when two quoted readings 15 to
  // 30 s apart had crossed before the exit was built. A trigger first
  // seen by the reference and back inside the limit by the reference is
  // not confirmed by one quote; that quote becomes the first of a pair.
  const loose = byRealizableAlone(checked) && !persisted;
  if (loose && freshRealizable?.measure) {
    const memory = (job.exitCost ||= {});
    if (!memory.protective) {
      memory.protective = {
        kind: checked.kind as PositionExitTriggerKind,
        at: freshRealizable.measure.quotedAt,
      };
      service.holdPair(fresh.position, freshRealizable.measure.quotedAt);
    }
  }
  if (checked.kind === "wait" || checked.kind === "unavailable" || loose) {
    trace.outcome = "trigger-not-confirmed";
    // Inside the backoff of a take profit's build its count of refusals
    // stays (this reading used not to be taken at all).
    job.triggerFailures = 0;
    if (holdEndsIn(job) === undefined) job.takeProfitFailures = 0;
    job.feeClaimWaitSince = undefined;
    // Nothing left the pool: the follower paused for this exit goes
    // back to what it was (watching, or paused for its operation).
    if (followPause && (await service.restoreFollow(rule, job, followPause)))
      trace.followRestored = true;
    // The preview quotes of the exit just discarded count in the cap of
    // the realizable quotes.
    if (decision.basis === "realizable")
      try {
        d.chargeBuild?.(first.position);
      } catch {
        /* accounting only */
      }
    // Seen by a sale quote alone and not confirmed: the next exit for
    // such a trigger waits, longer each time it repeats.
    if (decision.basis === "realizable" && firstRealizable?.measure) {
      const memory = (job.exitCost ||= {});
      const previous = memory.unconfirmed;
      const count =
        previous && d.now() - previous.at <= REALIZABLE_UNCONFIRMED_RESET_MS
          ? previous.count + 1
          : 1;
      memory.unconfirmed = {
        count,
        at: d.now(),
        until: d.now() + realizableRetryDelayMs(count),
      };
    }
    if (checked.kind === "wait" || loose) job.pendingTrigger = undefined;
    // The fees cooling down, not confirmed by the pool read of their
    // own: the fees recovered (or the read had no data). Nothing about
    // the PnL, which never fired it.
    const feesRecovered =
      feeDecayExit && freshFee?.streak === undefined && !checked.poolDropHeld;
    if (d.now() - (job.unconfirmedAuditAt ?? -Infinity) >= 60_000) {
      job.unconfirmedAuditAt = d.now();
      await record({
        wallet: rule.wallet,
        category: "automation",
        level: "warning",
        position: rule.position,
        message: feesRecovered
          ? "TP/SL · Saída por taxas esfriando não confirmada: na leitura de confirmação as taxas da pool não estavam mais abaixo do limite"
          : `TP/SL · ${exitKindLabels[triggered.kind]} atingido, não confirmado na segunda leitura`,
        data: {
          record: id,
          trigger: triggered.kind,
          unit: rule.config.unit,
          percent: triggered.percent,
          snapshotSlot: triggered.slot,
          confirmation: checked.kind,
          confirmationPercent: checked.percent,
          confirmationReason: checked.reason,
          ...(rule.config.realizablePnl
            ? {
                basis: decision.basis,
                referencePercent: decision.referencePercent,
                confirmationBasis: checked.basis,
                confirmationReferencePercent: checked.referencePercent,
                confirmationFallback: checked.basisFallback,
              }
            : {}),
        },
      });
    }
    await update(rule, {
      ...freshPatch,
      message:
        (feesRecovered ? FEE_DECAY_NOT_CONFIRMED : null) ||
        checked.reason ||
        (loose
          ? `Gatilho não confirmado: na confirmação só o valor realizável cruzou o limite (${formatPercent(checked.percent)}), com uma única cotação. A saída só é preparada se outra cotação, 15 a 30 s depois, também cruzar; pelo preço de referência a proteção segue valendo.`
          : null) ||
        (decision.basis === "realizable" &&
        checked.realizablePercent === undefined
          ? `Gatilho não confirmado: a cotação de venda da confirmação não veio, e o PnL pelo preço de referência não dispara a saída. ${auditText(checked.basisFallback || "").slice(0, 200)}`.trim()
          : // Still at the target on the confirming reading: what
            // the take profit now waits for, not a PnL back inside.
            checked.kind === "wait" && checked.heldTakeProfit
            ? `Take profit não confirmado na segunda leitura. ${watchingMessage(rule, checked)}`
            : "O PnL retornou para dentro dos limites. Monitoramento mantido."),
      lastCheckedAt: stamp(),
      lastPnlPercent: checked.percent,
    });
    return;
  }
  // A plan that withdraws with unsold tokens exists only by the protective
  // exception. If the confirming reading names a take profit instead,
  // discard it; a clean plan serves either class.
  if (op.details.exitBlockedTokens && !isProtectiveExit(checked.kind)) {
    trace.outcome = "trigger-changed";
    job.pendingTrigger = undefined;
    const retryInMs = PROTECTIVE_RETRY_MS;
    job.retryAt = service.retryBy(job, retryInMs);
    await service.notStarted(
      rule,
      job,
      {
        kind: checked.kind,
        percent: checked.percent,
        slot: checked.snapshotSlot,
      },
      `${exitKindLabels[decision.kind]} na primeira leitura e ${exitKindLabels[checked.kind]} na confirmação: a saída preparada foi descartada.`,
      { step: "trigger-changed", retryInMs, positionStays: true },
    );
    await update(rule, {
      ...freshPatch,
      message: `${exitKindLabels[checked.kind]} atingido durante a preparação. Recalculando a saída.`,
      lastCheckedAt: stamp(),
      lastPnlPercent: checked.percent,
    });
    return;
  }
  return {
    op,
    fresh: fresh as typeof fresh & { position: Position },
    // A trigger: every other confirmation ended the evaluation above.
    checked: checked as typeof checked & { kind: PositionExitTriggerKind },
    freshPatch,
  };
}
/** What confirmTickTrigger hands to commitTickExit. */
export type TickConfirmed = NonNullable<
  Awaited<ReturnType<typeof confirmTickTrigger>>
>;
