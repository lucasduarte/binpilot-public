import { cardPrice } from "./card-format";
import { formatNumber } from "./display-format";
import { binPrice } from "./math";
import {
  valueScaleLabel,
  valueScaleText,
  type PoolMarketCap,
} from "./market-cap-scale";
import { pricedInDollars, tokenIsInverted } from "./token-side";
import type { Pool, Position } from "./types";

/** The position card's price chart (position-price-chart.tsx), as numbers:
 * candles of the pool turned into what the owner reads (the token's market
 * cap or price in US$, as the card's MC | US$ switch says, or its price in
 * the quote token), with the range, the TP/SL levels and the price now in
 * the same unit. Pure: the component only draws it. */

/** Timeframes and the span each is read for (the Meteora data API refuses
 * a longer one: pool-candles.ts). */
export const CANDLE_FRAMES = {
  "5m": { hours: 6, label: "5 min · 6 h" },
  "30m": { hours: 48, label: "30 min · 2 d" },
  "1h": { hours: 72, label: "1 h · 3 d" },
  "4h": { hours: 168, label: "4 h · 7 d" },
} as const;
export type CandleFrame = keyof typeof CANDLE_FRAMES;
/** Hourly candles over 3 days; the others are one tap
 * away. */
export const DEFAULT_CANDLE_FRAME: CandleFrame = "1h";
export const candleFrame = (raw: string | null | undefined): CandleFrame =>
  raw && Object.hasOwn(CANDLE_FRAMES, raw)
    ? (raw as CandleFrame)
    : DEFAULT_CANDLE_FRAME;

/** One candle in the pool's price (Y per X), `t` in seconds; `v` is the US$
 * traded in it, when the API says. */
export type PoolCandle = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
};

/** US$ a pool paid its LPs in the candle that starts at `t`. */
export type PoolFees = { t: number; usd: number };
/** The strip under the candles: what was traded, or what it paid. */
export type PriceChartBars = "volume" | "fees";

/** "value": the card's scale (market cap or US$, through `marketCap`);
 * "quote": the token's price in the pool's quote token (SOL, or USDC). */
export type PriceChartMode = "value" | "quote";

type ChartPool = Pick<Pool, "binStep" | "x" | "y" | "price">;
export type PriceChartInput = {
  position: Pick<Position, "minBin" | "maxBin" | "activeId"> & {
    pool: ChartPool;
  };
  candles: PoolCandle[];
  mode: PriceChartMode;
  marketCap?: PoolMarketCap;
  levels?: { takeProfitBin?: number; stopLossBin?: number };
  /** When the position was opened, and the pool's price then when it is on
   * record. */
  opened?: { at?: string; price?: number };
  /** Its finished rebalances (price-chart-marks.ts). */
  rebalances?: { t: number; bin: number }[];
  /** The token's average cost, in the quote per whole token
   * (price-chart-marks.ts averageCostOf). */
  averageCost?: number;
  /** The pool's price (Y per X) where the position breaks even
   * (break-even-text.ts). */
  breakEvenPrice?: number;
  /** What the pool paid its LPs per candle, while "Taxas" is chosen
   * (pool-fee-history.ts). */
  fees?: PoolFees[];
  /** What the vertical scale fits. "candles" (the default): the candles and
   * the price now, and a level only when it is near them; a far one would
   * flatten the candles into a line, so it is tagged at the edge instead.
   * "range": the whole range as well (the card's choice until the owner
   * zooms in). "all": every level too (the Nova posição, whose subject is
   * the range being chosen). */
  fit?: PriceChartFit | "all";
};
/** What a position's chart shows: its whole range, or its candles close. */
export type PriceChartFit = "range" | "candles";
export type ChartCandle = {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  up: boolean;
  /** US$ traded. */
  volume?: number;
  /** US$ the pool paid its LPs, once they are read (PriceChartInput.fees). */
  fees?: number;
  /** Whether it traded inside the range at all; absent without a range. */
  inRange?: boolean;
};
/** Something that happened to the position: when, and the price then in the
 * chart's unit when it is known. */
