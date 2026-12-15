import type { Operation } from "./types";

/** One explicit click authorizes this exact plan; never retry a lost send here. */
export async function submitPreparedOperation(
  source: Operation,
  currentWallet: () => string | null,
  request: (path: string, body: Record<string, unknown>) => Promise<Operation>,
) {
  const op = source;
  const assertCurrent = () => {
    if (!currentWallet() || currentWallet() !== op.wallet)
      throw new Error("A carteira mudou. Abra a operação novamente.");
    if (op.cancelledAt) throw new Error("Operação cancelada.");
    if (!op.reviewHash)
      throw new Error("Plano indisponível. Prepare a operação novamente.");
  };
  assertCurrent();
  const next = op.steps.find((s) => s.status !== "confirmed");
  if (
    op.input.action === "swap" &&
    next &&
    !next.signature &&
    (next.simulation !== "passed" || Date.parse(op.expiresAt) < Date.now())
  ) {
    throw new Error(
      "Cotação expirada ou simulação indisponível. Prepare um novo swap.",
    );
  }
  assertCurrent();
  return request(`operation/${op.id}/execute`, { reviewHash: op.reviewHash });
}
