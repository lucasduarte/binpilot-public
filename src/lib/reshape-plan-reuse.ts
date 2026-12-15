import type { Operation } from "./types";
import { EXECUTION_ENGINE_VERSION } from "./execution-metrics";

/** Reuse construction only: callers MUST still simulate current chain state
 * before approval, and signed bytes again before broadcast. */
export function canReuseFreshReshape(op: Operation, now = Date.now()) {
  const step = op.steps[0];
  const optimizedAt = Date.parse(step?.metrics?.optimizedAt || "");
  return (
    op.input.action === "reshape" &&
    op.input.reshapeMode !== "blocks" &&
    op.details.reshapeAtomic === true &&
    op.steps.length === 1 &&
    op.status === "review" &&
    !op.cancelledAt &&
    !op.openingApproval &&
    !op.reshapeContinuation &&
    !op.previousAttempts?.length &&
    !op.recovery &&
    op.metrics?.engineVersion === EXECUTION_ENGINE_VERSION &&
    step.status === "ready" &&
    step.simulation === "passed" &&
    !step.signature &&
    !step.submittedAt &&
    !step.error &&
    Number.isFinite(optimizedAt) &&
    now >= optimizedAt &&
    now - optimizedAt <= 3000 &&
    Date.parse(op.expiresAt) > now + 15000
  );
}