export type ChartMark = {
  kind: "open" | "rebalance" | "close";
  t: number;
  value?: number;
};
export type PriceChartModel = {
  candles: ChartCandle[];
  /** The range, low → high in the chart's unit (an inverted pool flips
   * its edges). */
  range?: { low: number; high: number };
  /** The range as it was at each moment (seconds), instead of one across the
   * whole chart: a closed position's (position-story.ts). */
  ranges?: { from: number; to: number; low: number; high: number }[];
  /** The range goes past what the candles alone would show: the "range" and
   * the "candles" fits are two different drawings. */
  beyond: boolean;
  takeProfit?: number;
  stopLoss?: number;
  now?: number;
  average?: number;
  /** Where the position's result is zero, fees so far included. */
  breakEven?: number;
  /** The opening and the rebalances, oldest first, those before the first
   * candle included (the chart draws only the ones within its span). */
  marks: ChartMark[];
  /** The vertical span drawn: every candle, the price now and the levels
   * that fit (`fit`), with a margin. A level outside it is off the chart. */
  low: number;
  high: number;
  /** Words of the unit ("MC", "Preço", "SOL"…), and a value in it (a
   * price in the quote token without its symbol: the legend says it). */
  unit: string;
  text: (value: number) => string;
  /** What the mode switch offers ("value" only on a dollar pool or without
   * a value now). */
  modes: PriceChartMode[];
  /** A pool price (Y per X) in the chart's unit. */
  at: (poolPrice: number) => number | undefined;
};

/** How far from the candles a level may be and still stretch the scale, in
 * candle spans: the candles keep at least about half of the height. */
const LEVEL_REACH = 0.6;
/** The same around a whole range, which already spends the height. */
const RANGE_REACH = 0.25;

export const positive = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;

/** The modes a position's chart offers: its value scale when known, and
 * the price in the quote token unless the quote already is a dollar. */
export function priceChartModes(
  pool: Pick<Pool, "x" | "y">,
  marketCap?: PoolMarketCap,
): PriceChartMode[] {
  if (!marketCap) return ["quote"];
  return pricedInDollars(pool) ? ["value"] : ["value", "quote"];
}

/** A price in the quote token with the decimals the drawn span needs: in a
 * pool moving from 1.13 to 1.15 the card's two decimals would write four
 * different candles alike. */
export const quoteText = (span: number) => {
  const digits = Math.min(
    6,
    Math.max(2, span > 0 ? Math.ceil(-Math.log10(span)) + 2 : 2),
  );
  return (value: number) =>
    value < 0.01
      ? cardPrice(value)
      : formatNumber(value, { maximumFractionDigits: digits });
};

/** The chart of `input`, or undefined when nothing can be drawn (no
 * candle, or a unit that cannot be computed). */
