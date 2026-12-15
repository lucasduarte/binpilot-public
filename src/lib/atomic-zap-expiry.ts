import { get, replace } from "./store";
import type { Operation, TxStep } from "./types";
import type { VaultSigningScope } from "./server-wallet";

/** What the vault's signing policy is told of an operation's batch: for an
 * atomic Zap Out's only transaction, that its swap leg was composed under
 * the Jupiter route checks or the DLMM route guard (atomic-zap.ts,
 * dlmm-sale-guard.ts) and which of the two (the route recorded at build):
 * its Zap may forward to the pool's DLMM program only when the record says
 * "meteora"; any other value, or none (a record from before the pool's
 * route existed), is Jupiter's. Nothing for any other operation. */
export function atomicZapSigningScope(
  op: Pick<Operation, "details">,
): VaultSigningScope {
  if (op.details.atomicZap !== true) return { swap: false };
  return op.details.atomicZapRoute === "meteora"
    ? { swap: true, zapRoute: "meteora" }
    : { swap: true };
}

export const atomicZapQuoteTtlMs = 30000;
export class AtomicZapQuoteExpired extends Error {
  constructor() {
    super(
      "A cotação do Zap Out atômico expirou. Prepare uma nova saída e revise os valores antes de assinar.",
    );
    this.name = "AtomicZapQuoteExpired";
  }
}

export function atomicZapExpiresAt(op: Operation, proposed: number) {
  if (!op.details.atomicZap) return proposed;
  const quoted = Date.parse(op.exitPreview?.quotedAt || "");
  return Number.isFinite(quoted)
    ? Math.min(proposed, quoted + atomicZapQuoteTtlMs)
    : 0;
}

export function assertAtomicZapQuoteFresh(op: Operation, now = Date.now()) {
  if (!op.details.atomicZap) return;
  const quoted = Date.parse(op.exitPreview?.quotedAt || "");
  if (
    !Number.isFinite(quoted) ||
    quoted > now + 1000 ||
    now >= quoted + atomicZapQuoteTtlMs
  )
    throw new AtomicZapQuoteExpired();
}

// `submittedAt` is reserved before waiting for the send provider. It is not
// proof that a first broadcast passed its quote deadline. This durable marker
// authorizes only the exact signed bytes checked at the provider's send gate.
export async function authorizeAtomicZapBroadcast(
  op: Operation,
  steps: TxStep[],
  baseline?: Operation,
) {
  if (!op.details.atomicZap) return;
  if (steps.length !== 1 || !steps[0].signature)
    throw new Error("O Zap Out atômico exige uma única transação assinada.");
  const step = steps[0];
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await get<Operation>("operation", op.id, op.wallet);
    if (!current || current.cancelledAt)
      throw new Error("Zap Out interrompido antes do envio.");
    const persisted = current.steps[step.index];
    if (
      !current.details.atomicZap ||
      persisted?.signature !== step.signature ||
      persisted.transaction !== step.transaction
    )
      throw new Error("A transação do Zap Out mudou. Revise a operação.");
    const prior =
      current.details.atomicZapBroadcastSignature === step.signature;
    if (!prior) {
      assertAtomicZapQuoteFresh(current);
      const previous = structuredClone(current);
      current.details.atomicZapBroadcastSignature = step.signature!;
      current.details.atomicZapBroadcastAt = new Date().toISOString();
      if (
        !(await replace(
          "operation",
          current.id,
          current.wallet,
          previous,
          current,
        ))
      )
        continue;
    }
    const marker = {
      atomicZapBroadcastSignature: current.details.atomicZapBroadcastSignature,
      atomicZapBroadcastAt: current.details.atomicZapBroadcastAt,
    };
    Object.assign(op.details, marker);
    if (baseline) Object.assign(baseline.details, marker);
    return;
  }
  throw new Error("O Zap Out mudou durante o envio. Atualize o histórico.");
}

export function markAtomicZapQuoteExpired(step: TxStep, error: unknown) {
  if (!(error instanceof AtomicZapQuoteExpired)) return false;
  // The delivery gate throws this only before its first provider request.
  step.status = "expired";
  step.submittedAt = undefined;
  step.lastBroadcastAt = undefined;
  step.broadcastAttempts = undefined;
  step.error = error.message;
  return true;
}
