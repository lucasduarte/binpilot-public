import {
  liveSignature,
  openingEndedPartial,
  operationFailed,
  operationNeverSigned,
  operationRenewable,
} from "./operation-state";
import { exitHeldByOwner } from "./exit-hold";
import { EXPIRY_UNPROVEN } from "./transaction-rpc";
import type { Operation, PositionExitRule } from "./types";
import type { TickRun } from "./position-exit-types";
import { INTERRUPTED_MESSAGE, LAPSED_EXIT_WAITS } from "./position-exit-texts";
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
  } else if (
    rule.state === "exiting" &&
    op.cancelledAt &&
    op.cancelledBy !== "owner" &&
    (operationNeverSigned(op) ||
      op.cancelReason === "exit-lapsed" ||
      op.cancelReason === "exit-reverted")
  ) {
    // This monitor cancelled its own exit, refused by the price before
    // anything was signed (rebuildRefusedExit) or expired without landing
    // (rebuildLapsedExit, which marks it) or failed with nothing done
    // (rebuildRevertedExit, marked too), and the rule never learned it:
    // the engine stopped between the two writes, or the second one was
    // lost. Paused here, the stop loss stood still with nobody told. It
    // watches again, as those leave it; the owner's own cancel is marked
    // and pauses it (below).
    trace.outcome =
      op.cancelReason === "exit-lapsed"
        ? "lapsed-exit-released"
        : op.cancelReason === "exit-reverted"
          ? "reverted-exit-released"
          : "refused-exit-released";
    // The follower that exit's trigger paused stays paused: said by the
    // first reading without a trigger (tellKeptFollower).
    job.followKeptChecked = false;
    await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      trigger: undefined,
      message:
        op.cancelReason === "exit-lapsed"
          ? "A saída anterior venceu sem entrar na rede e foi descartada; nada saiu da posição. Lendo a posição de novo."
          : op.cancelReason === "exit-reverted"
            ? "A saída anterior falhou na rede e foi descartada; nada saiu da posição. Lendo a posição de novo."
            : "A saída anterior foi cancelada antes de ser assinada; nada foi enviado. Lendo a posição de novo.",
    });
    return;
  } else {
    const interrupted =
      op.cancelledAt ||
      op.recovery?.state === "paused" ||
      operationFailed(op, d.recoveryActive);
    // A pause of the exit's recovery that is no verdict on the plan
    // (`recovery.cause`), of an exit the owner did not hold: paused with
    // it, the rule left the position without its stop loss until the owner
    // came. The rule goes on with the exit instead.
    const taken =
      rule.state === "exiting" &&
      !op.cancelledAt &&
      op.recovery?.state === "paused" &&
      !exitHeldByOwner(op)
        ? op.recovery.cause
        : undefined;
    // The recovery wrote that pause and is still closing its job (awaits in
    // between): judged at the next evaluation, never paused for it now.
    if (taken && d.recoveryActive(op.id)) {
      trace.outcome = "recovery-settling";
      return;
    }
    const cause = taken;
    // An exit in one transaction with nothing of it on chain or on its way
    // (whatever stopped its recovery: its quote lasts 30 s and cannot be
    // executed again): given up for a new exit.
    if (
      cause &&
      op.details.atomicZap === true &&
      (await service.rebuildLapsedExit(rule, job, op, trace))
    )
      return;
    if (cause === "atomic-quote") {
      // Its signature was handed to a provider and is not proven expired
      // yet: it may still land. Read again at each evaluation (reconcile,
      // above) and never replaced before that proof; a failure on chain, or
      // a history that cannot prove the expiry, waits for the owner.
      if (
        op.steps.some(liveSignature) &&
        !op.steps.some(
          (step) => step.status === "failed" || step.error === EXPIRY_UNPROVEN,
        )
      ) {
        trace.outcome = "awaiting-expiry";
        if (rule.message !== LAPSED_EXIT_WAITS)
          await update(rule, { message: LAPSED_EXIT_WAITS });
        service.tellExpiryWait(rule, job, op);
        return;
      }
    }
    const goesOn =
      (cause === "provider" || cause === "renewals") &&
      !op.steps.some((step) => step.status === "failed");
    // An attempt that expired while the engine was down is renewed
    // like any other expiry, never turned into a pause.
    const renew =
      rule.state === "exiting" &&
      !d.recoveryActive(op.id) &&
      (goesOn ||
        (!!job.restorePending && (!interrupted || operationRenewable(op))));
    // The exit failed with nothing of it done (its transaction landed and
    // failed on chain: the price left the tolerance after the signature):
    // paused with it, the position was left without its stop loss in the
    // very move it is there for. Given up for a new exit instead, once the
    // failure is proven final.
    if (
      interrupted &&
      !renew &&
      rule.state === "exiting" &&
      (await service.rebuildRevertedExit(rule, job, op, trace))
    )
      return;
    if (interrupted && !renew) {
      const paused = await service.pause(
        rule.wallet,
        rule.position,
        INTERRUPTED_MESSAGE,
      );
      if (rule.state === "exiting" && paused?.state === "paused")
        service.tellExitInterrupted(paused, op);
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
      if (goesOn) {
        // What fails next is written against the rule as it is now.
        const current = await service.exitGoesOn(rule, job, op);
        // Changed under this evaluation (the owner's pause): the next one.
        if (!current) return;
        rule = run.rule = current;
      }
      // Resume the durably linked exit only, never build a second close.
      await d.execute(op, job.grant);
    }
    return;
  }
  return rule;
}
