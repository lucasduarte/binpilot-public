import { monitorTrail } from "./diagnostic-log";
import { endRebalanceNow, rebalanceNowWaiting } from "./range-follow";
import { rebalanceNowEndText } from "./range-follow-notices";
import { type Job, jobs, stamp } from "./range-follow-state";
import type { TickContext } from "./range-follow-tick-context";
import { loadRule } from "./range-follow-tick-load";
import { pendingOperation } from "./range-follow-tick-pending";
import { evaluateObservation } from "./range-follow-tick-evaluate";
import { gridFarming, gridRebalance } from "./range-follow-tick-grid";
import {
  followerWatch,
  followerGates,
  followerMove,
} from "./range-follow-tick-move";
import { tickFailed } from "./range-follow-tick-failure";

export async function tick(id: string, job: Job) {
  if (jobs.get(id) !== job) {
    job.scheduler?.stop();
    job.unwatch?.();
    return;
  }
  if (job.busy) return;
  // Read backoff: wakes and fallbacks before retryAt do nothing, except for
  // the owner's "Rebalancear agora" waiting to be taken: it waits only for
  // the cooldown after a landing and for work in flight (the observation
  // tells him if the read fails again).
  if (job.retryAt && Date.now() < job.retryAt && !rebalanceNowWaiting(job)) {
    job.fallbackMs = job.retryAt - Date.now();
    return;
  }
  job.retryAt = undefined;
  const woken = !!job.woken;
  job.woken = false;
  job.busy = true;
  let settled!: () => void;
  job.idle = new Promise<void>((resolve) => (settled = resolve));
  job.lastStartedAt = stamp();
  // Until this tick proves otherwise, keep the base fallback and every wake.
  job.fallbackMs = undefined;
  job.wakeBand = undefined;
  const startedAt = Date.now();
  const trace: Record<string, unknown> = {
    rule: id,
    wake: woken ? "websocket" : "periodic",
    step: "load-rule",
    outcome: "interrupted",
  };
  const ctx: TickContext = {
    id,
    job,
    woken,
    trace,
    rule: null,
    acting: false,
    building: false,
    manualRequest: undefined,
    moveKind: undefined,
  };
  try {
    const loaded = await loadRule(ctx);
    if (!loaded) return;
    let { chain } = loaded;
    if (ctx.rule!.state === "arming" || ctx.rule!.state === "moving") {
      chain = await pendingOperation(ctx);
      if (!chain) return;
    }
    const evaluated = await evaluateObservation(ctx, chain);
    if (!evaluated) return;
    const { snapshot, decision, raced, priceSol } = evaluated;
    if (decision === "farming" && ctx.rule!.grid) {
      const rebalance = await gridFarming(ctx, snapshot);
      if (rebalance) await gridRebalance(ctx, rebalance, snapshot, priceSol);
      return;
    }
    const dwell = await followerWatch(ctx, decision, snapshot, raced);
    if (!dwell) return;
    if (!(await followerGates(ctx, snapshot, dwell))) return;
    await followerMove(ctx, snapshot, priceSol);
  } catch (error) {
    await tickFailed(ctx, error);
  } finally {
    const armed = ctx.manualRequest;
    if (armed && job.rebalanceNow === armed) {
      endRebalanceNow(job, armed, rebalanceNowEndText(trace, ctx.rule));
    } else if (
      job.rebalanceNow &&
      !job.rebalanceNow.started &&
      job.rebalanceNow.requestedAt <= startedAt
    ) {
      endRebalanceNow(
        job,
        job.rebalanceNow,
        rebalanceNowEndText(trace, ctx.rule),
      );
    }
    job.busy = false;
    job.lastFinishedAt = stamp();
    try {
      monitorTrail().record("follow-monitor", {
        ...trace,
        durationMs: Date.now() - startedAt,
        // Upper bound: a chain notification brings the next read forward.
        maxNextReadMs: job.fallbackMs ?? 10000,
      });
    } catch {
      /* diagnostics never break the follower */
    }
    settled();
    if (jobs.get(id) !== job) {
      job.scheduler?.stop();
      job.unwatch?.();
    }
  }
}
