import type { Operation } from "./types";
import type { ExecutionPhase } from "./execution-feedback";

/** All signatures come from the extension. Never calls the vault executor. */
export async function executeExternalOperation(
  source: Operation,
  currentWallet: () => string | null,
  request: (path: string, body: Record<string, unknown>) => Promise<Operation>,
  sign: (transactions: string[], op: Operation) => Promise<string[]>,
  onProgress?: (phase: ExecutionPhase, operation?: Operation) => void,
) {
  const check = (op: Operation) => {
    if (
      !currentWallet() ||
      currentWallet() !== source.wallet ||
      op.wallet !== source.wallet ||
      op.id !== source.id
    )
      throw new Error(
        "A carteira mudou. Conecte a conta original antes de assinar.",
      );
    if (op.cancelledAt) throw new Error("Operação cancelada.");
  };
  check(source);
  onProgress?.("preparing", source);
  const op = await request(`operation/${source.id}/prepare-wallet`, {
    reviewHash: source.reviewHash,
  });
  check(op);
  const pending = op.steps.filter((step) => step.status !== "confirmed");
  if (!pending.length || pending.some((step) => step.signature)) return op;
  if (
    !Number.isFinite(Date.parse(op.expiresAt)) ||
    Date.parse(op.expiresAt) <= Date.now() ||
    pending[0].simulation !== "passed" ||
    pending.some((step) => step.status !== "ready")
  )
    throw new Error(
      "Plano expirado ou indisponível. Atualize antes de assinar.",
    );
  onProgress?.("approval", op);
  const approvalStarted = performance.now();
  const signed = await sign(
    pending.map((step) => step.transaction),
    op,
  );
  const walletApprovalMs = Math.min(
    3600000,
    Math.max(0, Math.round(performance.now() - approvalStarted)),
  );
  check(op);
  if (signed.length !== pending.length)
    throw new Error("A carteira não assinou todas as transações.");
  // A rejected request or lost response must never cause a second signature/send.
  onProgress?.("submitting", op);
  return request(
    `operation/${op.id}/${op.input.action === "swap" ? "submit" : "submit-opening"}`,
    op.input.action === "swap"
      ? { transaction: signed[0], walletApprovalMs }
      : { transactions: signed, walletApprovalMs },
  );
}
