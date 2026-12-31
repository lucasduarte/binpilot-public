import { cardPrice } from "./card-format";
import { formatNumber, signOf } from "./display-format";
import {
  valueScaleLabel,
  valueScaleText,
  type ValueScale,
} from "./market-cap-scale";
import { binPrice } from "./math";
import { formatTokenPrice, positionPriceRange } from "./position-price-range";
import { tokenPrice } from "./token-side";
import type { Position } from "./types";

type Shape = Pick<Position, "pool" | "minBin" | "maxBin"> &
  Partial<Pick<Position, "quote">>;

/** What the chart reads of the card's market cap scale. */
export type LevelScale = {
  at: (poolPrice: number) => number | undefined;
  now: number;
  scale?: ValueScale;
};

/** "+9.2%", "−5.8%" (the panel's minus sign, one decimal). */
export function signedPercent(value: number): string {
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return `${signOf(value, text)}${text}%`;
}

/** A pool price (Y per X) as the card writes a level. */
export function levelText(
  p: Shape,
  poolPrice: number,
  marketCap?: LevelScale,
): string {
  if (marketCap) {
    const scale = marketCap.scale ?? "mc";
    return `${valueScaleLabel(scale)} ${valueScaleText(marketCap.at(poolPrice), scale)}`;
  }
  const range = positionPriceRange(p);
  const token = tokenPrice(p.pool, poolPrice);
  return range && token !== undefined
    ? formatTokenPrice(range, token)
    : cardPrice(token ?? poolPrice);
}

/** The level of the price now ("$735.11", "MC $3.52M"). */
export const nowText = (
  p: Shape & { pool: { price: number } },
  marketCap?: LevelScale,
) =>
  marketCap
    ? `${valueScaleLabel(marketCap.scale ?? "mc")} ${valueScaleText(marketCap.now, marketCap.scale ?? "mc")}`
    : levelText(p, p.pool.price);

/** How far a pool price is from the price now, in % of the token's price
 * (or market cap): positive above. Undefined without a usable number. */
export function moveFromNow(
  p: Shape & { pool: { price: number } },
  poolPrice: number,
  marketCap?: LevelScale,
): number | undefined {
  if (marketCap) {
    const cap = marketCap.at(poolPrice);
    if (cap === undefined || !(marketCap.now > 0)) return undefined;
    return (cap / marketCap.now - 1) * 100;
  }
  const at = tokenPrice(p.pool, poolPrice);
  const now = tokenPrice(p.pool, p.pool.price);
  if (at === undefined || now === undefined || !(now > 0)) return undefined;
  const move = (at / now - 1) * 100;
  return Number.isFinite(move) ? move : undefined;
}

/** A bin as a level of the chart: its pool price, its text and its distance
 * from the price now. Undefined when the bin has no usable price. */
export function binLevel(
  p: Shape & { pool: { price: number } },
  bin: number,
  marketCap?: LevelScale,
): { price: number; text: string; fromNow?: number } | undefined {
  let price: number;
  try {
    price = binPrice(bin, p.pool.binStep, p.pool.x.decimals, p.pool.y.decimals);
  } catch {
    return undefined;
  }
  if (!Number.isFinite(price) || price <= 0) return undefined;
  const fromNow = moveFromNow(p, price, marketCap);
  return {
    price,
    text: levelText(p, price, marketCap),
    ...(fromNow !== undefined ? { fromNow } : {}),
  };
}

/** The label over a trigger line: "↑ rebalanceia em $802.66 · +9.2%", the
 * follower's "⇡ move a faixa em … · +4.0%"; narrow charts drop the words
 * ("↑ $802.66 · +9.2%"). The arrow follows the sign of the distance from the
 * price now; `fallback` gives it when that distance is unknown. */
export function triggerChartLabel(
  level: { text: string; fromNow?: number },
  what: "rebalance" | "move",
  fallback: "down" | "up",
  compact = false,
): string {
  const up =
    level.fromNow === undefined ? fallback === "up" : level.fromNow >= 0;
  const arrow = what === "rebalance" ? (up ? "↑" : "↓") : up ? "⇡" : "⇣";
  const move =
    level.fromNow === undefined ? "" : ` · ${signedPercent(level.fromNow)}`;
  if (compact) return `${arrow} ${level.text}${move}`;
  return `${arrow} ${what === "rebalance" ? "rebalanceia" : "move a faixa"} em ${level.text}${move}`;
}
