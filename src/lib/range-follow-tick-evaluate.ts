/** tick: read the position and decide (range-follow-tick.ts). */
import {
  followDecision,
  followClockMemoryAfter,
  followOutClock,
  followTraceFields,
} from "./range-follow-policy";
import { binPrice } from "./math";
import { followLimitReason } from "./range-follow-budget";
import { followReadingsAfter } from "./range-follow-policy";
import { rebalanceNowRuleRefusal } from "./rebalance-now";
import { followStopNotice, followStopText } from "./range-follow-access";
import type { RangeFollowRule } from "./types";
import { gridDust, gridObserved } from "./range-follow-book";
import { driveGridEpisode } from "./range-follow-grid-episode";
import {
  endRebalanceNow,
  liveRebalanceNow,
  pauseRangeFollower,
  readPosition,
  retryFailure,
  scheduleFromObservation,
} from "./range-follow";
import {
  endTooLargeRun,
  waitingMessage,
  watchingMessage,
} from "./range-follow-notices";
import { type FollowRead, type Job, jobs, update } from "./range-follow-state";
import { readsRecovered } from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";
import type { FollowDecision } from "./range-follow-policy";

/** The observation: the position read (or the landing's read), a wide
 * grid's episode driven, the decision taken, the time trigger's clock kept,
 * the limits checked. Undefined: the evaluation ends. */
export async function evaluateObservation(
  ctx: TickContext,
  chain: FollowRead | undefined,
): Promise<
  | {
      snapshot: FollowRead["snapshot"];
      decision: FollowDecision;
      raced: Job["priceRace"];
      priceSol: ReturnType<typeof binPrice>;
    }
  | undefined
