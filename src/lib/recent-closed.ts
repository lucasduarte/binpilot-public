import type {
  Operation,
  WalletClosedPosition,
  WalletHistoryPool,
} from "./types";

/**
 * One row of the Painel "Posições encerradas" list. Terminal close operations
 * carry the verified, event-level PnL; Meteora history rows cover positions
 * closed outside the app (e.g. on meteora.ag).
 */
export type RecentClosed =
  | { kind: "operation"; key: string; closedAt: string; operation: Operation }
  | {
      kind: "wallet";
      key: string;
      closedAt: string;
      position: WalletClosedPosition;
    };

const time = (value?: string) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
};

export const isTerminalClose = (op: Operation) =>
  op.input.action === "close" && op.status === "completed";

/** Most recent completed terminal close, used to refresh external history. */
export function latestTerminalClose(operations: Operation[]) {
  return operations
    .filter(isTerminalClose)
    .map((op) => ({
      id: op.id,
      at: time(op.closedPnl?.closedAt || op.createdAt),
    }))
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))[0]?.id;
}

export function recentHistoryPools(
  pools: WalletHistoryPool[],
  max = 4,
  since?: string,
  sinceCap = 16,
): WalletHistoryPool[] {
  const seen = new Set<string>();
  const sinceMs = since ? time(since) : 0;
  return pools
    .map((pool, index) => ({ pool, index }))
    .filter(({ pool }) => {
      if (!pool.address || seen.has(pool.address)) return false;
      seen.add(pool.address);
      return true;
    })
    .sort(
      (a, b) =>
        time(b.pool.lastClosedAt) - time(a.pool.lastClosedAt) ||
        a.index - b.index,
    )
    .filter(
      ({ pool }, rank) =>
        rank < Math.max(0, max) ||
        (!!since &&
          rank < sinceCap &&
          time(pool.lastClosedAt) > 0 &&
          time(pool.lastClosedAt) >= sinceMs),
    )
    .map(({ pool }) => pool);
}

/**
 * Merge terminal close operations with the wallet's indexed closed positions.
 * A position closed by the terminal is listed once, from the operation (it has
 * the reconciled ledger); duplicates are matched by position address. Sorted
 * by close time, newest first.
 */
export function recentClosedPositions(
  operations: Operation[],
  external: WalletClosedPosition[] = [],
  limit = 6,
): RecentClosed[] {
  const entries = new Map<string, RecentClosed>();
  const closes = operations
    .filter(isTerminalClose)
    .sort(
      (a, b) =>
        time(b.closedPnl?.closedAt || b.createdAt) -
        time(a.closedPnl?.closedAt || a.createdAt),
    );
  for (const op of closes) {
    const key = op.input.position || `operation:${op.id}`;
    if (entries.has(key)) continue;
    entries.set(key, {
      kind: "operation",
      key,
      closedAt: op.closedPnl?.closedAt || op.createdAt,
      operation: op,
    });
  }
  for (const position of external) {
    const key = position.address;
    if (!key || entries.has(key)) continue;
    entries.set(key, {
      kind: "wallet",
      key,
      closedAt: position.pnl.closedAt || position.pool.lastClosedAt || "",
      position,
    });
  }
  return [...entries.values()]
    .sort(
      (a, b) =>
        time(b.closedAt) - time(a.closedAt) ||
        (a.kind === b.kind ? 0 : a.kind === "operation" ? -1 : 1) ||
        a.key.localeCompare(b.key),
    )
    .slice(0, Math.max(0, limit));
}

type ComputedClose = Operation & {
  closedPnl: NonNullable<Operation["closedPnl"]>;
};
/**
 * This terminal's own close of a position the wallet history lists, when its
 * result was computed (the panel's list enriches the latest closes): the
 * reconciled PnL with capital and percent, where the history row has only the
 * gross aggregate. Undefined for a position closed outside the app, or a
 * close whose result is still unavailable (the history row stays the best
 * figure then).
 */
export function terminalCloseResult(
  position: string,
  operations: readonly Operation[],
): ComputedClose | undefined {
  return operations
    .filter(
      (op): op is ComputedClose =>
        isTerminalClose(op) &&
        !!position &&
        op.input.position === position &&
        !!op.closedPnl &&
        op.closedPnl.status !== "unavailable",
    )
    .sort(
      (a, b) =>
        time(b.closedPnl.closedAt || b.createdAt) -
        time(a.closedPnl.closedAt || a.createdAt),
    )[0];
}

/**
 * A wallet history row as the Carteiras screen shows it: with this terminal's
 * own close of that position in its place when the result was computed
 * (terminalCloseResult: deposits, withdrawals, percent), the row as it is
 * otherwise. `own` is that close, whose card is the one to open.
 */
export function withOwnClose(
  row: WalletClosedPosition,
  operations?: readonly Operation[],
): { position: WalletClosedPosition; own?: ComputedClose } {
  const own = operations
    ? terminalCloseResult(row.address, operations)
    : undefined;
  return own
    ? { position: { ...row, pnl: own.closedPnl }, own }
    : { position: row };
}

/** Run `task` over `items` with at most `limit` in flight; keeps input order. */
export async function settleWithLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = {
          status: "fulfilled",
          value: await task(items[index]),
        };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker),
  );
  return results;
}
