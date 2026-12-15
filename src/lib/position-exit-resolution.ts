import {
  VersionedTransaction,
  type Connection,
  type SignatureStatus,
} from "@solana/web3.js";
import { rpc } from "./meteora";
import { contextFloor } from "./transaction-rpc";
import type { Operation, TxStep } from "./types";

/** Waiting can resolve through finality, expiration or receipt reconciliation.
 * Other errors require better evidence; elapsed time alone cannot fix them. */
export class PositionExitResolutionPending extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PositionExitResolutionPending";
  }
}
export type PositionExitResolutionConnection = Pick<
  Connection,
  | "getBlockHeight"
  | "getEpochInfo"
  | "getSignatureStatuses"
  | "getFirstAvailableBlock"
  | "getMinimumLedgerSlot"
>;
const safe = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function validateUnsigned(step: TxStep) {
  if (
    ["signed", "submitted", "unknown", "confirmed"].includes(step.status) ||
    step.submittedAt ||
    step.lastBroadcastAt ||
    step.broadcastAttempts
  )
    throw new Error(
      "Há uma tentativa de saída sem identificação da assinatura. Reconcilie o histórico antes de substituir a operação.",
    );
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(
      Buffer.from(step.transaction, "base64"),
    );
  } catch {
    throw new Error(
      "Os bytes de uma tentativa de saída estão incompletos. Não é possível provar que ela nunca foi assinada.",
    );
  }
  if (tx.signatures.some((signature) => signature.some((byte) => byte !== 0)))
    throw new Error(
      "Há bytes assinados sem identificação no histórico da saída. Nenhuma tentativa pode ser descartada.",
    );
}

function validateStatus(status: SignatureStatus | null | undefined) {
  if (status === null) return;
  if (
    !status ||
    !safe(status.slot) ||
    status.err === undefined ||
    !(status.confirmations === null || safe(status.confirmations)) ||
    !["processed", "confirmed", "finalized"].includes(
      status.confirmationStatus || "",
    ) ||
    (status.err !== null &&
      typeof status.err !== "object" &&
      typeof status.err !== "string")
  )
    throw new Error(
      "O RPC retornou uma resposta incompleta sobre as assinaturas da saída.",
    );
}

function confirmedReceipt(
  op: Operation,
  signature: string,
  status: SignatureStatus,
  attempts: TxStep[],
) {
  const confirmed = attempts.filter((step) => step.status === "confirmed");
  const receipts = op.events?.filter((event) => event.signature === signature);
  if (!confirmed.length || !receipts?.length)
    throw new PositionExitResolutionPending(
      "Uma tentativa de saída já foi aceita. Reconcilie sua confirmação e recibo antes de continuar.",
    );
  if (receipts.length !== 1)
    throw new Error(
      "Há recibos duplicados para a mesma saída. Reconcilie o histórico antes de substituir a operação.",
    );
  if (receipts[0].receiptVerified !== true)
    throw new PositionExitResolutionPending(
      "Aguardando um recibo verificado da saída confirmada.",
    );
  const receipt = receipts[0];
  if (
    !safe(receipt.slot) ||
    receipt.slot !== status.slot ||
    receipt.action !== op.input.action ||
    (op.input.pool && receipt.pool !== op.input.pool) ||
    (op.input.position && receipt.position !== op.input.position) ||
    confirmed.some(
      (step) =>
        step.metrics?.confirmedSlot !== undefined &&
        step.metrics.confirmedSlot !== status.slot,
    )
  )
    throw new Error(
      "O recibo da saída diverge da assinatura finalizada, pool ou posição. Reconcilie o histórico.",
    );
}

/** Provably carries no signature: none recorded, never sent, and every
 * signature slot of its bytes empty (unreadable bytes prove nothing). */
function neverSigned(step: TxStep) {
  if (step.signature) return false;
  try {
    validateUnsigned(step);
    return true;
  } catch {
    return false;
  }
}

/** A weaker proof than the one below, for a wait whose only reason is what
 * may still land (position-exit `conflict`): no signed byte of `op` can land
 * any more, because every attempt that may carry a signature has a
 * blockhash expired at the finalized height. Whether such an attempt ever
 * landed is NOT proven (the provider's history may no longer reach it):
 * what did land is on chain, in any read of the position. One finalized
 * read, no history. Throws PositionExitResolutionPending while an attempt
 * can still land, and an Error when that cannot be told. */
export async function assertPositionExitAttemptsLapsed(
  op: Operation,
  connection: Pick<Connection, "getEpochInfo"> = rpc(),
): Promise<void> {
  const attempts = [...op.steps, ...(op.previousAttempts || [])].filter(
    (step) => !neverSigned(step),
  );
  if (!attempts.length) return;
  const finalized = await connection.getEpochInfo("finalized");
  const height = finalized?.blockHeight;
  if (!safe(height))
    throw new Error(
      "Altura finalizada indisponível para comprovar que as assinaturas da operação expiraram.",
    );
  for (const step of attempts) {
    if (!safe(step.lastValidBlockHeight) || step.lastValidBlockHeight < 1)
      throw new Error(
        "A validade de uma assinatura da operação não está registrada.",
      );
    // A confirmation not finalized yet is no exception: its fork may be
    // dropped and the same bytes land again until they expire.
    if (height <= step.lastValidBlockHeight)
      throw new PositionExitResolutionPending(
        "Uma assinatura da operação ainda pode confirmar. Aguarde sua expiração finalizada.",
      );
  }
}

