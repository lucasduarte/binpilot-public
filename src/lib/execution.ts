import { measureRpc } from "./rpc-measurement";
import { withBuildReads } from "./build-account-reads";
import {
  PublicKey,
  Transaction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import { ALT_ADDRESS } from "./sdk";
import { lookupTable } from "./transaction-codec";
import { resolveDeliverySettings, deliveryTip } from "./transaction-delivery";
import { SimulationRejected } from "./transaction-rpc";
import { rpc, network, type poolClient, type poolInfo } from "./meteora";
import type { takeExitPreviewRead } from "./exit-preview";
import type { buildAtomicZap, AtomicZapRequest } from "./atomic-zap";
import { classifyAtomicZapFallback } from "./atomic-zap-fallback";
import { logSwallowed } from "./diagnostic-log";
import { withLogContext } from "./log-context";
import { noteBuildFailure } from "./operation-log";
import { appendAudit } from "./store";
import type { startOpeningReviewChecks } from "./opening-checks-io";
import { serverEnv } from "./runtime-config";
import { protectivePrioritySetting } from "./protective-priority";
import {
  FollowMoveSimulationRejected,
  type FollowMoveBuilt,
} from "./follow-rebalance";
import type { buildPositionReshape } from "./position-reshape";
import { buildWithReshapeRefresh } from "./reshape-build-retry";
import { assertUsdcInputPreflight } from "./auto-grid-guard";
import type { Quote } from "./quote";
import type { OperationInput, Operation, TxStep, ExitPreview } from "./types";
import { buildOpenAction } from "./execution-build-open";
import { CREATE_POOL_REFUSAL } from "./bin-array-rule";
import { RefusalError } from "./refusal";
import {
  buildReshapeAction,
  buildReshapeBlockAction,
} from "./execution-build-reshape";
import { buildRepositionAction } from "./execution-build-reposition";
import { buildCloseAction } from "./execution-build-close";
import { assertBuildInput } from "./execution-build-guards";
import { readBuildPool } from "./execution-build-pool";
import {
  composeAtomicZap,
  logAtomicZapFallback,
} from "./execution-build-atomic";
import {
  finishOperation,
  layoutReshapeSteps,
  prepareOperation,
} from "./execution-build-prepare";
export { atomicZapPolicyDryRun } from "./execution-build-atomic";
export {
  sameMessage,
  validateSignedTransaction,
  transactionStatus,
} from "./execution-common";
export { waitForHistoryHydration } from "./execution-history";
export {
  notifyPartialAttention,
  landedAfterCancel,
  reconcile,
} from "./execution-reconcile";
export type { CycleObservations } from "./execution-reconcile";
export {
  prepareOpeningBatch,
  submitOpeningBatch,
  recentlySimulated,
} from "./execution-batch";
export {
  prepareNext,
  submit,
  advanceApprovedOperation,
  rebroadcastSwap,
} from "./execution-send";
export {
  allOperations,
  resetHistoryReload,
  workerTick,
} from "./execution-worker";

// The genesis hash of an endpoint never changes: verify it once per process
// (failures are not cached, so a transient error is retried next build).
const validatedClusters = new Map<string, Promise<void>>();
async function validateCluster() {
  const c = rpc();
  const key = `${network}:${c.rpcEndpoint}`;
  let pending = validatedClusters.get(key);
  if (!pending) {
    const expected =
      network === "mainnet-beta"
        ? "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
        : "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
    pending = c.getGenesisHash().then((hash) => {
      if (hash !== expected)
        throw new Error(
          "O RPC pertence a uma rede diferente da configuração do terminal.",
        );
    });
    validatedClusters.set(key, pending);
    if (validatedClusters.size > 16)
      validatedClusters.delete(validatedClusters.keys().next().value!);
    pending.catch(() => {
      if (validatedClusters.get(key) === pending) validatedClusters.delete(key);
    });
  }
  await pending;
}
/** Engine warm-up: the genesis check the first build would otherwise pay. */
export const warmCluster = () => validateCluster();
export function createOperation(
  ...args: Parameters<typeof createOperationMeasured>
) {
  // A new plan: every quote and log line of its build names the rule and the
  // position it is for (the operation id only exists once it is built).
  const [input] = args;
  return withLogContext(
    {
      rule: input?.exitRuleId ?? input?.followRuleId,
      position: input?.position,
      pool: input?.pool,
    },
    () =>
      measureRpc(() => withBuildReads(() => createOperationMeasured(...args))),
  );
}
async function createOperationMeasured(
  input: OperationInput,
  wallet: string,
  exitPreview?: ExitPreview,
  options: Parameters<typeof buildOperation>[3] = {},
): Promise<Operation> {
  await assertUsdcInputPreflight(input, wallet);
  try {
    return await buildWithReshapeRefresh(
      input,
      () => buildOperation(input, wallet, exitPreview, options),
      async (attempt, error) => {
        await appendAudit({
          wallet,
          category: "operation",
          level: "info",
          position: input.position,
          message:
            "Recalculando reshape após mudança de composição ou bin na simulação.",
          data: {
            action: input.action,
            pool: input.pool,
            attempt,
            error: error.message,
          },
        });
      },
    );
  } catch (error) {
    await appendAudit({
      wallet,
      category: "operation",
      level: "error",
      position: input.position,
      message: "Falha ao preparar operação blockchain.",
      data: {
        action: input.action,
        pool: input.pool,
        error: error instanceof Error ? error.message : "Erro desconhecido",
      },
    });
    noteBuildFailure(input, wallet, error);
    throw error;
  }
}
/** What buildOperation hands to the builder of an action
 * (execution-build-*.ts): the request, the pool client and its read, and the
 * details so far, which none of them reassigns. The fields from
 * `transactions` down are what a builder produces: it writes them through
 * `build`, and buildOperation reads back the ones its action sets before the
 * packing and the simulation every action shares. */
export type BuildContext = {
  input: OperationInput;
  wallet: string;
  exitPreview: ExitPreview | undefined;
  options: NonNullable<Parameters<typeof buildOperation>[3]>;
  buildStarted: number;
  deliveryRead: ReturnType<typeof resolveDeliverySettings>;
  c: ReturnType<typeof rpc>;
  user: PublicKey;
  address: string;
  previewRead: ReturnType<typeof takeExitPreviewRead>;
  pool: Awaited<ReturnType<typeof poolClient>>;
  info: Awaited<ReturnType<typeof poolInfo>>;
  details: Operation["details"];
  worldQuote: Quote;
  transactions: Transaction[];
  summary: string;
  reshapeGroups:
    | Pick<
        Awaited<ReturnType<typeof buildPositionReshape>>,
        | "mode"
        | "blocks"
        | "range"
        | "setupInstructions"
        | "atomicInstructions"
        | "preview"
        | "snapshotSlot"
        | "minimumContextSlot"
      >
    | undefined;
  followMoveBuilt: FollowMoveBuilt | undefined;
  reviewChecks: ReturnType<typeof startOpeningReviewChecks> | undefined;
  pnlCardSnapshot: Operation["pnlCardSnapshot"];
  atomicRequest:
    | Pick<
        AtomicZapRequest,
        | "inputMint"
        | "inputTokenProgram"
        | "amountAtomic"
        | "nativeAmountAtomic"
        | "pool"
      >
    | undefined;
};
export type BuildOptions = {
  /** Set only by the server's local vault command, never from request data. */
  vaultPlan?: boolean;
  persist?: boolean;
  reshapeRanges?: { minBin: number; maxBin: number }[];
  /** Rebuild of a reviewed plan: keep its tip if still within settings. */
  delivery?: Operation["delivery"];
  /** The withdrawal of a protective exit (stop loss, trailing, out of
   * range): it may bid the owner's protective priority total
   * (protective-priority.ts). Nothing changes while that is not set. */
  protective?: boolean;
  /** The bot's automatic re-plan of an opening the program refused
   * (6004): its review checks ask nothing and wait for nothing, only
   * what was read in the last seconds (opening-checks-io.ts). */
  replan?: boolean;
  /** The fresh quantities of this stored operation, before it is signed
   * (reshape-refresh.ts): an Auto Grid rebalance its rule already waits
   * for (moving, linked to this id) may be rebuilt. */
  refreshOf?: string;
  /** The close of a position whose Auto Grid the caller ended just before
   * ("Fechar e vender", engine-exit-position.ts): marked like the close of
   * a live grid (`details.autoGrid`). */
  autoGrid?: boolean;
};
async function buildOperation(
  input: OperationInput,
  wallet: string,
  exitPreview?: ExitPreview,
  options: BuildOptions = {},
): Promise<Operation> {
  const buildStarted = performance.now();
  input = { ...input };
  let worldQuote: Quote = "SOL";
  await assertBuildInput(input, wallet, options);
  await validateCluster();
  const c = rpc(),
    user = new PublicKey(wallet);
  // Delivery (tip floor, up to 2 s) and the ALT do not depend on the
  // instructions: read them while the pool is read. Awaited before packing.
  const deliveryRead = resolveDeliverySettings(
    network,
    undefined,
    options.delivery,
    options.vaultPlan &&
      !options.protective &&
      !options.replan &&
      !options.refreshOf &&
      !options.autoGrid &&
      !options.reshapeRanges
      ? { input, wallet, endpoint: c.rpcEndpoint }
      : undefined,
  );
  deliveryRead.catch((error) => {
    logSwallowed("execution:buildOperation#1", error);
  });
  const lookupRead = lookupTable(c, new PublicKey(ALT_ADDRESS[network])).catch(
    (error) => (logSwallowed("execution:buildOperation#2", error), null),
  );
  let transactions: Transaction[] = [];
  let reshapeGroups:
    | Pick<
        Awaited<ReturnType<typeof buildPositionReshape>>,
        | "mode"
        | "blocks"
        | "range"
        | "setupInstructions"
        | "atomicInstructions"
        | "preview"
        | "snapshotSlot"
        | "minimumContextSlot"
      >
    | undefined;
  const reshapeSteps: {
    label: string;
    reshapeBlock?: TxStep["reshapeBlock"];
  }[] = [];
  const reshapePreviewIndices: number[] = [];
  let summary = "",
    details: Operation["details"] = {};
  /** What an automatic reposition was built for, handed to range-follow
   * with a refusal of its simulation (FollowMoveSimulationRejected). */
  let followMoveBuilt: FollowMoveBuilt | undefined;
  /** An opening's informational review checks (opening-checks-io.ts): read
   * alongside the build and simulation, merged once the plan is ready. */
  let reviewChecks: ReturnType<typeof startOpeningReviewChecks> | undefined;
  let pnlCardSnapshot: Operation["pnlCardSnapshot"];
  let atomicRequest:
    | Pick<
        AtomicZapRequest,
        | "inputMint"
        | "inputTokenProgram"
        | "amountAtomic"
        | "nativeAmountAtomic"
        | "pool"
      >
    | undefined;
  let atomicPreview: ExitPreview | undefined;
  let atomicReuse:
    | Pick<Awaited<ReturnType<typeof buildAtomicZap>>, "block" | "measured">
    | undefined;
  let quoteMs: number | undefined;
  const priorityCap = serverEnv().MAX_PRIORITY_FEE_LAMPORTS;
  if (input.priorityFeeLamports > priorityCap)
    throw new Error("Priority fee acima do limite configurado.");
  if (input.action === "create-pool") {
    throw new RefusalError("limit", CREATE_POOL_REFUSAL);
  } else if (input.action === "swap") {
    throw new Error("Prepare o swap pela rota Jupiter específica.");
  } else {
    const { address, previewRead, pool, info, ...world } = await readBuildPool(
      input,
      wallet,
      exitPreview,
      c,
    );
    ({ details, worldQuote } = world);
    const build: BuildContext = {
      input,
      wallet,
      exitPreview,
      options,
      buildStarted,
      deliveryRead,
      c,
      user,
      address,
      previewRead,
      pool,
      info,
      details,
      worldQuote,
      transactions,
      summary,
      reshapeGroups,
      followMoveBuilt,
      reviewChecks,
      pnlCardSnapshot,
      atomicRequest,
    };
    if (input.action === "open" || input.action === "add") {
      await buildOpenAction(build);
      ({ transactions, summary, reviewChecks } = build);
    } else if (
      input.action === "reshape" &&
      (input.gridBlock || input.reshapeBlock)
    ) {
      await buildReshapeBlockAction(build);
      ({ transactions, summary, reshapeGroups } = build);
    } else if (input.action === "reshape") {
      const plan = await buildReshapeAction(build);
      if (plan) return plan;
      ({ transactions, summary, reshapeGroups } = build);
    } else if (input.action === "reposition") {
      await buildRepositionAction(build);
      ({ transactions, summary, followMoveBuilt } = build);
    } else {
      await buildCloseAction(build);
      ({ transactions, summary, pnlCardSnapshot, atomicRequest } = build);
    }
  }
  if (!transactions.length)
    throw new Error(
      input.action === "claim"
        ? "Sem taxas para coletar."
        : "Nenhuma transação necessária para esta operação.",
    );
  details.originalTransactionCount = transactions.length;
  const delivery = await deliveryRead;
  if (delivery.transport === "sender" && !input.priorityFeeLamports)
    throw new Error(
      "O Helius Sender exige priority fee. Defina um limite de prioridade maior que zero.",
    );
  const tip = await deliveryTip(delivery, user);
  // Existing tables only: never add creation/extension transactions just to save bytes.
  const lookup = await lookupRead;
  let executionTables: AddressLookupTableAccount[] = lookup ? [lookup] : [];
  if (reshapeGroups)
    ({ transactions, summary } = layoutReshapeSteps({
      reshapeGroups,
      user,
      input,
      executionTables,
      tip,
      details,
      reshapeSteps,
      reshapePreviewIndices,
      transactions,
      summary,
    }));
  const withdrawalFallback = {
    transactions: transactions.map((tx) =>
      new Transaction().add(...tx.instructions),
    ),
    summary,
    minimum: input.zapMinOutputSol,
  };
  if (atomicRequest && exitPreview) {
    ({
      transactions,
      summary,
      executionTables,
      quoteMs,
      atomicPreview,
      atomicReuse,
    } = await composeAtomicZap({
      atomicRequest,
      exitPreview,
      c,
      input,
      wallet,
      user,
      tip,
      delivery,
      details,
      transactions,
      summary,
      executionTables,
    }));
  }
  if ((input.action === "reposition" || details.parallelOpening) && !lookup)
    throw new Error(
      "Tabela de endereços Meteora indisponível para este modo de execução.",
    );
  if (options.protective && input.exitRuleId && input.action === "close") {
    // Recorded before the budgets are computed and kept for every renewal;
    // an atomic Zap Out never uses it (removed below if that is what stays).
    // A rule whose own total is at or above the setting: its total is the
    // protective one (bid in full), never the ordinary estimate under it.
    const protectiveCap = protectivePrioritySetting(priorityCap);
    if (protectiveCap !== undefined)
      details.protectivePriorityCapLamports = Math.max(
        protectiveCap,
        input.priorityFeeLamports,
      );
  }
  const prepare = () =>
    prepareOperation({
      vaultPlan: options.vaultPlan,
      input,
      wallet,
      c,
      user,
      details,
      delivery,
      tip,
      transactions,
      summary,
      executionTables,
      reshapeSteps,
      reshapePreviewIndices,
      reshapeGroups,
      pnlCardSnapshot,
      worldQuote,
      quoteMs,
      atomicPreview,
      atomicReuse,
    });
  let operation: Operation;
  try {
    operation = await prepare();
  } catch (error) {
    if (!details.atomicZap)
      throw followMoveBuilt && error instanceof SimulationRejected
        ? new FollowMoveSimulationRejected(error, followMoveBuilt)
        : error;
    // Fallback is allowed only before persistence/signing. Never downgrade an
    // approved or broadcast atomic operation to a sequence with different risk.
    transactions = withdrawalFallback.transactions;
    summary = withdrawalFallback.summary;
    input.zapMinOutputSol = withdrawalFallback.minimum;
    atomicPreview = undefined;
    atomicReuse = undefined;
    executionTables = lookup ? [lookup] : [];
    const fallback = classifyAtomicZapFallback(error, "final-preparation");
    logAtomicZapFallback(error, fallback, wallet, input.position);
    Object.assign(details, fallback);
    delete details.atomicMinimumLamports;
    delete details.atomicZapRoute;
    operation = await prepare();
  }
  return finishOperation({
    operation,
    input,
    wallet,
    options,
    c,
    user,
    worldQuote,
    reviewChecks,
    buildStarted,
  });
}