export function priceChartModel(
  input: PriceChartInput,
): PriceChartModel | undefined {
  const { position, marketCap, levels } = input;
  const { pool } = position;
  const modes = priceChartModes(pool, marketCap);
  const mode = modes.includes(input.mode) ? input.mode : modes[0];
  const inverted = tokenIsInverted(pool);
  // Pool price (Y per X) → the chart's unit; increasing with the token.
  const convert =
    mode === "value" && marketCap
      ? (price: number) => marketCap.at(price)
      : (price: number) =>
          positive(price) ? (inverted ? 1 / price : price) : undefined;
  const candles: ChartCandle[] = [];
  for (const c of input.candles) {
    const open = convert(c.o);
    const close = convert(c.c);
    const a = convert(c.h);
    const b = convert(c.l);
    if (!positive(open) || !positive(close) || !positive(a) || !positive(b))
      continue;
    candles.push({
      t: c.t,
      open,
      close,
      high: Math.max(a, b, open, close),
      low: Math.min(a, b, open, close),
      up: close >= open,
      ...(c.v !== undefined ? { volume: c.v } : {}),
    });
  }
  if (!candles.length) return undefined;
  const at = (bin: number) =>
    convert(binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals));
  const edgeA = at(position.minBin);
  const edgeB = at(position.maxBin);
  const range =
    positive(edgeA) && positive(edgeB)
      ? { low: Math.min(edgeA, edgeB), high: Math.max(edgeA, edgeB) }
      : undefined;
  const takeProfit =
    levels?.takeProfitBin !== undefined ? at(levels.takeProfitBin) : undefined;
  const stopLoss =
    levels?.stopLossBin !== undefined ? at(levels.stopLossBin) : undefined;
  const now = convert(pool.price);
  const { averageCost, opened, rebalances = [] } = input;
  const average = positive(averageCost)
    ? convert(inverted ? 1 / averageCost : averageCost)
    : undefined;
  const breakEven = positive(input.breakEvenPrice)
    ? convert(input.breakEvenPrice)
    : undefined;
  const mark = (kind: ChartMark["kind"], t: number, value?: number) => ({
    kind,
    t,
    ...(positive(value) ? { value } : {}),
  });
  const openedAt = opened?.at ? Date.parse(opened.at) / 1000 : NaN;
  const marks = [
    ...(Number.isFinite(openedAt)
      ? [
          mark(
            "open",
            openedAt,
            positive(opened?.price) ? convert(opened.price) : undefined,
          ),
        ]
      : []),
    ...rebalances.map((r) => mark("rebalance", r.t, at(r.bin))),
  ].sort((a, b) => a.t - b.t);
  const traded = [
    ...candles.flatMap((c) => [c.low, c.high]),
    ...[now].filter(positive),
  ];
  const closest = Math.min(...traded);
  const farthest = Math.max(...traded);
  const near = (farthest - closest) * LEVEL_REACH;
  const beyond =
    !!range && (range.low < closest - near || range.high > farthest + near);
  const whole = input.fit === "range" && range;
  const floor = whole ? Math.min(closest, range.low) : closest;
  const ceiling = whole ? Math.max(farthest, range.high) : farthest;
  const reach =
    input.fit === "all"
      ? Infinity
      : whole
        ? (ceiling - floor) * RANGE_REACH
        : near;
  const values = [
    ...traded,
    ...[range?.low, range?.high, takeProfit, stopLoss, average, breakEven]
      .filter(positive)
      .filter((v) => v >= floor - reach && v <= ceiling + reach),
  ];
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const pad = (highest - lowest || highest * 0.02) * 0.06;
  const unit =
    mode === "value" && marketCap
      ? valueScaleLabel(marketCap.scale)
      : (inverted ? pool.x : pool.y).symbol;
  const text =
    mode === "value" && marketCap
      ? (value: number) => valueScaleText(value, marketCap.scale)
      : // The unit is said once, in the legend: the tags stay short.
        quoteText(highest - lowest);
  const paid = new Map(input.fees?.map((f) => [f.t, f.usd]));
  return {
    candles: candles.map((c) => ({
      ...c,
      ...(paid.has(c.t) ? { fees: paid.get(c.t) } : {}),
      ...(range ? { inRange: c.high >= range.low && c.low <= range.high } : {}),
    })),
    ...(range ? { range } : {}),
    beyond,
    ...(positive(takeProfit) ? { takeProfit } : {}),
    ...(positive(stopLoss) ? { stopLoss } : {}),
    ...(positive(now) ? { now } : {}),
    ...(positive(average) ? { average } : {}),
    ...(positive(breakEven) ? { breakEven } : {}),
    marks,
    low: Math.max(lowest - pad, lowest * 0.5),
    high: highest + pad,
    unit,
    text,
    modes,
    at: convert,
  };
}

/** A pool's liquidity per bin (simulator-data.ts's read: nearest bins
 * first on each side of `activeId`) as values in a chart's unit (`at`, the
 * model's own), for its depth bars. */
export function depthProfile(
  depth: {
    active: number;
    below: number[];
    above: number[];
    activeId?: number;
  },
  pool: Pick<Pool, "binStep" | "x" | "y" | "activeId">,
  at: (poolPrice: number) => number | undefined,
): { value: number; amount: number }[] {
  const center = depth.activeId ?? pool.activeId;
  if (center === undefined) return [];
  const out: { value: number; amount: number }[] = [];
  const push = (bin: number, amount: number) => {
    const value = at(
      binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals),
    );
    if (positive(value) && amount > 0) out.push({ value, amount });
  };
  push(center, depth.active);
  depth.below.forEach((amount, k) => push(center - k - 1, amount));
  depth.above.forEach((amount, k) => push(center + k + 1, amount));
  return out;
}

/** `count` round values across [low, high] for the vertical axis. */
export function chartTicks(low: number, high: number, count = 4) {
  if (!(high > low)) return [low];
  const raw = (high - low) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ??
    10 * magnitude;
  const ticks: number[] = [];
  for (let v = Math.ceil(low / step) * step; v <= high; v += step)
    ticks.push(Number(v.toPrecision(12)));
  return ticks;
}
