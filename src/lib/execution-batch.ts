import { measureRpc, rpcMeasurementSnapshot } from "./rpc-measurement";
import { lateBundleReporter } from "./jito-late-bundle";
import {
  blocksRemaining,
  checkSigningWindow,
  readSigningHeight,
  requiredBlockMargin,
} from "./blockhash-window";
import { VersionedTransaction } from "@solana/web3.js";
import { assertV1Execution, refreshV1Wire } from "./transaction-v1-wire";
import { simulateV1Wire, v1SimulationError } from "./transaction-v1-simulation";
import { V1PreviewError } from "./transaction-v1-error";
import { transactionFee, localTransactionFee } from "./transaction-codec";
import { simulateWhenSynced, optimizeStep } from "./transaction-optimization";
import {
  renewalTip,
  rewriteJitoTip,
  sendDeliveryTransaction,
  sendDeliveryBundle,
  simulateDeliveryBundle,
} from "./transaction-delivery";
import { watchSignature } from "./transaction-observer";
import { broadcastSuspended } from "./jito-rejection";
import {
  assertSimulationContext,
  contextFloor,
  contextOptions,
  SimulationRejected,
  pollingBlockHeight,
  proveExpired,
  expiryEntry,
  RpcContextLag,
} from "./transaction-rpc";
import { assertDepositFunding } from "./operation-funding";
import { rpc, programId } from "./meteora";
import { checkReshapeSimulation } from "./reshape-bin-check";
import { logSwallowed } from "./diagnostic-log";
import { operationScope, withLogContext } from "./log-context";
import { noteSimulationRefusal } from "./operation-log";
import {
  assertAtomicZapQuoteFresh,
  atomicZapExpiresAt,
  authorizeAtomicZapBroadcast,
  markAtomicZapQuoteExpired,
} from "./atomic-zap-expiry";
import { get, replace } from "./store";
import { runtimeSettings } from "./runtime-config";
import {
  assertOperationQuote,
  assertUsdcOpeningAtSubmit,
} from "./auto-grid-guard";
import { canZapBroadcast } from "./zap-out";
import type { Operation, TxStep } from "./types";
import {
  singleShotRefusal,
  canFollowBroadcast,
  jitoRpcFanout,
  operationLogScope,
  planTtlMs,
  recoveryJobActive,
  required,
  transactionStatus,
  validateSignedTransaction,
} from "./execution-common";
import { reconcile } from "./execution-reconcile";

// The persisted openingApproval field also authorizes ordered batches for other
// DLMM actions. Keep its name for compatibility with existing operation history.
/** The plan of the owner's reshape in blocks holds no transaction to
 * prepare or sign: its blocks are built and signed by the vault, one after
 * another (reshape-episode.ts), so an external wallet cannot run it. */
function assertNoReshapeEpisodePlan(op: Operation) {
  if (op.reshapeEpisode)
    throw new Error(
      "A redistribuição em blocos é assinada pelo cofre, um bloco depois do outro: abra o cofre para executá-la.",
    );
}
export function assertNotCancelled(op: Operation) {
  if (op.cancelledAt)
    throw new Error(
      "Operação cancelada. Prepare uma nova operação para continuar.",
    );
}
export function deliveryHooks(
  op: Operation,
  steps: TxStep[],
  baseline?: Operation,
) {
  let queuedFor = 0;
  return {
    onLateBundleId: lateBundleReporter(op, steps),
    onJitoMode: (multiRegion: boolean) => {
      steps.forEach((step, index) => {
        // Never attribute a rebroadcast's speed/policy to the initial send.
        if (step.broadcastAttempts !== 1) return;
        step.metrics = {
          ...step.metrics,
          provider: "jito",
          jitoDispatch: {
            multiRegion,
            parallelRpc: steps.length === 1 && step.parallelRpc === true,
            ...(index > 0 ? { bundleFollower: true } : {}),
          },
        };
      });
    },
    onFirstAccept: (via: "jito" | "rpc", elapsedMs: number) => {
      const head = steps[0];
      const dispatch = head?.metrics?.jitoDispatch;
      if (
        head?.broadcastAttempts === 1 &&
        dispatch &&
        !dispatch.firstAccept &&
        Number.isFinite(elapsedMs) &&
        elapsedMs >= 0
      )
        dispatch.firstAccept = { via, ms: Math.round(elapsedMs) };
    },
    onQueue: (queueMs: number) => {
      queuedFor = queueMs;
      steps.forEach((step) => {
        step.metrics = { ...step.metrics, queueMs };
      });
    },
    beforeSend: async () => {
      const current = await get<Operation>("operation", op.id, op.wallet);
      if (
        !current ||
        current.cancelledAt ||
        !(await canFollowBroadcast(current)) ||
        !(await canZapBroadcast(current))
      )
        throw new Error("Envio interrompido após aguardar o provedor.");
      if (broadcastSuspended(current, steps))
        throw new Error(
          "Envio suspenso: o Jito recusou este bundle. Conferindo as assinaturas antes de renovar.",
        );
      if (
        queuedFor > 250 &&
        (await pollingBlockHeight(rpc(), "confirmed")) >
          Math.min(...steps.map((step) => step.lastValidBlockHeight))
      )
        throw new Error(
          "A validade terminou na fila do provedor. Conferindo antes de renovar.",
        );
      await authorizeAtomicZapBroadcast(op, steps, baseline);
    },
  };
}
/** New tip for a renewal that re-signs steps already broadcast with a dynamic
 * Jito tip, or undefined (no renewal, not dynamic, would not rise, or some
 * remaining message does not end with the reviewed tip). */
