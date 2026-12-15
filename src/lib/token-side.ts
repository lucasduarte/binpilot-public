import { MAJOR_MINTS, SOL, USDC, USDT } from "./tokens";


type Sides = { x: { mint: string }; y: { mint: string } };

/** The token's price is 1 / the pool price (SOL is X, the token Y). */
export function tokenIsInverted(pool: Sides): boolean {
  return (
    pool.x.mint === SOL &&
    pool.y.mint !== SOL &&
    !MAJOR_MINTS.includes(pool.y.mint)
  );
}

/** The side of the pool that is priced: Y in an inverted pool, else X. */
export const pricedSide = (pool: Sides): "x" | "y" =>
  tokenIsInverted(pool) ? "y" : "x";

export const pricedInDollars = (pool: Sides): boolean =>
  !tokenIsInverted(pool) && (pool.y.mint === USDC || pool.y.mint === USDT);

type Flipped<S> = S extends "above" ? "below" : S extends "below" ? "above" : S;
/** A side of the range in bins ("above": the active bin past maxBin) as the
 * side in the token's price; anything else ("inside", none) stays. */
export function tokenSide<S extends string | undefined>(
  pool: Sides,
  binSide: S,
): S | Flipped<S> {
  if (!tokenIsInverted(pool)) return binSide;
  return (
    binSide === "above" ? "below" : binSide === "below" ? "above" : binSide
  ) as Flipped<S>;
}

/** A place on the bins' scale (0: the lowest bin, 100: the top one) as the
 * place on the token's price scale (0: its lowest price). */
export const tokenScale = (pool: Sides, percent: number): number =>
  tokenIsInverted(pool) ? 100 - percent : percent;

/** A price of the pool (Y per X in whole tokens) as the price of the token;
 * undefined when it is not a usable number. */
export function tokenPrice(pool: Sides, poolPrice: number): number | undefined {
  if (!Number.isFinite(poolPrice) || poolPrice <= 0) return undefined;
  const value = tokenIsInverted(pool) ? 1 / poolPrice : poolPrice;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Where the price stands against a range, in the token's price: the marker
 * on a low → high scale (0–100), the side when outside, how far (%) the
 * token's price is from each edge or, outside, from the nearest one, and the
 * pool prices at the token's low and high edges (to read a market cap at).
 * `lower` / `upper` / `marker` are the bins' (positionMetrics). */
export function tokenGauge(
  position: {
    pool: Sides & { price: number };
    activeId: number;
    minBin: number;
    maxBin: number;
  },
  metrics: { lower: number; upper: number; marker: number },
) {
  const { pool } = position;
  const inverted = tokenIsInverted(pool);
  const lowEdge = inverted ? metrics.upper : metrics.lower;
  const highEdge = inverted ? metrics.lower : metrics.upper;
  const low = tokenPrice(pool, lowEdge);
  const high = tokenPrice(pool, highEdge);
  const now = tokenPrice(pool, pool.price);
  const binSide =
    position.activeId > position.maxBin
      ? "above"
      : position.activeId < position.minBin
        ? "below"
        : undefined;
  const side = tokenSide(pool, binSide);
  const known = low !== undefined && high !== undefined && now !== undefined;
  return {
    marker: tokenScale(pool, metrics.marker),
    side,
    lowEdge,
    highEdge,
    toLower: known ? (1 - low / now) * 100 : undefined,
    toUpper: known ? (high / now - 1) * 100 : undefined,
    outsidePercent: !known
      ? undefined
      : side === "below"
        ? (1 - now / low) * 100
        : side === "above"
          ? (now / high - 1) * 100
          : undefined,
  };
}
