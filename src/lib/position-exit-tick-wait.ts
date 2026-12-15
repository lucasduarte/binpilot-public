import {
  exitFallbackMs,
  isOrdinaryExit,
  EXIT_MIN_FALLBACK_MS,
} from "./position-exit-policy";
import { formatPercent } from "./notify";
import type { TickRun } from "./position-exit-types";
import { exitKindLabels } from "./position-exit-texts";
import type { ExitService } from "./position-exit-context";
import { basisPatch, watchingMessage } from "./position-exit-reading";
import type { TickReading } from "./position-exit-tick-reading";

/** A reading that starts no exit (position-exit-tick.ts, tick): an ordinary
 * exit inside the backoff of its build, a wait, a reading without a PnL, or
 * a protective trigger waiting for its second quote. Written on the rule
 * with the pace of the next read; true when the evaluation ends here. */
export async function holdTickDecision(
  service: ExitService,
  run: TickRun,
  reading: TickReading,
) {
  const { d, stamp, update } = service;
  const { job, trace } = run;
  const rule = run.rule!;
  const {
    first,
    tracked,
    monitorPatch,
    decision,
    firstRealizable,
    persisting,
  } = reading;
  const unconfirmed = job.exitCost?.unconfirmed;
  // A take profit (or another ordinary exit: the fees cooling down)
  // whose exit could not be prepared moments ago is not built again
  // before its retry. The reading was judged all the same (a stop loss
  // or a trailing floor on it goes straight to its exit, below), and
  // what it observed is kept: the trailing peak and the pool's fee
  // reading above all. What the take profit was waiting for
  // (`takeProfitHeld`, the rule's own deadline) stays as it was, as
  // when this reading was not taken.
  if (
    isOrdinaryExit(decision.kind) &&
    job.takeProfitHold !== undefined &&
    d.now() < job.takeProfitHold
  ) {
    trace.trigger = decision.kind;
    trace.outcome = `${decision.kind}-build-wait`;
    trace.retryBuildInMs = job.takeProfitHold - d.now();
    // A verified reading that shows a take profit: no protective
    // trigger holds on it (as when the take profit goes to its build).
    // The fees cooling down fire on a reading without a verified PnL
    // too: such a reading says nothing of the price, and a protective
    // trigger seen before stays pending.
    if (decision.percent !== undefined) job.pendingTrigger = undefined;
    job.fallbackMs = EXIT_MIN_FALLBACK_MS;
    await update(rule, {
      ...monitorPatch,
      ...basisPatch(rule, decision, firstRealizable),
      lastCheckedAt: stamp(),
      lastPnlPercent: decision.percent,
    });
    job.holdErrors = 0;
    return true;
  }
  // Still inside the backoff of a take profit's build, on a reading
  // that shows no take profit (a dip, a reading without a PnL, a
  // protective trigger that is not confirmed): the backoff runs its
  // time, and what it was counting stays as it was.
  const building =
    job.takeProfitHold !== undefined && d.now() < job.takeProfitHold;
  if (!building) job.takeProfitHold = undefined;
  if (
    decision.kind === "wait" ||
    decision.kind === "unavailable" ||
    persisting
  ) {
    const state = { ...tracked, ...monitorPatch };
    const pace = (percent: number | undefined, peakPercent?: number) =>
      exitFallbackMs(
        rule!.config,
        first.position,
        decision.kind === "unavailable" ? undefined : percent,
        { ...state, peakPercent },
        d.now(),
      );
    // Never slower than the reference PnL alone would read: with the
    // option on the nearest of the two measures sets the pace, each
    // against its own trailing floor.
    job.fallbackMs = Math.min(
      pace(decision.referencePercent ?? decision.percent, state.peakPercent),
      decision.basis === "realizable" || decision.basis === "estimated"
        ? pace(
            decision.realizablePercent ?? decision.estimatedPercent,
            state.realizablePeakPercent,
          )
        : Infinity,
    );
    if (persisting) {
      trace.trigger = persisting.kind;
      trace.outcome = "trigger-persisting";
      trace.secondQuoteInMs = persisting.inMs;
      job.triggerFailures = 0;
      if (!building) job.takeProfitFailures = 0;
      service.notePairWait(rule, job, decision, persisting);
      // The second quote is due 15 s after the first: read then.
      job.fallbackMs = Math.min(
        job.fallbackMs,
        Math.max(1_000, persisting.inMs + 250),
      );
      await update(rule, {
        ...monitorPatch,
        ...basisPatch(rule, decision, firstRealizable),
        ...(rule.takeProfitHeld ? { takeProfitHeld: undefined } : {}),
        lastCheckedAt: stamp(),
        lastPnlPercent: decision.percent,
        message: `${exitKindLabels[persisting.kind]} atingido pelo valor realizável (${formatPercent(decision.percent)}). A saída só é preparada se uma segunda cotação, 15 a 30 s depois, também cruzar o limite; pelo preço de referência a proteção segue valendo.`,
      });
      if (building) job.holdErrors = 0;
      else job.errors = 0;
      return true;
    }
    if (unconfirmed && d.now() < unconfirmed.until)
      trace.retryConfirmationInMs = unconfirmed.until - d.now();
    service.noteProtectionHeld(rule, job, first.position, decision);
    service.notePairWait(rule, job, decision, undefined);
    trace.outcome = decision.kind;
    job.triggerFailures = 0;
    if (!building) job.takeProfitFailures = 0;
    // Only a verified reading says the trigger no longer holds.
    if (decision.kind === "wait") job.pendingTrigger = undefined;
    // The trigger is gone before any exit was committed (it waited for
    // a fee claim, a pending operation, a build): what it held goes back.
    if (decision.kind === "wait") {
      job.feeClaimWaitSince = undefined;
      if (job.followPause && !rule.pendingOperation) {
        if (await service.restoreFollow(rule, job, job.followPause))
          trace.followRestored = true;
      } else if (!rule.pendingOperation)
        await service.tellKeptFollower(rule, job);
    }
    await update(rule, {
      ...monitorPatch,
      ...basisPatch(rule, decision, firstRealizable),
      // What the take profit was waiting for (the deadline of a rule
      // that has one, the notice of a long wait) is not started,
      // restarted or advanced by a reading taken inside the backoff of
      // its build: no quote is asked for it there.
      ...(building ? {} : service.takeProfitWait(rule, decision)),
      lastCheckedAt: stamp(),
      lastPnlPercent: decision.percent,
      // Nor does such a reading, with the take profit still reached,
      // replace what the rule says of the exit that did not start.
      ...(building && decision.kind === "wait" && decision.heldTakeProfit
        ? {}
        : {
            message:
              !decision.reason &&
              decision.kind === "wait" &&
              unconfirmed &&
              d.now() < unconfirmed.until
                ? `Gatilho pelo valor realizável não confirmado há pouco. Nova confirmação em cerca de ${Math.max(1, Math.ceil((unconfirmed.until - d.now()) / 1000))} s; pelo preço de referência a proteção segue valendo.`
                : watchingMessage(rule, decision),
          }),
    });
    if (building) job.holdErrors = 0;
    else job.errors = 0;
    return true;
  }
  return false;
}
