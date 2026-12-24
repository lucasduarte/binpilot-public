import { createHash } from "node:crypto";
import { get } from "./store";
import { operationScope, withLogContext } from "./log-context";
import type { Operation } from "./types";
import { isTpLadderWithdrawal } from "./fees-above-policy";
import { assertVaultUnlocked, signVaultTransactions } from "./server-wallet";
import {
  assertAtomicZapQuoteFresh,
  atomicZapSigningScope,
} from "./atomic-zap-expiry";
import { assertJupiterSwapTransaction, swapLimits } from "./jupiter-swap-guard";
import { rpc } from "./meteora";
import { canPositionExitBroadcast } from "./position-exit-access";
import { refreshFullReshape } from "./reshape-refresh";
import {
  isRefreshableReshapeFailure,
  reshapeRetryEnabled,
} from "./reshape-build-retry";
import { reshapeEpisodeJobs } from "./reshape-episode-access";
import {
  startRecovery,
  recoveryStatus,
  operationIntent,
} from "./operation-recovery";
import { LIMIT_ORDER_NEEDS_REVIEW } from "./execution-common";
import { checkSigningWindow, readSigningHeight } from "./blockhash-window";
import {
  prepareOpeningBatch,
  submitOpeningBatch,
  submit,
  reconcile,
} from "./execution";

export function reviewHash(op: Operation) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        intent: operationIntent(op),
        summary: op.summary,
        details: op.details,
        reshapePreview: op.reshapePreview,
        reshapeContinuation: op.reshapeContinuation,
        steps: op.steps.map((s) => ({
          label: s.label,
          reshapeBlock: s.reshapeBlock,
        })),
      }),
    )
    .digest("hex");
}
export function presentOperations(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map(presentOperations);
  const record = data as Record<string, unknown>;
  if (record.id && record.wallet && record.input && Array.isArray(record.steps))
    return {
      ...reshapeEpisodeStatus(recoveryStatus(data as Operation)),
      reviewHash: reviewHash(data as Operation),
    };
  if (Array.isArray(record.operations))
    return { ...record, operations: record.operations.map(presentOperations) };
  return data;
}
/** A reshape in blocks recorded as running with no job of this process
 * behind it (the engine restarted and did not take it up): shown as stopped,
 * with the resume. The stored record is not changed. */
