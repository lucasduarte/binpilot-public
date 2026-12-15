import { createOperation, prepareOpeningBatch, reconcile } from "./execution";
import { replace } from "./store";
import { assertPositionExitAttemptsResolved } from "./position-exit-resolution";
import { refreshFullReshape } from "./reshape-refresh";
import { isRefreshableReshapeFailure } from "./reshape-build-retry";
import { assertManualWalletOperation } from "./external-wallet-policy";
import type { Operation } from "./types";

const defaults = {
  reconcile: (op: Operation) => reconcile(op, false),
  resolve: assertPositionExitAttemptsResolved,
  build: (op: Operation) =>
    createOperation(structuredClone(op.input), op.wallet, undefined, {
      persist: false,
      delivery: op.delivery,
    }),
  commit: (before: Operation, after: Operation) =>
    replace("operation", before.id, before.wallet, before, after),
  reshape: (op: Operation, reuseFresh = true) =>
    refreshFullReshape(op, { reuseFresh }),
  prepare: prepareOpeningBatch,
};

/** Refresh before wallet approval. Never change already approved bytes, amounts,
 * ranges or slippage; old signatures must settle before another approval. */
export async function prepareExternalOperation(
  source: Operation,
  deps: Partial<typeof defaults> = {},
) {
  const d = { ...defaults, ...deps };
  assertManualWalletOperation(source);
  if (source.cancelledAt) throw new Error("Operação cancelada.");
  let op = await d.reconcile(source);
  if (op.cancelledAt) throw new Error("Operação cancelada.");
  const next = op.steps.find((step) => step.status !== "confirmed");
  if (!next || op.input.action === "swap") return op;
  // A signed successor does not make a rejected HEAD executable. Otherwise the
  // retry button only reconciles forever and never prepares another approval.
  if (next.signature && !["failed", "expired"].includes(next.status)) return op;
  if (
    op.input.action === "open" &&
    !op.steps.some((step) => step.status === "confirmed")
  ) {
    try {
      await d.resolve(op);
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? error.message.replaceAll("saída", "abertura")
          : "Aguarde a resolução das assinaturas da abertura.",
      );
    }
    const fresh = await d.build(op);
    if (
      fresh.wallet !== op.wallet ||
      fresh.network !== op.network ||
      JSON.stringify(fresh.input) !== JSON.stringify(op.input) ||
      JSON.stringify(fresh.delivery) !== JSON.stringify(op.delivery)
    )
      throw new Error("O plano mudou. Prepare uma nova abertura.");
    const attempts = [...(op.previousAttempts || [])];
    for (const step of op.steps)
      if (
        step.signature &&
        !attempts.some((old) => old.signature === step.signature)
      )
        attempts.push(structuredClone(step));
    const updated: Operation = {
      ...fresh,
      id: op.id,
      createdAt: op.createdAt,
      previousAttempts: attempts,
      events: op.events,
    };
    if (!(await d.commit(op, updated)))
      throw new Error(
        "A operação mudou ou foi cancelada durante o cálculo. Atualize o histórico.",
      );
    op = updated;
  } else {
    // Partial openings keep every confirmed deposit and require proof for ALL
    // signed successors, even those that have no local submittedAt timestamp.
    if (op.input.action === "open") {
      await d.resolve(op);
      const preserved = structuredClone(op);
      preserved.previousAttempts ??= [];
      for (const step of op.steps)
        if (
          step.signature &&
          step.status !== "confirmed" &&
          !preserved.previousAttempts.some(
            (attempt) => attempt.signature === step.signature,
          )
        )
          preserved.previousAttempts.push(structuredClone(step));
      if (!(await d.commit(op, preserved)))
        throw new Error("A abertura mudou. Atualize antes de retomar.");
      op = preserved;
    }
    op = await d.reshape(op);
  }
  try {
    return await d.prepare(op.id, op.wallet);
  } catch (error) {
    if (
      !isRefreshableReshapeFailure(op.input, error) ||
      op.steps.some((step) => step.signature || step.status === "confirmed")
    )
      throw error;
    // One forced rebuild if current preflight invalidated the fresh candidate.
    // No signature has been requested, and all original intent is preserved.
    op = await d.reshape(op, false);
    return d.prepare(op.id, op.wallet);
  }
}
