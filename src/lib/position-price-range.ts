import { cardPrice } from "./card-format";
import { formatNumber } from "./display-format";
import { binPrice } from "./math";
import { quoteOfPool } from "./quote";
import { SOL } from "./tokens";
import { pricedInDollars, tokenIsInverted, tokenPrice } from "./token-side";
import type { Position } from "./types";

type Shape = Pick<Position, "pool" | "minBin" | "maxBin"> &
  Partial<Pick<Position, "quote">>;

export interface PositionPriceRange {
  /** Lowest and highest price of the token inside the range. */
  low: number;
  high: number;
  /** "usd": US$ per token; "sol": SOL per token; "pair": the pool has neither
   * (priced in its Y token, named by `unit`). */
  kind: "usd" | "sol" | "pair";
  /** Symbol of the token that is priced, for the hover. */
  token: string;
  /** "US$", "SOL" or the symbol of Y. */
  unit: string;
}

/** A price of the POOL (Y per X in whole tokens, `binPrice`) as the price of
 * the token in the unit of the range (1 / it for an inverted pool);
 * undefined when it is not a usable number. */
export const tokenPriceOfPoolPrice = (
  p: Pick<Shape, "pool">,
  poolPrice: number,
): number | undefined => tokenPrice(p.pool, poolPrice);

export function positionPriceRange(p: Shape): PositionPriceRange | undefined {
  const { x, y, binStep } = p.pool;
  if (
    !Number.isSafeInteger(p.minBin) ||
    !Number.isSafeInteger(p.maxBin) ||
    p.maxBin < p.minBin ||
    !Number.isInteger(binStep) ||
    binStep <= 0
  )
    return undefined;
  let lowerEdge: number, upperEdge: number;
  try {
    lowerEdge = binPrice(p.minBin, binStep, x.decimals, y.decimals);
    upperEdge = binPrice(p.maxBin + 1, binStep, x.decimals, y.decimals);
  } catch {
    return undefined;
  }
  const usable = (v: number) => Number.isFinite(v) && v > 0;
  if (!usable(lowerEdge) || !usable(upperEdge)) return undefined;
  const dollar =
    (p.quote ?? quoteOfPool(p.pool)) === "USDC" || pricedInDollars(p.pool);
  const inverted = tokenIsInverted(p.pool);
  const low = inverted ? 1 / upperEdge : lowerEdge;
  const high = inverted ? 1 / lowerEdge : upperEdge;
  if (!usable(low) || !usable(high)) return undefined;
  const token = inverted ? y : x;
  return dollar
    ? { low, high, kind: "usd", token: token.symbol, unit: "USD" }
    : y.mint === SOL || inverted
      ? { low, high, kind: "sol", token: token.symbol, unit: "SOL" }
      : { low, high, kind: "pair", token: token.symbol, unit: y.symbol };
}

/** Below it a price is written with its zeros in subscript (cardPrice). */
const SUBSCRIPT_BELOW = 0.01;
/** Fraction digits that show a price with enough precision for its size:
 * whole dollars from 1,000, cents up to there, four significant digits below
 * 1 ("0.2034", "0.01234"). */
