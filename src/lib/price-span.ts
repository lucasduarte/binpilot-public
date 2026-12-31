import { binPrice, liquidityRange, priceBin } from "./math";
import type { OpeningRangeMode } from "./headroom";
import type { CandleFrame, PoolCandle } from "./price-chart-model";
import type { Pool } from "./types";

/** "Mínimo e máximo de 1h · 4h · 24h · 7d" (Nova posição): the range that
 * holds every price the pool had in that window, as the percents the fields
 * take. Each window reads the finest candles that cover it (pool-candles.ts);
 * the prices are the pool's own (Y per X), as the fields are. Pure. */
export const PRICE_SPANS = [
  { key: "1h", hours: 1, frame: "5m", seconds: 300 },
  { key: "4h", hours: 4, frame: "5m", seconds: 300 },
  { key: "24h", hours: 24, frame: "30m", seconds: 1800 },
  { key: "7d", hours: 168, frame: "4h", seconds: 14_400 },
] as const satisfies readonly {
  key: string;
  hours: number;
  frame: CandleFrame;
  seconds: number;
}[];
export type PriceSpanKey = (typeof PRICE_SPANS)[number]["key"];

/** What is known of one frame's candles: none yet, read at `at` (ms), or a
 * read that failed (or is too old to be called "the last hour"). */
export type SpanRead =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ready"; candles: readonly PoolCandle[]; at: number };
export type SpanReads = Partial<Record<CandleFrame, SpanRead>>;

export type PriceSpan = { key: PriceSpanKey } & (
  | { state: "loading" | "failed" }
  | { state: "ready"; low: number; high: number }
);

/** The windows to offer. One with nothing older than the window before it
 * (a pool younger than that, or without trades) is left out: it would say
 * "7d" of a day. A longer window always holds the shorter ones, and all of
 * them the price now. */
export function priceSpans(price: number, reads: SpanReads): PriceSpan[] {
  if (!(price > 0)) return [];
  const spans: PriceSpan[] = [];
  let low = price;
  let high = price;
  let before = 0;
  for (const { key, hours, frame, seconds } of PRICE_SPANS) {
    const read = reads[frame] ?? { state: "loading" as const };
    if (read.state !== "ready") {
      spans.push({ key, state: read.state });
      continue;
    }
    const now = read.at / 1000;
    const inside = read.candles.filter(
      (c) => c.t + seconds > now - hours * 3600,
    );
    const older = inside.some((c) => c.t + seconds <= now - before * 3600);
    before = hours;
    if (!inside.length || (hours > 1 && !older)) continue;
    for (const c of inside) {
      low = Math.min(low, c.l);
      high = Math.max(high, c.h);
    }
    spans.push({ key, state: "ready", low, high });
  }
  return spans;
}

/** The most each field takes (opening-range-fields.tsx). */
export const RANGE_LIMITS = { lower: 90, upper: 500 };
/** Up to the next hundredth, so the bin of the extreme stays inside. */
const outward = (percent: number) =>
  Math.max(0, Math.ceil(percent * 100 - 1e-6) / 100);

/** The percents that hold `span`, from the bin of its lowest price to the
 * bin of its highest, whatever the fields take. */
function spanReach(
  pool: Pick<Pool, "price" | "binStep" | "x" | "y">,
  span: { low: number; high: number },
) {
  const edge = (price: number, rounding: "up" | "down") =>
    binPrice(
      priceBin(price, pool.binStep, pool.x.decimals, pool.y.decimals, rounding),
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
    ) / pool.price;
  return {
    lower: outward((1 - edge(span.low, "down")) * 100),
    upper: outward((edge(span.high, "up") - 1) * 100),
  };
}

/** The fields' percents that hold `span`, from the bin of its lowest price to
 * the bin of its highest, stopped at what each field takes (spanCut says
 * when). */
export function spanPercents(
  pool: Pick<Pool, "price" | "binStep" | "x" | "y">,
  span: { low: number; high: number },
) {
  const reach = spanReach(pool, span);
  return {
    lower: Math.min(RANGE_LIMITS.lower, reach.lower),
    upper: Math.min(RANGE_LIMITS.upper, reach.upper),
  };
}

/** The sides on which the window goes past what the field takes: the range
 * stops at the limit and does NOT hold the window's lowest (or highest)
 * price. A memecoin whose week's high is 20 times the price fills +500%,
 * and the button must not read as "the range of the week". */
export function spanCut(
  pool: Pick<Pool, "price" | "binStep" | "x" | "y">,
  span: { low: number; high: number },
) {
  const reach = spanReach(pool, span);
  return {
    lower: reach.lower > RANGE_LIMITS.lower,
    upper: reach.upper > RANGE_LIMITS.upper,
  };
}

/** Which fields a side of the opening has. */
export const spanSides = (mode: OpeningRangeMode) => ({
  lower: mode !== "ask",
  upper: mode !== "bid",
});

/** Whether those percents hold a bin on the sides this opening needs: with
 * the price at the very top of the window there is nothing to sell into
 * above it. */
export function spanFits(
  pool: Pick<Pool, "price" | "binStep" | "x" | "y" | "activeId">,
  mode: OpeningRangeMode,
  { lower, upper }: { lower: number; upper: number },
) {
  if (mode === "both" && !lower && !upper) return false;
  try {
    liquidityRange(
      pool.price,
      lower,
      upper,
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
      mode,
      pool.activeId,
    );
    return true;
  } catch {
    return false;
  }
}
