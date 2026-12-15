import { projectedFeeYieldByWindow } from "./pool-score";
import type { Pool, PoolWindow } from "./types";

/** Realized volatility of a pool and its "edge" (fees against the expected
 * impermanent loss of a range), after the open-source dlmm-quant bot. Pure:
 * shared by the server read (pool-volatility.ts) and the scanner panel.
 *
 * Units: σ is the standard deviation of log returns per day, in percent;
 * W is the range's total span in percent (−10%/+10% → 20); fees and the
 * expected loss are percent of the position per day. For a concentrated
 * range, the expected loss per day is about σ²/(8W) (all in percent: with
 * σ = 10 %/day and W = 20 %, 100 / 160 = 0.625 %/day). A heuristic, not a
 * profit forecast. */

/** One 5-minute candle of the pool (Meteora data API OHLCV). */
export type Candle = {
  /** Candle open, in seconds since the epoch. */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
};
export const CANDLE_SECONDS = 300;
/** 5-minute periods per day: per-period σ × √288 = σ per day. */
export const PERIODS_PER_DAY = 86_400 / CANDLE_SECONDS;
/** EWMA decay (RiskMetrics style) and the returns it needs. */
export const EWMA_LAMBDA = 0.9;
export const EWMA_MIN_RETURNS = 6;
/** Below the EWMA minimum, the high-low (Parkinson) estimator needs this
 * many candles: a very young pool. Fewer: unavailable. */
export const PARKINSON_MIN_CANDLES = 3;

/** Both σ and its source are absent when the candles are too few. */
export type VolatilityEstimate = {
  /** σ of log returns per day, in percent. */
  sigmaDayPercent?: number;
  source?: "ewma" | "parkinson";
  /** Valid candles and returns used. */
  candles: number;
  returns: number;
  /** The candles are not spaced in 5-minute periods (another unit or
   * timeframe): σ is not computed rather than rescaled wrong. */
  unexpectedSpacing?: true;
};

const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0;

/** Valid candles (positive prices, high ≥ low), one per timestamp, oldest
 * first. A malformed candle is dropped, never read as a zero move. */
