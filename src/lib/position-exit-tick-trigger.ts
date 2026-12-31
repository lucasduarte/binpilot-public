import { isProtectiveExit } from "./position-exit-policy";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
} from "./automation-safety";
import type { PositionExitRule, RangeFollowRule } from "./types";
import type { TickRun } from "./position-exit-types";
import { FOLLOW_PAUSE_MAX_AGE_MS } from "./position-exit-texts";
import { sameRecord, poolDropPatch } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";
import type {
  TickReading,
  TriggerDecision,
} from "./position-exit-tick-reading";

/** A trigger seen (position-exit-tick.ts, tick): kept as pending, what the
 * reading observed written, the global pause checked and the follower
 * paused before anything is built. The rule to build on; undefined when the
 * evaluation ends here. */
export async function startTickTrigger(
  service: ExitService,
  run: TickRun,
  reading: TickReading,
) {
  const { d, jobs, stamp, update } = service;
  const { id, job, trace } = run;
  let rule = run.rule!;
  const { fee, monitorPatch } = reading;
  // holdTickDecision ended every evaluation whose decision is no trigger.
  const decision = reading.decision as TriggerDecision;
  trace.trigger = decision.kind;
  job.triggering = true;
  const triggered = (run.triggered = {
    kind: decision.kind,
    percent: decision.percent,
    slot: decision.snapshotSlot,
  });
  // An ordinary exit on a reading without a verified PnL (the fees
  // cooling down) does not say a protective trigger seen before is gone.
  job.pendingTrigger = isProtectiveExit(decision.kind)
    ? { ...triggered, at: d.now() }
    : decision.percent === undefined
      ? job.pendingTrigger
      : undefined;
  // A drop that persisted keeps being observed while the exit is
  // prepared: without this, builds failing for longer than the allowed
  // gap would start the count again on every round.
  // The trailing peak this reading saw is kept as well, whatever comes
  // of the exit (a take profit that cannot be built leaves the position
  // open, and its floor must be the one of the real peak).
  // So is the count of the time out of the range and of a price level: the
  // position was seen there by this reading, whatever comes of the exit.
  const timed = !!(rule.config.outOfRange || rule.config.levels);
  const seen: Partial<PositionExitRule> = {
    ...(timed || rule.lastInRange !== monitorPatch.lastInRange
      ? {
          outOfRangeSince: monitorPatch.outOfRangeSince,
          outOfRangeSide: monitorPatch.outOfRangeSide,
          levelSince: monitorPatch.levelSince,
          levelKind: monitorPatch.levelKind,
          rangeObservedAt: monitorPatch.rangeObservedAt,
          lastInRange: monitorPatch.lastInRange,
        }
      : {}),
    // The pool reading of the fee-decay exit, so that a build that
    // fails does not read and count it again before its time.
    ...fee.patch,
    ...(decision.poolDropSince || decision.realizableDropSince
      ? poolDropPatch(decision)
      : {}),
    ...(decision.peakPercent !== undefined &&
    decision.peakPercent !== rule.peakPercent
      ? { peakPercent: decision.peakPercent }
      : {}),
    ...(decision.realizablePeakPercent !== undefined &&
    decision.realizablePeakPercent !== rule.realizablePeakPercent
      ? { realizablePeakPercent: decision.realizablePeakPercent }
      : {}),
  };
  if (Object.keys(seen).length)
    rule = run.rule = (await update(rule, seen)) ?? rule;
  // Global pause: no automation-initiated build or signature.
  try {
    await d.allowed?.(rule.wallet);
  } catch (error) {
    if (!(error instanceof AutomationPausedError)) throw error;
    trace.outcome = "automations-paused";
    await service.notStarted(rule, job, triggered, KILL_SWITCH_RULE_MESSAGE, {
      step: "automation-pause",
      positionStays: true,
      notify: true,
    });
    await service.pause(rule.wallet, rule.position, KILL_SWITCH_RULE_MESSAGE);
    return;
  }
  trace.step = "pause-follower";
  trace.outcome = "trigger-building";
  // Stop any follower before quoting/building. Its signed attempts must
  // settle first; a crossing observed during reposition never closes twice.
  const followId = `${rule.wallet}:${rule.position}`;
  const followBefore = await d.get<RangeFollowRule>(
    "range-follow",
    followId,
    rule.wallet,
  );
  await d.pauseFollow(rule.wallet, rule.position);
  const followPaused = followBefore
    ? await d.get<RangeFollowRule>("range-follow", followId, rule.wallet)
    : null;
  // Still the pause of an earlier evaluation of this trigger: what is
  // given back is the follower as that one found it.
  const earlier = job.followPause;
  const followPause =
    (run.followPause =
    job.followPause =
      earlier && sameRecord(earlier.paused, followBefore)
        ? { ...earlier, paused: followPaused }
        : {
            before: followBefore,
            paused: followPaused,
            owner: await service.followPauseOwner(followBefore, followPaused),
          });
  // Written on the rule too, when the trigger did pause something: the
  // job's memory does not outlive a restart.
  if (
    followPause.before &&
    followPause.paused?.state === "paused" &&
    !sameRecord(followPause.before, followPause.paused)
  ) {
    job.followKeptChecked = true;
    // Stamped with the evaluation that saw the trigger (again, every
    // few minutes, while the trigger holds and no exit starts).
    const { at: markedAt, ...marked } = rule.followPause ?? { at: "" };
    if (
      !sameRecord(marked, followPause) ||
      !(d.now() - Date.parse(markedAt) < FOLLOW_PAUSE_MAX_AGE_MS / 6)
    )
      rule = run.rule =
        (await update(rule, {
          followPause: {
            ...(structuredClone(followPause) as Omit<
              NonNullable<PositionExitRule["followPause"]>,
              "at"
            >),
            at: stamp(),
          },
        })) ?? rule;
  }
  if (jobs.get(id) !== job) return;
  return rule;
}
