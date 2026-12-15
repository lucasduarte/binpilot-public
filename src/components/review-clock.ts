import type { Operation } from "@/lib/types";

/** The 1 s review clock (quote countdown, expiry) only ticks while the
 * wizard shows the review of an operation that can still change; a closed
 * wizard or a finished/cancelled operation needs no re-render per second. */
export function reviewClockRunning(
  wizardOpen: boolean,
  op: Pick<Operation, "status" | "cancelledAt"> | null | undefined,
) {
  return !!wizardOpen && !!op && op.status !== "completed" && !op.cancelledAt;
}
