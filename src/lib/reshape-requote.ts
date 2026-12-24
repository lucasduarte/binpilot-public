import { VersionedTransaction, type SignatureStatus } from "@solana/web3.js";
import { createOperation } from "./execution";
import { network, rpc } from "./meteora";
import { isRecoveryActive } from "./operation-recovery";
import { reviewHash } from "./server-execution";
import { get, replaceAndCreate } from "./store";
import type { Operation, OperationInput } from "./types";

type Range = { minBin: number; maxBin: number };
type Resolution = {
  finalizedHeight: number;
  firstAvailableBlock: number;
  minimumLedgerSlot: number;
  statuses: Map<string, SignatureStatus | null>;
};
type Dependencies = {
  get: typeof get<Operation>;
  commit: typeof replaceAndCreate<Operation>;
  active: (id: string) => boolean;
  resolve: (signatures: string[]) => Promise<Resolution>;
  build: (
    input: OperationInput,
    wallet: string,
    ranges: Range[],
  ) => Promise<Operation>;
};
const defaults: Dependencies = {
  get,
  commit: replaceAndCreate,
  active: isRecoveryActive,
  resolve: async (signatures) => {
    const connection = rpc();
    // Height and slot of one bank: two reads can reach two nodes.
    const finalized = await connection.getEpochInfo("finalized");
    const finalizedHeight = finalized?.blockHeight ?? NaN;
    const finalizedSlot = finalized?.absoluteSlot;
    if (
      !Number.isSafeInteger(finalizedHeight) ||
      finalizedHeight < 0 ||
      !Number.isSafeInteger(finalizedSlot) ||
      finalizedSlot < 0
    )
      throw new Error(
        "Altura finalizada indisponível para verificar a expiração.",
      );
    const statuses: Resolution["statuses"] = new Map();
    for (let start = 0; start < signatures.length; start += 256) {
      const batch = signatures.slice(start, start + 256);
      const result = await connection.getSignatureStatuses(batch, {
        searchTransactionHistory: true,
      });
      if (
        !Array.isArray(result?.value) ||
        result.value.length !== batch.length ||
        !Number.isSafeInteger(result.context?.slot) ||
        result.value.some(
          (status) => !!status && !(status.slot <= result.context.slot),
        )
      )
        throw new Error(
          "Resposta incompleta ao verificar assinaturas. Nenhum bloco foi recalculado.",
        );
      // A node behind the finalized bank has not seen what landed since: no
      // verdict yet, asked again (never a pause).
      if (result.context.slot < finalizedSlot)
        throw new ReshapeResolutionPending(
          "O RPC está atrasado. Aguarde a resolução das assinaturas antes de recalcular.",
        );
      batch.forEach((signature, index) =>
        statuses.set(signature, result.value[index]),
      );
    }
    // Check pruning after the signature queries, not before them.
    const [firstAvailableBlock, minimumLedgerSlot] = await Promise.all([
      connection.getFirstAvailableBlock(),
      connection.getMinimumLedgerSlot(),
    ]);
    return {
      finalizedHeight,
      firstAvailableBlock,
      minimumLedgerSlot,
      statuses,
    };
  },
  build: (input, wallet, ranges) =>
    createOperation(input, wallet, undefined, {
      persist: false,
      reshapeRanges: ranges,
    }),
};
const key = (range: Range) => `${range.minBin}:${range.maxBin}`;

export class ReshapeResolutionPending extends Error {}

/** Used before renewing either full or block reshapes. Signed-but-unsent bytes
 * must expire too: their absence from our broadcast log is not chain evidence. */
export async function assertStoredReshapeAttemptsResolved(op: Operation) {
  if (op.input.action !== "reshape") return;
  const signatures = [
    ...new Set([
      ...[...op.steps, ...(op.previousAttempts || [])].flatMap((step) =>
        step.signature ? [step.signature] : [],
      ),
      ...(op.reshapeContinuation?.completedRanges || []).map(
        (range) => range.signature,
      ),
    ]),
  ];
  const resolution = signatures.length
    ? await defaults.resolve(signatures)
    : {
        finalizedHeight: 0,
        firstAvailableBlock: 0,
        minimumLedgerSlot: 0,
        statuses: new Map<string, SignatureStatus | null>(),
      };
  assertReshapeAttemptsResolved(op, resolution);
  return resolution.statuses;
}

