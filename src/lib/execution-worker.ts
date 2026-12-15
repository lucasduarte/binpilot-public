import { needsLedgerRead } from "./operation-view";
import { hasPendingManualBatch } from "./signed-batch-policy";
import { network } from "./meteora";
import { logSwallowed } from "./diagnostic-log";
import {
  list,
  appendAudit,
  observationOperations,
  operationStamps,
  operationsById,
} from "./store";
import type { Operation } from "./types";
import { recoveryJobActive } from "./execution-common";
import {
  hasInFlightStep,
  hydrateHistory,
  scheduleHistory,
} from "./execution-history";
import {
  landedCheckPending,
  observeOperations,
  reconcile,
} from "./execution-reconcile";

export async function allOperations(
  wallet: string,
  observedByJob: (id: string) => boolean = () => false,
  options: { advance?: boolean } = {},
) {
  const operations = await list<Operation>("operation", wallet);
  const pending = operations.filter(
    (op) =>
      op.network === network &&
      (hasInFlightStep(op) ||
        (op.status === "completed" && !op.verified) ||
        landedCheckPending(op)),
  );
  pending.sort(
    (a, b) => Number(hasInFlightStep(b)) - Number(hasInFlightStep(a)),
  );
  const refreshed = new Map(operations.map((op) => [op.id, op]));
  const selected = pending.slice(0, 20).filter((op) => !observedByJob(op.id));
  const observations = await observeOperations(selected);
  for (const op of selected) {
    refreshed.set(
      op.id,
      await reconcile(op, options.advance ?? true, {
        hydrate: false,
        observations,
      }),
    );
  }
  // Live observations/sends run first; historical work has its own small budget.
  await hydrateHistory(
    [...refreshed.values()].filter((op) => op.network === network),
    `wallet:${wallet}`,
    observedByJob,
  );
  return list<Operation>("operation", wallet);
}
const HISTORY_RELOAD_MS = 10000;
let historyLoadedAt = -Infinity;
/** Write stamp of each operation last seen with nothing to hydrate (no
 * missing receipt, or a step still in flight): both change only through a
 * write, which stamps updated_at, so it is not decoded again until then. */
const historySettled = new Map<string, string>();
/** Bound for a stamp that could not tell two writes apart (same ms). */
const HISTORY_RESCAN_MS = 10 * 60_000;
let historyScannedAt = -Infinity;
/** Tests only: the next full worker tick reloads the history again. */
export function resetHistoryReload() {
  historyLoadedAt = -Infinity;
  historySettled.clear();
}
/** Operations whose receipts the history pass may hydrate: the same set as a
 * filter of the whole history, decoding only operations written since the
 * last pass (and those still waiting for a receipt). */
async function historyCandidates() {
  if (Date.now() - historyScannedAt >= HISTORY_RESCAN_MS) {
    historyScannedAt = Date.now();
    historySettled.clear();
  }
  const stamps = await operationStamps();
  const present = new Map(stamps.map((row) => [row.id, row.updatedAt]));
  for (const id of historySettled.keys())
    if (!present.has(id)) historySettled.delete(id);
  const changed = stamps
    .filter((row) => historySettled.get(row.id) !== row.updatedAt)
    .map((row) => row.id);
  const candidates: Operation[] = [];
  for (const op of await operationsById(changed)) {
    if (!hasInFlightStep(op) && needsLedgerRead(op)) candidates.push(op);
    else if (present.has(op.id)) historySettled.set(op.id, present.get(op.id)!);
  }
  return candidates;
}
export async function workerTick(
  options: { manualBatchesOnly?: boolean } = {},
) {
  const operations = (await observationOperations()).filter(
    (op) =>
      op.network === network &&
      (!options.manualBatchesOnly || hasPendingManualBatch(op)),
  );
  operations.sort(
    (a, b) => Number(hasInFlightStep(b)) - Number(hasInFlightStep(a)),
  );
  const refreshed = new Map(operations.map((op) => [op.id, op]));
  // A live recovery job owns its operation (status, CAS, rebroadcast), as in
  // allOperations: a second driver only duplicates reads and races its writes.
  const selected = operations.filter(
    (op) =>
      ((op.status === "completed" && !op.verified) ||
        landedCheckPending(op) ||
        hasInFlightStep(op)) &&
      !recoveryJobActive(op.id),
  );
  const observations = await observeOperations(selected);
  // Observations share RPC calls; sends remain ordered to avoid balance races.
  for (const op of selected) {
    try {
      refreshed.set(
        op.id,
        await reconcile(op, true, { hydrate: false, observations }),
      );
    } catch (error) {
      logSwallowed("execution:workerTick", error);
      // One unavailable pool/RPC must not strand unrelated approved batches.
      await appendAudit({
        wallet: op.wallet,
        operation: op.id,
        position: op.input.position,
        category: "operation",
        level: "warning",
        message:
          "Falha ao acompanhar lote assinado; mantendo assinaturas para a próxima verificação.",
        data: {
          error: error instanceof Error ? error.message : "Falha de consulta",
        },
      });
    }
  }
  const current = [...refreshed.values()];
  // The one-second approved-batch loop never reloads settled history.
  // Historical receipts are hydrated by the full worker and wallet refresh;
  // the full worker looks for missing receipts at most every 10 s (it ticks
  // every 750 ms while a batch is in flight), decoding only what changed.
  if (options.manualBatchesOnly) scheduleHistory(current);
  else if (Date.now() - historyLoadedAt >= HISTORY_RELOAD_MS) {
    historyLoadedAt = Date.now();
    scheduleHistory(await historyCandidates());
  }
  // Fast cadence only for batches this loop drives (a job paces its own).
  return current.some((op) => {
    if (recoveryJobActive(op.id)) return false;
    const next = op.steps.find((s) => s.status !== "confirmed");
    return op.cancelledAt
      ? hasInFlightStep(op)
      : op.openingApproval === "signed" &&
          next &&
          ["signed", "submitted", "unknown"].includes(next.status);
  });
}