function priceDecimals(value: number) {
  if (value >= 1000) return 0;
  if (value >= 1) return 2;
  return Math.min(10, 3 - Math.floor(Math.log10(value)));
}
const plain = (value: number, decimals: number) =>
  formatNumber(value, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

/** "$1,119 – $1,316" (dollar world) or "0.0123 – 0.0145 SOL": plain decimals
 * sized to the price, the same on both edges, and widened when a narrow range
 * would show two equal edges. Below 0.01 the leading zeros are counted in
 * subscript, as in every other price ("0.0₄1234"). */
export function formatPriceRange(range: PositionPriceRange): string {
  const [low, high] = priceRangeEdges(range);
  return `${low} – ${high}${range.kind === "usd" ? "" : ` ${range.unit}`}`;
}
/** The two edges of formatPriceRange, low and high, without the unit of a
 * pool that is not in dollars. */
export function priceRangeEdges(range: PositionPriceRange): [string, string] {
  const { low, high } = range;
  const prefix = range.kind === "usd" ? "$" : "";
  if (Math.min(low, high) < SUBSCRIPT_BELOW)
    return [`${prefix}${cardPrice(low)}`, `${prefix}${cardPrice(high)}`];
  let decimals = Math.max(priceDecimals(low), priceDecimals(high));
  // Dollars from 1 up in cents at most, whatever the other edge needs.
  const cents = (value: number) =>
    range.kind === "usd" && value >= 1 ? Math.min(decimals, 2) : decimals;
  const short = [low, high].map((v) => `${prefix}${plain(v, cents(v))}`);
  if (short[0] !== short[1]) return [short[0], short[1]];
  const limit = decimals + 4;
  while (plain(low, decimals) === plain(high, decimals) && decimals < limit)
    decimals++;
  return [
    `${prefix}${plain(low, decimals)}`,
    `${prefix}${plain(high, decimals)}`,
  ];
}

/** The hover that goes with the price range: what the prices are and, only
 * here, the bins behind them. */
export function priceRangeTitle(p: Shape, range?: PositionPriceRange): string {
  const bins = `bins ${p.minBin} a ${p.maxBin} · ${p.maxBin - p.minBin + 1} ${
    p.maxBin - p.minBin === 0 ? "bin" : "bins"
  } · bin step ${p.pool.binStep}`;
  return range
    ? `Faixa de preço de ${range.token} em ${range.unit} · ${bins}`
    : bins;
}

export function formatCurrentPrice(p: Shape & Pick<Position, "activeId">) {
  if (!Number.isSafeInteger(p.activeId)) return undefined;
  const bin = positionPriceRange({
    ...p,
    minBin: p.activeId,
    maxBin: p.activeId,
  });
  if (!bin) return undefined;
  const value = Math.sqrt(bin.low * bin.high);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return formatTokenPrice(bin, value);
}

/** The current price of the token in US$ for a SOL-world position ("$1,312"):
 * the middle of the active bin, in SOL, × the SOL price the panel uses.
 * Undefined for the dollar world (already in $), a pair priced in another
 * token, or without a usable SOL price. */
export function formatCurrentPriceUsd(
  p: Shape & Pick<Position, "activeId">,
  solUsd: number | undefined,
) {
  if (solUsd === undefined || !Number.isFinite(solUsd) || solUsd <= 0) return;
  if (!Number.isSafeInteger(p.activeId)) return;
  const bin = positionPriceRange({
    ...p,
    minBin: p.activeId,
    maxBin: p.activeId,
  });
  if (!bin || bin.kind !== "sol") return;
  const value = Math.sqrt(bin.low * bin.high) * solUsd;
  if (!Number.isFinite(value) || value <= 0) return;
  return formatTokenPrice({ kind: "usd", unit: "USD" }, value);
}

export function formatTokenPrice(
  range: Pick<PositionPriceRange, "kind" | "unit">,
  value: number,
): string {
  const prefix = range.kind === "usd" ? "$" : "";
  const suffix = range.kind === "usd" ? "" : ` ${range.unit}`;
  const text =
    value < SUBSCRIPT_BELOW
      ? cardPrice(value)
      : plain(value, priceDecimals(value));
  return `${prefix}${text}${suffix}`;
}

export function rangeWidthPercent(
  range: Pick<PositionPriceRange, "low" | "high">,
): number | undefined {
  const { low, high } = range;
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0) return;
  const value = (1 - low / high) * 100;
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** "15.1% · 82 bins" (bins left out with `bins: false`): what goes after the
 * prices of the range. Empty without a usable width. */
export function formatRangeWidth(
  p: Pick<Shape, "minBin" | "maxBin">,
  range: Pick<PositionPriceRange, "low" | "high">,
  { bins = true }: { bins?: boolean } = {},
): string {
  const width = rangeWidthPercent(range);
  if (width === undefined) return "";
  const text = `${formatNumber(width, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}%`;
  const count = p.maxBin - p.minBin + 1;
  if (!bins || !Number.isSafeInteger(count) || count <= 0) return text;
  return `${text} · ${count} ${count === 1 ? "bin" : "bins"}`;
}
