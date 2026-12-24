import { timingSafeEqual, createPublicKey, verify } from "node:crypto";
import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { localTransactionFee } from "./transaction-codec";
import { assertV1Execution, decodeV1Wire } from "./transaction-v1-wire";
import { simulateWhenSynced, optimizeStep } from "./transaction-optimization";
import {
  contextFloor,
  contextOptions,
  SimulationRejected,
} from "./transaction-rpc";
import { rpc } from "./meteora";
import { operationScope } from "./log-context";
import { noteSimulationRefusal } from "./operation-log";
import {
  assertAtomicZapQuoteFresh,
  atomicZapExpiresAt,
} from "./atomic-zap-expiry";
import { deliveryTuning, serverEnv } from "./runtime-config";
import { canReshapeBlockBroadcast } from "./reshape-episode-access";
import { canFollowBroadcast as canRangeFollowBroadcast } from "./range-follow-access";
import { canPositionExitBroadcast } from "./position-exit-access";
import type { Operation, TxStep } from "./types";

// Single Jito transactions also broadcast through the RPC (persisted on the
// step before the first send; see TxStep.parallelRpc).
export const jitoRpcFanout = (op: Operation) => {
  if (op.delivery?.transport !== "jito") return undefined;
  try {
    return deliveryTuning().jitoRpcFanout || undefined;
  } catch {
    return undefined;
  }
};
// Shared by initial sends, provider queues, bundles and recovery rebroadcasts.
export async function canFollowBroadcast(op: Operation) {
  return (
    (await canPositionExitBroadcast(op)) &&
    (await canRangeFollowBroadcast(op)) &&
    // A block of the owner's "Redistribuir por blocos": only while its
    // episode's job runs and links it (reshape-episode-access.ts).
    (await canReshapeBlockBroadcast(op))
  );
}
export function sameMessage(expected: Uint8Array, actual: Uint8Array) {
  return (
    expected.length === actual.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
  );
}
export function validateSignedTransaction(
  reviewed: string,
  signed: string,
  wallet: string,
  operation?: Operation,
) {
  const raw = Buffer.from(signed, "base64");
  if (raw.length > (raw[0] === 0x81 ? 4096 : 1232))
    throw new Error("Transação acima do limite da Solana.");
  const expected = VersionedTransaction.deserialize(
    Buffer.from(reviewed, "base64"),
  );
  const tx = VersionedTransaction.deserialize(raw);
  const v1 = expected.version === 1;
  if (
    tx.version !== expected.version ||
    (operation?.details.v1Execution === true &&
      (reviewed === operation.steps[0]?.transaction) !== v1)
  )
    throw new Error("A versão da transação não corresponde à revisão.");
  if (v1) {
    if (
      !operation?.localExecution ||
      operation.steps[0]?.transaction !== reviewed
    )
      throw new Error("V1 exige uma abertura ou depósito autorizado no cofre.");
    assertV1Execution(operation, reviewed);
  }
  const message = v1 ? decodeV1Wire(signed).message : tx.message.serialize();
  const expectedMessage = v1
    ? decodeV1Wire(reviewed).message
    : expected.message.serialize();
  if (!sameMessage(expectedMessage, message))
    throw new Error("A transação assinada não corresponde à revisão.");
  if (tx.message.staticAccountKeys[0].toBase58() !== wallet)
    throw new Error("Carteira pagadora diferente da sessão.");
  for (let i = 0; i < tx.message.header.numRequiredSignatures; i++) {
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        tx.message.staticAccountKeys[i].toBuffer(),
      ]),
      format: "der",
      type: "spki",
    });
    if (!verify(null, Buffer.from(message), key, tx.signatures[i]))
      throw new Error("A transação precisa de todas as assinaturas válidas.");
  }
  return { raw, tx, signature: bs58.encode(tx.signatures[0]) };
}
export function transactionStatus(
  status: { err: unknown; confirmationStatus?: string | null } | null,
  height: number,
  validHeight: number,
): TxStep["status"] {
  const settled =
    status?.confirmationStatus === "confirmed" ||
    status?.confirmationStatus === "finalized";
  // A failure only in a processed block is not the outcome yet: that block
  // may be dropped, and the same signature land (and succeed) in another
  // one. Final only once confirmed; until then it is still on its way.
  if (status?.err) return settled ? "failed" : "submitted";
  if (settled) return "confirmed";
  if (!status && height > validHeight) return "expired";
  return status ? "submitted" : "unknown";
}
// Malformed/empty env values fall back to safe defaults (never NaN).
export const planTtlMs = () => serverEnv().PLAN_TTL_SECONDS * 1000;
/** Log scope of the code working on `op`: its lines and quotes carry the
 * operation, its Zap Out parent, the rule that originated it and the
 * position. */