async function renewedTip(op: Operation, remaining: TxStep[]) {
  if (
    op.details.v1Execution ||
    op.details.reshape6004Retry === true ||
    op.delivery?.transport !== "jito" ||
    !op.delivery.tipCapLamports ||
    op.details.atomicZap ||
    !remaining.some((step) =>
      op.previousAttempts?.some(
        (attempt) => attempt.index === step.index && !!attempt.submittedAt,
      ),
    )
  )
    return undefined;
  const next = await renewalTip(op.delivery).catch(
    (error) => (logSwallowed("execution:renewedTip", error), undefined),
  );
  if (
    !next ||
    !remaining.every((step) =>
      rewriteJitoTip(
        VersionedTransaction.deserialize(
          Buffer.from(step.transaction, "base64"),
        ).message,
        op.delivery!.tipLamports,
        next.lamports,
      ),
    )
  )
    return undefined;
  return next;
}
/** Compute units of the next dependent transactions, simulated in order in
 * one bank, so that all of them are budgeted and signed together: each one
 * then leaves as soon as its predecessor lands (after the simulation of its
 * exact bytes), with nothing to rebuild or sign again. Undefined when it does
 * not apply or the provider does not answer in time: only an improvement.
 * - An exit of a TP/SL never waits for it, nor trades the priority its own
 *   simulation proves (protective-priority.ts) for an ordinary budget. The
 *   signatures of a reshape or a manual move are replaced only by proof.
 * - With the RPC copy on, two transactions gain nothing from it. */
