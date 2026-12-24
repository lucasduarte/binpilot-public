import { countOf } from "./plural";
import { serverEnv } from "./runtime-config";
import { randomUUID } from "node:crypto";
import type {
  AddressLookupTableAccount,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import { rpcMeasurementSnapshot } from "./rpc-measurement";
import { recordV1Preview, v1Plan, v1Sampler } from "./transaction-v1-sample";
import { packOptimizedTransactions } from "./transaction-packing";
import { compileTransaction } from "./transaction-codec";
import { EXECUTION_ENGINE_VERSION } from "./execution-metrics";
import type {
  resolveDeliverySettings,
  deliveryTip,
} from "./transaction-delivery";
import { rpc, network, dlmmProgram, programId } from "./meteora";
import type { buildAtomicZap } from "./atomic-zap";
import { put } from "./store";
import { depositTransactionCount } from "./opening-checks-io";
import {
  planReshapeTransactions,
  type ReshapeInstructionGroups,
} from "./reshape-planning";
import { assertOperationQuote } from "./auto-grid-guard";
import type { Quote } from "./quote";
import { assertSolReserveForUsdcOpen } from "./usdc-limits";
import type { OperationInput, Operation, TxStep, ExitPreview } from "./types";
import type { BuildContext, BuildOptions } from "./execution";
import { jitoRpcFanout, planTtlMs, simulateStep } from "./execution-common";

/** A reshape's step labels and blocks, in transaction order. */
export type ReshapeSteps = {
  label: string;
  reshapeBlock?: TxStep["reshapeBlock"];
}[];

/** buildOperation's layout of a reshape: each block (or the whole range)
 * planned into its setup and atomic transactions, with the labels of their
 * steps (pushed on `reshapeSteps`) and the indices of the ones previewed by
 * simulation (pushed on `reshapePreviewIndices`). Returns the transactions
 * and the summary that replace the caller's. */
export function layoutReshapeSteps({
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
}: {
  reshapeGroups: NonNullable<BuildContext["reshapeGroups"]>;
  user: PublicKey;
  input: OperationInput;
  executionTables: AddressLookupTableAccount[];
  tip: Awaited<ReturnType<typeof deliveryTip>>;
  details: Operation["details"];
  reshapeSteps: ReshapeSteps;
  reshapePreviewIndices: number[];
  transactions: Transaction[];
  summary: string;
}) {
  const groups: (ReshapeInstructionGroups & {
    minBin: number;
    maxBin: number;
  })[] =
    reshapeGroups.mode !== "full"
      ? reshapeGroups.blocks!
      : [{ ...reshapeGroups, ...reshapeGroups.range }];
  transactions = [];
  let setupCount = 0;
  const earlierSetupAccounts = new Set<string>();
  for (const [blockIndex, group] of groups.entries()) {
    const planned = planReshapeTransactions(
      group,
      user,
      input.priorityFeeLamports,
      executionTables,
      tip ? [tip] : [],
    );
    // ATA and DLMM bin-account initialization both place the new account at
    // key 1. A later block whose missing account is initialized only by an
    // earlier block cannot simulate independently against the current bank.
    const ownSetupAccounts = new Set(
      group.setupInstructions.map((ix) => ix.keys[1].pubkey.toBase58()),
    );
    const needsEarlierSetup = group.atomicInstructions.some((ix) =>
      ix.keys.some(
        (key) =>
          earlierSetupAccounts.has(key.pubkey.toBase58()) &&
          !ownSetupAccounts.has(key.pubkey.toBase58()),
      ),
    );
    for (const [index, tx] of planned.transactions.entries()) {
      const setup = index < planned.setupTransactions;
      const blockLabel =
        reshapeGroups.mode === "sides"
          ? `Lado ${blockIndex + 1} de ${groups.length} · bins ${group.minBin} a ${group.maxBin}`
          : `Bloco ${blockIndex + 1} de ${groups.length} · bins ${group.minBin} a ${group.maxBin}`;
      if (!setup && !planned.setupTransactions && !needsEarlierSetup)
        reshapePreviewIndices.push(transactions.length);
      transactions.push(tx);
      reshapeSteps.push({
        label:
          reshapeGroups.mode !== "full"
            ? `${blockLabel} · ${setup ? "preparar contas, sem retirar liquidez" : "redistribuir atomicamente"}`
            : setup
              ? `Preparar contas · ${index + 1} de ${planned.setupTransactions} · sem retirar liquidez`
              : "Redistribuir toda a faixa · transação atômica",
        ...(reshapeGroups.mode !== "full"
          ? {
              reshapeBlock: {
                minBin: group.minBin,
                maxBin: group.maxBin,
                kind: setup ? ("setup" as const) : ("liquidity" as const),
              },
            }
          : {}),
      });
    }
    ownSetupAccounts.forEach((address) => earlierSetupAccounts.add(address));
    setupCount += planned.setupTransactions;
  }
  details.reshapeAtomic = reshapeGroups.mode === "full";
  details.reshapeSetupTransactions = setupCount;
  if (reshapeGroups.mode !== "full") details.reshapeBlockCount = groups.length;
  details.originalTransactionCount = transactions.length;
  if (setupCount)
    summary += ` ${countOf(setupCount, "etapa prepara", "etapas preparam")} contas sem retirar liquidez.`;
  return { transactions, summary };
}

/** buildOperation's preparation of the plan: packing, delivery details,
 * the serialized steps on one blockhash, the operation, and the simulation
 * of its first step (and of a reshape's independent blocks). Run again by
 * the caller over the withdrawal plan when an atomic Zap Out fails here. */
export async function prepareOperation({
  vaultPlan = false,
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
}: {
  vaultPlan?: boolean;
  input: OperationInput;
  wallet: string;
  c: ReturnType<typeof rpc>;
  user: PublicKey;
  details: Operation["details"];
  delivery: Awaited<ReturnType<typeof resolveDeliverySettings>>;
  tip: Awaited<ReturnType<typeof deliveryTip>>;
  transactions: Transaction[];
  summary: string;
  executionTables: AddressLookupTableAccount[];
  reshapeSteps: ReshapeSteps;
  reshapePreviewIndices: number[];
  reshapeGroups: BuildContext["reshapeGroups"];
  pnlCardSnapshot: Operation["pnlCardSnapshot"];
  worldQuote: Quote;
  quoteMs: number | undefined;
  atomicPreview: ExitPreview | undefined;
  atomicReuse:
    | Pick<Awaited<ReturnType<typeof buildAtomicZap>>, "block" | "measured">
    | undefined;
}): Promise<Operation> {
  const packingOptions = {
    lookupTables: executionTables,
    tailInstructions: tip ? [tip] : [],
  };
  transactions =
    details.parallelOpening || input.action === "reshape"
      ? (
          await Promise.all(
            transactions.map((tx) =>
              packOptimizedTransactions(
                [tx],
                user,
                c,
                input.priorityFeeLamports,
                packingOptions,
              ),
            ),
          )
        ).flat()
      : await packOptimizedTransactions(
          transactions,
          user,
          c,
          input.priorityFeeLamports,
          packingOptions,
        );
  details.transactionCount = transactions.length;
  // What the review's "several transactions" note counts: those that
  // deposit, as they go (after packing), never the setup ones.
  const depositCount = (groups: Pick<Transaction, "instructions">[]) =>
    depositTransactionCount(groups, programId, (data) =>
      (dlmmProgram(c).coder.instruction as BorshInstructionCoder).decode(data),
    );
  if (input.action === "open" || input.action === "add")
    details.depositTransactions = depositCount(transactions);
  if (input.action === "reshape" && transactions.length !== reshapeSteps.length)
    throw new Error(
      "O empacotamento alterou os blocos de redistribuição. Prepare outra revisão.",
    );
  details.optimizedExecution = true;
  details.transport = delivery.transport;
  // Tips stay per transaction even inside a Jito bundle: any bundle can
  // fall back to single-transaction sends (no simulateBundle provider,
  // failed sequential simulation, queues over five, renewals of a tail),
  // and each of those single sends must carry its own tip to be accepted.
  details.tipTotalLamports = delivery.tipLamports * transactions.length;
  if (delivery.tipLamports) {
    details.tipPerTransactionLamports = delivery.tipLamports;
    if (delivery.tipSource) details.tipSource = delivery.tipSource;
    // Renewals may raise a dynamic Jito tip up to this approved ceiling
    // (an atomic Zap Out expires with its quote and is never renewed).
    if (
      !details.atomicZap &&
      (delivery.tipCapLamports ?? 0) > delivery.tipLamports
    )
      details.tipMaxLamports = delivery.tipCapLamports!;
    if (delivery.tipCapped) details.tipCapped = true;
  }
  details.lookupTable = executionTables.length > 0;
  const blockhashReadAt = atomicReuse?.block
    ? atomicReuse.block.blockhashReadAt
    : new Date().toISOString();
  const block = atomicReuse?.block ?? (await c.getLatestBlockhash("confirmed"));
  const steps: TxStep[] = transactions.map((tx, index) => {
    tx.feePayer = user;
    tx.recentBlockhash = block.blockhash;
    const serialized = Buffer.from(
      compileTransaction(
        tx,
        user,
        block.blockhash,
        executionTables,
      ).serialize(),
    );
    if (serialized.length > 1232)
      throw new Error(
        "A transação excede 1232 bytes. Reduza a faixa ou utilize a abertura sequencial.",
      );
    return {
      index,
      ...(reshapeSteps[index]?.reshapeBlock
        ? { reshapeBlock: reshapeSteps[index].reshapeBlock }
        : {}),
      label:
        reshapeSteps[index]?.label ??
        (details.parallelOpening
          ? `Depósito independente · ${index + 1} de ${transactions.length}`
          : input.action === "open" && transactions.length > 1
            ? index === 0
              ? "Criar posição e executar instruções iniciais"
              : `Continuar depósito · grupo ${index + 1} de ${transactions.length}`
            : transactions.length === 1
              ? summary
              : `Etapa ${index + 1} de ${transactions.length}`),
      transaction: serialized.toString("base64"),
      status: "ready",
      blockhash: block.blockhash,
      lastValidBlockHeight: block.lastValidBlockHeight,
      blockhashReadAt,
      feeLamports: 0,
      simulation: "pending",
      balanceChanges: [],
      metrics: { bytes: serialized.length },
    };
  });
  const operation: Operation = {
    id: randomUUID(),
    wallet,
    network,
    // Only the dollar world writes it: SOL operations stay byte-identical.
    ...(worldQuote === "USDC" ? { quote: "USDC" as const } : {}),
    input,
    summary,
    details,
    delivery,
    metrics: {
      schemaVersion: 1,
      engineVersion: EXECUTION_ENGINE_VERSION,
      quoteMs,
    },
    ...(pnlCardSnapshot ? { pnlCardSnapshot } : {}),
    ...(reshapeGroups
      ? {
          reshapePreview: {
            ...reshapeGroups.preview,
            snapshotSlot: reshapeGroups.snapshotSlot,
          },
          executionMinContextSlot: reshapeGroups.minimumContextSlot,
        }
      : {}),
    ...(atomicPreview ? { exitPreview: atomicPreview } : {}),
    status: "review",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(
      Math.min(
        Date.now() + planTtlMs(),
        atomicPreview ? Date.parse(atomicPreview.quotedAt) + 30000 : Infinity,
      ),
    ).toISOString(),
    steps,
  };
  await simulateStep(operation, 0, block, atomicReuse?.measured);
  // Catch compute/amount failures in independent regions before any approval.
  // Re-simulate exact bytes again at execution; this preview never proves a
  // future market snapshot and never combines liquidity from separate blocks.
  const previews = reshapePreviewIndices.filter((index) => index > 0);
  for (let offset = 0; offset < previews.length; offset += 3) {
    const results = await Promise.allSettled(
      previews
        .slice(offset, offset + 3)
        .map((index) => simulateStep(operation, index, block)),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  // A vault build can choose a new plan only here, before the review hash,
  // persistence, approval or any signature. External clients have no opt-in.
  const action =
    details.atomicZap === true
      ? "zap-out"
      : input.action === "open" ||
          input.action === "add" ||
          input.action === "reshape"
        ? input.action
        : undefined;
  const config = serverEnv();
  const previewMode = action ? config.BINPILOT_V1_PREVIEW : "off";
  const adaptive =
    vaultPlan &&
    config.BINPILOT_V1_EXECUTION === "adaptive" &&
    (action === "open" || action === "add") &&
    !details.parallelOpening &&
    steps.length > 1 &&
    (delivery.transport === "rpc" || !!jitoRpcFanout(operation));
  if (action && (adaptive || previewMode !== "off")) {
    try {
      const baseline = (count: number) => ({
        planId: operation.id,
        ...v1Plan(
          wallet,
          network,
          action,
          details,
          steps.slice(0, count),
          EXECUTION_ENGINE_VERSION,
        ),
        ...(count < steps.length ? { partial: true } : {}),
      });
      const endpoint = c.rpcEndpoint;
      if (adaptive) {
        const { adaptiveV1 } = await import("./transaction-v1-adaptive");
        return await adaptiveV1({
          operation,
          payer: user,
          endpoint,
          diagnostics: previewMode !== "off",
          transactions,
          tip,
          plan: baseline,
          depositCount,
        });
      }
      const plan = baseline(steps.length);
      const slot = Math.max(
        ...steps.map((step) => step.metrics?.simulationSlot ?? 0),
      );
      const priorityLamports =
        steps.length === 1 &&
        steps[0].metrics?.unitsRequested &&
        steps[0].metrics?.priorityMicroLamports
          ? Number(
              (BigInt(steps[0].metrics.priorityMicroLamports) *
                BigInt(steps[0].metrics.unitsRequested) +
                999999n) /
                1000000n,
            )
          : input.priorityFeeLamports;
      const candidate = (count = steps.length) => ({
        payer: user,
        priorityLamports,
        // Drop only the exact extra per-packet tips appended by our packer.
        instructions: transactions
          .slice(0, count)
          .flatMap((t, i) =>
            tip && i < count - 1 && t.instructions.at(-1) === tip
              ? t.instructions.slice(0, -1)
              : t.instructions,
          ),
        tipLamports: delivery.tipLamports,
      });
      if (previewMode === "sample") {
        const count = steps.length === 2 ? 1 : 2;
        const group =
          steps.length > 1 && (action === "open" || action === "add")
            ? { plan: baseline(count), candidate: candidate(count) }
            : undefined;
        const whole = candidate();
        v1Sampler.schedule(
          () => ({
            endpoint,
            slot,
            planBytes: plan.planBytes,
            steps: plan.steps,
            candidate: whole,
            group: group ? () => group : undefined,
          }),
          plan,
        );
      } else {
        const preview = await recordV1Preview(plan, async () => {
          const { previewV1, rpcPreview } = await import(
            "./transaction-v1-preview"
          );
          return previewV1(
            candidate(),
            rpcPreview(endpoint, slot || undefined),
          );
        });
        Object.assign(details, {
          v1Preview: "simulated",
          v1Bytes: preview.bytes,
          v1Accounts: preview.accounts,
          v1Units: preview.units,
          v1Limit: preview.limit,
          v1DataLimit: preview.dataLimit,
          v1ComparedSteps: transactions.length,
        });
      }
    } catch {
      if (previewMode === "on") details.v1Preview = "unavailable";
    }
  }
  return operation;
}

/** buildOperation's last checks and records on the prepared operation: the
 * protective cap an atomic Zap Out never uses, the quote, the SOL reserve of
 * a USDC opening, the review checks, the build metrics and slots; then it is
 * stored (unless `persist` is false). */
export async function finishOperation({
  operation,
  input,
  wallet,
  options,
  c,
  user,
  worldQuote,
  reviewChecks,
  buildStarted,
}: {
  operation: Operation;
  input: OperationInput;
  wallet: string;
  options: BuildOptions;
  c: ReturnType<typeof rpc>;
  user: PublicKey;
  worldQuote: Quote;
  reviewChecks: BuildContext["reviewChecks"];
  buildStarted: number;
}) {
  if (operation.details.atomicZap === true)
    delete operation.details.protectivePriorityCapLamports;
  // The same check the send repeats: what was stored agrees with the mints.
  assertOperationQuote(operation);
  if (
    worldQuote === "USDC" &&
    (input.action === "open" || input.action === "add")
  ) {
    // The wallet keeps SOL for fees and rent after the opening (SOL is still
    // what pays them in the dollar world). The estimate: rent of the new
    // accounts, the tips and the priority fees of every transaction, plus
    // the base fee; the send checks again with the real figures
    // (operation-funding.ts).
    const rentLamports = Math.ceil(
      Number(operation.details.rentEstimateSol ?? 0) * 1e9,
    );
    const estimate =
      (Number.isFinite(rentLamports) ? rentLamports : 0) +
      Number(operation.details.tipTotalLamports ?? 0) +
      operation.steps.reduce(
        (sum, step) =>
          sum +
          (operation.details.v1Execution && step.index === 0 && step.feeLamports
            ? step.feeLamports
            : input.priorityFeeLamports + 5000),
        0,
      );
    assertSolReserveForUsdcOpen(
      await c.getBalance(user, "confirmed"),
      estimate,
      input.action === "add" ? "add" : "open",
    );
  }
  // Before the plan is saved and its review hash taken. Bounded: a check
  // still running past a short grace is left out (market price unknown).
  if (reviewChecks)
    Object.assign(operation.details, await reviewChecks.settle());
  operation.metrics!.buildMs = Math.round(performance.now() - buildStarted);
  operation.metrics!.rpcBuild = rpcMeasurementSnapshot();
  // The first build simulation predates every signature of this revision.
  // Keep this floor across renewals; later simulation slots are not evidence
  // that the RPC still covers an old attempt's full history.
  const buildSlots = operation.steps
    .map((s) => s.metrics?.simulationSlot)
    .filter((slot): slot is number => Number.isSafeInteger(slot) && slot! > 0);
  if (buildSlots.length) {
    const firstBuildSlot = Math.min(...buildSlots);
    for (const step of operation.steps) step.buildContextSlot = firstBuildSlot;
  }
  if (options.persist !== false)
    await put("operation", operation.id, wallet, operation);
  return operation;
}
