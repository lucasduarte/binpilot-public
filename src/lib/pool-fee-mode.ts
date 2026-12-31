import { SOL } from "./tokens";
import type { Pool } from "./types";

/** In which token a DLMM pool pays its LPs. Most charge each swap in the
 * token that comes in, so half of the fees arrive as the pool's token and
 * follow its price; some charge always in token Y. When Y is SOL those are the
 * pools whose fees are SOL and nothing else. Pure. */

/** The mode as the chain and the Meteora index give it (0 or 1), as a pool's
 * field: nothing when it is anything else, never assumed. */
export const feeModeOf = (mode: unknown): Pick<Pool, "collectFeeMode"> =>
  mode === 0 || mode === 1 ? { collectFeeMode: mode } : {};

/** The seal of a pool that pays always in one token: which, and whether that
 * is SOL. Undefined for one that pays in both, or whose mode was not read. */
export function singleTokenFees(
  pool: Pick<Pool, "collectFeeMode" | "x" | "y">,
): { symbol: string; sol: boolean; title: string } | undefined {
  if (pool.collectFeeMode !== 1) return undefined;
  const sol = pool.y.mint === SOL;
  const { symbol } = pool.y;
  return {
    symbol,
    sol,
    title: sol
      ? "Esta pool cobra toda a taxa em SOL: o que você ganha não depende do preço do token"
      : pool.x.mint === SOL
        ? `Esta pool cobra toda a taxa em ${symbol}, o token: o que você ganha cai junto com ele`
        : `Esta pool cobra toda a taxa em ${symbol}`,
  };
}
