import { cardPrice } from "./card-format";
import { compactUsd, formatNumber } from "./display-format";
import { MAJOR_MINTS } from "./tokens";
import { pricedInDollars, tokenIsInverted } from "./token-side";

/** Price ↔ market cap of a pool's token, shared by the range notices and the
 * bot's screens so they never drift. The supply is the same at every price:
 * the market cap scales with the token's price. Pure. */

type Side = { mint: string };
export function marketCapToken(pool: { x: Side; y: Side }) {
  const token = tokenIsInverted(pool)
    ? { mint: pool.y.mint, inverted: true }
    : { mint: pool.x.mint, inverted: false };
  return MAJOR_MINTS.includes(token.mint) ? undefined : token;
}
const positive = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;
/** Market cap (USD) at a pool price (Y per X), from `cap` (the token's
 * market cap now) and the pool price now. Undefined when the cap is unknown,
 * belongs to another mint, or a price is unusable; the result is undefined
 * (never 0, NaN or ∞) for a price it cannot scale. */
export function marketCapScale(
  pool: { x: Side; y: Side },
  cap: { mint: string; usd: number | undefined },
  currentPrice: number,
) {
  const token = marketCapToken(pool);
  const usd = cap.usd;
  if (
    !token ||
    token.mint !== cap.mint ||
    !positive(usd) ||
    !positive(currentPrice)
  )
    return undefined;
  return (price: number) => {
    if (!positive(price)) return undefined;
    const value = token.inverted
      ? usd * (currentPrice / price)
      : (usd / currentPrice) * price;
    return positive(value) ? value : undefined;
  };
}
/** A pool read in market cap (USD), as the position card shows it: the cap
 * now and the cap at any pool price. Undefined for a major pair or while the
 * cap is unknown: the card shows prices then. `scale` "usd": `usd` is the
 * token's price in US$ instead, and every level reads in it. */
export function poolMarketCap(
  pool: { x: Side; y: Side; price: number },
  usd: number | undefined,
  scale: ValueScale = "mc",
) {
  const token = marketCapToken(pool);
  const at =
    token && marketCapScale(pool, { mint: token.mint, usd }, pool.price);
  return at && positive(usd)
    ? { now: usd, at, inverted: token.inverted, scale }
    : undefined;
}
export type PoolMarketCap = NonNullable<ReturnType<typeof poolMarketCap>>;
/** A price range [min, max] as market caps, low → high (an inverted pool
 * flips the edges). Undefined when either edge cannot be scaled. */
export function marketCapEdges(
  at: (price: number) => number | undefined,
  minPrice: number,
  maxPrice: number,
) {
  const a = at(minPrice);
  const b = at(maxPrice);
  if (a === undefined || b === undefined) return undefined;
  return { low: Math.min(a, b), high: Math.max(a, b) };
}
/** What the cards read a token's levels in: its market cap ("mc", the
 * default) or its price in US$ ("usd"). Both are proportional to the token's
 * price (the supply does not move), so every scale above serves both: only
 * the words change. */
export type ValueScale = "mc" | "usd";
export const poolValueScale = (
  pool: { x: Side; y: Side },
  chosen: ValueScale,
): ValueScale => (pricedInDollars(pool) ? "usd" : chosen);
/** A token's value now in the cards' scale: its market cap (a plain number,
 * USD) or its price in US$ (`{ usdPrice }`). */
export type TokenValue = number | { usdPrice: number };
/** The number behind a TokenValue (USD either way). */
export const tokenValueUsd = (value: TokenValue | undefined) =>
  typeof value === "object" && value !== null ? value.usdPrice : value;
/** The scale a TokenValue is in. */
export const tokenValueScale = (value: TokenValue | undefined): ValueScale =>
  typeof value === "object" && value !== null ? "usd" : "mc";
/** `usd` (a value read in market cap's place) as the scale asks: a plain
 * number for "mc", `{ usdPrice }` for "usd"; undefined stays undefined. */
export const asTokenValue = (
  usd: number | undefined,
  scale: ValueScale,
): TokenValue | undefined =>
  usd === undefined ? undefined : scale === "usd" ? { usdPrice: usd } : usd;
/** The cards' label of a scale: "MC" or "Preço". */
export const valueScaleLabel = (scale: ValueScale) =>
  scale === "usd" ? "Preço" : "MC";
/** Its long name: "Market cap" or "Preço US$". */
export const valueScaleName = (scale: ValueScale) =>
  scale === "usd" ? "Preço US$" : "Market cap";
/** A value in its scale: a market cap "$1.2M", a price "$0.0₅6253"
 * (tiny prices keep significant digits, like the cards' prices); "—" when
 * unknown. */
export function valueScaleText(value: number | undefined, scale: ValueScale) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (scale === "mc") return compactUsd(value);
  const abs = Math.abs(value);
  const text =
    abs === 0
      ? "0"
      : abs < 0.01
        ? cardPrice(abs)
        : abs >= 100
          ? // "$1,154.59": cents are all a price in the hundreds needs.
            formatNumber(abs, { maximumFractionDigits: 2 })
          : abs >= 1
            ? formatNumber(abs, { maximumFractionDigits: 4 })
            : formatNumber(abs, { maximumSignificantDigits: 4 });
  return `${value < 0 ? "−" : ""}$${text}`;
}
