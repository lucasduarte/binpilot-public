/** tick: the operation a rule waits on (range-follow-tick.ts). */
import { priceMovedRangeText } from "./opening-reanchor";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { get } from "./store";
import { assertVaultUnlocked } from "./server-wallet";
import { reconcile } from "./execution";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { closeLandedRecovery, isRecoveryActive } from "./operation-recovery";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
  assertAutomationAllowed,
} from "./automation-safety";
import {
  openingEndedPartial,
  operationFailed,
  operationNeverSigned,
} from "./operation-state";
import { OPENING_NOTICE_HOLD_MS, openingEndsItself } from "./opening-aftermath";
import type { Operation } from "./types";
import { rearmFollowerAfterEndedOpening } from "./range-follow-activate";
import { gridBlockUnlanded } from "./range-follow-grid-episode";
import { pauseRangeFollower, retryFailure } from "./range-follow";
import {
  INTERRUPTED_MESSAGE,
  QUIET_BAND,
  UNSIGNED_MOVE_STOPPED,
  episodeDecimals,
  episodePauseText,
} from "./range-follow-notices";
import { type FollowRead, jobs, reading, update } from "./range-follow-state";
import {
  blockStepReleased,
  reopenedBelowFloorExit,
} from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";
import { refusedSend, failedMove } from "./range-follow-tick-unlanded";
import { landedOperation } from "./range-follow-tick-landed";

/** The rule waits on an operation (its opening, or its move): reconciled,
 * and settled as refused, failed, still in flight or landed. Undefined: the
 * evaluation ends; otherwise the read that the landing check made. */
export async function pendingOperation(
  ctx: TickContext,
): Promise<FollowRead | undefined> {
  const { id, job, trace } = ctx;
  const rule = ctx.rule!;
  job.wakeBand = QUIET_BAND;
  const opId =
    rule.state === "arming" ? rule.openingOperation : rule.pendingOperation;
  trace.step = "pending-operation";
  trace.outcome = "awaiting-operation";
  trace.operation = opId;
  let op = opId ? await get<Operation>("operation", opId, rule.wallet) : null;
  if (!op) throw new Error("Operação ausente.");
  if (!isRecoveryActive(op.id)) {
    const current = op;
    op = await reading(() => reconcile(current, false, { hydrate: false }));
  }
  if (jobs.get(id) !== job) return;
  // A renewal persists "failed" while its recovery re-signs the batch:
  // only a failure nothing renews (and nothing can still land) is final.
  const failed = operationFailed(op, isRecoveryActive);
  // Refused by the program because the price left the move's tolerance
  // while it was in flight: nothing moved (the pool's new accounts may
  // have landed first, in a transaction of their own: they stay). Not
  // one of the general failures: counted apart (refusedSends).
  const refusedByPrice =
    rule.state === "moving" &&
    !op.cancelledAt &&
    failed &&
    !!priceMovedRangeText(op);
  if (refusedByPrice && op.input.gridBlock && rule.grid) {
    await gridBlockUnlanded(id, job, rule, op, trace, true);
    return;
  }
  if (refusedByPrice) {
    await refusedSend(ctx, op);
    return;
  }
  if (
    rule.state === "moving" &&
    !op.cancelledAt &&
    failed &&
    op.input.gridBlock &&
    rule.grid
  ) {
    await gridBlockUnlanded(id, job, rule, op, trace, false);
    return;
  }
  if (rule.state === "moving" && !op.cancelledAt && failed) {
    await failedMove(ctx, op);
    return;
  }
  // Completed and verified after its recovery gave up (the confirmation
  // came late: an RPC outage, the recovery's deadline, an expiry it
  // could not prove): nothing is left to reconcile. It lands below like
  // any other; its paused recovery is closed, never resumed.
  const landedLate =
    !op.cancelledAt &&
    op.status === "completed" &&
    !!op.verified &&
    op.recovery?.state === "paused";
  if (landedLate) op = await closeLandedRecovery(op);
  // An Auto Grid operation of its own that landed after a pause had
  // cancelled it, given back to the job by resumeAutoGrid: it lands
  // below like any other (a cancelled operation is completed only once
  // its landing is verified).
  const landedAfterPause =
    !!op.cancelledAt &&
    !!rule.grid &&
    rule.state === "moving" &&
    rule.pendingOperation === op.id &&
    op.status === "completed" &&
    !!op.verified &&
    op.recovery?.state !== "paused";
  if (
    (op.cancelledAt && !landedAfterPause) ||
    (op.recovery?.state === "paused" && !landedLate) ||
    failed
  ) {
    if (!op.cancelledAt) {
      // An opening the price stopped half way is ended by the engine in
      // a moment, which tells the owner how it stands; this rule then
      // arms on what landed and says so (armOnEndedOpening). Nothing to
      // warn about meanwhile, unless that end is overdue.
      const endsItself =
        rule.state === "arming" &&
        openingEndsItself(op) &&
        Date.now() - Date.parse(op.recovery?.at ?? "") < OPENING_NOTICE_HOLD_MS;
      await retryFailure(
        job,
        rule,
        "A operação ainda precisa ser reconciliada com a rede.",
        undefined,
        undefined,
        { quiet: endsItself },
      );
      return;
    }
    // A move cancelled before anything of it was signed (its build was
    // stopped with the engine): nothing was sent, nothing to review.
    // Back to watching, as for a build the price outran; the next look
    // builds it again if the price still asks for it. Not when the
    // owner cancelled it himself: that stays a pause.
    if (
      rule.state === "moving" &&
      op.cancelledBy !== "owner" &&
      operationNeverSigned(op)
    ) {
      trace.outcome = "unsigned-move-released";
      await update(rule, {
        state: "watching",
        pendingOperation: undefined,
        message: UNSIGNED_MOVE_STOPPED,
        ...(op.input.belowFloorExit ? reopenedBelowFloorExit(rule) : {}),
        ...blockStepReleased(rule, op),
      });
      return;
    }
    // A block of an episode with funds in the wallet: the pause says how
    // much (Retomar finishes the episode first).
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      `${INTERRUPTED_MESSAGE}${episodePauseText(rule, episodeDecimals(op))}`,
    );
    // Ended while this tick was deciding: the cancel found the rule
    // still arming and left it to this job. The end may already be in
    // the operation this tick reconciled (read after the check above).
    if (rule.state === "arming") {
      const ended = op.cancelledAt
        ? openingEndedPartial(op)
          ? op
          : null
        : await get<Operation>("operation", op.id, rule.wallet);
      if (ended?.cancelledAt) await rearmFollowerAfterEndedOpening(ended);
    }
    return;
  }
  if (op.status !== "completed" || !op.verified) {
    if (
      rule.state === "moving" &&
      job.restorePending &&
      !isRecoveryActive(op.id)
    ) {
      job.restorePending = false;
      assertVaultUnlocked(job.grant, rule.wallet);
      try {
        await assertAutomationAllowed(rule.wallet);
      } catch (error) {
        if (!(error instanceof AutomationPausedError)) throw error;
        await pauseRangeFollower(
          rule.wallet,
          rule.position,
          KILL_SWITCH_RULE_MESSAGE,
        );
        return;
      }
      const owner = rule.wallet,
        pending = op;
      ctx.acting = true;
      await withRpcExecutionPriority(() =>
        executeStoredOperation(
          pending.id,
          owner,
          job.grant,
          reviewHash(pending),
        ),
      );
    }
    return;
  }
  return await landedOperation(ctx, op);
}
