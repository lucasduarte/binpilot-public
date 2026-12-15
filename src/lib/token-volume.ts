import { poolVolume } from "./pool-volume";
import type { TokenInsight } from "./token-market";
import type { Pool } from "./types";

/** Windows of the token's own volume (Jupiter stats of the token: every
 * pool and venue it trades on, not only Meteora). */
export type TokenVolumeWindow = "1h" | "24h";

/** The token's traded volume in USD over `window` across every pool
 * (Jupiter: buys + sells). Undefined when either side is unknown. */
export function tokenVolume(
  insight: TokenInsight | undefined,
  window: TokenVolumeWindow,
) {
  const buy = window === "1h" ? insight?.buyVolume1h : insight?.buyVolume24h;
  const sell = window === "1h" ? insight?.sellVolume1h : insight?.sellVolume24h;
  if (buy === undefined || sell === undefined) return undefined;
  const total = buy + sell;
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

/** This pool's share of the token's volume over `window`, in percent:
 * how much of the token's trading passes here (where the fees are). The
 * two figures come from different indexers at slightly different moments:
 * a pool above the token's total reads as 100%. Undefined without both. */
export function poolVolumeShare(
  pool: Pick<Pool, "volumeByWindow" | "volume1h" | "volume24h" | "unindexed">,
  insight: TokenInsight | undefined,
  window: TokenVolumeWindow,
) {
  const total = tokenVolume(insight, window);
  const here = poolVolume(pool, window);
  if (total === undefined || here === undefined || !(total > 0))
    return undefined;
  return Math.min(100, (here / total) * 100);
}
