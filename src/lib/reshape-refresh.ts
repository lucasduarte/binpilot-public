import { createOperation } from "./execution";
import { canReuseFreshReshape } from "./reshape-plan-reuse";
import { assertStoredReshapeAttemptsResolved } from "./reshape-requote";
import { isRecoveryActive } from "./operation-recovery";
import { get, replace } from "./store";
import type { Operation } from "./types";

/** Refresh quantities from chain; never widen ranges or fund from wallet balances. */
export async function refreshFullReshape(
  source: Operation,
  options: { reuseFresh?: boolean } = {},
): Promise<Operation> {
  if (
    source.input.action !== "reshape" ||
    source.input.reshapeMode === "blocks" ||
    source.steps.some((s) => s.status === "confirmed") ||
    source.reshapeContinuation
  )
    return source;
  if (source.cancelledAt || isRecoveryActive(source.id))
    throw new Error("Pause a execução antes de atualizar a redistribuição.");
  // Signed bytes may have escaped this process. Absence of submittedAt alone
  // cannot authorize another withdrawal/deposit with a different signature.
  await assertStoredReshapeAttemptsResolved(source);
  if (options.reuseFresh && canReuseFreshReshape(source)) return source;
  const fresh = await createOperation(
    structuredClone(source.input),
    source.wallet,
    undefined,
    { persist: false, delivery: source.delivery, refreshOf: source.id },
  );
  if (
    fresh.wallet !== source.wallet ||
    fresh.network !== source.network ||
    JSON.stringify(fresh.input) !== JSON.stringify(source.input) ||
    JSON.stringify(fresh.delivery) !== JSON.stringify(source.delivery)
  )
    throw new Error("A configuração mudou. Prepare uma nova redistribuição.");
  const attempts = [...(source.previousAttempts || [])];
  for (const step of source.steps)
    if (step.signature && !attempts.some((s) => s.signature === step.signature))
      attempts.push(structuredClone(step));
  const next: Operation = {
    ...fresh,
    id: source.id,
    createdAt: source.createdAt,
    previousAttempts: attempts,
    events: source.events,
  };
  if (attempts.length && next.reshapePreview && source.reshapePreview)
    next.reshapePreview.snapshotSlot = Math.min(
      next.reshapePreview.snapshotSlot || 0,
      source.reshapePreview.snapshotSlot || 0,
    );
  if (!(await replace("operation", source.id, source.wallet, source, next))) {
    const latest = await get<Operation>("operation", source.id, source.wallet);
    throw new Error(
      latest?.cancelledAt
        ? "Operação cancelada."
        : "A operação mudou durante o cálculo. Atualize o histórico.",
    );
  }
  return next;
}
