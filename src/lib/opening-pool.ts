import type { Pool } from "./types";

/** The pool read on chain for the deposit, with the list's TVL, volume and
 * fees when the index did not answer for this read: they were on screen a
 * moment ago, and the summary would lose the yield without a word. */
export function withListMetrics(read: Pool, listed: Pool | null): Pool {
  if (!read.unindexed || !listed || listed.unindexed) return read;
  if (listed.address !== read.address) return read;
  const pool = { ...listed, ...read };
  delete pool.unindexed;
  return {
    ...pool,
    name: listed.name,
    x: { ...listed.x, ...read.x, symbol: listed.x.symbol },
    y: { ...listed.y, ...read.y, symbol: listed.y.symbol },
    tvl: listed.tvl,
    volume24h: listed.volume24h,
    volume1h: listed.volume1h,
    fees24h: listed.fees24h,
  };
}

const seen = new WeakMap<Pool, number>();
/** The pools of a list or of the positions, stamped as they arrive: one
 * opened from there an hour later has a price an hour old. */
export function markPoolsSeen(pools: Iterable<Pool>, at: number): void {
  for (const pool of pools) if (!seen.has(pool)) seen.set(pool, at);
}
/** When this read of the pool arrived, by this machine's clock (the read's
 * own time is the engine computer's, which may be minutes apart). */
export function poolSeenAt(pool: Pool, now: number): number {
  const at = seen.get(pool);
  if (at !== undefined) return at;
  seen.set(pool, now);
  return now;
}

/** From here on, the price a range was drawn from is said to be old. */
export const POOL_PRICE_STALE_MS = 60_000;