/** Before replacing an operation, prove that EVERY signature is settled.
 * This does not execute, discard, cancel or mutate any operation. The caller
 * must retain confirmed work and preserve its receipts when creating a child. */
export async function assertPositionExitAttemptsResolved(
  op: Operation,
  connection: PositionExitResolutionConnection = rpc(),
): Promise<void> {
  const attempts = [...op.steps, ...(op.previousAttempts || [])];
  const signed = new Map<string, TxStep[]>();
  for (const step of attempts) {
    if (!step.signature) {
      validateUnsigned(step);
      continue;
    }
    const group = signed.get(step.signature) || [];
    group.push(step);
    signed.set(step.signature, group);
  }
  if (!signed.size) return;
  const floor = contextFloor(op);
  if (!safe(floor))
    throw new Error("O contexto da operação de saída está incompleto.");
  // Never reuse polling caches for an expiration decision. Read finality BEFORE
  // status history so a subsequent null is from a bank covering that evidence.
  // Height and slot of one bank: two reads can reach two nodes.
  const finalized = await connection.getEpochInfo("finalized");
  const finalizedHeight = finalized?.blockHeight;
  const finalizedSlot = finalized?.absoluteSlot;
  if (!safe(finalizedHeight) || !safe(finalizedSlot))
    throw new Error(
      "Altura ou slot finalizado indisponível para resolver as assinaturas da saída.",
    );
  const signatures = [...signed.keys()];
  const statuses = new Map<string, SignatureStatus | null>();
  let context = Math.max(finalizedSlot, floor);
  for (let start = 0; start < signatures.length; start += 256) {
    const batch = signatures.slice(start, start + 256);
    const result = await connection.getSignatureStatuses(batch, {
      searchTransactionHistory: true,
    });
    if (
      !result ||
      !Array.isArray(result.value) ||
      result.value.length !== batch.length ||
      !safe(result.context?.slot)
    )
      throw new Error(
        "O RPC retornou um histórico incompleto das assinaturas da saída.",
      );
    if (result.context.slot < context)
      throw new PositionExitResolutionPending(
        "O RPC ainda não alcançou o estado finalizado necessário para resolver a saída.",
      );
    context = result.context.slot;
    for (let index = 0; index < batch.length; index++) {
      const status = result.value[index];
      validateStatus(status);
      if (status && status.slot > result.context.slot)
        throw new Error(
          "O RPC retornou uma assinatura posterior ao contexto consultado.",
        );
      statuses.set(batch[index], status);
    }
  }
  const absent: TxStep[] = [];
  for (const [signature, group] of signed) {
    const status = statuses.get(signature)!;
    if (status) {
      if (status.confirmationStatus !== "finalized")
        throw new PositionExitResolutionPending(
          "Uma assinatura da saída ainda aguarda finalização. Nenhuma nova tentativa foi autorizada.",
        );
      if (status.err === null) confirmedReceipt(op, signature, status, group);
      else if (group.some((step) => step.status === "confirmed"))
        throw new Error(
          "Uma etapa registrada como confirmada consta como falha na rede. Reconcilie o histórico da saída.",
        );
      continue;
    }
    if (group.some((step) => step.status === "confirmed"))
      throw new Error(
        "O RPC não comprovou uma assinatura registrada como confirmada. Preserve a operação e reconcilie o histórico.",
      );
    for (const step of group) {
      if (!safe(step.lastValidBlockHeight))
        throw new Error(
          "A validade de uma assinatura da saída não está registrada.",
        );
      if (finalizedHeight <= step.lastValidBlockHeight)
        throw new PositionExitResolutionPending(
          "Uma assinatura da saída ainda pode confirmar. Aguarde sua expiração finalizada antes de substituir a operação.",
        );
      absent.push(step);
    }
  }
  if (!absent.length) return;
  // Query retention after status history; either pruning bound can invalidate
  // a null. Mutable minContextSlot/confirmation slots are NOT historical floors.
  const [firstAvailableBlock, minimumLedgerSlot] = await Promise.all([
    connection.getFirstAvailableBlock(),
    connection.getMinimumLedgerSlot(),
  ]);
  if (!safe(firstAvailableBlock) || !safe(minimumLedgerSlot))
    throw new Error(
      "O RPC não informou a cobertura do histórico necessário para resolver a saída.",
    );
  for (const step of absent) {
    const immutableFloor =
      step.buildContextSlot ?? op.reshapePreview?.snapshotSlot;
    if (
      !safe(immutableFloor) ||
      immutableFloor < 1 ||
      firstAvailableBlock > immutableFloor ||
      minimumLedgerSlot > immutableFloor
    )
      throw new Error(
        "O RPC não comprova a ausência da assinatura desde a preparação. Use histórico completo e preserve esta operação.",
      );
    if (immutableFloor > finalizedSlot)
      throw new PositionExitResolutionPending(
        "O snapshot da saída ainda não foi alcançado pelo estado finalizado. Aguarde antes de substituir a operação.",
      );
  }
}
