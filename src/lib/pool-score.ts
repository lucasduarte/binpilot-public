import type { Pool, PoolWindow } from "./types";
import { poolFees, poolWindows } from "./pool-volume";
import {
  lowOrganicToken,
  poolMomentum,
  poolQualityFlags,
  tokenInsightFlags,
  type PoolQualityFlag,
} from "./pool-quality";
import { poolMarketTokens } from "./pool-market";
import type { TokenMarketCap } from "./token-market";

/** Scanner ranking: a 0–100 score and a lifecycle phase, derived only from
 * fields the scanner already has (fees, TVL, volume windows, age, flags). */
export type PoolPhase = "new" | "heating" | "steady" | "cooling";
export const phaseLabel: Record<PoolPhase, string> = {
  new: "Nova",
  heating: "Esquentando",
  steady: "Estável",
  cooling: "Esfriando",
};
export const phaseEmoji: Record<PoolPhase, string> = {
  new: "✨",
  heating: "⬆️",
  steady: "➖",
  cooling: "🧊",
};

const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);

/** Fees/TVL per day at the pace of the last hour (falls back to 24 h). */
export function dailyFeeYield(
  pool: Pick<Pool, "tvl" | "fees24h" | "feesByWindow">,
) {
  if (!finite(pool.tvl) || pool.tvl <= 0) return undefined;
  const hour = pool.feesByWindow?.["1h"];
  if (finite(hour) && hour >= 0) return ((hour * 24) / pool.tvl) * 100;
  const day = pool.feesByWindow ? pool.feesByWindow["24h"] : pool.fees24h;
  return finite(day) && day >= 0 ? (day / pool.tvl) * 100 : undefined;
}

export const PROJECTED_YIELD_MIN_TVL_USD = 500;
/** Recent projections (30m–2h) this many times above (or below 1/x) the 24h
 * one mark a trend. */
export const PROJECTED_TREND_FACTOR = 1.25;
const HOUR_MS = 3_600_000;
const WINDOW_MS: Record<PoolWindow, number> = {
  "30m": HOUR_MS / 2,
  "1h": HOUR_MS,
  "2h": 2 * HOUR_MS,
  "4h": 4 * HOUR_MS,
  "12h": 12 * HOUR_MS,
  "24h": 24 * HOUR_MS,
};
const RECENT_WINDOWS: PoolWindow[] = ["30m", "1h", "2h"];
type WindowProjection = {
  window: PoolWindow;
  percent: number;
  /** The window spans the pool's whole life (window ≥ age). */
  whole: boolean;
};
type ProjectionInput = Pick<
  Pool,
  "tvl" | "fees24h" | "feesByWindow" | "createdAt"
>;
/** Fees/TVL of each window with fees, extrapolated to 24 h over the span it
 * really covers: the window, or the pool's age when it is younger. */
function windowProjections(
  pool: ProjectionInput,
  now: number,
): WindowProjection[] {
  if (!finite(pool.tvl) || pool.tvl < PROJECTED_YIELD_MIN_TVL_USD) return [];
  const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  const age =
    Number.isFinite(created) && finite(now) ? now - created : undefined;
  if (age !== undefined && age <= 0) return [];
  return poolWindows.flatMap((window) => {
    const fees = poolFees(pool, window);
    if (fees === undefined) return [];
    const whole = age !== undefined && age <= WINDOW_MS[window];
    const span = whole ? age : WINDOW_MS[window];
    return [
      {
        window,
        percent: (fees / pool.tvl) * 100 * (WINDOW_MS["24h"] / span),
        whole,
      },
    ];
  });
}
/** Plain mean; the windows spanning the whole life repeat one span, so only
 * the longest of them counts. */
function projectionMean(list: WindowProjection[]) {
  const whole = list.filter((p) => p.whole).at(-1);
  const values = [...list.filter((p) => !p.whole), ...(whole ? [whole] : [])];
  return values.length
    ? values.reduce((sum, p) => sum + p.percent, 0) / values.length
    : undefined;
}
/** Each window's fees/TVL projected to 24 h (the pool detail). */
export function projectedFeeYieldByWindow(
  pool: ProjectionInput,
  now = Date.now(),
): Partial<Record<PoolWindow, number>> {
  return Object.fromEntries(
    windowProjections(pool, now).map((p) => [p.window, p.percent]),
  );
}
/** Projected fees/TVL for 24 h, in percent, like Tokleo's "Projected
 * Fee/TVL": the mean of every window projected to 24 h. The pool's average
 * yield, not a position's. */
