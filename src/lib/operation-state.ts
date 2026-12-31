import { VersionedTransaction } from "@solana/web3.js";
import type { Operation, TxStep } from "./types";

/** One reading of an operation's lifecycle for every automation and the bot.
 *
 * A renewal persists `failed` for a few seconds: reconcile proves the attempt
 * expired, then the recovery job re-prepares the batch and signs it again.
 * Readers that treat that window as final pause a TP/SL, cancel the move
 * being renewed or offer a second opening while the first one lands. */

const LIVE = new Set<TxStep["status"]>(["signed", "submitted", "unknown"]);
/** Signed bytes that can still land: not confirmed, failed or proven expired. */
export const liveSignature = (step: TxStep) =>
  !!step.signature && LIVE.has(step.status);
/** A recovery job of this process owns the operation (operation-recovery.ts).
 * Read from its shared map so formatters need not import the execution stack. */
export function recoveryJobActive(id: string) {
  return !!(
    globalThis as unknown as { binpilotRecoveryJobs?: Map<string, unknown> }
  ).binpilotRecoveryJobs?.has(id);
}
export function stepCanStillLand(op: Operation, step: TxStep) {
  if (!liveSignature(step)) return false;
  if (
    step.status !== "signed" ||
    step.submittedAt ||
    step.lastBroadcastAt ||
    step.broadcastAttempts
  )
    return true;
  if (op.cancelledAt) return false;
  if (op.status === "executing" || op.recovery?.state === "running")
    return true;
  const stopped = (s: TxStep | undefined) =>
    s?.status === "failed" || s?.status === "expired";
  return op.details?.parallelOpening
    ? !op.steps.some(stopped)
    : !stopped(op.steps.find((s) => s.status !== "confirmed"));
}
/** Work still happening: renewal/observation running here, or a signature
 * that can still land. The plan of a reshape in blocks
 * (reshape-episode-view.ts) has no transaction of its own: it works while
 * its blocks are being sent, or while a block of it is linked (it may still
 * land). */
export function operationInFlight(
  op: Operation,
  active: (id: string) => boolean = recoveryJobActive,
) {
  return (
    active(op.id) ||
    op.steps.some((step) => stepCanStillLand(op, step)) ||
    (!op.cancelledAt &&
      (op.reshapeEpisode?.state === "running" ||
        !!op.reshapeEpisode?.steps.some((step) => step.state === "sent")))
  );
}
/** Any signature ever produced for this operation (current or replaced); for
 * the plan of a reshape in blocks, a block of it linked (it may have been
 * signed) or landed. */
export function operationEverSigned(op: Operation) {
  return (
    [...op.steps, ...(op.previousAttempts || [])].some(
      (step) =>
        !!step.signature ||
        !!step.submittedAt ||
        ["signed", "submitted", "unknown", "confirmed"].includes(step.status),
    ) ||
    (op.reshapeEpisode?.landed ?? 0) > 0 ||
    !!op.reshapeEpisode?.steps.some(
      (step) => step.state === "sent" || step.state === "done",
    )
  );
}
/** Provably never signed, the bar for cancelling it unasked (as
 * assertPositionExitAttemptsResolved): no signature, send or broadcast was
 * ever recorded, and every stored message still carries empty signature
 * slots. Unreadable bytes prove nothing; no bytes, nothing to land. */
export function operationNeverSigned(op: Operation) {
  if (operationEverSigned(op)) return false;
  return [...op.steps, ...(op.previousAttempts || [])].every((step) => {
    if (step.lastBroadcastAt || step.broadcastAttempts) return false;
    if (!step.transaction) return true;
    try {
      return VersionedTransaction.deserialize(
        Buffer.from(step.transaction, "base64"),
      ).signatures.every((signature) => signature.every((byte) => byte === 0));
    } catch {
      return false;
    }
  });
}
/** Nothing of this operation is on chain and nothing of it gets there by
 * itself: no step confirmed or failed, and every signed attempt either
 * proven expired (the status reconcile writes after its proof, or the
 * delivery gate before its first request) or never handed to a provider.
 * Bytes signed and never sent are sent only by the operation's own queue:
 * once it is cancelled nobody sends them, and whoever replaces it still
 * waits for their blockhash to expire (position-exit `conflict`). */
export function operationWentNowhere(op: Operation) {
  return (
    op.steps.length > 0 &&
    op.steps.every(
      (step) =>
        step.status !== "confirmed" &&
        step.status !== "failed" &&
        (step.status === "expired" ||
          !(
            step.submittedAt ||
            step.lastBroadcastAt ||
            step.broadcastAttempts
          )),
    )
  );
}
/** Handed to a provider at least once: its bytes may be on the network. */
export const sentStep = (step: Operation["steps"][number]) =>
  !!(step.submittedAt || step.lastBroadcastAt || step.broadcastAttempts);
/** This operation FAILED and nothing of it was done: a transaction of it
 * landed and failed on chain, or was refused in the simulation of its send,
 * no step confirmed, and no attempt of it is on its way (each one failed,
 * expired by proof, or never handed to a provider). By the record alone:
 * whoever acts on it still proves every signature settled for good
 * (position-exit `settleExit`), since a failure seen in a confirmed block
 * is final only once finalized. */
export function operationFailedUndone(op: Operation) {
  return (
    !op.cancelledAt &&
    op.steps.some((step) => step.status === "failed") &&
    op.steps.every(
      (step) =>
        step.status === "failed" ||
        step.status === "expired" ||
        (!["confirmed", "submitted", "unknown"].includes(step.status) &&
          !sentStep(step)),
    )
  );
}
/** A failed status or step that nothing is renewing and nothing can still
 * land on: the failure is definitive. */
export function operationFailed(
  op: Operation,
  active: (id: string) => boolean = recoveryJobActive,
) {
  return (
    !op.cancelledAt &&
    (op.status === "failed" || op.steps.some((s) => s.status === "failed")) &&
    !operationInFlight(op, active)
  );
}
/** Failed with no step of it confirmed: once every signature is proven
 * failed or expired, nothing of it is on chain or can still land, and it
 * holds the position no more than a cancelled one (position-command
 * `settled`, position-exit `conflict`). */
export function failedUnconfirmed(op: Operation) {
  return (
    op.status === "failed" && !op.steps.some((s) => s.status === "confirmed")
  );
}
/** An opening that was ended with part of it on chain: cancelled after at
 * least one of its transactions confirmed. The position exists as it landed
 * and nothing else of this plan will be sent. */
export function openingEndedPartial(op: Operation) {
  return (
    op.input.action === "open" &&
    !!op.cancelledAt &&
    !!op.input.position &&
    op.steps.some((step) => step.status === "confirmed")
  );
}
/** Final status: cancelled, completed, or a definitive failure. */
export function operationTerminal(op: Operation) {
  if (op.cancelledAt || ["cancelled", "completed"].includes(op.status))
    return true;
  return op.status === "failed" && !operationInFlight(op);
}
/** Failed only because attempts expired (no program failure, recovery not
 * given up): executing it again renews the same plan. After a restart this is
 * the expiry of an attempt that was in flight during the downtime. */
export function operationRenewable(op: Operation) {
  return (
    !op.cancelledAt &&
    op.recovery?.state !== "paused" &&
    !op.steps.some((s) => s.status === "failed") &&
    op.steps.some((s) => s.status === "expired")
  );
}