function reshapeEpisodeStatus(op: Operation): Operation {
  const episode = op.reshapeEpisode;
  if (
    !episode ||
    op.cancelledAt ||
    episode.state !== "running" ||
    reshapeEpisodeJobs().has(op.id)
  )
    return op;
  return {
    ...op,
    reshapeEpisode: {
      ...episode,
      state: "paused",
      message:
        "A redistribuição em blocos não está ativa neste servidor. Desbloqueie o cofre e toque em Retomar o resto.",
    },
  };
}
export function executeStoredOperation(
  ...args: Parameters<typeof executeStoredOperationScoped>
) {
  return withLogContext(operationScope(args[0]), () =>
    executeStoredOperationScoped(...args),
  );
}
async function executeStoredOperationScoped(
  id: string,
  wallet: string,
  grant: string,
  expectedHash: string,
  beforeBatchSign?: () => Promise<void>,
) {
  assertVaultUnlocked(grant, wallet);
  let op = await get<Operation>("operation", id, wallet);
  if (!op) throw new Error("Operação não encontrada.");
  if (!(await canPositionExitBroadcast(op)))
    throw new Error(
      "Saída automática pausada ou em andamento. Use o controle TP/SL da posição para retomar.",
    );
  const { assertExitProtection } = await import("./exit-preview");
  assertExitProtection(op);
  if (op.cancelledAt)
    throw new Error(
      "Operação cancelada. Prepare uma nova operação para continuar.",
    );
  if (reviewHash(op) !== expectedHash)
    throw new Error("A operação mudou. Atualize e revise antes de executar.");
  // The owner's reshape in blocks with one profile: its plan holds no
  // transaction; its job builds and sends each block after the one before
  // it landed (reshape-episode.ts). A start or "Retomar o resto".
  if (op.reshapeEpisode) {
    const { runReshapeEpisode } = await import("./reshape-episode");
    return runReshapeEpisode(op, grant);
  }
  if (op.status === "completed") {
    if (op.input.zapOut && op.zapOut?.state !== "completed") {
      const { resumeZapOut } = await import("./zap-out");
      return startRecovery(await resumeZapOut(op), grant);
    }
    return op;
  }
  const next = op.steps.find((s) => s.status !== "confirmed");
  if (
    next?.signature &&
    !["expired", "failed"].includes(next.status) &&
    next.submittedAt
  )
    return startRecovery(await reconcile(op), grant);
  if (op.input.action === "burn") {
    // Burning dust (dust-burn.ts): one transaction, signed once right after
    // its plan, never renewed nor re-signed. Its own guard, not the swap's.
    const step = op.steps[0];
    if (
      op.steps.length !== 1 ||
      !step ||
      step.signature ||
      step.status !== "ready" ||
      step.simulation !== "passed" ||
      Date.parse(op.expiresAt) < Date.now()
    )
      throw new Error(
        "A queima de poeira precisa de uma nova revisão. Faça uma nova varredura.",
      );
    const signStarted = performance.now();
    const { assertDustBurnBeforeSign } = await import("./dust-burn-io");
    await assertDustBurnBeforeSign(op, wallet);
    checkSigningWindow(
      rpc(),
      op,
      [step],
      "vault",
      await readSigningHeight(rpc(), op, [step]),
    );
    const [signed] = await signVaultTransactions(
      grant,
      wallet,
      [step.transaction],
      undefined,
      { burn: true },
    );
    assertVaultUnlocked(grant, wallet);
    return submit(id, wallet, signed, false, {
      signMs: Math.round(performance.now() - signStarted),
    });
  }
  if (op.input.action === "limit-order") {
    // "📈 Venda na rede" (limit-sale.ts): one transaction, signed once right
    // after its plan, never renewed nor re-signed. Its own guard, then the
    // vault's policy under the `limitOrder` scope; the order account (a key
    // the vault derived at the plan) co-signs a placement.
    const step = op.steps[0];
    const intent = op.input.limitOrder;
    if (
      op.steps.length !== 1 ||
      !step ||
      !intent ||
      step.signature ||
      step.status !== "ready" ||
      step.simulation !== "passed" ||
      Date.parse(op.expiresAt) < Date.now()
    )
      throw new Error(LIMIT_ORDER_NEEDS_REVIEW);
    const signStarted = performance.now();
    const { assertLimitOrderBeforeSign } = await import("./limit-sale-io");
    await assertLimitOrderBeforeSign(op, wallet);
    checkSigningWindow(
      rpc(),
      op,
      [step],
      "vault",
      await readSigningHeight(rpc(), op, [step]),
    );
    const [signed] = await signVaultTransactions(
      grant,
      wallet,
      [step.transaction],
      intent.order,
      { limitOrder: true },
    );
    assertVaultUnlocked(grant, wallet);
    return submit(id, wallet, signed, false, {
      signMs: Math.round(performance.now() - signStarted),
    });
  }
  if (op.input.action !== "swap") {
    let prepared: Operation | undefined;
    let intent = operationIntent(op);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // The click authorizes this position/range/preset, not stale token
        // quantities. Reuse only a freshly simulated, unsigned candidate; the
        // preparation below still simulates it against current chain state.
        op = await refreshFullReshape(op, { reuseFresh: attempt === 0 });
        intent = operationIntent(op);
        prepared = await prepareOpeningBatch(id, wallet, {
          deferChecksUntilSigned: op.input.action !== "reshape",
          vaultSigner: true,
        });
        break;
      } catch (error) {
        const staleReshape =
          !op.steps.some((s) => s.signature || s.status === "confirmed") &&
          isRefreshableReshapeFailure(op.input, error);
        if (!staleReshape || attempt === 2) throw error;
      }
    }
    if (!prepared) throw new Error("Não foi possível preparar a operação.");
    if (intent !== operationIntent(prepared))
      throw new Error("As instruções mudaram. Revise o plano novamente.");
    if (
      prepared.status === "completed" ||
      prepared.steps.some(
        (s) =>
          s.submittedAt &&
          !["confirmed", "failed", "expired"].includes(s.status),
      )
    )
      return startRecovery(prepared, grant);
    const signStarted = performance.now();
    assertAtomicZapQuoteFresh(prepared);
    if (!(await canPositionExitBroadcast(prepared)))
      throw new Error(
        "TP/SL pausado ou outra saída automática está em andamento.",
      );
    if (
      isTpLadderWithdrawal(prepared) &&
      (!beforeBatchSign ||
        prepared.steps.some(
          (s) => s.status === "confirmed" || s.submittedAt || s.signature,
        ))
    )
      throw new Error(
        "A retirada da escada exige revalidação pelo serviço. Confira as etapas já enviadas.",
      );
    await beforeBatchSign?.();
    const signed = await signVaultTransactions(
      grant,
      wallet,
      prepared.steps
        .filter((s) => s.status !== "confirmed")
        .map((s) => s.transaction),
      prepared.input.position,
      // An atomic Zap Out's only transaction: its swap leg was composed
      // under the Jupiter route checks or the DLMM route guard
      // (atomic-zap.ts, dlmm-sale-guard.ts), its Zap held to that route.
      prepared.details.v1Execution === true
        ? { v1Operation: prepared }
        : atomicZapSigningScope(prepared),
    );
    assertVaultUnlocked(grant, wallet);
    return startRecovery(
      await submitOpeningBatch(id, wallet, signed, false, {
        deferChecksUntilSigned: true,
        signMs: Math.round(performance.now() - signStarted),
      }),
      grant,
      reshapeRetryEnabled() &&
        prepared.input.action === "reshape" &&
        !beforeBatchSign &&
        signed.length === 1
        ? signed[0]
        : undefined,
    );
  }
  const step = op.steps.find((s) => s.status !== "confirmed");
  if (
    !step ||
    step.signature ||
    step.simulation !== "passed" ||
    Date.parse(op.expiresAt) < Date.now()
  )
    throw new Error("Atualize a revisão desta etapa antes de executar.");
  const signStarted = performance.now();
  if (!(await canPositionExitBroadcast(op)))
    throw new Error(
      "TP/SL pausado ou outra saída automática está em andamento.",
    );
  // The stored bytes are checked again right before the key touches them,
  // route arguments against the reviewed quote in the details.
  await assertJupiterSwapTransaction(
    step.transaction,
    swapLimits(op.input, wallet, op.details),
    rpc(),
  );
  checkSigningWindow(
    rpc(),
    op,
    [step],
    "vault",
    await readSigningHeight(rpc(), op, [step]),
  );
  const [signed] = await signVaultTransactions(
    grant,
    wallet,
    [step.transaction],
    undefined,
    { swap: true },
  );
  assertVaultUnlocked(grant, wallet);
  return startRecovery(
    await submit(id, wallet, signed, false, {
      signMs: Math.round(performance.now() - signStarted),
    }),
    grant,
  );
}