export function cleanCandles(candles: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of candles)
    if (
      Number.isFinite(c?.timestamp) &&
      [c.open, c.high, c.low, c.close].every(positive) &&
      c.high >= c.low
    )
      byTime.set(c.timestamp, c);
  return [...byTime.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Gaps within this share of a period count as whole periods. */
const SPACING_TOLERANCE = 0.05;
/** Above this a timestamp is in milliseconds, not seconds (1e11 s is past
 * the year 5000; 1e11 ms was 1973). */
const MAX_SECONDS_TIMESTAMP = 1e11;
/** No two candles closer than this many periods (1 h): hourly (or longer)
 * candles, not 5-minute ones. */
const HOURLY_PERIODS = 3_600 / CANDLE_SECONDS;
/** The candles step in 5-minute periods. Timestamps in milliseconds (every
 * gap 1000 periods: σ √1000 too low, the edge 1000× too high), 1-minute
 * candles (a gap that is not a whole number of periods: a 1-min return read
 * as a 5-min one) or hourly ones (the smallest gap an hour or more: their
 * high/low read as 5 minutes') fail. Sparse 5-minute candles pass: the
 * index omits those with no trades, and an illiquid pool may have no two
 * in adjacent periods (periodReturns scales each gap). */
export function candleSpacingOk(candles: Candle[]) {
  if (candles.some((c) => Math.abs(c.timestamp) > MAX_SECONDS_TIMESTAMP))
    return false;
  if (candles.length < 2) return true;
  let smallest = Infinity;
  for (let i = 1; i < candles.length; i++) {
    const periods =
      (candles[i].timestamp - candles[i - 1].timestamp) / CANDLE_SECONDS;
    const whole = Math.round(periods);
    if (whole < 1 || Math.abs(periods - whole) > SPACING_TOLERANCE)
      return false;
    smallest = Math.min(smallest, whole);
  }
  return smallest < HOURLY_PERIODS;
}

/** Log returns between consecutive closes, each scaled to one 5-minute
 * period: the index omits candles with no trades, and a return over k
 * periods has k times the variance (r / √k). */
export function periodReturns(candles: Candle[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const periods = Math.max(
      1,
      Math.round(
        (candles[i].timestamp - candles[i - 1].timestamp) / CANDLE_SECONDS,
      ),
    );
    returns.push(
      Math.log(candles[i].close / candles[i - 1].close) / Math.sqrt(periods),
    );
  }
  return returns;
}

/** EWMA σ per period of zero-mean returns: seeded with the mean of r²,
 * then σ²ₜ = λσ²ₜ₋₁ + (1 − λ)rₜ² over every return, oldest first. */
export function ewmaSigma(returns: number[], lambda = EWMA_LAMBDA) {
  if (returns.length < EWMA_MIN_RETURNS) return undefined;
  let variance = returns.reduce((s, r) => s + r * r, 0) / returns.length;
  for (const r of returns) variance = lambda * variance + (1 - lambda) * r * r;
  return Math.sqrt(variance);
}

/** Parkinson σ per period: √(mean(ln(H/L)²) / (4 ln 2)). */
export function parkinsonSigma(candles: Candle[]) {
  if (candles.length < PARKINSON_MIN_CANDLES) return undefined;
  const sum = candles.reduce((s, c) => s + Math.log(c.high / c.low) ** 2, 0);
  return Math.sqrt(sum / candles.length / (4 * Math.LN2));
}

/** σ per day in percent from 5-minute candles: EWMA with at least 6
 * returns, Parkinson with at least 3 candles, else unavailable (and so
 * when the candles are not spaced in 5-minute periods). */
export function realizedVolatility(raw: Candle[]): VolatilityEstimate {
  const candles = cleanCandles(raw);
  if (!candleSpacingOk(candles))
    return { candles: candles.length, returns: 0, unexpectedSpacing: true };
  const returns = periodReturns(candles);
  const perDay = (sigma: number) => sigma * Math.sqrt(PERIODS_PER_DAY) * 100;
  const ewma = ewmaSigma(returns);
  if (ewma !== undefined)
    return {
      sigmaDayPercent: perDay(ewma),
      source: "ewma",
      candles: candles.length,
      returns: returns.length,
    };
  const parkinson = parkinsonSigma(candles);
  if (parkinson !== undefined)
    return {
      sigmaDayPercent: perDay(parkinson),
      source: "parkinson",
      candles: candles.length,
      returns: returns.length,
    };
  return { candles: candles.length, returns: returns.length };
}

/** Expected impermanent loss per day, in percent: σ²/(8W). */
export function expectedIlDayPercent(
  sigmaDayPercent: number,
  widthPercent: number,
) {
  if (!(sigmaDayPercent >= 0) || !(widthPercent > 0)) return undefined;
  return sigmaDayPercent ** 2 / (8 * widthPercent);
}

/** Default range span (W) of the edge: ±10% (the Zap In preset's 20%
 * below the price spans the same). */
export const DEFAULT_EDGE_WIDTH_PERCENT = 20;
/** Fee windows read for the edge, most recent first. */
export const EDGE_FEE_WINDOWS: PoolWindow[] = ["1h", "4h", "24h"];
/** Below this age a pool has no edge: its fees are its first minutes
 * projected to a day (×24 h/age: ×720 at 2 minutes) against a σ of a few
 * candles, so a green multiple would be noise. */
export const EDGE_MIN_AGE_MS = 3_600_000;
/** Created less than EDGE_MIN_AGE_MS ago (an unknown age is not young: the
 * windows are then read as they are, never inflated by an age). */
export function tooYoungForEdge(
  pool: Pick<Pool, "createdAt">,
  now = Date.now(),
) {
  const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  return Number.isFinite(created) && now - created < EDGE_MIN_AGE_MS;
}

/** The pool's fees/TVL per day, in percent, from the most recent indexed
 * window (1h × 24, else 4h × 6, else 24h; a pool under a day old over its
 * age, none under an hour old). The pool's average yield, not a
 * position's. */
export function feeRateDay(
  pool: Pick<Pool, "tvl" | "fees24h" | "feesByWindow" | "createdAt">,
  now = Date.now(),
): { percent: number; window: PoolWindow } | undefined {
  if (tooYoungForEdge(pool, now)) return undefined;
  const projected = projectedFeeYieldByWindow(pool, now);
  for (const window of EDGE_FEE_WINDOWS) {
    const percent = projected[window];
    if (percent !== undefined && Number.isFinite(percent) && percent >= 0)
      return { percent, window };
  }
  return undefined;
}

/** edge = fees per day / expected loss per day (both percent). ≥ 1: the
 * recent fees would pay the expected loss of a range W wide. Undefined
 * when any input is unknown, or when σ is 0 (no loss to compare). */
export function lpEdge(
  sigmaDayPercent: number | undefined,
  widthPercent: number,
  feeDayPercent: number | undefined,
) {
  if (sigmaDayPercent === undefined || feeDayPercent === undefined)
    return undefined;
  const il = expectedIlDayPercent(sigmaDayPercent, widthPercent);
  if (il === undefined || !(feeDayPercent >= 0)) return undefined;
  return { ilDayPercent: il, edge: il > 0 ? feeDayPercent / il : undefined };
}