export async function measureQueue(op: Operation, remaining: TxStep[]) {
  const selected = remaining.slice(0, 5);
  if (
    op.input.action === "reshape" ||
    op.input.exitRuleId ||
    op.input.manualReposition ||
    op.delivery?.transport !== "jito" ||
    (op.details.v1Execution && selected[0].index === 0) ||
    !op.details.optimizedExecution ||
    op.details.parallelOpening ||
    selected.length < (jitoRpcFanout(op) ? 3 : 2)
  )
    return undefined;
  const floor = contextFloor(op);
  const results = await simulateDeliveryBundle(
    selected.map((step) => step.transaction),
    { verifySignatures: false, minContextSlot: floor, timeoutMs: 2000 },
  ).catch((error) => (logSwallowed("execution:measureQueue", error), null));
  if (
    !results?.every(
      (entry) =>
        Number.isSafeInteger(entry.unitsConsumed) && entry.unitsConsumed! > 0,
    )
  )
    return undefined;
  return selected.map((step, index) => ({
    step,
    unitsConsumed: results[index].unitsConsumed!,
    slot: results[index].slot ?? floor,
  }));
}
export function prepareOpeningBatch(
  ...args: Parameters<typeof prepareOpeningBatchMeasured>
) {
  return withLogContext(operationScope(args[0]), () =>
    measureRpc(() => prepareOpeningBatchMeasured(...args)),
  );
}
async function prepareOpeningBatchMeasured(
  id: string,
  wallet: string,
  options: { deferChecksUntilSigned?: boolean; vaultSigner?: boolean } = {},
): Promise<Operation> {
  const prepareStarted = performance.now();
  let op = required(
    (await get<Operation>("operation", id, wallet)) ?? undefined,
    "Operação",
  );
  assertNotCancelled(op);
  assertNoReshapeEpisodePlan(op);
  assertOperationQuote(op);
  if (op.details.v1Execution === true) {
    if (!options.vaultSigner || !options.deferChecksUntilSigned)
      throw new Error("Este plano V1 exige o cofre local.");
    assertV1Execution(op, op.steps[0].transaction);
    if (op.delivery?.transport === "jito" && !jitoRpcFanout(op))
      throw new Error("O envio simultâneo por RPC mudou. Prepare outro plano.");
  }
  // A dollar-world opening not yet signed: the switches and the caps are
  // checked again against what is committed NOW (no-op for everything else).
  await assertUsdcOpeningAtSubmit(op, wallet);
  const { reservePositionExecution } = await import("./position-command");
  await reservePositionExecution(op);
  if (!(await canFollowBroadcast(op)))
    throw new Error(
      "Acompanhamento pausado ou cofre bloqueado. Retome pelo card da posição.",
    );
  if (op.input.action === "swap")
    throw new Error("Swaps exigem uma cotação própria.");
  const singleShot = singleShotRefusal(op.input.action);
  if (singleShot) throw new Error(singleShot);
  op = await reconcile(op, false, { hydrate: !!op.input.exitRuleId });
  assertNotCancelled(op);
  const before = structuredClone(op);
  const remaining = op.steps.filter((s) => s.status !== "confirmed");
  if (!remaining.length) return op;
  if (op.input.exitRuleId || op.input.manualReposition) {
    const { assertPositionExitAttemptsResolved } = await import(
      "./position-exit-resolution"
    );
    await assertPositionExitAttemptsResolved(op);
  }
  const first = remaining[0];
  if (
    first.signature &&
    first.submittedAt &&
    !["expired", "failed"].includes(first.status)
  )
    throw new Error(
      "A abertura já foi assinada. Aguarde a verificação da rede.",
    );
  if (first.status === "failed" && first.submittedAt)
    throw new Error(
      "Uma transação falhou na rede. Confira a posição e prepare uma nova operação.",
    );
  const c = rpc();
  if (first.signature && first.submittedAt) {
    // Recheck even a previously expired attempt: a delayed RPC may now see it.
    const [verdict] = await proveExpired(c, [expiryEntry(first)]);
    if (verdict && verdict !== "expired" && !verdict.err) {
      first.status = transactionStatus(verdict, 0, first.lastValidBlockHeight);
      first.error = undefined;
      await replace("operation", id, wallet, before, op);
      const observed = await reconcile(
        required(
          (await get<Operation>("operation", id, wallet)) ?? undefined,
          "Operação",
        ),
        false,
        { hydrate: false },
      );
      return observed.status === "completed" ||
        observed.steps.find((s) => s.status !== "confirmed")?.submittedAt
        ? observed
        : prepareOpeningBatch(id, wallet, options);
    }
    if (verdict !== "expired") {
      const message =
        "A assinatura anterior ainda precisa ser conferida. Aguarde a rede ou revise a falha no histórico.";
      // No verdict yet (a status node behind the finalized bank, or the
      // blockhash still valid there): a wait on the RPC like any lag
      // (transient-failure), never a failure that stops a protection.
      throw verdict === null ? new RpcContextLag(message) : new Error(message);
    }
    op.previousAttempts ??= [];
    if (!op.previousAttempts.some((s) => s.signature === first.signature))
      op.previousAttempts.push(structuredClone(first));
  }
  if (remaining.slice(1).some((s) => s.submittedAt && s.signature))
    throw new Error(
      "Há outra assinatura pendente neste lote. Confira o histórico antes de retomar.",
    );
  if (op.input.action === "reshape") {
    const { assertStoredReshapeAttemptsResolved } = await import(
      "./reshape-requote"
    );
    await assertStoredReshapeAttemptsResolved(op);
    op.previousAttempts ??= [];
    for (const step of remaining)
      if (
        step.signature &&
        !op.previousAttempts.some(
          (attempt) => attempt.signature === step.signature,
        )
      )
        op.previousAttempts.push(structuredClone(step));
  }
  if (op.input.exitRuleId || op.input.manualReposition) {
    op.previousAttempts ??= [];
    for (const step of remaining)
      if (
        step.signature &&
        !op.previousAttempts.some(
          (attempt) => attempt.signature === step.signature,
        )
      )
        op.previousAttempts.push(structuredClone(step));
  }
  assertAtomicZapQuoteFresh(op);
  // A renewal after a lost Jito auction raises the tip (within the approved
  // cap), together with the 1.5× priority bid of optimizeStep.
  const tipRead = renewedTip(op, remaining);
  // A plan the local signer built moments ago and never signed keeps its
  // blockhash: the build simulation still describes these exact bytes, so
  // the send can skip a second simulateTransaction (recentlySimulated).
  const phase =
    options.vaultSigner || options.deferChecksUntilSigned ? "vault" : "wallet";
  const candidate =
    !!options.deferChecksUntilSigned &&
    !op.previousAttempts?.length &&
    remaining.every(
      (step) =>
        step.status === "ready" &&
        !step.signature &&
        !step.submittedAt &&
        step.blockhash === first.blockhash &&
        step.lastValidBlockHeight === first.lastValidBlockHeight,
    ) &&
    recentlySimulated(op, first);
  // Run the height read alongside a fresh blockhash on the normal path.
  // A recent simulation alone says nothing about the age of its blockhash.
  const readBlock = async () => {
    const blockhashReadAt = new Date().toISOString();
    const block = await c.getLatestBlockhash({
      commitment: "confirmed",
      ...contextOptions(op),
    });
    return { ...block, blockhashReadAt };
  };
  const [tipRaise, reading, fresh] = await Promise.all([
    tipRead,
    readSigningHeight(c, op, remaining),
    candidate ? undefined : readBlock(),
  ]);
  const block =
    fresh ??
    (blocksRemaining(remaining, reading.height) >=
    requiredBlockMargin(c, op, remaining.length, phase) + 10
      ? first
      : await readBlock());
  op.bundle = undefined;
  // Limit fee lookups instead of flooding the RPC with wide ranges. Existing
  // estimates remain valid when only the blockhash changes.
  for (let offset = 0; offset < remaining.length; offset += 3)
    await Promise.all(
      remaining.slice(offset, offset + 3).map(async (step) => {
        const tx = VersionedTransaction.deserialize(
          Buffer.from(step.transaction, "base64"),
        );
        tx.message.recentBlockhash = block.blockhash;
        if (tipRaise) {
          rewriteJitoTip(
            tx.message,
            op.delivery!.tipLamports,
            tipRaise.lamports,
          );
          step.metrics = {
            ...step.metrics,
            tipLamports: tipRaise.lamports,
            tipCapped: tipRaise.capped,
          };
        }
        // Discard signatures from a definitively expired, uncompleted batch only.
        step.transaction =
          tx.version === 1
            ? refreshV1Wire(step.transaction, block.blockhash)
            : Buffer.from(
                new VersionedTransaction(tx.message).serialize(),
              ).toString("base64");
        step.blockhash = block.blockhash;
        step.lastValidBlockHeight = block.lastValidBlockHeight;
        step.blockhashReadAt = block.blockhashReadAt;
        step.minContextSlot = contextFloor(op, step) || undefined;
        step.signature = undefined;
        step.submittedAt = undefined;
        step.lastBroadcastAt = undefined;
        step.broadcastAttempts = undefined;
        if (step.metrics) delete step.metrics.jitoDispatch;
        step.error = undefined;
        step.status = "ready";
        step.simulation = "pending";
        if (!step.feeLamports)
          step.feeLamports =
            localTransactionFee(tx.message) ??
            (await transactionFee(c, tx.message));
      }),
    );
  if (tipRaise) {
    // The review shows the tips actually signed: confirmed steps keep theirs,
    // every renewed step now carries the raised one.
    const previous = op.delivery!.tipLamports;
    const total = Number(op.details.tipTotalLamports);
    op.details.tipTotalLamports =
      (Number.isSafeInteger(total) ? total : previous * op.steps.length) +
      remaining.length * (tipRaise.lamports - previous);
    op.details.tipPerTransactionLamports = tipRaise.lamports;
    if (tipRaise.capped) op.details.tipCapped = true;
    else delete op.details.tipCapped;
    op.delivery = {
      ...op.delivery!,
      tipLamports: tipRaise.lamports,
      tipCapped: tipRaise.capped,
    };
  }
  const measuredQueue = options.deferChecksUntilSigned
    ? measureQueue(op, remaining)
    : undefined;
  // Only the in-process signer opts into deferral. Its submission always checks
  // fresh funding and simulates the exact signed bytes immediately before send.
  // Public preparation keeps the standalone unsigned preview simulation.
  if (
    options.deferChecksUntilSigned &&
    op.details.optimizedExecution &&
    !(op.details.v1Execution && first.index === 0) &&
    (!first.metrics?.optimizedAt ||
      first.metrics.measuredInQueue ||
      Date.now() - Date.parse(first.metrics.optimizedAt) > 15000)
  )
    await optimizeStep(op, first, c);
  if (options.deferChecksUntilSigned) {
    op.localExecution = true;
    if (op.details.parallelOpening) {
      for (let offset = 0; offset < remaining.length; offset += 3)
        await Promise.all(
          remaining
            .slice(offset, offset + 3)
            .filter((step) => step !== first)
            .map((step) => optimizeStep(op, step, c)),
        );
    }
    const measured = await measuredQueue;
    if (measured)
      // The first keeps the budget of its own simulation, made just above:
      // it is sent without another one (recentlySimulated). The others are
      // independent (fee samples, local fee): no ordering. One that cannot be
      // budgeted here is refreshed after its predecessor lands, as always.
      await Promise.all(
        measured.map(async ({ step, unitsConsumed, slot }) => {
          if (step === first && recentlySimulated(op, first)) return;
          try {
            await optimizeStep(op, step, c, { unitsConsumed, slot });
            if (step !== first) step.metrics!.measuredInQueue = true;
            step.simulation = "passed";
          } catch (error) {
            logSwallowed("execution:prepareOpeningBatchMeasured", error);
          }
        }),
      );
  }
  if (!options.deferChecksUntilSigned) {
    // A wallet approves these bytes as they are: no job re-signs them.
    for (const step of remaining) delete step.metrics?.measuredInQueue;
    await assertDepositFunding(op, c);
    const pool =
      op.input.action === "reshape" &&
      op.details.reshapeAtomic === true &&
      remaining.length === 1
        ? required(op.input.pool, "Pool")
        : undefined;
    const floor = Math.max(
      contextFloor(op, first),
      pool ? (first.metrics?.simulationSlot ?? 0) : 0,
    );
    const sim = await simulateWhenSynced(
      () =>
        c.simulateTransaction(
          VersionedTransaction.deserialize(
            Buffer.from(first.transaction, "base64"),
          ),
          {
            sigVerify: false,
            commitment: "confirmed",
            ...(floor ? { minContextSlot: floor } : {}),
            ...(pool
              ? { accounts: { encoding: "base64" as const, addresses: [pool] } }
              : {}),
          },
        ),
      floor,
    );
    if (sim.value.err) {
      noteSimulationRefusal("prepare-batch", sim.value, {
        operation: op,
        step: first,
        slot: sim.context?.slot,
      });
      throw new SimulationRejected(
        `Simulação recusada: ${JSON.stringify(sim.value.err)}. ${sim.value.logs?.slice(-8).join(" ") || ""}`,
        sim.value.err,
        sim.value.logs,
      );
    }
    if (pool) {
      first.minContextSlot = await checkReshapeSimulation(
        c,
        pool,
        programId,
        op.details.activeId,
        sim.context.slot,
        sim.value.accounts,
      );
    }
    first.simulation = "passed";
  }
  checkSigningWindow(c, op, remaining, phase, reading);
  op.metrics = {
    ...op.metrics,
    prepareMs: Math.round(performance.now() - prepareStarted),
    rpcPrepare: rpcMeasurementSnapshot(),
  };
  op.openingApproval = "prepared";
  op.status = op.steps.some((s) => s.status === "confirmed")
    ? "partial"
    : "review";
  op.expiresAt = new Date(
    atomicZapExpiresAt(op, Date.now() + planTtlMs()),
  ).toISOString();
  assertAtomicZapQuoteFresh(op);
  if (!(await replace("operation", id, wallet, before, op)))
    throw new Error(
      "A operação mudou durante a preparação. Atualize o histórico.",
    );
  return op;
}