export function projectedDailyFeeYield(
  pool: ProjectionInput,
  now = Date.now(),
) {
  return projectionMean(windowProjections(pool, now));
}
/** Recent windows (30m–2h) projected against the 24h window projected. */
export function projectedFeeTrend(
  pool: ProjectionInput,
  now = Date.now(),
): { ratio: number; trend: "up" | "down" | "steady" } | undefined {
  const list = windowProjections(pool, now);
  const day = list.find((p) => p.window === "24h");
  const recent = projectionMean(
    list.filter((p) => RECENT_WINDOWS.includes(p.window)),
  );
  if (!day || !(day.percent > 0) || recent === undefined) return undefined;
  const ratio = recent / day.percent;
  return {
    ratio,
    trend:
      ratio >= PROJECTED_TREND_FACTOR
        ? "up"
        : ratio <= 1 / PROJECTED_TREND_FACTOR
          ? "down"
          : "steady",
  };
}

/** The pool's phase; undefined when its volume cannot tell (no 1h or 24h
 * window, or too little volume for a pace): unknown, never "steady". */
export function poolPhase(
  pool: Pick<Pool, "volume24h" | "volume1h" | "volumeByWindow" | "createdAt">,
  flags: PoolQualityFlag[],
  now = Date.now(),
): PoolPhase | undefined {
  const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  if (Number.isFinite(created) && now - created < 3_600_000) return "new";
  if (flags.some((f) => f.id === "tvl-drain")) return "cooling";
  const trend = poolMomentum(pool, now)?.trend;
  return trend === "up"
    ? "heating"
    : trend === "down"
      ? "cooling"
      : trend === "steady"
        ? "steady"
        : undefined;
}

/** Score = fee yield (up to 70) + momentum (up to 15) + liquidity (up to
 * 15); a suspect flag cuts it to a quarter, each caution flag costs 4, an
 * info flag costs nothing. */
export function poolScore(
  pool: Pick<
    Pool,
    | "tvl"
    | "fees24h"
    | "feesByWindow"
    | "volume24h"
    | "volume1h"
    | "volumeByWindow"
    | "createdAt"
  >,
  flags: PoolQualityFlag[],
  now = Date.now(),
) {
  const yieldDay = dailyFeeYield(pool);
  const yieldPoints =
    yieldDay === undefined
      ? 0
      : 70 * Math.min(1, Math.log10(1 + yieldDay) / Math.log10(1 + 200));
  const trend = poolMomentum(pool, now)?.trend;
  const momentumPoints = trend === "up" ? 15 : trend === "steady" ? 6 : 0;
  const liquidityPoints =
    pool.tvl >= 100_000
      ? 15
      : pool.tvl >= 25_000
        ? 10
        : pool.tvl >= 10_000
          ? 5
          : 0;
  let score = yieldPoints + momentumPoints + liquidityPoints;
  if (flags.some((f) => f.level === "suspect")) score *= 0.25;
  score -= 4 * flags.filter((f) => f.level === "caution").length;
  return Math.max(0, Math.min(100, Math.round(score)));
}

/** Pool flags plus the Jupiter safety/quality flags of its market tokens.
 * A low organic score also backs a high turnover as wash trading. */
export function scannerPoolFlags(
  pool: Pool,
  markets: Record<string, TokenMarketCap>,
): PoolQualityFlag[] {
  const tokens = poolMarketTokens(pool);
  const lowOrganic = tokens
    .filter((token) => lowOrganicToken(token, markets[token.mint]?.insight))
    .map((token) => token.symbol);
  return [
    ...poolQualityFlags(pool, Date.now(), { lowOrganic }),
    ...tokens.flatMap((token) =>
      tokenInsightFlags(token, markets[token.mint]?.insight),
    ),
  ];
}