function rangesFor(op: Operation) {
  const { minBin, maxBin } = op.input;
  if (
    op.input.action !== "reshape" ||
    op.input.reshapeMode !== "blocks" ||
    !Number.isInteger(minBin) ||
    !Number.isInteger(maxBin) ||
    minBin! > maxBin! ||
    maxBin! - minBin! + 1 > 1400 ||
    !op.input.position ||
    !op.input.pool ||
    !op.input.strategy
  )
    throw new Error(
      "Esta revisão não permite recalcular blocos de redistribuição.",
    );
  const liquidity = op.steps.filter(
    (step) => step.reshapeBlock?.kind === "liquidity",
  );
  if (!liquidity.length || op.steps.some((step) => !step.reshapeBlock))
    throw new Error(
      "A revisão não identifica todos os blocos. Atualize o histórico.",
    );
  const ordered = [...liquidity].sort(
    (a, b) => a.reshapeBlock!.minBin - b.reshapeBlock!.minBin,
  );
  ordered.forEach((step, index) => {
    const range = step.reshapeBlock!;
    if (
      !Number.isInteger(range.minBin) ||
      !Number.isInteger(range.maxBin) ||
      range.minBin < minBin! ||
      range.maxBin > maxBin! ||
      range.maxBin < range.minBin ||
      range.maxBin - range.minBin >= 35 ||
      (index > 0 && ordered[index - 1].reshapeBlock!.maxBin >= range.minBin)
    )
      throw new Error("Os blocos da revisão são inválidos ou se sobrepõem.");
  });
  if (
    op.steps.some(
      (step) =>
        !liquidity.some(
          (block) => key(block.reshapeBlock!) === key(step.reshapeBlock!),
        ),
    )
  )
    throw new Error("Preparação de contas sem bloco correspondente.");
  return ordered;
}

// A signed transaction can still land after the worker stops. Retire it only
// after finalized failure, or finalized block-height expiry plus absence from
// full signature history. Local 'failed'/'expired' labels are not evidence.
export function assertReshapeAttemptsResolved(
  op: Operation,
  resolution: Resolution,
) {
  if (
    !Number.isSafeInteger(resolution.finalizedHeight) ||
    resolution.finalizedHeight < 0
  )
    throw new Error(
      "Altura finalizada indisponível para verificar a expiração.",
    );
  for (const status of resolution.statuses.values()) {
    if (
      status !== null &&
      (!status ||
        !Number.isSafeInteger(status.slot) ||
        status.slot < 0 ||
        status.err === undefined ||
        !(
          status.confirmations === null ||
          (Number.isSafeInteger(status.confirmations) &&
            status.confirmations >= 0)
        ))
    )
      throw new Error(
        "Resposta incompleta ao verificar assinaturas. Nenhum bloco foi recalculado.",
      );
  }
  const confirmed = new Set(
    op.steps
      .filter((step) => step.status === "confirmed")
      .map((step) => step.signature),
  );
  const attempts = [...op.steps, ...(op.previousAttempts || [])];
  for (const step of attempts) {
    if (!step.signature) {
      const tx = VersionedTransaction.deserialize(
        Buffer.from(step.transaction, "base64"),
      );
      if (
        ["confirmed", "signed", "submitted", "unknown"].includes(step.status) ||
        step.submittedAt ||
        step.lastBroadcastAt ||
        step.broadcastAttempts ||
        tx.signatures.some((sig) => sig.some((byte) => byte !== 0))
      )
        throw new Error(
          "Há uma assinatura sem identificação. Reconcilie a operação antes de recalcular.",
        );
      continue;
    }
    if (!resolution.statuses.has(step.signature))
      throw new Error(
        "Não foi possível verificar todas as assinaturas anteriores.",
      );
    const status = resolution.statuses.get(step.signature);
    if (confirmed.has(step.signature)) {
      if (status && !status.err && status.confirmationStatus !== "finalized")
        throw new ReshapeResolutionPending(
          "Aguardando a finalização dos blocos confirmados antes de renovar assinaturas.",
        );
      if (!status || status.err || status.confirmationStatus !== "finalized")
        throw new Error(
          "Aguarde a finalização dos blocos confirmados antes de recalcular.",
        );
      continue;
    }
    if (status && status.confirmationStatus !== "finalized")
      throw new ReshapeResolutionPending(
        "A assinatura anterior ainda pode ser executada. Aguardando resolução ou finalização antes de renovar.",
      );
    if (status && !status.err)
      throw new Error(
        "Uma assinatura anterior foi aceita. Atualize o histórico para preservar esse bloco antes de recalcular.",
      );
    if (status?.err && status.confirmationStatus === "finalized") continue;
    if (
      !status &&
      Number.isSafeInteger(step.lastValidBlockHeight) &&
      resolution.finalizedHeight <= step.lastValidBlockHeight
    )
      throw new ReshapeResolutionPending(
        "A transação anterior foi assinada e ainda pode ser executada, mesmo sem envio registrado. Aguardando expiração finalizada antes de recalcular para evitar executar o reshape duas vezes.",
      );
    if (
      status ||
      !Number.isSafeInteger(step.lastValidBlockHeight) ||
      resolution.finalizedHeight <= step.lastValidBlockHeight
    )
      throw new Error(
        "Uma assinatura anterior ainda pode ser executada. Aguarde sua resolução ou expiração antes de recalcular.",
      );
    // The immutable build snapshot predates every signature of this revision,
    // including renewals. Mutable simulation/confirmation slots cannot prove
    // that an old successful receipt was not pruned from the provider.
    const floor = op.reshapePreview?.snapshotSlot;
    if (
      !Number.isSafeInteger(floor) ||
      floor! < 1 ||
      !Number.isSafeInteger(resolution.firstAvailableBlock) ||
      resolution.firstAvailableBlock < 0 ||
      resolution.firstAvailableBlock > floor! ||
      !Number.isSafeInteger(resolution.minimumLedgerSlot) ||
      resolution.minimumLedgerSlot < 0 ||
      resolution.minimumLedgerSlot > floor!
    )
      throw new Error(
        "O RPC não comprova a ausência da assinatura no histórico desta revisão. Use um RPC com histórico completo e reconcilie a operação.",
      );
  }
  for (const range of op.reshapeContinuation?.completedRanges || []) {
    const status = resolution.statuses.get(range.signature);
    if (status && !status.err && status.confirmationStatus !== "finalized")
      throw new ReshapeResolutionPending(
        "Aguardando a finalização de um bloco concluído na revisão anterior.",
      );
    if (!status || status.err || status.confirmationStatus !== "finalized")
      throw new Error(
        "Não foi possível comprovar um bloco concluído na revisão anterior.",
      );
  }
}

