import { cardPrice } from "./card-format";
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
/** 6 h of 5-minute candles: the range and the levels read clearly; a
 * longer frame is one tap away. */
export const DEFAULT_CANDLE_FRAME: CandleFrame = "5m";
export const candleFrame = (raw: string | null | undefined): CandleFrame =>
  raw && Object.hasOwn(CANDLE_FRAMES, raw)
    ? (raw as CandleFrame)
    : DEFAULT_CANDLE_FRAME;

/** One candle in the pool's price (Y per X), `t` in seconds. */
export type PoolCandle = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
};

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
};
export type ChartCandle = {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  up: boolean;
};
export type PriceChartModel = {
  candles: ChartCandle[];
  /** The range, low → high in the chart's unit (an inverted pool flips
   * its edges). */
  range?: { low: number; high: number };
  takeProfit?: number;
  stopLoss?: number;
  now?: number;
  /** The vertical span drawn: every candle and every line, with a margin. */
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

const positive = (v: number | undefined): v is number =>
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
  const values = [
    ...candles.flatMap((c) => [c.low, c.high]),
    ...[range?.low, range?.high, takeProfit, stopLoss, now].filter(positive),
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
        (value: number) => cardPrice(value);
  return {
    candles,
    ...(range ? { range } : {}),
    ...(positive(takeProfit) ? { takeProfit } : {}),
    ...(positive(stopLoss) ? { stopLoss } : {}),
    ...(positive(now) ? { now } : {}),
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
