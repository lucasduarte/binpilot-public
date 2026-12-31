import { KeepListUnreadableError } from "./keep-list";
import { exitRetryDelayMs, isProtectiveExit } from "./position-exit-policy";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
} from "./automation-safety";
import { transientRpcFailure } from "./transient-failure";
import { logDiscardedError, logSwallowed } from "./diagnostic-log";
import {
  type Job,
  ExitRefusedError,
  type TickRun,
} from "./position-exit-types";
import { failuresOf } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** An evaluation that threw (position-exit-tick.ts, tick): counted, and
 * then the vault waited for, a committed exit retried, rebuilt or paused for
 * review, or the trigger's retry paced and recorded. */
export async function failTick(
  service: ExitService,
  run: TickRun,
  error: unknown,
) {
  const { d, jobs, stamp, emit, update, holdEndsIn, detach } = service;
  const { id, job, trace, rule, triggered, followPause } = run;
  /** The protective trigger an earlier evaluation saw, while it is recent
   * enough to act on without a reading of its own. */
  const liveTrigger = (job: Job) =>
    job.pendingTrigger && d.now() - job.pendingTrigger.at < 30 * 60_000
      ? job.pendingTrigger
      : undefined;
  // Inside the backoff of a take profit's build the failure is of a
  // reading that used not to be taken: counted apart (`holdErrors`).
  const errors =
    holdEndsIn(job) === undefined
      ? ++job.errors
      : (job.holdErrors = (job.holdErrors || 0) + 1);
  trace.outcome = "error";
  trace.error = error;
  trace.errors = errors;
  logDiscardedError("tp/sl", error, {
    rule: id,
    position: rule?.position,
    step: String(trace.step),
  });
  if (rule && jobs.get(id) === job) {
    let locked = false;
    try {
      d.assert(job.grant, rule.wallet);
    } catch {
      locked = true;
    }
    if (locked) {
      // Losing an in-memory signing grant is not a user pause. Preserve
      // the durable intent and operation linkage for the next unlock.
      detach(id);
      const pending = triggered ?? liveTrigger(job);
      if (pending && rule.state !== "exiting")
        await service.notStarted(
          rule,
          job,
          pending,
          "Cofre travado durante a preparação da saída.",
          { step: String(trace.step), positionStays: true, notify: true },
        );
      await update(rule, {
        message:
          "TP/SL habilitado. Aguardando desbloqueio do cofre para retomar automaticamente.",
        lastPnlPercent: undefined,
      });
    } else if (rule.state === "exiting") {
      const message =
        error instanceof Error ? error.message : "TP/SL pausado para revisão.";
      // A provider failing (429, timeout, a node behind), however long,
      // is not the end of a committed exit: the same linked operation is
      // executed again, ever more spaced, as after a restart (never a
      // second plan; a signature that can still land is only followed,
      // never replaced before its proof).
      if (transientRpcFailure(error)) {
        await service.retryExit(rule, job, error, message, trace);
        return;
      }
      // Refused by the price before anything was signed: built again
      // from a fresh reading, with the same limits.
      if (await service.rebuildRefusedExit(rule, job, error, trace)) return;
      // The quote of an atomic exit lapsed before its signature (a slow
      // preparation): given up for a new exit, as when it lapses unlanded.
      if (await service.rebuildStaleQuoteExit(rule, job, error, trace)) return;
      // Any other refusal or error waits for the owner.
      job.exitFailures = undefined;
      job.exitFailureNotices = undefined;
      const killed = error instanceof AutomationPausedError;
      await service
        .pause(
          rule.wallet,
          rule.position,
          killed ? KILL_SWITCH_RULE_MESSAGE : message,
          killed ? "owner" : "review",
        )
        .catch((error) => {
          logSwallowed("position-exit:tick#4", error);
        });
      // Told as a paused automation: kept in the outbox until a channel
      // delivers it, and saying what the pause means for the position.
      if (!killed)
        emit({
          type: "automation-paused",
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          level: "error",
          title: "Saída TP/SL falhou e foi pausada",
          details: [
            message,
            "O take profit e o stop loss desta posição estão desligados até você retomar: nada sai sozinho enquanto isso.",
            "Revise a operação vinculada antes de retomar.",
          ],
          subject: `${rule.position}:exit-paused:${rule.pendingOperation ?? ""}`,
        });
    } else {
      const message =
        error instanceof Error
          ? error.message
          : "Dados indisponíveis. Tentando novamente.";
      // A protective trigger seen by an earlier evaluation still holds
      // when this one failed before judging it (a read error): same
      // pace and same record as a failed build.
      // A take profit that could not be built leaves the position in the
      // pool: the follower paused for it watches again. A protective
      // exit keeps trying within seconds and keeps it paused.
      if (
        followPause &&
        triggered &&
        !isProtectiveExit(triggered.kind) &&
        (await service.restoreFollow(rule, job, followPause, false))
      )
        trace.followRestored = true;
      const pending = triggered ?? liveTrigger(job);
      const delay = exitRetryDelayMs(
        pending?.kind,
        pending ? (job[failuresOf(pending.kind)] || 0) + 1 : errors,
      );
      service.backOff(job, pending?.kind, delay);
      if (pending)
        await service.notStarted(rule, job, pending, message, {
          step: String(trace.step),
          retryInMs: delay,
          preview:
            error instanceof ExitRefusedError ? error.preview : undefined,
          positionStays:
            error instanceof ExitRefusedError ||
            error instanceof KeepListUnreadableError ||
            trace.step === "read",
          notify: !(error instanceof AutomationPausedError),
        });
      // Nothing seen and nothing read: no exit of this rule can fire.
      else if (rule.state === "watching") service.noteBlind(rule, job, message);
      await update(rule, {
        message,
        lastCheckedAt: stamp(),
        lastPnlPercent: undefined,
      });
    }
  }
}