export async function recalculatePendingReshape(
  id: string,
  wallet: string,
  expectedHash: string,
  deps: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...deps };
  const source = await d.get("operation", id, wallet);
  if (!source || source.wallet !== wallet || source.network !== network)
    throw new Error("Operação indisponível para esta carteira e rede.");
  const previousResult = async (op: Operation) => {
    if (
      op.details.reshapeRequoteHash !== expectedHash ||
      !op.details.reshapeRequotedOperation
    )
      return null;
    return d.get(
      "operation",
      String(op.details.reshapeRequotedOperation),
      wallet,
    );
  };
  const repeated = await previousResult(source);
  if (repeated) return { operation: repeated, replaced: source };
  if (source.details.reshapeRequotedOperation)
    throw new Error(
      "Esta revisão já foi substituída. Abra a revisão mais recente no histórico.",
    );
  if (reviewHash(source) !== expectedHash)
    throw new Error(
      "A revisão mudou. Atualize a operação antes de recalcular.",
    );
  if (d.active(id))
    throw new Error(
      "Pause a execução antes de recalcular os blocos pendentes.",
    );
  const liquidity = rangesFor(source);
  const pending = liquidity
    .filter((step) => step.status !== "confirmed")
    .map((step) => ({
      minBin: step.reshapeBlock!.minBin,
      maxBin: step.reshapeBlock!.maxBin,
    }));
  if (!pending.length || source.status === "completed")
    throw new Error("Todos os blocos já foram redistribuídos.");
  const signatures = [
    ...new Set([
      ...[...source.steps, ...(source.previousAttempts || [])].flatMap(
        (step) => (step.signature ? [step.signature] : []),
      ),
      ...(source.reshapeContinuation?.completedRanges || []).map(
        (range) => range.signature,
      ),
    ]),
  ];
  const proof = await d.resolve(signatures);
  assertReshapeAttemptsResolved(source, proof);
  const completed = [
    ...(source.reshapeContinuation?.completedRanges || []),
    ...liquidity
      .filter((step) => step.status === "confirmed")
      .map((step) => ({
        minBin: step.reshapeBlock!.minBin,
        maxBin: step.reshapeBlock!.maxBin,
        signature: step.signature!,
      })),
  ].sort((a, b) => a.minBin - b.minBin);
  if (
    completed.some(
      (range, index) =>
        !Number.isInteger(range.minBin) ||
        !Number.isInteger(range.maxBin) ||
        range.minBin < source.input.minBin! ||
        range.maxBin > source.input.maxBin! ||
        range.maxBin < range.minBin ||
        range.maxBin - range.minBin >= 35 ||
        (index > 0 && completed[index - 1].maxBin >= range.minBin) ||
        pending.some(
          (p) => p.minBin <= range.maxBin && p.maxBin >= range.minBin,
        ),
    )
  )
    throw new Error(
      "O histórico mistura blocos concluídos e pendentes. Reconcilie a posição.",
    );

  const operation = await d.build(
    structuredClone(source.input),
    wallet,
    pending,
  );
  const nextLiquidity = rangesFor(operation);
  if (
    operation.id === id ||
    operation.wallet !== wallet ||
    operation.network !== source.network ||
    JSON.stringify(operation.input) !== JSON.stringify(source.input) ||
    operation.status !== "review" ||
    operation.cancelledAt ||
    operation.previousAttempts?.length ||
    operation.openingApproval === "signed" ||
    operation.steps.some(
      (step) => step.signature || step.submittedAt || step.status !== "ready",
    ) ||
    nextLiquidity.some(
      (step) =>
        !pending.some((range) => key(range) === key(step.reshapeBlock!)),
    )
  )
    throw new Error(
      "A nova revisão alterou os limites ou incluiu blocos já concluídos.",
    );
  // A now-empty pending region may be skipped, but only with explicit snapshot
  // evidence. It is never treated as a confirmed transaction or replayed later.
  for (const range of pending.filter(
    (range) =>
      !nextLiquidity.some((step) => key(step.reshapeBlock!) === key(range)),
  )) {
    const bins = operation.reshapePreview?.bins.filter(
      (bin) => bin.binId >= range.minBin && bin.binId <= range.maxBin,
    );
    if (
      !bins ||
      bins.length !== range.maxBin - range.minBin + 1 ||
      bins.some(
        (bin) =>
          bin.beforeXRaw !== "0" ||
          bin.beforeYRaw !== "0" ||
          bin.afterXRaw !== "0" ||
          bin.afterYRaw !== "0",
      )
    )
      throw new Error(
        "Um bloco pendente foi omitido sem comprovação de liquidez vazia.",
      );
  }
  assertReshapeAttemptsResolved(operation, { ...proof, statuses: new Map() });
  operation.reshapeContinuation = {
    sourceId: id,
    rootId: source.reshapeContinuation?.rootId || id,
    completedRanges: completed,
    pendingRanges: nextLiquidity.map((step) => ({
      minBin: step.reshapeBlock!.minBin,
      maxBin: step.reshapeBlock!.maxBin,
    })),
  };
  if (operation.reshapePreview)
    for (const bin of operation.reshapePreview.bins) {
      bin.state = completed.some(
        (range) => bin.binId >= range.minBin && bin.binId <= range.maxBin,
      )
        ? "confirmed"
        : bin.selected
          ? "pending"
          : "not-selected";
    }
  operation.details.reshapePreviouslyCompleted = completed.length;
  operation.details.reshapeRequotedFrom = id;
  const replaced = structuredClone(source);
  replaced.cancelledAt = new Date().toISOString();
  replaced.status = "cancelled";
  replaced.recovery = {
    state: "stopped",
    renewals: source.recovery?.renewals || 0,
    message:
      "Blocos pendentes substituídos por nova revisão. Blocos confirmados preservados.",
  };
  replaced.details.reshapeRequotedOperation = operation.id;
  replaced.details.reshapeRequoteHash = expectedHash;
  if (
    !(await d.commit(
      "operation",
      id,
      wallet,
      source,
      replaced,
      operation.id,
      operation,
    ))
  ) {
    const current = await d.get("operation", id, wallet);
    const result = current && (await previousResult(current));
    if (current && result) return { operation: result, replaced: current };
    throw new Error(
      "A operação mudou durante o recálculo. Nenhuma nova revisão foi publicada.",
    );
  }
  return { operation, replaced };
}