export function operationLogScope(op: Operation) {
  // Never throws: it runs before the scoped function validates `op`.
  return {
    ...operationScope(op?.id),
    ...(typeof op?.details?.zapParentId === "string"
      ? { parent: op.details.zapParentId }
      : {}),
    rule: op?.input?.exitRuleId ?? op?.input?.followRuleId,
    position: op?.input?.position,
    pool: op?.input?.pool,
  };
}
/** A dust burn (dust-burn.ts) is signed once, right after its own plan
 * (server-execution.ts): no path here renews its bytes for a new signature. */
export const BURN_NEEDS_REVIEW =
  "A queima de poeira precisa de uma nova revisão. Faça uma nova varredura.";
export const LIMIT_ORDER_NEEDS_REVIEW =
  "A venda na rede precisa de uma nova revisão. Prepare de novo.";
/** Its own planner, signed once right after its review, never renewed,
 * re-signed nor sent by the generic batch (the dust burn, the venda na
 * rede): the message that refuses anything else, or undefined. */
export function singleShotRefusal(action: string) {
  return action === "burn"
    ? BURN_NEEDS_REVIEW
    : action === "limit-order"
      ? LIMIT_ORDER_NEEDS_REVIEW
      : undefined;
}
export function required<T>(v: T | undefined, label: string): T {
  if (v === undefined || v === null)
    throw new Error(`Campo obrigatório: ${label}.`);
  return v;
}
export async function simulateStep(
  operation: Operation,
  index: number,
  freshBlock?: { blockhash: string; lastValidBlockHeight: number },
  measured?: { unitsConsumed: number; slot: number },
) {
  assertAtomicZapQuoteFresh(operation);
  if (operation.details.atomicZap)
    operation.expiresAt = new Date(
      atomicZapExpiresAt(operation, Date.now() + planTtlMs()),
    ).toISOString();
  const step = operation.steps[index],
    c = rpc();
  const tx = VersionedTransaction.deserialize(
    Buffer.from(step.transaction, "base64"),
  );
  if (!freshBlock) step.blockhashReadAt = new Date().toISOString();
  const block =
    freshBlock ??
    (await c.getLatestBlockhash({
      commitment: "confirmed",
      ...contextOptions(operation, step),
    }));
  tx.message.recentBlockhash = block.blockhash;
  step.transaction = Buffer.from(
    new VersionedTransaction(tx.message).serialize(),
  ).toString("base64");
  step.blockhash = block.blockhash;
  step.lastValidBlockHeight = block.lastValidBlockHeight;
  if (operation.details.optimizedExecution) {
    await optimizeStep(operation, step, c, measured);
    assertAtomicZapQuoteFresh(operation);
    step.simulation = "passed";
    return;
  }
  const sim = await simulateWhenSynced(
    () =>
      c.simulateTransaction(tx, {
        sigVerify: false,
        commitment: "confirmed",
        ...contextOptions(operation, step),
      }),
    contextFloor(operation, step),
  );
  if (sim.value.err) {
    noteSimulationRefusal("build", sim.value, {
      operation,
      step,
      slot: sim.context?.slot,
    });
    throw new SimulationRejected(
      `Simulação recusada: ${JSON.stringify(sim.value.err)}. ${sim.value.logs?.slice(-3).join(" ") || ""}`,
      sim.value.err,
      sim.value.logs,
    );
  }
  step.feeLamports =
    localTransactionFee(tx.message) ??
    ((await c.getFeeForMessage(tx.message)).value || 0);
  step.simulation = "passed";
  operation.expiresAt = new Date(
    atomicZapExpiresAt(operation, Date.now() + planTtlMs()),
  ).toISOString();
  assertAtomicZapQuoteFresh(operation);
}
// Read from the shared registry (operation-recovery imports this module).
export const recoveryJobActive = (id: string) =>
  !!(
    globalThis as { binpilotRecoveryJobs?: Map<string, unknown> }
  ).binpilotRecoveryJobs?.has(id);
