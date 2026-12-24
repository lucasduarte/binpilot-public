import { countOf } from "./plural";
import { attentionFooter, operationResumable } from "./telegram-menu";
import { PublicKey } from "@solana/web3.js";
import { observedSignature } from "./transaction-observer";
import { attachLateBundleIds } from "./jito-late-bundle";
import { noteLandingTime } from "./blockhash-window";
import { notify } from "./notify";
import {
  contextFloor,
  contextOptions,
  signatureStatuses,
  pollingBlockHeight,
  positionClosedOnChain,
  proveExpired,
  EXPIRY_UNPROVEN,
  ExpiryUnproven,
  RpcContextLag,
  type ExpiryVerdict,
} from "./transaction-rpc";
import { rpc, poolClient, dlmmProgram, programId } from "./meteora";
import { logSwallowed } from "./diagnostic-log";
import { withLogContext } from "./log-context";
import { noteLandedRange } from "./operation-log";
import { get, replace } from "./store";
import { openingEndsItself } from "./opening-aftermath";
import { isFeesAboveClaim } from "./fees-above-policy";
import type { Operation } from "./types";
import {
  operationLogScope,
  required,
  transactionStatus,
} from "./execution-common";
import { hydrateLedger } from "./execution-history";
import { advanceApprovedOperation } from "./execution-send";

export type CycleObservations = {
  endpoint: string;
  at: number;
  values: Map<
    string,
    Awaited<ReturnType<typeof signatureStatuses>>["value"][number]
  >;
};
export async function observeOperations(
  operations: Operation[],
): Promise<CycleObservations> {
  const connection = rpc();
  const signatures = [
    ...new Set(
      operations.flatMap((op) =>
        op.steps
          .filter(
            (step) =>
              step.signature &&
              !["signed", "confirmed", "failed", "expired"].includes(
                step.status,
              ),
          )
          .map((step) => step.signature!),
      ),
    ),
  ];
  const values: CycleObservations["values"] = new Map();
  for (const signature of signatures) {
    const observed = observedSignature(signature);
    if (observed) values.set(signature, observed);
  }
  const missing = signatures.filter((signature) => !values.has(signature));
  if (missing.length) {
    try {
      const statuses = await signatureStatuses(connection, missing);
      missing.forEach((signature, index) =>
        values.set(signature, statuses.value[index]),
      );
    } catch (error) {
      logSwallowed("execution:observeOperations", error);
      /* Individual reconciliation can retry failed observation batches. */
    }
  }
  // Live statuses only. Expiry is proven per operation by proveExpired, which
  // reads the finalized height before the status history.
  return { endpoint: connection.rpcEndpoint, at: Date.now(), values };
}
/** A partial operation whose next step failed or expired leaves part of the
 * capital moved and the rest waiting for the user. Same notice type/subject
 * as operation-recovery's pause (shared cooldown and dedupe); a running
 * recovery renews the tail itself and notifies only if it pauses. */
function attentionStep(op: Operation) {
  if (op.cancelledAt || op.status !== "partial") return undefined;
  const next = op.steps.find((step) => step.status !== "confirmed");
  return next && ["failed", "expired"].includes(next.status) ? next : undefined;
}
export function notifyPartialAttention(
  before: Operation,
  after: Operation,
  send: typeof notify = notify,
) {
  // "Taxas ao sair por cima" ends its own claim and says what happened.
  if (isFeesAboveClaim(after)) return;
  // An opening the price stopped half way is ended by the engine itself,
  // which then tells how the position stands (opening-aftermath.ts).
  if (openingEndsItself(after)) return;
  const step = attentionStep(after);
  // Only a recovery job alive in this process renews the tail; a persisted
  // "running" state after a restart is not one.
  const recovering = (
    globalThis as { binpilotRecoveryJobs?: Map<string, unknown> }
  ).binpilotRecoveryJobs?.has(after.id);
  if (!step || (after.recovery?.state === "running" && recovering)) return;
  const previous = attentionStep(before);
  if (previous?.index === step.index && previous.status === step.status) return;
  const confirmed = after.steps.filter((s) => s.status === "confirmed").length;
  const details = [
    `Parcial: ${confirmed} de ${countOf(after.steps.length, "etapa", "etapas")} com confirmação.`,
    step.status === "expired"
      ? `A etapa ${step.index + 1} expirou sem confirmar. Revise e execute somente o restante.`
      : `A etapa ${step.index + 1} falhou. Confira a posição antes de continuar.`,
  ];
  send({
    type: "operation-attention",
    wallet: after.wallet,
    pool: after.input.pool,
    position: after.input.position,
    level: "warning",
    title: `Operação parcial precisa de atenção: ${after.summary}`.slice(
      0,
      160,
    ),
    details,
    buttonDetails: [...details, attentionFooter(after)],
    signature: [...after.steps].reverse().find((s) => s.status === "confirmed")
      ?.signature,
    subject: after.id,
    operation: {
      id: after.id,
      zapOut: !!after.input.zapOut,
      resumable: operationResumable(after),
    },
  });
}
/** Owner and pair (and, for a move, the bounds) of the position account at or
 * after the operation's receipts. A move lands relative to the active bin:
 * the same width, shifted at most by its approved active-bin slippage. */
