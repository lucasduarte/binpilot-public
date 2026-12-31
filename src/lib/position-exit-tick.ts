import { logSwallowed } from "./diagnostic-log";
import type { PositionExitRule } from "./types";
import type { Job, TickRun } from "./position-exit-types";
import { active } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";
import { followPendingOperation } from "./position-exit-tick-operation";
import { readTickDecision } from "./position-exit-tick-reading";
import { holdTickDecision } from "./position-exit-tick-wait";
import { startTickTrigger } from "./position-exit-tick-trigger";
import { confirmTickTrigger } from "./position-exit-tick-confirm";
import { commitTickExit } from "./position-exit-tick-commit";
import { failTick } from "./position-exit-tick-failure";

/** One evaluation of a TP/SL rule (position-exit.ts, tick): the operation
 * it waits for, the reading, the decision, the confirmation and the exit
 * committed and executed. */

export function createExitTick(service: ExitService) {
  const { d, jobs, stamp, holdEndsIn, detach, watch } = service;
  async function tick(id: string, job: Job) {
    try {
      service.flushPairNotices();
    } catch (error) {
      logSwallowed("position-exit:tick#1", error);
      /* a notice never stops an evaluation */
    }
    if (jobs.get(id) !== job || job.busy) return;
    if (job.retryAt && d.now() < job.retryAt) return;
    job.retryAt = undefined;
    job.busy = true;
    let settled!: () => void;
    job.idle = new Promise<void>((resolve) => (settled = resolve));
    job.lastStartedAt = stamp();
    job.fallbackMs = undefined;
    const wokenAt = job.wokenAt;
    job.wokenAt = undefined;
    let failed = false;
    const startedAt = d.now();
    // Filled as the evaluation advances and written once, in `finally`.
    // `step` is what was running (it names where an error happened);
    // `outcome` is how the evaluation ended.
    const trace: Record<string, unknown> = {
      rule: id,
      wake: wokenAt !== undefined ? "websocket" : "periodic",
      step: "load-rule",
      outcome: "interrupted",
    };
    const run: TickRun = {
      id,
      job,
      wokenAt,
      trace,
      rule: null,
      // Set once this evaluation observes a trigger: a failure from then on is
      // an exit that should have happened, not a monitoring hiccup.
      triggered: undefined,
      // The follower as it was before and after this evaluation paused it.
      followPause: undefined,
    };
    try {
      const rule = (run.rule = await d.get<PositionExitRule>(
        "position-exit",
        id,
      ));
      if (jobs.get(id) !== job) return;
      if (!rule || rule.network !== d.network || !active(rule)) {
        trace.outcome = "detached";
        detach(id);
        return;
      }
      Object.assign(trace, {
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        state: rule.state,
      });
      d.assert(job.grant, rule.wallet);
      d.ready?.();
      watch(rule, job);
      if (rule.state === "arming" || rule.state === "exiting") {
        if (!(await followPendingOperation(service, run))) return;
      }
      const reading = await readTickDecision(service, run);
      if (!reading) return;
      if (await holdTickDecision(service, run, reading)) return;
      if (!(await startTickTrigger(service, run, reading))) return;
      const confirmed = await confirmTickTrigger(service, run, reading);
      if (!confirmed) return;
      await commitTickExit(service, run, confirmed);
    } catch (error) {
      failed = true;
      await failTick(service, run, error);
    } finally {
      if (!failed) {
        job.exitFailures = undefined;
        job.exitFailureNotices = undefined;
        if (run.read) service.readsBack(job);
        // It ended before a read (an operation in the way, a grace): only
        // failures in a row count as blind.
        else if (!job.blind?.told) job.blind = undefined;
      }
      job.triggering = false;
      job.busy = false;
      job.lastFinishedAt = stamp();
      try {
        d.trail?.({
          ...trace,
          durationMs: d.now() - startedAt,
          // Upper bound: the scheduler aligns the read to the wallet's grid
          // and a chain notification brings it forward.
          maxNextReadMs: Math.min(
            job.fallbackMs ?? 10000,
            holdEndsIn(job) ?? Infinity,
          ),
          ...(job.retryAt
            ? { retryInMs: Math.max(0, job.retryAt - d.now()) }
            : {}),
        });
      } catch {
        /* best effort */
      }
      settled();
    }
  }
  return {
    tick,
  };
}
