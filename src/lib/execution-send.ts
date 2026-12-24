import { measureRpc, rpcMeasurementSnapshot } from "./rpc-measurement";
import { VersionedTransaction } from "@solana/web3.js";
import {
  sendDeliveryTransaction,
  sendDeliveryBundle,
  rebroadcastInterval,
} from "./transaction-delivery";
import { watchSignature } from "./transaction-observer";
import { superviseJitoBundle } from "./jito-rejection";
import {
  assertSimulationContext,
  contextFloor,
  contextOptions,
  pollingBlockHeight,
  proveExpired,
  expiryEntry,
} from "./transaction-rpc";
import { assertDepositFunding } from "./operation-funding";
import {
  checkSigningWindow,
  readSigningHeight,
  sendUntil,
} from "./blockhash-window";
import { standaloneSwap } from "./signed-batch-policy";
import { rpc } from "./meteora";
import { logSwallowed } from "./diagnostic-log";
import { operationScope, withLogContext } from "./log-context";
import { noteSimulationRefusal } from "./operation-log";
import {
  assertAtomicZapQuoteFresh,
  authorizeAtomicZapBroadcast,
  markAtomicZapQuoteExpired,
} from "./atomic-zap-expiry";
import { get, replace } from "./store";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { assertOperationQuote } from "./auto-grid-guard";
import { canZapBroadcast } from "./zap-out";
import { jupiterFetch } from "./jupiter-budget";
import { simulationRefusal } from "./protective-sale";
import type { Operation } from "./types";
import {
  singleShotRefusal,
  canFollowBroadcast,
  jitoRpcFanout,
  operationLogScope,
  required,
  simulateStep,
  transactionStatus,
  validateSignedTransaction,
} from "./execution-common";
import { aggregateStatus, reconcile } from "./execution-reconcile";
import {
  advanceOpeningBatch,
  assertNotCancelled,
  deliveryHooks,
  prepareOpeningBatch,
} from "./execution-batch";

