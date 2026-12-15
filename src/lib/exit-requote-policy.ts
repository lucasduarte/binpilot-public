import type { Operation } from "./types";

export function canRequoteExit(op: Operation) {
  return (
    op.input.action === "close" &&
    op.input.zapOut === true &&
    !op.input.exitRuleId &&
    !!op.input.pool &&
    !!op.input.position &&
    !op.cancelledAt &&
    ["review", "failed"].includes(op.status) &&
    !op.verified &&
    !op.events?.length &&
    !op.previousAttempts?.length &&
    op.openingApproval !== "signed" &&
    op.recovery?.state !== "running" &&
    op.steps.length > 0 &&
    op.steps.every(
      (step) =>
        !step.signature &&
        !step.submittedAt &&
        ["ready", "expired", "failed"].includes(step.status),
    )
  );
}
