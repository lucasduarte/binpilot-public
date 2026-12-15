import {
  liveSignature,
  openingEndedPartial,
  operationFailed,
  operationRenewable,
} from "./operation-state";
import type { Operation, PositionExitRule } from "./types";
import type { TickRun } from "./position-exit-types";
import { INTERRUPTED_MESSAGE } from "./position-exit-texts";
import { finished } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";
import { settleFinishedExit } from "./position-exit-tick-proof";
import { armOnEndedOpening } from "./position-exit-tick-opening";

/** The operation an arming or exiting rule waits for (position-exit-tick.ts,
 * tick): settled, ended as partial, still settling, interrupted or renewed.
 * The rule to evaluate once its deposit is confirmed; undefined when the
 * evaluation ends here. */
export async function followPendingOperation(
  service: ExitService,
  run: TickRun,
) {
  const { d, jobs, stamp, update } = service;
  const { id, job, trace } = run;
  let rule: PositionExitRule | null = run.rule!;
  const opId =
    rule.state === "arming" ? rule.openingOperation : rule.pendingOperation;
  trace.step = "pending-operation";
  trace.outcome = "awaiting-operation";
  trace.operation = opId;
  let op = opId ? await d.get<Operation>("operation", opId, rule.wallet) : null;
  if (!op)
    throw new Error(
      "Registro da operação ausente. Confira o histórico antes de retomar o TP/SL.",
    );
  if (!d.recoveryActive(op.id)) op = await d.reconcile(op);
  if (jobs.get(id) !== job) return;
  if (finished(op, d.recoveryActive)) {
    if (rule.state === "exiting") {
      await settleFinishedExit(service, run, op);
      return;
    }
    rule = run.rule = await update(rule, {
      state: "watching",
      watchSince: stamp(),
      message: "Depósito confirmado. Monitorando o PnL da posição.",
    });
    if (!rule) return;
  } else if (rule.state === "arming" && openingEndedPartial(op)) {
    await armOnEndedOpening(service, run, op);
    return;
  } else if (
    rule.state === "arming" &&
    op.cancelledAt &&
    op.steps.some(liveSignature)
  ) {
    // Cancelled with a deposit that may still land: partial or not is
    // known only once it settles.
    trace.outcome = "awaiting-settlement";
    return;
  } else {
    const interrupted =
      op.cancelledAt ||
      op.recovery?.state === "paused" ||
      operationFailed(op, d.recoveryActive);
    // An attempt that expired while the engine was down is renewed
    // like any other expiry, never turned into a pause.
    const renew =
      rule.state === "exiting" &&
      job.restorePending &&
      !d.recoveryActive(op.id) &&
      (!interrupted || operationRenewable(op));
    if (interrupted && !renew) {
      await service.pause(rule.wallet, rule.position, INTERRUPTED_MESSAGE);
      // Ended while this tick was deciding: the cancel found the rule
      // still arming and left it to this job.
      if (rule.state === "arming" && !op.cancelledAt) {
        const ended = await d.get<Operation>("operation", op.id, rule.wallet);
        if (ended?.cancelledAt) await service.rearmAfterEndedOpening(ended);
      }
    } else if (renew) {
      trace.outcome = "resumed-operation";
      job.restorePending = false;
      d.assert(job.grant, rule.wallet);
      await d.allowed?.(rule.wallet);
      // Resume the durably linked exit only, never build a second close.
      await d.execute(op, job.grant);
    }
    return;
  }
  return rule;
}