export function prepareNext(...args: Parameters<typeof prepareNextScoped>) {
  return withLogContext(operationScope(args[0]), () =>
    prepareNextScoped(...args),
  );
}
async function prepareNextScoped(
  id: string,
  wallet: string,
): Promise<Operation> {
  let op = required(
    (await get<Operation>("operation", id, wallet)) ?? undefined,
    "Operação",
  );
  assertNotCancelled(op);
  const singleShot = singleShotRefusal(op.input.action);
  if (singleShot) throw new Error(singleShot);
  const { reservePositionExecution } = await import("./position-command");
  await reservePositionExecution(op);
  if (
    op.input.action === "open" ||
    op.input.action === "reshape" ||
    op.input.exitRuleId
  )
    return prepareOpeningBatch(id, wallet);
  op = await reconcile(op);
  assertNotCancelled(op);
  const before = structuredClone(op);
  const index = op.steps.findIndex((s) => s.status !== "confirmed");
  if (index < 0) return op;
  const step = op.steps[index];
  if (step.signature && step.status !== "expired" && step.status !== "failed")
    throw new Error(
      "A etapa ainda pode confirmar. Aguarde a verificação da rede antes de outra assinatura.",
    );
  if (step.signature && step.status === "failed")
    throw new Error(
      "Esta transação falhou on-chain. Revise o estado e prepare uma nova operação.",
    );
  if (step.status === "expired" && step.signature) {
    // An "expired" observation is not proof: re-verify (finalized height
    // first, then full history) before discarding the signature.
    const [verdict] = await proveExpired(rpc(), [expiryEntry(step)]);
    if (verdict !== "expired") {
      if (verdict && !verdict.err) {
        step.status = transactionStatus(verdict, 0, step.lastValidBlockHeight);
        step.error = undefined;
        if (step.status === "confirmed") {
          step.metrics = { ...step.metrics, confirmedSlot: verdict.slot };
          op.executionMinContextSlot = Math.max(
            op.executionMinContextSlot ?? 0,
            verdict.slot,
          );
        }
      } else if (verdict?.err) {
        // Failed only once confirmed; processed, it is still on its way.
        step.status = transactionStatus(verdict, 0, step.lastValidBlockHeight);
        if (step.status === "failed") step.error = JSON.stringify(verdict.err);
      } else step.status = "unknown"; // Keep observing until proven.
      op.status = aggregateStatus(op);
      if (!(await replace("operation", id, wallet, before, op)))
        throw new Error(
          "A operação foi atualizada enquanto a revisão era preparada. Consulte o histórico.",
        );
      if (step.status === "confirmed") return prepareNext(id, wallet);
      if (step.status === "failed")
        throw new Error(
          "Esta transação falhou on-chain. Revise o estado e prepare uma nova operação.",
        );
      if (step.status === "submitted") return op;
      throw new Error(
        "A assinatura anterior ainda precisa ser conferida. Aguarde a rede antes de outra assinatura.",
      );
    }
    op.previousAttempts ??= [];
    if (!op.previousAttempts.some((s) => s.signature === step.signature))
      op.previousAttempts.push(structuredClone(step));
  }
  if (step.status === "expired") {
    step.signature = undefined;
    step.status = "ready";
    step.error = undefined;
  }
  if (op.input.action === "swap")
    throw new Error("A cotação do swap deve ser refeita em uma nova operação.");
  assertAtomicZapQuoteFresh(op);
  await assertDepositFunding(op, rpc());
  if (op.details.v1Execution)
    throw new Error("Retome o lote V1 pelo cofre local.");
  await simulateStep(op, index);
  checkSigningWindow(
    rpc(),
    op,
    [step],
    "wallet",
    await readSigningHeight(rpc(), op, [step]),
  );
  op.status = index > 0 ? "partial" : "review";
  if (!(await replace("operation", id, wallet, before, op)))
    throw new Error(
      "A operação foi atualizada enquanto a revisão era preparada. Consulte o histórico.",
    );
  return op;
}
export function submit(...args: Parameters<typeof submitMeasured>) {
  return withLogContext(operationScope(args[0]), () =>
    measureRpc(() => submitMeasured(...args)),
  );
}
async function submitMeasured(
  id: string,
  wallet: string,
  signed: string,
  recoveryOnly = false,
  options: {
    beforeBroadcast?: () => void;
    signMs?: number;
    walletApprovalMs?: number;
  } = {},
) {
  const op = required(
    (await get<Operation>("operation", id, wallet)) ?? undefined,
    "Operação",
  );
  if (op.details.v1Execution)
    throw new Error("O lote V1 exige execução pelo cofre local.");
  assertNotCancelled(op);
  assertOperationQuote(op);
  const { reservePositionExecution } = await import("./position-command");
  await reservePositionExecution(op);
  if (op.input.action === "open")
    throw new Error(
      "Assine a abertura completa em uma única solicitação à carteira.",
    );
  const before = structuredClone(op);
  if (recoveryOnly && op.recovery?.state !== "running")
    throw new Error("Recuperação interrompida.");
  const index = op.steps.findIndex((s) => s.status !== "confirmed");
  if (index < 0) return op;
  const step = op.steps[index];
  if (step.signature) return reconcile(op);
  assertAtomicZapQuoteFresh(op);
  if (new Date(op.expiresAt).getTime() < Date.now())
    throw new Error("Revisão expirada. Atualize o plano antes de assinar.");
  if (step.simulation !== "passed")
    throw new Error("Esta etapa precisa ser simulada antes da assinatura.");
  const { raw, signature } = validateSignedTransaction(
    step.transaction,
    signed,
    wallet,
  );
  if (!(await canZapBroadcast(op)))
    throw new Error("Zap Out interrompido. Nenhum novo swap foi enviado.");
  const c = rpc();
  const [, reading] = await Promise.all([
    assertDepositFunding(op, c),
    readSigningHeight(c, op, [step]),
  ]);
  const jupiterRpc = op.delivery?.jupiterSubmission === "rpc-v2";
  if (op.input.action === "swap" || jupiterRpc) {
    const simulationStarted = performance.now();
    const simulation = await rpc().simulateTransaction(
      VersionedTransaction.deserialize(raw),
      { sigVerify: true, commitment: "confirmed", ...contextOptions(op, step) },
    );
    assertSimulationContext(simulation, contextFloor(op, step));
    if (simulation.value.err) {
      noteSimulationRefusal(
        jupiterRpc ? "before-send" : "swap-before-send",
        simulation.value,
        {
          operation: op,
          step,
          slot: simulation.context?.slot,
        },
      );
      throw new Error(
        `${jupiterRpc ? "Transação recusada" : "Swap recusado"} antes do envio: ${simulationRefusal(simulation.value.err, simulation.value.logs)}`,
      );
    }
    step.metrics = {
      ...step.metrics,
      simulationMs: Math.round(performance.now() - simulationStarted),
      unitsConsumed: simulation.value.unitsConsumed,
      simulationSlot: simulation.context.slot,
      provider: jupiterRpc ? "jupiter" : "jupiter-execute",
      bytes: raw.length,
    };
  }
  assertAtomicZapQuoteFresh(op);
  checkSigningWindow(c, op, [step], "signed", reading);
  step.signature = signature;
  step.transaction = signed;
  step.status = "submitted";
  step.parallelRpc = jitoRpcFanout(op);
  step.submittedAt = new Date().toISOString();
  step.lastBroadcastAt = step.submittedAt;
  step.broadcastAttempts = 1;
  op.status = "executing";
  op.metrics = {
    ...op.metrics,
    startedAt: op.metrics?.startedAt ?? new Date().toISOString(),
    ...(op.input.zapOut && op.metrics?.schemaVersion === 1
      ? { workflowStartedAt: op.metrics.workflowStartedAt ?? step.submittedAt }
      : {}),
    ...(options.signMs !== undefined ? { signMs: options.signMs } : {}),
    ...(options.walletApprovalMs !== undefined
      ? { walletApprovalMs: options.walletApprovalMs }
      : {}),
  };
  if (!(await replace("operation", id, wallet, before, op)))
    return required(
      (await get<Operation>("operation", id, wallet)) ?? undefined,
      "Operação",
    );
  const latest = await get<Operation>("operation", id, wallet);
  if (latest?.cancelledAt) return latest;
  if (!(await canZapBroadcast(op))) return op;
  if (!(await canFollowBroadcast(op))) return op;
  const submitted = structuredClone(op);
  const sendStarted = performance.now();
  // Subscribe before the bytes leave (a fast landing would be missed).
  watchSignature(rpc(), step.signature!, op.id);
  try {
    options.beforeBroadcast?.();
    await authorizeAtomicZapBroadcast(op, [step], submitted);
    if (!(await canFollowBroadcast(op)) || !(await canZapBroadcast(op)))
      return op;
    if (op.input.action === "swap") {
      // Its own first send: no resend of it while this one waits for
      // Jupiter's answer (resendStandaloneSwap).
      swapFirstSends.add(op.id);
      const result = await jupiterExecute(
        signed,
        String(op.details.requestId),
      ).finally(() => swapFirstSends.delete(op.id));
      if (result.status === "Failed") {
        step.status = "unknown";
        step.error = String(
          result.error ||
            "Jupiter não confirmou. Verificando a assinatura na rede.",
        );
      }
    } else {
      // Same delivery as batches: no RPC-side retries (maxRetries 0, still
      // preflighted); rebroadcastPending resends identical bytes until expiry.
      // Its hooks too: a cancel, a pause or a lapsed blockhash while the
      // bytes waited in the provider's queue (Jito) stops the send.
      const result = await sendDeliveryTransaction(
        signed,
        signature,
        rpc(),
        op.delivery,
        jupiterRpc ? step.metrics?.simulationSlot : undefined,
        deliveryHooks(op, [step], submitted),
        { parallelRpc: step.parallelRpc },
      );
      if (op.delivery?.transport === "jito" && result) {
        op.details.lastBundleId = result;
        step.bundleId = result;
      }
    }
  } catch (e) {
    if (!markAtomicZapQuoteExpired(step, e)) {
      step.status = "unknown";
      step.error =
        e instanceof Error ? e.message : "Resposta de envio desconhecida.";
    } else op.status = "failed";
  }
  step.metrics = {
    ...step.metrics,
    sendMs: Math.round(performance.now() - sendStarted),
    rpc: rpcMeasurementSnapshot(),
  };
  if (await replace("operation", id, wallet, submitted, op)) return op;
  // Written while the send waited (an observation of the same signature by
  // the signed-batch loop): what the send learned goes on top of it, never
  // lost. Jupiter's answer included, unless the signature is settled.
  const written = required(
    (await get<Operation>("operation", id, wallet)) ?? undefined,
    "Operação",
  );
  const seen = written.steps[index];
  if (
    seen?.signature !== step.signature ||
    !["submitted", "unknown"].includes(seen.status)
  )
    return written;
  const merged = structuredClone(written);
  const mine = merged.steps[index];
  if (step.status === "unknown") mine.status = "unknown";
  if (step.error) mine.error = step.error;
  if (step.bundleId) mine.bundleId = step.bundleId;
  if (op.details.lastBundleId)
    merged.details.lastBundleId = op.details.lastBundleId;
  mine.metrics = { ...mine.metrics, ...step.metrics };
  if (op.status === "failed") merged.status = "failed";
  return (await replace("operation", id, wallet, written, merged))
    ? merged
    : required(
        (await get<Operation>("operation", id, wallet)) ?? undefined,
        "Operação",
      );
}
// Called after a status observation in this same cycle. Do not look up the same
// signature again before advancing/rebroadcasting an already approved batch.
export function advanceApprovedOperation(
  ...args: Parameters<typeof advanceApprovedOperationScoped>
) {
  return withLogContext(operationLogScope(args[0]), () =>
    advanceApprovedOperationScoped(...args),
  );
}
async function advanceApprovedOperationScoped(
  op: Operation,
  observedHeight?: number,
) {
  if (op.cancelledAt) return op;
  return rebroadcastPending(await advanceOpeningBatch(op, observedHeight));
}
async function rebroadcastPending(op: Operation) {
  if (op.details.parallelOpening) {
    // Reuse the existing single-packet retransmission guard for each independent
    // signature without changing the persisted operation/intent order.
    for (const step of op.steps) {
      if (!step.signature || !["submitted", "unknown"].includes(step.status))
        continue;
      if (
        Date.now() -
          Date.parse(step.lastBroadcastAt || step.submittedAt || "") <
        rebroadcastInterval(step.broadcastAttempts || 1, op.delivery?.transport)
      )
        continue;
      if ((await pollingBlockHeight(rpc())) > sendUntil(step) || op.cancelledAt)
        continue;
      const before = structuredClone(op);
      step.lastBroadcastAt = new Date().toISOString();
      step.broadcastAttempts = (step.broadcastAttempts || 1) + 1;
      if (!(await replace("operation", op.id, op.wallet, before, op)))
        return (await get<Operation>("operation", op.id, op.wallet))!;
      try {
        await sendDeliveryTransaction(
          step.transaction,
          step.signature,
          rpc(),
          op.delivery,
          step.metrics?.simulationSlot,
          { beforeSend: deliveryHooks(op, [step]).beforeSend },
          { parallelRpc: step.parallelRpc },
        );
      } catch (error) {
        logSwallowed("execution:rebroadcastPending", error);
        /* The next observation resolves the same signature. */
      }
    }
    return op;
  }
  // A swap goes again only as the exact Jupiter order it was signed for
  // (rebroadcastSwap), and only a standalone one: a Zap Out's or an isolated
  // sale's has its own sender.
  if (op.input.action === "swap") {
    if (standaloneSwap(op) && !op.cancelledAt && op.status !== "completed")
      resendStandaloneSwap(op);
    return op;
  }
  // Jito status polls run between same-bytes rebroadcasts. A Failed bundle
  // is quarantined (no rebroadcast) and, once proven not landed, released
  // to the renewal path; see jito-rejection.ts for the ordered proof.
  if (op.delivery?.transport === "jito" && op.status !== "completed") {
    const supervised = await superviseJitoBundle(op, rpc());
    if (supervised) return supervised;
  }
  const step = op.steps.find((s) => s.status !== "confirmed");
  if (
    op.cancelledAt ||
    op.status === "completed" ||
    !step?.signature ||
    !["submitted", "unknown"].includes(step.status) ||
    step.bundleQuarantinedAt ||
    Date.now() - Date.parse(step.lastBroadcastAt || step.submittedAt || "") <
      rebroadcastInterval(step.broadcastAttempts || 1, op.delivery?.transport)
  )
    return op;
  // Rebroadcast identical bytes, preserving the signature. Never replace an
  // uncertain transaction while it can still land on-chain.
  const c = rpc();
  if (op.bundle && op.delivery?.transport === "jito")
    return rebroadcastJitoBundle(op, c);
  if ((await pollingBlockHeight(c, "confirmed")) > sendUntil(step)) return op;
  const before = structuredClone(op);
  step.broadcastAttempts = (step.broadcastAttempts || 1) + 1;
  step.lastBroadcastAt = new Date().toISOString();
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return required(
      (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
      "Operação",
    );
  const reserved = structuredClone(op);
  const latest = await get<Operation>("operation", op.id, op.wallet);
  if (latest?.cancelledAt) return latest;
  if (!(await canFollowBroadcast(op))) return op;
  try {
    const result = await sendDeliveryTransaction(
      step.transaction,
      step.signature!,
      c,
      op.delivery,
      op.details.optimizedExecution ||
        op.delivery?.jupiterSubmission === "rpc-v2"
        ? step.metrics?.simulationSlot
        : undefined,
      deliveryHooks(op, [step]),
      { parallelRpc: step.parallelRpc },
    );
    // Same bytes keep the same bundle id; record it if the first send failed.
    if (op.delivery?.transport === "jito" && !step.bundleId && result)
      step.bundleId = result;
  } catch {
    step.error =
      "Reenvio sem confirmação. Mantendo a mesma assinatura e verificando a rede.";
  }
  if (!(await replace("operation", op.id, op.wallet, reserved, op)))
    return required(
      (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
      "Operação",
    );
  return op;
}

async function rebroadcastJitoBundle(
  op: Operation,
  connection: ReturnType<typeof rpc>,
) {
  const bundle = op.bundle!;
  if (bundle.quarantinedAt) return op;
  const selected = bundle.indices.map((index) => op.steps[index]);
  // Never unbundle, fan out or re-sign a partially observed bundle. Every
  // signature must settle/expire before the remaining queue can be rebuilt.
  if (
    selected.some(
      (s, index) =>
        !s ||
        s.signature !== bundle.signatures[index] ||
        !["submitted", "unknown"].includes(s.status),
    )
  )
    return op;
  if (
    Date.now() - Date.parse(bundle.lastBroadcastAt) <
    rebroadcastInterval(bundle.attempts, "jito")
  )
    return op;
  if (
    (await pollingBlockHeight(connection, "confirmed")) >
    Math.min(...selected.map(sendUntil))
  )
    return op;
  const before = structuredClone(op);
  bundle.attempts++;
  bundle.lastBroadcastAt = new Date().toISOString();
  selected.forEach((s) => {
    s.broadcastAttempts = bundle.attempts;
    s.lastBroadcastAt = bundle.lastBroadcastAt;
  });
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  const latest = await get<Operation>("operation", op.id, op.wallet);
  if (latest?.cancelledAt) return latest;
  if (!(await canFollowBroadcast(op))) return op;
  const reserved = structuredClone(op);
  try {
    bundle.id = await sendDeliveryBundle(
      selected.map((s) => s.transaction),
      op.delivery!,
      deliveryHooks(op, selected),
    );
  } catch {
    selected.forEach((s) => {
      s.error = "Reenvio do mesmo bundle. Conferindo todas as assinaturas.";
    });
  }
  if (!(await replace("operation", op.id, op.wallet, reserved, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  return op;
}
async function jupiterExecute(
  signedTransaction: string,
  requestId: string,
): Promise<Record<string, unknown>> {
  const r = await jupiterFetch(
    `${serverEnv().JUPITER_API_URL}/swap/v2/execute`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": runtimeSettings().jupiterApiKey,
      },
      body: JSON.stringify({ signedTransaction, requestId }),
      signal: AbortSignal.timeout(25000),
    },
    { origin: "execute" },
  );
  if (!r.ok) void r.body?.cancel().catch(() => {});
  const body: unknown = r.ok ? await r.json().catch(() => null) : null;
  if (!r.ok || !body || typeof body !== "object")
    throw new Error(
      "Jupiter não confirmou o envio. Consulte a assinatura antes de cotar novamente.",
    );
  return body as Record<string, unknown>;
}
/** Standalone swaps whose resend runs here now. Jupiter's execute waits for
 * the landing (up to 25 s): never inside the worker's loop, which sends the
 * other approved batches every second; one resend of a swap at a time. */
const swapResends = new Set<string>();
/** Standalone swaps whose first send (submit) waits for Jupiter here. */
const swapFirstSends = new Set<string>();
/** Sends of a standalone swap's order at most, the first one included: a
 * lost request is sent again a few times, never every 3 s until its
 * blockhash lapses (Jupiter's execute quota is shared with the sales). */
const SWAP_SENDS_MAX = 4;
function resendStandaloneSwap(op: Operation) {
  if (
    swapResends.has(op.id) ||
    swapFirstSends.has(op.id) ||
    (op.steps[0]?.broadcastAttempts ?? 1) >= SWAP_SENDS_MAX
  )
    return;
  swapResends.add(op.id);
  void rebroadcastSwap(op)
    // Lost or refused: the next observation resolves the same signature.
    .catch(
      (error) => (
        logSwallowed("execution:resendStandaloneSwap", error),
        undefined
      ),
    )
    .finally(() => swapResends.delete(op.id));
}
// Reuse the exact Jupiter order/requestId/signature. A lost provider response
// never authorizes quotation of a second swap while the first can still land.
export function rebroadcastSwap(
  ...args: Parameters<typeof rebroadcastSwapScoped>
) {
  return withLogContext(operationLogScope(args[0]), () =>
    rebroadcastSwapScoped(...args),
  );
}
async function rebroadcastSwapScoped(
  op: Operation,
  beforeBroadcast?: () => void,
) {
  const step = op.steps[0];
  if (
    op.input.action !== "swap" ||
    op.cancelledAt ||
    !step?.signature ||
    !["submitted", "unknown"].includes(step.status) ||
    Date.now() - Date.parse(step.lastBroadcastAt || step.submittedAt || "") <
      3000
  )
    return op;
  if (!(await canZapBroadcast(op))) return op;
  if ((await rpc().getBlockHeight("confirmed")) > sendUntil(step)) return op;
  const before = structuredClone(op);
  step.lastBroadcastAt = new Date().toISOString();
  step.broadcastAttempts = (step.broadcastAttempts || 1) + 1;
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  if (!(await canZapBroadcast(op))) return op;
  beforeBroadcast?.();
  await jupiterExecute(step.transaction, String(op.details.requestId));
  return op;
}