export function submitOpeningBatch(
  ...args: Parameters<typeof submitOpeningBatchScoped>
) {
  return withLogContext(operationScope(args[0]), () =>
    submitOpeningBatchScoped(...args),
  );
}
async function submitOpeningBatchScoped(
  id: string,
  wallet: string,
  signed: string[],
  recoveryOnly = false,
  options: {
    deferChecksUntilSigned?: boolean;
    signMs?: number;
    walletApprovalMs?: number;
  } = {},
) {
  const op = required(
    (await get<Operation>("operation", id, wallet)) ?? undefined,
    "Operação",
  );
  assertNotCancelled(op);
  assertNoReshapeEpisodePlan(op);
  assertOperationQuote(op);
  // The last check before the first signature is sent (see prepareOpeningBatch).
  await assertUsdcOpeningAtSubmit(op, wallet);
  const { reservePositionExecution } = await import("./position-command");
  await reservePositionExecution(op);
  if (op.input.action === "swap")
    throw new Error("Swaps exigem uma cotação própria.");
  const singleShot = singleShotRefusal(op.input.action);
  if (singleShot) throw new Error(singleShot);
  if (recoveryOnly && op.recovery?.state !== "running")
    throw new Error("Recuperação interrompida.");
  if (op.openingApproval === "signed") return reconcile(op);
  assertAtomicZapQuoteFresh(op);
  if (
    op.openingApproval !== "prepared" ||
    new Date(op.expiresAt).getTime() < Date.now()
  )
    throw new Error("Revisão expirada. Prepare a abertura novamente.");
  const remaining = op.steps.filter((s) => s.status !== "confirmed");
  if (
    !remaining.length ||
    signed.length !== remaining.length ||
    signed.length > 64 ||
    remaining.some((s) => s.status !== "ready" || s.signature) ||
    (remaining[0].simulation !== "passed" && !options.deferChecksUntilSigned)
  )
    throw new Error(
      "O lote não corresponde às transações pendentes da revisão.",
    );
  // Validate the entire batch before persisting or broadcasting any transaction.
  if (
    op.details.v1Execution &&
    (!options.deferChecksUntilSigned || !op.localExecution)
  )
    throw new Error("Este plano V1 exige o cofre local.");
  const validated = remaining.map((step, i) =>
    validateSignedTransaction(step.transaction, signed[i], wallet, op),
  );
  const connection = rpc();
  const [, reading] = await Promise.all([
    assertDepositFunding(op, connection),
    readSigningHeight(connection, op, remaining),
  ]);
  assertAtomicZapQuoteFresh(op);
  const before = structuredClone(op);
  checkSigningWindow(connection, op, remaining, "signed", reading);
  remaining.forEach((step, i) => {
    step.transaction = signed[i];
    step.signature = validated[i].signature;
    step.status = "signed";
  });
  op.openingApproval = "signed";
  op.status = "executing";
  op.metrics = {
    ...op.metrics,
    startedAt: op.metrics?.startedAt ?? new Date().toISOString(),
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
  return advanceOpeningBatch(op, reading.height);
}

export function advanceOpeningBatch(
  ...args: Parameters<typeof advanceOpeningBatchMeasured>
) {
  return withLogContext(operationLogScope(args[0]), () =>
    measureRpc(() => advanceOpeningBatchMeasured(...args)),
  );
}
// Some providers put a program refusal in a JSON-RPC error. Return the
// same terminal decision as for value.err. Only transient outages propagate
// to the ordinary signed-batch retry path.
async function checkSignedV1(op: Operation, step: TxStep, endpoint: string) {
  try {
    assertV1Execution(op, step.transaction);
  } catch {
    return new V1PreviewError(
      "invalid",
      "Plano V1 inválido.",
      "invalid:decode",
    );
  }
  const routeAvailable = () =>
    op.delivery?.transport !== "jito" || !!jitoRpcFanout(op);
  const routeChanged = () =>
    new V1PreviewError(
      "unsupported",
      "A rota RPC do plano V1 mudou. Nada foi enviado.",
    );
  if (!routeAvailable()) return routeChanged();
  try {
    const response = await simulateV1Wire(
      endpoint,
      step.transaction,
      Math.max(contextFloor(op, step), step.metrics?.simulationSlot ?? 0),
      true,
      AbortSignal.timeout(4000),
    );
    if (!routeAvailable()) return routeChanged();
    if (response.value.err) {
      noteSimulationRefusal("before-send", response.value, {
        operation: op,
        step,
        slot: response.context.slot,
      });
      return v1SimulationError(response.value);
    }
    return response;
  } catch (error) {
    if (
      error instanceof V1PreviewError &&
      ["rejected", "limit", "unsupported", "invalid"].includes(error.reason)
    )
      return error;
    throw error;
  }
}
async function advanceOpeningBatchMeasured(
  op: Operation,
  observedHeight?: number,
): Promise<Operation> {
  if (
    op.cancelledAt ||
    op.input.action === "swap" ||
    op.openingApproval !== "signed"
  )
    return op;
  // Submitted signatures reconcile/rebroadcast elsewhere with identical bytes.
  // An unsent signed transaction still needs its original quote to be fresh.
  if (op.steps.some((step) => step.status === "signed" && !step.submittedAt))
    assertAtomicZapQuoteFresh(op);
  if (op.details.parallelOpening) return advanceParallelOpening(op);
  // An uncertain, expired or failed predecessor always blocks subsequent deposits.
  const step = op.steps.find((s) => s.status !== "confirmed");
  if (!step || step.status !== "signed") return op;
  if (
    op.bundle &&
    op.bundle.indices.every((index) => op.steps[index]?.status === "confirmed")
  ) {
    const previous = structuredClone(op);
    op.bundle = undefined;
    if (!(await replace("operation", op.id, op.wallet, previous, op)))
      return required(
        (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
        "Operação",
      );
  }
  const before = structuredClone(op);
  const c = rpc();
  // Budgeted with the queue or not, a successor leaves only by the hand of
  // this operation's recovery job: a paused recovery or an engine restart
  // must not go on by itself.
  const withoutJob =
    !!step.metrics?.measuredInQueue && !recoveryJobActive(op.id);
  if (
    !withoutJob &&
    op.input.action !== "reshape" &&
    op.delivery?.transport === "jito" &&
    !(op.details.v1Execution && step.index === 0) &&
    op.details.optimizedExecution
  ) {
    const bundled = await advanceJitoBundle(op, c, observedHeight);
    if (bundled) return bundled;
  }
  // Locally approved queues tune each unsent successor after its predecessor
  // lands. External signers retain their reviewed, conservative CU budgets.
  // TP/SL also retains the signed budget: exact-byte simulation below lets a
  // withdrawal successor advance without waiting for its signature to expire.
  // The recovery job re-signs such a successor once its predecessor lands
  // (operation-recovery.ts). With no job of this process on it (the engine
  // restarted), it is never sent as signed, but it still expires: a step left
  // "signed" for ever would keep the operation in flight with no notice.
  let unsentSuccessor = false;
  if (
    op.details.optimizedExecution &&
    !op.input.exitRuleId &&
    (op.localExecution || op.recovery?.state === "running") &&
    (withoutJob || !step.metrics?.optimizedAt)
  ) {
    if (recoveryJobActive(op.id)) return op;
    unsentSuccessor = true;
  }
  const v1 = op.details.v1Execution === true && step.index === 0;
  let height = observedHeight;
  if (unsentSuccessor) {
    height ??= await c
      .getBlockHeight("confirmed")
      .catch(
        (error) => (
          logSwallowed("execution:advanceOpeningBatchMeasured#1", error),
          undefined
        ),
      );
    // Still valid, or no height read: left as signed, as before.
    if (height === undefined || height <= step.lastValidBlockHeight) return op;
  }
  try {
    if (
      (height ?? (await c.getBlockHeight("confirmed"))) >
      step.lastValidBlockHeight
    ) {
      step.status = "expired";
      step.error =
        "O lote expirou antes deste envio. Atualize e assine somente as transações restantes.";
    } else if (recentlySimulated(op, step)) {
      // Signatures were verified locally (validateSignedTransaction) and these
      // exact instructions just simulated (optimizeStep, before the final
      // budget) at the same blockhash and context floor. The send below
      // skips that preflight (and drops minContextSlot with it).
      assertAtomicZapQuoteFresh(op);
      step.metrics = {
        ...step.metrics,
        provider: op.delivery?.transport ?? "rpc",
      };
      step.simulation = "passed";
      step.status = "submitted";
      step.parallelRpc = jitoRpcFanout(op);
      step.submittedAt = new Date().toISOString();
      step.lastBroadcastAt = step.submittedAt;
      step.broadcastAttempts = 1;
      step.error = undefined;
    } else {
      const simulationStarted = performance.now();
      const sim = v1
        ? await checkSignedV1(op, step, c.rpcEndpoint)
        : await c.simulateTransaction(
            VersionedTransaction.deserialize(
              Buffer.from(step.transaction, "base64"),
            ),
            {
              sigVerify: true,
              commitment: "confirmed",
              ...contextOptions(op, step),
            },
          );
      if (!(sim instanceof V1PreviewError))
        assertSimulationContext(sim, contextFloor(op, step));
      if (sim instanceof V1PreviewError) {
        step.status = "failed";
        step.error =
          "Simulação recusada antes do envio: " +
          (sim.code?.includes(":custom:")
            ? sim.message
            : (sim.code ?? sim.message));
      } else if (sim.value.err) {
        noteSimulationRefusal("before-send", sim.value, {
          operation: op,
          step,
          slot: sim.context?.slot,
        });
        step.status = "failed";
        step.error = `Simulação recusada antes do envio: ${JSON.stringify(sim.value.err)}. ${sim.value.logs?.slice(-8).join(" ") || ""}`;
      } else {
        assertAtomicZapQuoteFresh(op);
        step.metrics = {
          ...step.metrics,
          unitsConsumed: sim.value.unitsConsumed,
          simulationSlot: sim.context.slot,
          simulationMs: Math.round(performance.now() - simulationStarted),
          provider: op.delivery?.transport ?? "rpc",
        };
        step.simulation = "passed";
        step.status = "submitted";
        step.parallelRpc = jitoRpcFanout(op);
        step.submittedAt = new Date().toISOString();
        step.lastBroadcastAt = step.submittedAt;
        step.broadcastAttempts = 1;
        step.error = undefined;
      }
    }
  } catch (e) {
    logSwallowed("execution:advanceOpeningBatchMeasured#2", e);
    // RPC outage before broadcast: retain the approved bytes and retry safely.
    if (!markAtomicZapQuoteExpired(step, e))
      step.error =
        e instanceof Error ? e.message : "Não foi possível consultar a rede.";
  }
  step.metrics = { ...step.metrics, rpc: rpcMeasurementSnapshot() };
  op.status = op.steps.some((s) => s.status === "confirmed")
    ? "partial"
    : ["expired", "failed"].includes(step.status)
      ? "failed"
      : "executing";
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return required(
      (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
      "Operação",
    );
  if (step.status !== "submitted") return op;
  // Subscribe before the bytes leave: a fast confirmation must not land
  // between the send and a later registration.
  if (op.details.optimizedExecution) watchSignature(c, step.signature!, op.id);
  // Cancellation can win after the send reservation but before broadcasting.
  const latest = await get<Operation>("operation", op.id, op.wallet);
  if (latest?.cancelledAt) return latest;
  if (!(await canFollowBroadcast(op))) return op;
  const submitted = structuredClone(op);
  const sendStarted = performance.now();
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
      deliveryHooks(op, [step], submitted),
      { parallelRpc: step.parallelRpc },
    );
    if (op.delivery?.transport === "jito" && result) {
      op.details.lastBundleId = result;
      step.bundleId = result;
    }
    step.metrics = {
      ...step.metrics,
      sendMs: Math.round(performance.now() - sendStarted),
    };
  } catch (e) {
    if (!markAtomicZapQuoteExpired(step, e)) {
      step.status = "unknown";
      step.error =
        e instanceof Error ? e.message : "Resposta de envio desconhecida.";
    } else op.status = "failed";
  }
  step.metrics = { ...step.metrics, rpc: rpcMeasurementSnapshot() };
  if (!(await replace("operation", op.id, op.wallet, submitted, op)))
    return required(
      (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
      "Operação",
    );
  return op;
}

// ~20 slots at the 200 ms target: an own simulation this recent (same instructions,
// same blockhash, at/after the current context floor) stands in for the
// pre-send simulation. External measurements never qualify.
const RECENT_SIMULATION_MS = 4000;
export function recentlySimulated(op: Operation, step: TxStep) {
  // V1 must pass a signature-verifying simulation of the exact wire bytes.
  if (op.details.v1Execution && step.index === 0) return false;
  // Jupiter RPC skips preflight. Require a simulation with the final budget
  // and the exact signed bytes, even with a recent sizing simulation.
  if (op.delivery?.jupiterSubmission === "rpc-v2") return false;
  const optimizedAt = Date.parse(step.metrics?.optimizedAt || "");
  const age = Date.now() - optimizedAt;
  const slot = step.metrics?.simulationSlot;
  if (
    !op.details.optimizedExecution ||
    !Number.isFinite(optimizedAt) ||
    age < 0 ||
    age > RECENT_SIMULATION_MS ||
    !Number.isSafeInteger(slot) ||
    slot! < contextFloor(op, step) ||
    !step.metrics?.simulationBlockhash ||
    step.metrics.simulationBlockhash !== step.blockhash
  )
    return false;
  try {
    return (
      VersionedTransaction.deserialize(Buffer.from(step.transaction, "base64"))
        .message.recentBlockhash === step.blockhash
    );
  } catch {
    return false;
  }
}
async function advanceParallelOpening(op: Operation): Promise<Operation> {
  if (op.steps.some((step) => ["failed", "expired"].includes(step.status)))
    return op;
  const selected = op.steps
    .filter((step) => step.status === "signed" && !step.submittedAt)
    .slice(0, 3);
  if (
    !selected.length ||
    ((op.localExecution || op.recovery?.state === "running") &&
      selected.some((step) => !step.metrics?.optimizedAt))
  )
    return op;
  const c = rpc();
  if (
    (await pollingBlockHeight(c)) >
    Math.min(...selected.map((step) => step.lastValidBlockHeight))
  )
    return op;
  const before = structuredClone(op);
  const simulations = await Promise.allSettled(
    selected.map(async (step) => {
      const started = performance.now();
      const result = await c.simulateTransaction(
        VersionedTransaction.deserialize(
          Buffer.from(step.transaction, "base64"),
        ),
        {
          commitment: "confirmed",
          sigVerify: true,
          ...contextOptions(op, step),
        },
      );
      assertSimulationContext(result, contextFloor(op, step));
      return { result, elapsed: Math.round(performance.now() - started) };
    }),
  );
  // Prove every selected independent deposit can execute before reserving any
  // of this group. Each includes SDK idempotent init/resize and its own wrap.
  for (const [index, simulated] of simulations.entries()) {
    if (simulated.status === "rejected") throw simulated.reason;
    if (simulated.value.result.value.err) {
      noteSimulationRefusal("parallel-opening", simulated.value.result.value, {
        operation: op,
        step: selected[index],
        slot: simulated.value.result.context?.slot,
      });
      selected[index].status = "failed";
      selected[index].error =
        `Simulação recusada: ${JSON.stringify(simulated.value.result.value.err)}.`;
      op.status = op.steps.some((step) => step.status === "confirmed")
        ? "partial"
        : "failed";
      if (!(await replace("operation", op.id, op.wallet, before, op)))
        return (await get<Operation>("operation", op.id, op.wallet))!;
      return op;
    }
  }
  const now = new Date().toISOString();
  assertAtomicZapQuoteFresh(op);
  selected.forEach((step, index) => {
    const simulation = (
      simulations[index] as PromiseFulfilledResult<{
        result: {
          context: { slot: number };
          value: { unitsConsumed?: number };
        };
        elapsed: number;
      }>
    ).value;
    step.status = "submitted";
    step.parallelRpc = jitoRpcFanout(op);
    step.submittedAt = step.lastBroadcastAt = now;
    step.broadcastAttempts = 1;
    step.simulation = "passed";
    step.metrics = {
      ...step.metrics,
      provider: op.delivery?.transport ?? "rpc",
      simulationMs: simulation.elapsed,
      unitsConsumed: simulation.result.value.unitsConsumed,
      simulationSlot: simulation.result.context.slot,
    };
  });
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  const reserved = structuredClone(op);
  for (const step of selected) watchSignature(c, step.signature!, op.id);
  await Promise.all(
    selected.map(async (step) => {
      const started = performance.now();
      try {
        await sendDeliveryTransaction(
          step.transaction,
          step.signature!,
          c,
          op.delivery,
          step.metrics?.simulationSlot,
          deliveryHooks(op, [step], reserved),
          { parallelRpc: step.parallelRpc },
        );
        step.error = undefined;
      } catch (error) {
        step.status = "unknown";
        step.error =
          error instanceof Error
            ? error.message
            : "Resposta de envio desconhecida.";
      }
      step.metrics = {
        ...step.metrics,
        sendMs: Math.round(performance.now() - started),
      };
    }),
  );
  // One shared RPC scope for the group. Recording it on every member would
  // multiply the cost of the parallel simulations by the number of sends.
  selected[0].metrics = {
    ...selected[0].metrics,
    rpc: rpcMeasurementSnapshot(),
  };
  if (!(await replace("operation", op.id, op.wallet, reserved, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  return op;
}

async function advanceJitoBundle(
  op: Operation,
  connection: ReturnType<typeof rpc>,
  observedHeight?: number,
): Promise<Operation | null> {
  const first = op.steps.findIndex((s) => s.status !== "confirmed");
  if (
    first < 0 ||
    op.steps[first].status !== "signed" ||
    // A bundle travels through Jito alone: one that loses its auction only
    // ends with the blockhash. With "Enviar também pelo RPC" on, each
    // transaction goes through both paths instead, one after another.
    jitoRpcFanout(op) ||
    !runtimeSettings().bundleSimulationRpc
  )
    return null;
  const selected = op.steps.slice(first, first + 5);
  if (
    selected.length < 2 ||
    selected.some((s) => s.status !== "signed" || s.submittedAt) ||
    ((op.localExecution || op.recovery?.state === "running") &&
      selected.some((s) => !s.metrics?.optimizedAt)) ||
    // Signed a while ago and never sent, with no recovery job on it (paused,
    // or the engine restarted): its successors do not leave with the first.
    (selected.some((s) => s.metrics?.measuredInQueue) &&
      !recoveryJobActive(op.id) &&
      Date.now() - Date.parse(selected[0].metrics?.optimizedAt || "") > 15000)
  )
    return null;
  if (
    (observedHeight ?? (await connection.getBlockHeight("confirmed"))) >
    Math.min(...selected.map((s) => s.lastValidBlockHeight))
  )
    return null;
  let simulation;
  const simulationStarted = performance.now();
  try {
    simulation = await simulateDeliveryBundle(
      selected.map((s) => s.transaction),
      { minContextSlot: contextFloor(op) },
    );
  } catch (error) {
    logSwallowed("execution:advanceJitoBundle", error);
    return null;
  } // Before any broadcast: safely use exact per-step simulation instead.
  if (!simulation) return null;
  assertAtomicZapQuoteFresh(op);
  const before = structuredClone(op);
  const now = new Date().toISOString();
  selected.forEach((step, index) => {
    step.status = "submitted";
    step.submittedAt = now;
    step.lastBroadcastAt = now;
    step.broadcastAttempts = 1;
    step.simulation = "passed";
    step.metrics = {
      ...step.metrics,
      unitsConsumed: simulation[index].unitsConsumed,
      simulationSlot: simulation[index].slot,
      simulationMs: Math.round(performance.now() - simulationStarted),
      provider: "jito",
    };
  });
  op.bundle = {
    indices: selected.map((step) => step.index),
    signatures: selected.map((step) => step.signature!),
    lastBroadcastAt: now,
    attempts: 1,
  };
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  const latest = await get<Operation>("operation", op.id, op.wallet);
  if (latest?.cancelledAt) return latest;
  if (!(await canFollowBroadcast(op))) return op;
  const reserved = structuredClone(op),
    started = performance.now();
  for (const step of selected)
    watchSignature(connection, step.signature!, op.id);
  try {
    op.bundle.id = await sendDeliveryBundle(
      selected.map((s) => s.transaction),
      op.delivery!,
      deliveryHooks(op, selected, reserved),
    );
  } catch (error) {
    selected.forEach((step) => {
      step.status = "unknown";
      step.error =
        error instanceof Error ? error.message : "Resposta Jito desconhecida.";
    });
  }
  selected.forEach((step) => {
    step.metrics = {
      ...step.metrics,
      sendMs: Math.round(performance.now() - started),
    };
  });
  selected[0].metrics = {
    ...selected[0].metrics,
    rpc: rpcMeasurementSnapshot(),
  };
  if (!(await replace("operation", op.id, op.wallet, reserved, op)))
    return (await get<Operation>("operation", op.id, op.wallet))!;
  return op;
}