async function positionLanded(c: ReturnType<typeof rpc>, op: Operation) {
  const address = new PublicKey(op.input.position!);
  const result = await c.getMultipleAccountsInfoAndContext([address], {
    commitment: "confirmed",
    ...contextOptions(op),
  });
  const info = result.value[0];
  // A lagging bank proves nothing yet (a missing account at the floor does).
  if (result.context.slot < contextFloor(op))
    throw new RpcContextLag("Estado da posição ainda não sincronizado.");
  if (!info?.owner.equals(programId)) return false;
  let raw: {
    owner: PublicKey;
    lbPair: PublicKey;
    lowerBinId: number;
    upperBinId: number;
  };
  try {
    raw = dlmmProgram(c).coder.accounts.decode("positionV2", info.data);
  } catch {
    // Legacy layouts: the SDK reader still understands them.
    const { positionData } = await (
      await poolClient(op.input.pool!)
    ).getPosition(address);
    raw = {
      owner: positionData.owner,
      lbPair: new PublicKey(op.input.pool!),
      lowerBinId: positionData.lowerBinId,
      upperBinId: positionData.upperBinId,
    };
  }
  if (
    raw.owner.toBase58() !== op.wallet ||
    raw.lbPair.toBase58() !== op.input.pool
  )
    return false;
  // Planned against landed, from the account this check already read.
  noteLandedRange(op, raw, result.context.slot);
  if (op.input.action !== "reposition") return true;
  const slippage = Number(op.details.maxActiveBinSlippage ?? 0);
  return (
    raw.upperBinId - raw.lowerBinId === op.input.maxBin! - op.input.minBin! &&
    Math.abs(raw.lowerBinId - op.input.minBin!) <=
      (Number.isSafeInteger(slippage) && slippage > 0 ? slippage : 0)
  );
}
/** Cancelled, yet every step landed: the chain completed it anyway. It is
 * reconciled and verified like any completion (no further send follows). */
export function landedAfterCancel(op: Operation) {
  return (
    !!op.cancelledAt &&
    op.steps.length > 0 &&
    op.steps.every((s) => s.status === "confirmed")
  );
}
/** Such a cancellation not yet judged. It completes once verified; a position
 * that changed since (closed, moved again) can no longer prove it, and it
 * stays cancelled for good instead of being re-read on every cycle. */
