import { settleWithLimit } from "./recent-closed";
import type { WalletClosedPosition, WalletHistoryPool } from "./types";
import { walletClosedPositions, walletHistory } from "./watched-wallets";

/** The wallet's closed positions of the last 90 days, read on the server for
 * the bot's "📊 Desempenho": the same public Meteora history the panel's
 * Desempenho page reads (use-wallet-performance.ts), with the same bounds
 * (the 60 most recently closed pools, 3 reads at a time). No RPC: the
 * indexed data API only. The read takes tens of seconds with many pools, so
 * one result serves every request for ten minutes. */
export const PERFORMANCE_WINDOW_DAYS = 90;
const MAX_POOLS = 60;
const MAX_PAGES = 20;
const CONCURRENCY = 3;
const TTL_MS = 10 * 60_000;

export type WalletPerformanceRead = {
  positions: WalletClosedPosition[];
  /** A cap was hit or a pool's read failed: totals are not the whole. */
  partial: boolean;
  /** When it was read (ms): a kept one is up to 10 min old. */
  readAt?: number;
};
export type WalletPerformanceSources = {
  history: typeof walletHistory;
  closed: typeof walletClosedPositions;
};

const cache = new Map<string, { at: number; value: WalletPerformanceRead }>();
const pending = new Map<string, Promise<WalletPerformanceRead>>();
export function resetWalletPerformanceCache() {
  cache.clear();
  pending.clear();
}

async function read(
  wallet: string,
  now: number,
  sources: WalletPerformanceSources,
): Promise<{ value: WalletPerformanceRead; failed: number }> {
  const since = now - PERFORMANCE_WINDOW_DAYS * 86_400_000;
  const pools: WalletHistoryPool[] = [];
  let capped = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await sources.history(wallet, page);
    pools.push(...data.pools);
    if (!data.hasNext || !data.pools.length) break;
    if (page === MAX_PAGES) capped = true;
  }
  const recent = [...new Map(pools.map((p) => [p.address, p])).values()]
    .filter((p) => p.lastClosedAt && Date.parse(p.lastClosedAt) >= since)
    .sort((a, b) => Date.parse(b.lastClosedAt!) - Date.parse(a.lastClosedAt!));
  if (recent.length > MAX_POOLS) capped = true;
  const results = await settleWithLimit(
    recent.slice(0, MAX_POOLS),
    CONCURRENCY,
    (pool) => sources.closed(wallet, pool.address),
  );
  const failed = results.filter((r) => r.status === "rejected").length;
  return {
    failed,
    value: {
      positions: results
        .flatMap((r) => (r.status === "fulfilled" ? r.value.positions : []))
        .filter((p) => !p.pnl.closedAt || Date.parse(p.pnl.closedAt) >= since),
      partial: capped || failed > 0,
    },
  };
}

export async function walletPerformance(
  wallet: string,
  now = Date.now(),
  sources: WalletPerformanceSources = {
    history: walletHistory,
    closed: walletClosedPositions,
  },
): Promise<WalletPerformanceRead> {
  const hit = cache.get(wallet);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const running = pending.get(wallet);
  if (running) return running;
  const task = read(wallet, now, sources)
    .then(({ value: read, failed }) => {
      const value = { ...read, readAt: now };
      // A read with failed pools is not kept as if it were whole.
      if (!failed) cache.set(wallet, { at: now, value });
      return value;
    })
    .finally(() => pending.delete(wallet));
  pending.set(wallet, task);
  return task;
}
