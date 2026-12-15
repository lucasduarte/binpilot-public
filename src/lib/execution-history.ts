import Decimal from "decimal.js";
import { ledgerEventCurrent, needsLedgerRead } from "./operation-view";
import {
  extractReceiptCosts,
  executionPriceEvidence,
  extractReceiptTransferFees,
} from "./receipt-costs";
import { rpc, network } from "./meteora";
import { logSwallowed } from "./diagnostic-log";
import { noteFailedTransaction } from "./operation-log";
import { get, replace } from "./store";
import type { Operation, TxStep, LedgerEvent } from "./types";
import { required } from "./execution-common";

const ledgerCursor = new Map<string, number>();
const historyCursor = new Map<string, string>();
const eventReads = new Map<string, Promise<LedgerEvent | null>>();
// Pruned-history nodes answer null forever. After a few free retries (fresh
// receipts often lag confirmation), back off per signature up to one hour.
const receiptBackoff = new Map<string, { misses: number; until: number }>();
const FREE_RECEIPT_MISSES = 3;
function receiptKey(signature: string) {
  return `${rpc().rpcEndpoint}:${signature}`;
}
function receiptReady(signature: string) {
  return (receiptBackoff.get(receiptKey(signature))?.until ?? 0) <= Date.now();
}
function recordReceipt(signature: string, found: boolean) {
  const key = receiptKey(signature);
  if (found) {
    receiptBackoff.delete(key);
    return;
  }
  const misses = (receiptBackoff.get(key)?.misses ?? 0) + 1;
  receiptBackoff.delete(key); // Re-insert: the oldest entry is evicted first.
  receiptBackoff.set(key, {
    misses,
    until:
      misses < FREE_RECEIPT_MISSES
        ? 0
        : Date.now() +
          Math.min(3600000, 2000 * 2 ** (misses - FREE_RECEIPT_MISSES)),
  });
  if (receiptBackoff.size > 2000)
    receiptBackoff.delete(receiptBackoff.keys().next().value!);
}
export function hasInFlightStep(op: Operation) {
  const uncertain = op.steps.some(
    (step) =>
      !!step.signature && ["submitted", "unknown"].includes(step.status),
  );
  if (op.cancelledAt) return uncertain;
  // Independent deposits land on their own: a failed sibling does not stop
  // the others, which stay observed until each one resolves.
  if (op.details.parallelOpening)
    return (
      uncertain ||
      (op.openingApproval === "signed" &&
        !op.steps.some((step) => ["failed", "expired"].includes(step.status)) &&
        op.steps.some((step) => !!step.signature && step.status === "signed"))
    );
  const step = op.steps.find((step) => step.status !== "confirmed");
  return !!(
    step?.signature &&
    (["submitted", "unknown"].includes(step.status) ||
      (step.status === "signed" && op.openingApproval === "signed"))
  );
}
export async function hydrateLedger(op: Operation) {
  if (hasInFlightStep(op)) return op;
  const missing = [...op.steps, ...(op.previousAttempts || [])].filter(
    (step) =>
      ["confirmed", "failed"].includes(step.status) &&
      step.signature &&
      (!op.openingApproval || step.submittedAt) &&
      receiptReady(step.signature) &&
      !op.events?.some(
        (event) =>
          event.signature === step.signature && ledgerEventCurrent(op, event),
      ),
  );
  if (!missing.length) {
    ledgerCursor.delete(op.id);
    return op;
  }
  const offset = (ledgerCursor.get(op.id) || 0) % missing.length;
  const selected = [
    ...missing.slice(offset),
    ...missing.slice(0, offset),
  ].slice(0, 4);
  ledgerCursor.set(op.id, offset + selected.length);
  if (ledgerCursor.size > 200)
    ledgerCursor.delete(ledgerCursor.keys().next().value!);
  const before = structuredClone(op);
  for (let index = 0; index < selected.length; index += 3) {
    const events = await Promise.allSettled(
      selected.slice(index, index + 3).map((step) => {
        const key = `${op.network}:${rpc().rpcEndpoint}:${op.wallet}:${op.id}:${step.signature}`;
        let pending = eventReads.get(key);
        if (!pending) {
          pending = readEvent(op, step)
            .then((event) => {
              recordReceipt(step.signature!, !!event);
              return event;
            })
            .finally(() => eventReads.delete(key));
          eventReads.set(key, pending);
        }
        return pending;
      }),
    );
    for (const result of events)
      if (result.status === "fulfilled" && result.value) {
        op.events ??= [];
        const index = op.events.findIndex(
          (event) => event.signature === result.value!.signature,
        );
        if (index < 0) op.events.push(result.value);
        else op.events[index] = { ...op.events[index], ...result.value };
      }
  }
  if (
    JSON.stringify(op.events) !== JSON.stringify(before.events) &&
    !(await replace("operation", op.id, op.wallet, before, op))
  )
    return required(
      (await get<Operation>("operation", op.id, op.wallet)) ?? undefined,
      "Operação",
    );
  return op;
}
function selectHistory(
  operations: Operation[],
  scope: string,
  observedByJob: (id: string) => boolean = () => false,
  limit = 4,
) {
  const pending = operations
    .filter(
      (op) =>
        !hasInFlightStep(op) && !observedByJob(op.id) && needsLedgerRead(op),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!pending.length) {
    historyCursor.delete(scope);
    return [];
  }
  // A stable circular cursor covers the entire eligible history, including old
  // operations beyond the observation window and metadata that remains delayed.
  const after = historyCursor.get(scope) || "";
  const start = Math.max(
    0,
    pending.findIndex((op) => op.id > after),
  );
  const selected = [...pending.slice(start), ...pending.slice(0, start)].slice(
    0,
    limit,
  );
  historyCursor.set(scope, selected.at(-1)!.id);
  if (historyCursor.size > 200)
    historyCursor.delete(historyCursor.keys().next().value!);
  return selected;
}
export async function hydrateHistory(
  operations: Operation[],
  scope: string,
  observedByJob: (id: string) => boolean = () => false,
) {
  const selected = selectHistory(operations, scope, observedByJob);
  for (const op of selected) await hydrateLedger(op);
}
// Only receipt reads and compare-and-swap persistence run here. This queue
// never signs, advances or broadcasts an operation. One job at a time keeps
// receipt RPC concurrency <= 3 even while the live worker continues.
const historyJobs = new Map<string, Promise<void>>();
let historyTail = Promise.resolve();
export async function waitForHistoryHydration() {
  await Promise.allSettled([...historyJobs.values()]);
}
export function scheduleHistory(operations: Operation[]) {
  const capacity = 4 - historyJobs.size;
  if (capacity <= 0) return;
  const endpoint = rpc().rpcEndpoint;
  const key = (op: Operation) => `${network}:${endpoint}:${op.wallet}:${op.id}`;
  const selected = selectHistory(
    operations.filter((op) => !historyJobs.has(key(op))),
    "worker",
    () => false,
    capacity,
  );
  for (const op of selected) {
    const jobKey = key(op);
    const job = historyTail
      .then(async () => {
        // Reload after queueing: a later user action must not be overwritten by
        // the stale operation snapshot captured by an earlier worker tick.
        const current = await get<Operation>("operation", op.id, op.wallet);
        if (
          current?.network === network &&
          rpc().rpcEndpoint === endpoint &&
          !hasInFlightStep(current)
        )
          await hydrateLedger(current);
      })
      .catch((error) => {
        logSwallowed("execution:scheduleHistory", error);
      })
      .finally(() => historyJobs.delete(jobKey));
    historyJobs.set(jobKey, job);
    historyTail = job;
  }
}
async function readEvent(
  op: Operation,
  step: TxStep,
): Promise<LedgerEvent | null> {
  const tx = await rpc().getTransaction(step.signature!, {
    maxSupportedTransactionVersion: 0,
    commitment: "confirmed",
  });
  if (!tx?.meta) return null;
  // A transaction that failed on chain: its error and program log, from the
  // read above (no read of its own).
  noteFailedTransaction(op, step, tx);
  const keys = tx.transaction.message.getAccountKeys(
    tx.meta.loadedAddresses
      ? { accountKeysFromLookups: tx.meta.loadedAddresses }
      : undefined,
  );
  let walletIndex = -1;
  for (let i = 0; i < keys.length; i++)
    if (keys.get(i)?.toBase58() === op.wallet) walletIndex = i;
  const tokens = new Map<
    string,
    { mint: string; delta: Decimal; decimals: number }
  >();
  const before = new Map<string, Decimal>();
  const accounts = new Map<string, Set<string>>();
  for (const [sign, balances] of [
    [-1, tx.meta.preTokenBalances],
    [1, tx.meta.postTokenBalances],
  ] as const)
    for (const b of balances || [])
      if (b.owner === op.wallet) {
        const row = tokens.get(b.mint) || {
          mint: b.mint,
          delta: new Decimal(0),
          decimals: b.uiTokenAmount.decimals,
        };
        row.delta = row.delta.plus(
          new Decimal(b.uiTokenAmount.amount).mul(sign),
        );
        tokens.set(b.mint, row);
        const account = keys.get(b.accountIndex)?.toBase58();
        if (account)
          accounts.set(
            b.mint,
            (accounts.get(b.mint) ?? new Set<string>()).add(account),
          );
        if (sign < 0)
          before.set(
            b.mint,
            (before.get(b.mint) ?? new Decimal(0)).plus(b.uiTokenAmount.amount),
          );
      }
  const moved = Array.from(tokens.values()).filter((t) => !t.delta.isZero());
  const pricesAtExecution = await executionPriceEvidence(
    tx,
    Array.from(tokens.values()),
  ).catch((error) => (logSwallowed("execution:readEvent", error), undefined));
  const transferFees = extractReceiptTransferFees(tx, op);
  return {
    ...extractReceiptCosts(tx, op),
    ...(pricesAtExecution ? { pricesAtExecution } : {}),
    ...(transferFees ? { transferFees } : {}),
    signature: step.signature!,
    timestamp: new Date(
      (tx.blockTime || Date.now() / 1000) * 1000,
    ).toISOString(),
    action: op.input.action,
    pool: op.input.pool || String(op.details.pool || ""),
    position: op.input.position,
    solDelta:
      walletIndex >= 0
        ? new Decimal(tx.meta.postBalances[walletIndex])
            .minus(tx.meta.preBalances[walletIndex])
            .div(1e9)
            .toString()
        : "0",
    feeLamports: tx.meta.fee,
    tokens: moved.map((t) => ({ ...t, delta: t.delta.toString() })),
    // What the wallet held of each of them before, and in which of its
    // accounts: a sale sized from this receipt later tells what of the
    // balance came with it (fees-above.ts).
    ...(moved.length
      ? {
          walletTokensBefore: Object.fromEntries(
            moved.map((t) => [
              t.mint,
              (before.get(t.mint) ?? new Decimal(0)).toFixed(0),
            ]),
          ),
          walletTokenAccounts: Object.fromEntries(
            moved.map((t) => [t.mint, [...(accounts.get(t.mint) ?? [])]]),
          ),
        }
      : {}),
  };
}
