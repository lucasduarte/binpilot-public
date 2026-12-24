import { VersionedTransaction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { automationPaused } from "./automation-safety";
import { dlmmError } from "./dlmm-error";
import { validateSignedTransaction } from "./execution-common";
import { programId } from "./meteora";
import { canPositionExitBroadcast } from "./position-exit-access";
import { reshapeRetryEnabled } from "./reshape-build-retry";
import { rebuildReshape, reshapeRevision } from "./reshape-refresh";
import { assertStoredReshapeAttemptsResolved } from "./reshape-requote";
import { replace } from "./store";
import { localTransactionFee } from "./transaction-codec";
import type { Operation, TxStep } from "./types";

export const RESHAPE_RETRY_REVIEW =
  "O reshape não pôde ser recalculado nos limites aprovados. Confira a posição e revise antes de tentar de novo.";

function atomic(op: Operation) {
  const { input, details } = op;
  return (
    input.action === "reshape" &&
    (input.reshapeMode ?? "full") === "full" &&
    !!input.pool &&
    !!input.position &&
    !!input.strategy &&
    !input.followRuleId &&
    !input.exitRuleId &&
    !input.autoGridDual &&
    !input.gridBlock &&
    !input.reshapeBlock &&
    !input.manualReposition &&
    !input.autoGrid &&
    !input.rebalanceNow &&
    !input.zapOut &&
    !op.reshapeEpisode &&
    !op.reshapeContinuation &&
    !op.bundle &&
    !op.cancelledAt &&
    !op.cancelledBy &&
    !op.verified &&
    details.reshapeMode === "full" &&
    details.reshapeAtomic === true &&
    details.reshapeSetupTransactions === 0 &&
    !details.v1Execution &&
    details.position === input.position &&
    details.strategy === input.strategy &&
    Number.isSafeInteger(input.minBin) &&
    Number.isSafeInteger(input.maxBin) &&
    details.minBin === input.minBin &&
    details.maxBin === input.maxBin &&
    details.rentEstimateSol === 0 &&
    details.transferFeeEpoch === undefined &&
    details.transferFeeMode === "net-residual-guarded" &&
    typeof details.reshape6004Shares === "string" &&
    !!op.delivery &&
    op.steps.length === 1 &&
    !op.steps[0].reshapeBlock &&
    !!op.reshapePreview?.snapshotSlot
  );
}

// Only the job that saw these exact bytes signed by the vault may replace
// them. A restart, a manual wallet or a rule cannot grant this permission.
export function retryCandidate(op: Operation, approvedWire?: string) {
  const step = op.steps[0];
  return !!(
    approvedWire &&
    reshapeRetryEnabled() &&
    atomic(op) &&
    op.openingApproval === "signed" &&
    op.status === "failed" &&
    op.recovery?.state === "running" &&
    op.recovery.renewals === 0 &&
    !op.previousAttempts?.length &&
    !op.details.reshape6004Retry &&
    step.transaction === approvedWire &&
    step.signature &&
    step.status === "failed" &&
    !step.metrics?.confirmedAt &&
    !step.metrics?.confirmedSlot &&
    dlmmError(step.error, 6004) &&
    (step.submittedAt
      ? step.failureFinalizedAt
      : !step.lastBroadcastAt &&
        !step.broadcastAttempts &&
        step.error?.startsWith("Simulação recusada antes do envio: "))
  );
}

function decoded(step: TxStep) {
  return VersionedTransaction.deserialize(
    Buffer.from(step.transaction, "base64"),
  );
}

function wireCost(step: TxStep) {
  const { message } = decoded(step);
  const fee = localTransactionFee(message);
  if (
    !fee ||
    fee !== step.feeLamports ||
    message.header.numRequiredSignatures !== 1
  )
    throw new Error(RESHAPE_RETRY_REVIEW);
  const atas = message.compiledInstructions.filter((ix) =>
    message.staticAccountKeys[ix.programIdIndex]?.equals(
      ASSOCIATED_TOKEN_PROGRAM_ID,
    ),
  ).length;
  return { fee, atas };
}

/** The standard funding check decodes the rebalance, enforces zero wallet
 * debit, zero bin slippage and the exact range before signing and sending. */
export function sameRetryCost(old: TxStep, next: TxStep) {
  const before = wireCost(old),
    after = wireCost(next);
  return after.fee <= before.fee && after.atas <= before.atas;
}

export async function retryReshape6004(
  source: Operation,
  approvedWire: string,
  stillAuthorized: () => void,
  build = rebuildReshape,
) {
  if (!retryCandidate(source, approvedWire))
    throw new Error(RESHAPE_RETRY_REVIEW);
  const step = source.steps[0];
  const { tx, signature } = validateSignedTransaction(
    approvedWire,
    step.transaction,
    source.wallet,
  );
  if (signature !== step.signature) throw new Error(RESHAPE_RETRY_REVIEW);
  // Only trust the actual failing instruction, never numbers in log text.
  const match =
    /^(?:Simulação recusada antes do envio: )?\{"InstructionError":\[(\d+),\{"Custom":6004\}\]\}(?:\. |$)/.exec(
      step.error!,
    );
  const ix = match && tx.message.compiledInstructions[Number(match[1])];
  if (
    !ix ||
    !tx.message.staticAccountKeys[ix.programIdIndex]?.equals(programId)
  )
    throw new Error(RESHAPE_RETRY_REVIEW);
  const statuses = await assertStoredReshapeAttemptsResolved(source);
  const verdict = statuses?.get(signature);
  // A locally refused signature also needs finalized expiry and full ledger
  // coverage. A sent one needs the identical finalized 6004 receipt.
  if (
    step.submittedAt
      ? !verdict?.err ||
        verdict.confirmationStatus !== "finalized" ||
        JSON.stringify(verdict.err) !== step.error
      : verdict !== null
  )
    throw new Error(RESHAPE_RETRY_REVIEW);
  const allowed = async () => {
    if (
      !reshapeRetryEnabled() ||
      (await automationPaused(source.wallet)) ||
      !(await canPositionExitBroadcast(source))
    )
      throw new Error(RESHAPE_RETRY_REVIEW);
    stillAuthorized();
  };
  await allowed();
  const fresh = await build(source);
  const floor = Math.max(
    source.executionMinContextSlot ?? 0,
    source.reshapePreview!.snapshotSlot!,
    step.minContextSlot ?? 0,
    step.metrics?.simulationSlot ?? 0,
    verdict?.slot ?? 0,
  );
  const candidate = fresh.steps[0];
  if (
    !atomic(fresh) ||
    fresh.quote !== source.quote ||
    fresh.status !== "review" ||
    fresh.previousAttempts?.length ||
    fresh.openingApproval ||
    candidate.status !== "ready" ||
    candidate.simulation !== "passed" ||
    candidate.signature ||
    candidate.submittedAt ||
    fresh.reshapePreview!.snapshotSlot! < floor ||
    fresh.details.reshape6004Shares !== source.details.reshape6004Shares ||
    fresh.details.tokenX !== source.details.tokenX ||
    fresh.details.tokenY !== source.details.tokenY ||
    !sameRetryCost(step, candidate)
  )
    throw new Error(RESHAPE_RETRY_REVIEW);
  const next = reshapeRevision(source, fresh);
  next.details.reshape6004Retry = true;
  next.details.reshape6004Tip = source.delivery!.tipLamports;
  next.executionMinContextSlot = Math.max(
    floor,
    fresh.executionMinContextSlot ?? 0,
  );
  next.recovery = {
    state: "running",
    renewals: 1,
    at: new Date().toISOString(),
    message:
      "Meteora 6004. Faixa e preset preservados. Validando a única nova tentativa.",
  };
  await allowed();
  if (!(await replace("operation", source.id, source.wallet, source, next)))
    throw new Error(RESHAPE_RETRY_REVIEW);
  return next;
}