> {
  const { id, job, woken, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    // A just-confirmed opening/reposition already supplied this observation.
    // The transaction builder still performs its own fresh read before sending.
    trace.step = "read";
    const readStartedAt = Date.now();
    const observed = chain || (await readPosition(rule, woken));
    readsRecovered(job);
    const { snapshot } = observed;
    // Kept for the speed of the market (no read of its own).
    job.readings = followReadingsAfter(job.readings, {
      at: Date.now(),
      active: snapshot.activeId,
    });
    if (!chain) {
      trace.readMs = Date.now() - readStartedAt;
      trace.observedAt = new Date().toISOString();
    }
    Object.assign(trace, followTraceFields(rule, snapshot));
    trace.slot = observed.slot;
    trace.step = "evaluate";
    if (jobs.get(id) !== job) return;
    // A wide grid's rebalance in blocks under way (auto-grid-blocks.ts): no
    // trigger, no other move, no book observation until it ends; its next
    // block goes out (or waits for its hold).
    if (rule.grid?.episode && rule.state === "watching") {
      const armedNow = liveRebalanceNow(job);
      if (armedNow) {
        ctx.manualRequest = armedNow;
        armedNow.started = true;
        endRebalanceNow(job, armedNow, rebalanceNowRuleRefusal(rule)!);
      }
      ctx.acting = true;
      ctx.building = true;
      ctx.moveKind = "grid-rebalance";
      job.wakeBand = undefined;
      job.fallbackMs = Math.min(job.fallbackMs ?? 10_000, 5_000);
      await driveGridEpisode(id, job, rule, trace, undefined, observed, {
        linked: (linked) => {
          rule = linked;
          ctx.building = false;
        },
      });
      ctx.building = false;
      return;
    }
    let decision = followDecision(rule, snapshot);
    trace.decision = decision;
    trace.outcome = decision;
    if (decision === "exited") {
      // Rounding of the round trip may change the SOL amount (bounded by
      // followDecision): it is the new baseline of the normal trigger.
      // The price was in the range since the last baseline: a clock of the
      // time trigger from before it proves nothing.
      const exited = {
        outMs: undefined,
        outSeenAt: undefined,
        outBackSince: undefined,
      };
      job.clock = undefined;
      const resumed = await update(rule, {
        amountY: snapshot.amountY,
        inRangeSince: undefined,
        ...exited,
        message: watchingMessage({ ...rule, ...exited }, snapshot.binStep),
      });
      if (!resumed) return;
      rule = resumed;
      decision = followDecision(rule, snapshot);
      Object.assign(trace, followTraceFields(rule, snapshot));
      trace.decision = decision;
      trace.outcome = decision;
    }
    // Auto Grid: the trades of the pool in our bins since the last
    // observation (the average cost, 3.5). Never on an outside change.
    if (rule.grid && decision !== "changed") {
      const observedGrid = gridObserved(
        rule.grid,
        snapshot.amountX,
        snapshot.amountY,
        gridDust(rule),
      );
      // A grid from before its token's decimals were kept learns them here.
      const grid =
        observedGrid.decimalsX === undefined
          ? { ...observedGrid, decimalsX: observed.tokenX.decimals }
          : observedGrid;
      if (grid !== rule.grid) {
        const written = await update(rule, { grid });
        if (!written) return;
        rule = written;
      }
    }
    if (
      (decision === "wait" || decision === "move") &&
      snapshot.amountY !== rule.amountY
    ) {
      const rebased = await update(rule, { amountY: snapshot.amountY });
      if (!rebased) return;
      rule = rebased;
    }
    // Time trigger (opt-in): its clock adds up the time this job watched
    // with the price where it counts (followOutClock). Due, it makes this
    // observation a "move" that goes through every check below exactly
    // like one by the percent.
    const observedAt = Date.now();
    const clock = followOutClock(
      rule,
      decision,
      snapshot,
      observedAt,
      job.clock,
    );
    // Before anything is written: a read that did not see the price out
    // ends the run this job was counting, even if its write is lost.
    job.clock = followClockMemoryAfter(clock, false, job.clock);
    if (clock.patch || (decision === "wait" && waitingMessage(rule))) {
      const timed = { ...rule, ...clock.patch };
      const message =
        decision === "wait" && waitingMessage(rule)
          ? watchingMessage(timed, snapshot.binStep)
          : rule.message;
      if (clock.patch || message !== rule.message) {
        const written = await update(rule, {
          ...clock.patch,
          ...(message !== rule.message ? { message } : {}),
        });
        if (!written) return;
        rule = written;
      }
    }
    // Only once stored: what could not be written is not remembered as
    // counted either.
    job.clock = followClockMemoryAfter(clock, true, job.clock);
    if (clock.watchedMs !== undefined) trace.outWatchedMs = clock.watchedMs;
    if (decision === "wait" && clock.due) {
      decision = "move";
      trace.decision = decision;
      trace.outcome = decision;
      trace.trigger = "time";
    } else if (decision === "move") trace.trigger = "percent";
    scheduleFromObservation(rule, job, observed, decision, clock);
    // Nothing to move any more: the episode of builds the price outran ends.
    // Inside the range an Auto Grid decides that itself (below).
    const raced = job.priceRace;
    if (decision !== "move" && !(rule.grid && decision === "farming")) {
      job.errors = 0;
      job.priceRace = undefined;
      job.refusal = undefined;
      endTooLargeRun(job, rule);
      // End a price-race episode, but keep other failure deadlines.
      if (raced && rule.retryAfter) {
        const cleared = await update(rule, { retryAfter: undefined });
        if (!cleared) return;
        rule = cleared;
      }
    }
    if (decision === "changed") {
      await retryFailure(
        job,
        rule,
        "A faixa ou liquidez mudou fora do acompanhamento. Monitorando a posição sem sobrescrever essa alteração.",
      );
      return;
    }
    const priceSol = binPrice(
      snapshot.activeId,
      snapshot.binStep,
      observed.tokenX.decimals,
      observed.tokenY.decimals,
    );
    const limitReason = followLimitReason(rule, priceSol);
    if (limitReason) {
      trace.outcome = "limit";
      trace.reason = limitReason;
      await pauseRangeFollower(rule.wallet, rule.position, limitReason);
      followStopNotice(rule, followStopText(rule, limitReason, priceSol));
      return;
    }
    return { snapshot, decision, raced, priceSol };
  } finally {
    ctx.rule = rule;
  }
}
