import type { Operation } from "./types";

/** A swap no other loop sends: the owner's own (panel, bot) or a sweep's.
 * A Zap Out's sale (`<parent>:zap:<mint>:<n>`) and an isolated sale have a
 * sender of their own, under their own holds. */
export function standaloneSwap(op: Operation) {
  return (
    op.input.action === "swap" &&
    !op.id?.includes(":zap:") &&
    !op.details?.zapParentId &&
    !op.details?.isolatedSale &&
    !op.input.exitRuleId
  );
}

/** The server may observe/send already approved manual bytes, never renew or
 * sign them. Vault automations keep their own capability-bound execution loop.
 * A manual single-step operation (submit(), sent with maxRetries 0) is included
 * once its signature was submitted: this loop is its only rebroadcaster, since
 * GET routes observe without advancing. A standalone swap too: when its first
 * request never reached Jupiter, nothing else sends the same order again. */
export function hasPendingManualBatch(op: Operation) {
  if (
    op.localExecution ||
    op.input.followRange ||
    op.input.exitRuleId ||
    op.input.exitTrigger ||
    op.input.followRuleId ||
    (op.input.action === "reposition" && !op.input.manualReposition)
  )
    return false;
  const single =
    op.openingApproval === undefined &&
    (op.input.action !== "swap" || standaloneSwap(op));
  if (op.openingApproval !== "signed" && !single) return false;
  if (op.cancelledAt || op.status === "cancelled")
    return op.steps.some(
      (s) => !!s.signature && ["submitted", "unknown"].includes(s.status),
    );
  if (op.recovery) return false;
  const next = op.steps.find((s) => s.status !== "confirmed");
  return (
    !!next?.signature &&
    (single
      ? !!next.submittedAt && ["submitted", "unknown"].includes(next.status)
      : ["signed", "submitted", "unknown"].includes(next.status))
  );
}
