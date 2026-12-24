import type { Operation, TxStep } from "./types";

// In-flight Jito requests can outlive the first RPC acceptance. Never change
// a send's in-memory CAS baseline or race another writer for a diagnostic id.
// Carry it on the next normal reconciliation write for those exact bytes.
const pending = new Map<string, { id: string; until: number }>();
const key = (op: Operation, step: TxStep) =>
  JSON.stringify([op.network, op.wallet, op.id, step.index, step.signature]);

export function lateBundleReporter(op: Operation, steps: TxStep[]) {
  const step = steps[0];
  if (
    op.delivery?.transport !== "jito" ||
    steps.length !== 1 ||
    !step.parallelRpc ||
    !step.signature ||
    step.bundleId
  )
    return;
  // Capture immutable identity before sending. A renewal has a new signature.
  const identity = key(op, step);
  return (id: string) => {
    if (pending.size >= 512) pending.delete(pending.keys().next().value!);
    pending.set(identity, { id, until: Date.now() + 120_000 });
  };
}

export function attachLateBundleIds(op: Operation) {
  if (
    !pending.size ||
    op.cancelledAt ||
    op.status === "cancelled" ||
    op.delivery?.transport !== "jito"
  )
    return;
  for (const step of op.steps) {
    if (
      !step.parallelRpc ||
      !step.signature ||
      !step.submittedAt ||
      step.bundleId
    )
      continue;
    const result = pending.get(key(op, step));
    if (!result || result.until <= Date.now()) continue;
    step.bundleId = result.id;
    if (!op.steps.some((next) => next.index > step.index && next.submittedAt))
      op.details.lastBundleId = result.id;
  }
}