export function landedCheckPending(op: Operation) {
  return (
    landedAfterCancel(op) &&
    op.status !== "completed" &&
    op.details.landedUnverifiedAt === undefined
  );
}
export function aggregateStatus(op: Operation): Operation["status"] {
  const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
  return op.cancelledAt && !landedAfterCancel(op)
    ? "cancelled"
    : (op.details.recoveredExistingPool === true && op.verified) ||
        confirmed === op.steps.length
      ? "completed"
      : confirmed > 0
        ? "partial"
        : op.steps.some((s) => s.status === "failed" || s.status === "expired")
          ? "failed"
          : "executing";
}
export function reconcile(...args: Parameters<typeof reconcileScoped>) {
  return withLogContext(operationLogScope(args[0]), () =>
    reconcileScoped(...args),
  );
}
async function reconcileScoped(
  op: Operation,
  advance = true,
  options: {
    hydrate?: boolean;
    observations?: CycleObservations;
    /** A lapsed signature's expiry proof gave no verdict (a node behind
     * the finalized bank): the recovery tells a lagging RPC by it. */
    noVerdict?: () => void;
  } = {},
): Promise<Operation> {
  const before = structuredClone(op);
  const c = rpc();
  let changed = false;
  const observedSteps = op.steps.filter(
    (step) =>
      step.signature &&
      step.status !== "signed" &&
      step.status !== "confirmed" &&
      step.status !== "failed" &&
      step.status !== "expired",
  );
  if (observedSteps.length) {
    const cycle = options.observations;
    const reusable = (signature: string) => {
      if (cycle?.endpoint !== c.rpcEndpoint || !cycle.values.has(signature))
        return false;
      const status = cycle.values.get(signature);
      // A delayed operation must not expire from an old null observation,
      // nor stay on an old processed one (a failure there is not final).
      return (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized" ||
        Date.now() - cycle.at < 1000
      );
    };
    // undefined = no evidence in this cycle (lookup failed): keep the status.
    const values: (ExpiryVerdict | undefined)[] = observedSteps.map(
      (step) =>
        observedSignature(step.signature!) ??
        (reusable(step.signature!)
          ? cycle!.values.get(step.signature!)!
          : undefined),
    );
    const missing = observedSteps.flatMap((step, index) =>
      values[index] === undefined ? [{ step, index }] : [],
    );
    if (missing.length) {
      try {
        const result = await signatureStatuses(
          c,
          missing.map(({ step }) => step.signature!),
        );
        missing.forEach(({ index }, i) => {
          values[index] = result.value[i];
        });
      } catch (error) {
        logSwallowed("execution:reconcileScoped#1", error);
        /* Keep every success already delivered through WebSocket. */
      }
    }
    // A live null only proves "not in the status cache". Expiry needs the
    // ordered proof (finalized height, then history); a failure of either
    // read leaves the step unchanged instead of expiring it.
    const unresolved = observedSteps.flatMap((step, index) =>
      values[index] === null ? [{ step, index }] : [],
    );
    if (unresolved.length) {
      let candidates: typeof unresolved = [];
      try {
        const height = await pollingBlockHeight(c, "confirmed");
        candidates = unresolved.filter(
          ({ step }) => height > step.lastValidBlockHeight,
        );
        const verdicts = await proveExpired(
          c,
          candidates.map(({ step }) => ({
            signature: step.signature!,
            lastValidBlockHeight: step.lastValidBlockHeight,
            buildContextSlot: step.buildContextSlot,
          })),
        );
        candidates.forEach(({ index, step }, i) => {
          values[index] = verdicts[i];
          if (step.error === EXPIRY_UNPROVEN) step.error = undefined;
        });
        if (verdicts.includes(null)) options.noVerdict?.();
      } catch (error) {
        logSwallowed("execution:reconcileScoped#2", error);
        /* No verdict: an unavailable proof never expires a signature. */
        // A history that can never prove it is said on the step, where the
        // recovery stops on it (operation-recovery, zap-out).
        if (error instanceof ExpiryUnproven)
          candidates.forEach(({ step }) => {
            step.error = EXPIRY_UNPROVEN;
          });
      }
    }
    observedSteps.forEach((step, index) => {
      const value = values[index];
      if (value === undefined) return;
      if (value === "expired") {
        step.status = "expired";
        return;
      }
      step.status = transactionStatus(value, 0, step.lastValidBlockHeight);
      if (value && step.error === EXPIRY_UNPROVEN) step.error = undefined;
      if (step.status === "confirmed" && !step.metrics?.confirmedAt) {
        step.metrics = {
          ...step.metrics,
          confirmedSlot: value!.slot,
          confirmedAt: new Date().toISOString(),
          confirmationMs: step.submittedAt
            ? Date.now() - Date.parse(step.submittedAt)
            : undefined,
        };
        noteLandingTime(c, op, step);
      }
      if (step.status === "confirmed") {
        op.executionMinContextSlot = Math.max(
          op.executionMinContextSlot ?? 0,
          value!.slot,
        );
        step.error = undefined;
      }
      if (value?.err && step.status === "failed")
        step.error = JSON.stringify(value.err);
    });
    // Persist only real transitions; identical observations cost no write.
    changed =
      JSON.stringify(op.steps) !== JSON.stringify(before.steps) ||
      op.executionMinContextSlot !== before.executionMinContextSlot ||
      aggregateStatus(op) !== op.status;
  }
  const blockLiquidityConfirmed =
    op.input.action === "reshape" &&
    (op.input.reshapeMode === "blocks" || op.input.reshapeMode === "sides") &&
    op.steps.some(
      (step) =>
        step.reshapeBlock?.kind === "liquidity" && step.status === "confirmed",
    );
  const uncertainReshape = op.steps.some((step) =>
    ["submitted", "unknown"].includes(step.status),
  );
  if (
    changed ||
    (op.status === "completed" && !op.verified) ||
    (blockLiquidityConfirmed && !uncertainReshape && !op.verified) ||
    landedCheckPending(op)
  ) {
    op.status = aggregateStatus(op);
    const landing =
      op.status === "completed" &&
      landedAfterCancel(op) &&
      before.status !== "completed";
    // A failed or lagging read proves nothing either way: check again later.
    let unproven = false;
    if (
      op.input.action === "reshape" &&
      (op.status === "completed" || blockLiquidityConfirmed)
    ) {
      // A partial/cancelled block operation can already have real cash flows.
      // Verify the original owner/pool/bounds at or after confirmed receipts,
      // without treating unfinished blocks as a completed operation.
      op.verified = false;
      if (!uncertainReshape) {
        try {
          const result = await c.getMultipleAccountsInfoAndContext(
            [new PublicKey(op.input.position!)],
            { commitment: "confirmed", ...contextOptions(op) },
          );
          const info = result.value[0];
          if (result.context.slot < contextFloor(op)) unproven = true;
          else if (info?.owner.equals(programId)) {
            const raw = dlmmProgram(c).coder.accounts.decode(
              "positionV2",
              info.data,
            );
            // A block of a wide Auto Grid's rebuild resizes the position at
            // its edges: within the range it had and the range it builds.
            const block = op.details.reshapeMode === "grid-block";
            const afterMin = Number(op.details.gridBlockAfterMinBin),
              afterMax = Number(op.details.gridBlockAfterMaxBin);
            op.verified =
              raw.owner.toBase58() === op.wallet &&
              raw.lbPair.toBase58() === op.input.pool &&
              (block
                ? Number.isSafeInteger(afterMin) &&
                  Number.isSafeInteger(afterMax) &&
                  raw.lowerBinId >= Math.min(op.input.minBin!, afterMin) &&
                  raw.upperBinId <= Math.max(op.input.maxBin!, afterMax) &&
                  raw.lowerBinId <= raw.upperBinId
                : raw.lowerBinId === op.input.minBin &&
                  raw.upperBinId === op.input.maxBin);
          }
        } catch (error) {
          logSwallowed("execution:reconcileScoped#3", error);
          /* Missing/stale proof keeps PnL unavailable for now. */
          unproven = true;
        }
      } else unproven = true;
    } else if (op.status === "completed") {
      try {
        if (
          op.input.action === "open" ||
          op.input.action === "add" ||
          op.input.action === "reposition"
        )
          // One account read (like the reshape proof above), not a pool
          // client plus getPosition: the owner/pair/bounds are in the account.
          op.verified = await positionLanded(c, op);
        else if (op.input.action === "close")
          op.verified = await positionClosedOnChain(
            c,
            new PublicKey(op.input.position!),
            contextFloor(op),
          );
        else if (op.input.action === "create-pool") {
          const pool = await poolClient(String(op.details.pool));
          op.verified = pool.pubkey.toBase58() === op.details.pool;
        } else op.verified = true;
      } catch (error) {
        logSwallowed("execution:reconcileScoped#4", error);
        op.verified = false;
        unproven = true;
      }
    }
    if (landing && op.verified) {
      // The cancel only stopped further sends; keep why it was cancelled.
      if (op.details.cancelledBeforeLanding === undefined) {
        op.details.cancelledBeforeLanding = op.cancelledAt!;
        if (op.recovery?.message) op.details.cancelReason = op.recovery.message;
      }
    } else if (landing) {
      // Landed, yet the position no longer shows it: it stays cancelled (no
      // verified completion is invented) and is not read again.
      op.status = "cancelled";
      if (!unproven) op.details.landedUnverifiedAt = new Date().toISOString();
    }
    if (op.status === "completed") {
      const completedAt = op.metrics?.completedAt ?? new Date().toISOString();
      op.metrics = {
        ...op.metrics,
        completedAt,
        totalMs: op.metrics?.startedAt
          ? Math.max(
              0,
              Date.parse(completedAt) - Date.parse(op.metrics.startedAt),
            )
          : undefined,
      };
    }
    attachLateBundleIds(op);
    if (!(await replace("operation", op.id, op.wallet, before, op)))
      return required(
        (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
        "Operação",
      );
  }
  // Persist confirmation before historical RPC calls, and send the next signed
  // step first. A slow getTransaction must not hold up the execution queue.
  const current = advance ? await advanceApprovedOperation(op) : op;
  try {
    notifyPartialAttention(before, current);
  } catch (error) {
    logSwallowed("execution:reconcileScoped#5", error);
    /* notices never interfere with reconciliation */
  }
  return options.hydrate === false ? current : hydrateLedger(current);
}
