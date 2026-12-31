import { z } from "zod";
import { SOL, MAJOR_MINTS } from "./tokens";
import { singleTokenFees } from "./pool-fee-mode";
import {
  volumeWindows,
  meetsVolumeMinimum,
  poolFees,
  poolVolume,
  volumeWindowLabel,
} from "./pool-volume";
import { isSuspectPool } from "./pool-quality";
import { scannerPoolFlags } from "./pool-score";
import { poolMarketTokens } from "./pool-market";
import { DEFAULT_EDGE_WIDTH_PERCENT } from "./pool-edge";
import { compactUsd, formatNumber, formatUsd } from "./display-format";
import type { TokenMarketCap } from "./token-market";
import type { Pool, PoolWindow } from "./types";

export { MAJOR_MINTS };
export const scannerFiltersSchema = z.object({
  solOnly: z.boolean().default(false),
  /** Pools that charge every swap in SOL (pool-fee-mode.ts). One whose mode
   * was not read does not pass. */
  feeInSolOnly: z.boolean().default(false),
  hideMajors: z.boolean().default(false),
  minTvl: z.number().finite().min(0).max(1e15).default(0),
  minVolume: z.number().finite().min(0).max(1e15).default(0),
  minFeeTvl: z.number().finite().min(0).max(1e9).default(0),
  maxTop10: z.number().finite().min(0).max(100).nullable().default(null),
  maxBundles: z.number().finite().min(0).max(100).nullable().default(null),
  binStep: z.number().int().min(0).max(10000).default(0),
  /** Hide pools with a "suspect" quality flag (incoherent fees, high
   * turnover backed by a sign of fake volume, drained TVL). Caution and info
   * flags stay visible. */
  hideSuspicious: z.boolean().default(false),
  // Ranges (S3): 0 = that side off. Unknown data never passes a cut that is
  // on (it is not 0): the pool is hidden with "indisponível".
  maxTvl: z.number().finite().min(0).max(1e15).default(0),
  /** A 1h volume floor that holds together with the window's own. */
  minVolume1h: z.number().finite().min(0).max(1e15).default(0),
  /** The pool's age, in hours. */
  minAgeHours: z.number().finite().min(0).max(1e6).default(0),
  maxAgeHours: z.number().finite().min(0).max(1e6).default(0),
  /** The pool's base fee, in percent. */
  minFee: z.number().finite().min(0).max(100).default(0),
  maxFee: z.number().finite().min(0).max(100).default(0),
  /** The market token's market cap (USD): judged where it is read (the
   * panel, matchesMarket), not by the server search. */
  minMcap: z.number().finite().min(0).max(1e15).default(0),
  maxMcap: z.number().finite().min(0).max(1e15).default(0),
  /** Jupiter organic score (0–100), the same place. */
  minOrganic: z.number().finite().min(0).max(100).default(0),
  volumeWindow: z.enum(volumeWindows).default("24h"),
  /** Capital (SOL) compared with the buy-side depth: "your share". Not a
   * filter; it only parameterizes the depth readout. */
  depthCapitalSol: z.number().finite().min(0.01).max(1e6).default(1),
  /** Total span (W, %) of the range the edge (σ against fees) is judged
   * for: 20 = ±10%. Not a filter either. */
  edgeWidthPercent: z
    .number()
    .finite()
    .min(1)
    .max(200)
    .default(DEFAULT_EDGE_WIDTH_PERCENT),
});
export type ScannerFilters = z.infer<typeof scannerFiltersSchema>;
export const defaultScannerFilters = () => scannerFiltersSchema.parse({});
export { poolFees };
export function feeTvlPercent(pool: Pool, window: PoolWindow) {
  const fees = poolFees(pool, window);
  return fees !== undefined && Number.isFinite(pool.tvl) && pool.tvl > 0
    ? (fees / pool.tvl) * 100
    : undefined;
}
const HOUR_MS = 3_600_000;
/** The pool's age in hours at `now`; undefined without a creation time. */
export function poolAgeHours(pool: Pick<Pool, "createdAt">, now: number) {
  const created = Date.parse(pool.createdAt ?? "");
  return Number.isFinite(created)
    ? Math.max(0, now - created) / HOUR_MS
    : undefined;
}
/** `value` within [min, max] (0 = that side off); unknown fails a cut. */
function within(value: number | undefined, min: number, max: number) {
  if (!min && !max) return true;
  if (value === undefined || !Number.isFinite(value)) return false;
  return (!min || value >= min) && (!max || value <= max);
}
export function matchesScannerPool(
  pool: Pool,
  filters: ScannerFilters,
  now = Date.now(),
) {
  const ratio = feeTvlPercent(pool, filters.volumeWindow);
  return (
    (!filters.maxTvl || pool.tvl <= filters.maxTvl) &&
    meetsVolumeMinimum(pool, "1h", filters.minVolume1h) &&
    within(poolAgeHours(pool, now), filters.minAgeHours, filters.maxAgeHours) &&
    within(pool.fee, filters.minFee, filters.maxFee) &&
    (!filters.solOnly || [pool.x.mint, pool.y.mint].includes(SOL)) &&
    (!filters.feeInSolOnly || !!singleTokenFees(pool)?.sol) &&
    (!filters.hideMajors ||
      ![pool.x.mint, pool.y.mint].every((m) => MAJOR_MINTS.includes(m))) &&
    (!filters.binStep || pool.binStep === filters.binStep) &&
    (!filters.hideSuspicious || !isSuspectPool(pool)) &&
    pool.tvl >= filters.minTvl &&
    meetsVolumeMinimum(pool, filters.volumeWindow, filters.minVolume) &&
    (!filters.minFeeTvl || (ratio !== undefined && ratio >= filters.minFeeTvl))
  );
}
/** The market token's market cap of a pool, as read. */
const poolMarketCap = (
  pool: Pool,
  marketCaps: Record<string, TokenMarketCap>,
) => marketCaps[poolMarketTokens(pool)[0].mint]?.marketCap;
const poolOrganic = (pool: Pool, marketCaps: Record<string, TokenMarketCap>) =>
  marketCaps[poolMarketTokens(pool)[0].mint]?.insight?.organicScore;
/** The cuts over what the panel reads per token (market cap, organic
 * score); unknown fails a cut that is on. */
export function matchesMarket(
  pool: Pool,
  marketCaps: Record<string, TokenMarketCap>,
  filters: ScannerFilters,
) {
  return (
    within(poolMarketCap(pool, marketCaps), filters.minMcap, filters.maxMcap) &&
    within(poolOrganic(pool, marketCaps), filters.minOrganic, 0)
  );
}
/** A range whose minimum passes its maximum hides every pool: said where
 * the filters are edited. */
export function scannerFilterProblems(filters: ScannerFilters): string[] {
  return (
    [
      ["Liquidez", filters.minTvl, filters.maxTvl],
      ["Idade", filters.minAgeHours, filters.maxAgeHours],
      ["Taxa base", filters.minFee, filters.maxFee],
      ["MCap", filters.minMcap, filters.maxMcap],
    ] as const
  )
    .filter(([, min, max]) => min > 0 && max > 0 && min > max)
    .map(([label]) => `${label}: o mínimo passa do máximo.`);
}
/** How many cuts are on (the results bar's count). */
export function activeFilterCount(filters: ScannerFilters) {
  return (
    Number(filters.solOnly) +
    Number(filters.feeInSolOnly) +
    Number(filters.hideMajors) +
    Number(filters.minTvl > 0 || filters.maxTvl > 0) +
    Number(filters.minVolume > 0) +
    Number(filters.minVolume1h > 0) +
    Number(filters.minFeeTvl > 0) +
    Number(filters.binStep > 0) +
    Number(filters.hideSuspicious) +
    Number(filters.maxTop10 !== null) +
    Number(filters.maxBundles !== null) +
    Number(filters.minAgeHours > 0 || filters.maxAgeHours > 0) +
    Number(filters.minFee > 0 || filters.maxFee > 0) +
    Number(filters.minMcap > 0 || filters.maxMcap > 0) +
    Number(filters.minOrganic > 0)
  );
}
/** One chip per cut that is on, for the results bar:
 * what it keeps, and what turns only it off. */
export type FilterChip = {
  key: string;
  label: string;
  clear: Partial<ScannerFilters>;
};
const hoursText = (hours: number) =>
  hours >= 48 && hours % 24 === 0
    ? `${formatNumber(hours / 24)}d`
    : `${formatNumber(hours)}h`;
function rangeText(min: number, max: number, text: (value: number) => string) {
  if (min > 0 && max > 0) return `${text(min)}–${text(max)}`;
  return min > 0 ? `≥ ${text(min)}` : `≤ ${text(max)}`;
}
export function activeFilterChips(filters: ScannerFilters): FilterChip[] {
  const period = volumeWindowLabel(filters.volumeWindow);
  const chips: FilterChip[] = [];
  const add = (
    key: string,
    on: boolean,
    label: string,
    clear: Partial<ScannerFilters>,
  ) => {
    if (on) chips.push({ key, label, clear });
  };
  const usd = (value: number) => compactUsd(value);
  const percent = (value: number) => `${formatNumber(value)}%`;
  add("solOnly", filters.solOnly, "Pares com SOL", { solOnly: false });
  add("feeInSolOnly", filters.feeInSolOnly, "Taxa só em SOL", {
    feeInSolOnly: false,
  });
  add("hideMajors", filters.hideMajors, "Sem pares entre majors", {
    hideMajors: false,
  });
  add(
    "tvl",
    filters.minTvl > 0 || filters.maxTvl > 0,
    `Liquidez ${rangeText(filters.minTvl, filters.maxTvl, usd)}`,
    { minTvl: 0, maxTvl: 0 },
  );
  add(
    "minVolume",
    filters.minVolume > 0,
    `Volume ${period} ≥ ${usd(filters.minVolume)}`,
    { minVolume: 0 },
  );
  add(
    "minVolume1h",
    filters.minVolume1h > 0,
    `Volume 1h ≥ ${usd(filters.minVolume1h)}`,
    { minVolume1h: 0 },
  );
  add(
    "minFeeTvl",
    filters.minFeeTvl > 0,
    `Taxas/TVL ${period} ≥ ${percent(filters.minFeeTvl)}`,
    { minFeeTvl: 0 },
  );
  add("binStep", filters.binStep > 0, `Bin step ${filters.binStep}`, {
    binStep: 0,
  });
  add(
    "age",
    filters.minAgeHours > 0 || filters.maxAgeHours > 0,
    `Idade ${rangeText(filters.minAgeHours, filters.maxAgeHours, hoursText)}`,
    { minAgeHours: 0, maxAgeHours: 0 },
  );
  add(
    "fee",
    filters.minFee > 0 || filters.maxFee > 0,
    `Taxa base ${rangeText(filters.minFee, filters.maxFee, percent)}`,
    { minFee: 0, maxFee: 0 },
  );
  add(
    "mcap",
    filters.minMcap > 0 || filters.maxMcap > 0,
    `MCap ${rangeText(filters.minMcap, filters.maxMcap, usd)}`,
    { minMcap: 0, maxMcap: 0 },
  );
  add(
    "maxTop10",
    filters.maxTop10 !== null,
    `Top 10 ≤ ${percent(filters.maxTop10 ?? 0)}`,
    { maxTop10: null },
  );
  add(
    "maxBundles",
    filters.maxBundles !== null,
    `Bundles ≤ ${percent(filters.maxBundles ?? 0)}`,
    { maxBundles: null },
  );
  add(
    "minOrganic",
    filters.minOrganic > 0,
    `Organic ≥ ${formatNumber(filters.minOrganic)}`,
    { minOrganic: 0 },
  );
  add("hideSuspicious", filters.hideSuspicious, "Sem pools suspeitas", {
    hideSuspicious: false,
  });
  return chips;
}

/** The rungs the − and + of a filter step through:
 * round values a cut is usually set to. */
export const FILTER_STEPS = {
  usd: [
    100, 500, 1e3, 5e3, 1e4, 2.5e4, 5e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6, 5e6, 1e7,
    2.5e7, 5e7, 1e8, 1e9,
  ],
  feeTvl: [0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 20, 50, 100],
  share: [5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90, 100],
  hours: [1, 3, 6, 12, 24, 48, 72, 168, 336, 720, 2160, 8760],
  fee: [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.3, 0.5, 0.8, 1, 2, 5, 10],
  binStep: [1, 2, 4, 5, 8, 10, 15, 16, 20, 25, 50, 80, 100, 125, 200, 250, 400],
} as const;
/** The next rung up (+) or down (−) from `value`; down from the first rung
 * is 0, the cut off. Up from the last rung stays there. */
export function stepFilter(
  value: number,
  steps: readonly number[],
  direction: 1 | -1,
): number {
  if (direction > 0)
    return steps.find((step) => step > value) ?? steps[steps.length - 1];
  const lower = steps.filter((step) => step < value);
  return lower.length ? lower[lower.length - 1] : 0;
}

export interface TokenRisk {
  mint: string;
  top10?: number;
  bundles?: number;
  bundlesCurrent?: number;
  source: "Solana Tracker";
  updatedAt: string;
  message?: string;
}
export function matchesRisk(
  risk: TokenRisk | undefined,
  filters: ScannerFilters,
) {
  return (
    (filters.maxTop10 === null ||
      (risk?.top10 !== undefined && risk.top10 <= filters.maxTop10)) &&
    (filters.maxBundles === null ||
      (risk?.bundles !== undefined && risk.bundles <= filters.maxBundles))
  );
}

/** The filters a pool can fail, in the settings order. */
export const scannerFilterIds = [
  "minTvl",
  "maxTvl",
  "minVolume",
  "minVolume1h",
  "minFeeTvl",
  "age",
  "fee",
  "mcap",
  "organic",
  "maxTop10",
  "maxBundles",
  "binStep",
  "solOnly",
  "feeInSolOnly",
  "hideMajors",
  "hideSuspicious",
] as const;
export type ScannerFilterId = (typeof scannerFilterIds)[number];
export const scannerFilterLabel: Record<ScannerFilterId, string> = {
  minTvl: "Liquidez",
  maxTvl: "Liquidez máx.",
  minVolume: "Volume",
  minVolume1h: "Volume 1h",
  minFeeTvl: "Taxas/TVL",
  age: "Idade",
  fee: "Taxa base",
  mcap: "MCap",
  organic: "Organic",
  maxTop10: "Top 10",
  maxBundles: "Bundles",
  binStep: "Bin step",
  solOnly: "Sem SOL",
  feeInSolOnly: "Taxa",
  hideMajors: "Majors",
  hideSuspicious: "Suspeita",
};
export type ScannerFilterReason = { filter: ScannerFilterId; text: string };
export type ScannerReasonContext = {
  /** Solana Tracker reads by mint. Absent: the risk cuts are not judged
   * (the server search). */
  risks?: Record<string, TokenRisk>;
  /** False for a pool whose risks were never requested (one the search
   * hid): an unknown value is not a reason then, a known one still is. */
  risksRead?: boolean;
  /** Jupiter reads by mint: their safety flags are suspect too, and the
   * market cap / organic score cuts are judged on them (absent: those cuts
   * are not judged, as in the server search). */
  marketCaps?: Record<string, TokenMarketCap>;
  now?: number;
};

const percent = (digits: number) => (value: number) =>
  `${formatNumber(value, { maximumFractionDigits: digits })}%`;
const usdFormats = [
  compactUsd,
  ...[0, 2, 4, 6, 8].map(
    (digits) => (value: number) => formatUsd(value, digits),
  ),
];
const percentFormats = [2, 4, 6, 8].map((digits) => percent(digits));
/** "value op limit" in the scanner format, with more digits only when both
 * round to the same text ("$10K < $10K"). */
function compare(
  value: number,
  op: "<" | ">",
  limit: number,
  formats: ((value: number) => string)[],
) {
  const format =
    formats.find((f) => f(value) !== f(limit)) ?? formats[formats.length - 1];
  return `${format(value)} ${op} ${format(limit)}`;
}

/** Why the scanner hides `pool`: each failed filter with its value and
 * threshold ("Liquidez $4.1K < $10K"). Empty exactly when the pool passes the
 * same cuts as the scanner (matchesScannerPool, matchesRisk per market
 * token, the Jupiter suspect flags). */
export function scannerFilterReasons(
  pool: Pool,
  filters: ScannerFilters,
  context: ScannerReasonContext = {},
): ScannerFilterReason[] {
  const reasons: ScannerFilterReason[] = [];
  const add = (filter: ScannerFilterId, text: string) =>
    reasons.push({ filter, text });
  const window = filters.volumeWindow;
  const period = volumeWindowLabel(window);
  if (!(pool.tvl >= filters.minTvl))
    add(
      "minTvl",
      Number.isFinite(pool.tvl)
        ? `Liquidez ${compare(pool.tvl, "<", filters.minTvl, usdFormats)}`
        : "Liquidez indisponível",
    );
  if (filters.maxTvl && Number.isFinite(pool.tvl) && pool.tvl > filters.maxTvl)
    add(
      "maxTvl",
      `Liquidez ${compare(pool.tvl, ">", filters.maxTvl, usdFormats)}`,
    );
  if (!meetsVolumeMinimum(pool, "1h", filters.minVolume1h)) {
    const volume = poolVolume(pool, "1h");
    add(
      "minVolume1h",
      volume === undefined
        ? "Volume 1h indisponível"
        : `Volume 1h ${compare(volume, "<", filters.minVolume1h, usdFormats)}`,
    );
  }
  const range = (
    filter: ScannerFilterId,
    label: string,
    value: number | undefined,
    min: number,
    max: number,
    formats: ((value: number) => string)[],
  ) => {
    if (within(value, min, max)) return;
    if (value === undefined || !Number.isFinite(value))
      return add(filter, `${label} indisponível`);
    add(
      filter,
      min && value < min
        ? `${label} ${compare(value, "<", min, formats)}`
        : `${label} ${compare(value, ">", max, formats)}`,
    );
  };
  const hours = [0, 1, 2].map(
    (digits) => (value: number) =>
      `${formatNumber(value, { maximumFractionDigits: digits })} h`,
  );
  range(
    "age",
    "Idade",
    poolAgeHours(pool, context.now ?? Date.now()),
    filters.minAgeHours,
    filters.maxAgeHours,
    hours,
  );
  range(
    "fee",
    "Taxa base",
    pool.fee,
    filters.minFee,
    filters.maxFee,
    percentFormats,
  );
  if (context.marketCaps) {
    range(
      "mcap",
      "MCap",
      poolMarketCap(pool, context.marketCaps),
      filters.minMcap,
      filters.maxMcap,
      usdFormats,
    );
    range(
      "organic",
      "Organic",
      poolOrganic(pool, context.marketCaps),
      filters.minOrganic,
      0,
      [0, 1].map(
        (digits) => (value: number) =>
          formatNumber(value, { maximumFractionDigits: digits }),
      ),
    );
  }
  if (!meetsVolumeMinimum(pool, window, filters.minVolume)) {
    const volume = poolVolume(pool, window);
    add(
      "minVolume",
      volume === undefined
        ? `Volume ${period} indisponível`
        : `Volume ${period} ${compare(volume, "<", filters.minVolume, usdFormats)}`,
    );
  }
  if (filters.minFeeTvl) {
    const ratio = feeTvlPercent(pool, window);
    if (ratio === undefined)
      add("minFeeTvl", `Taxas/TVL ${period} indisponível`);
    else if (!(ratio >= filters.minFeeTvl))
      add(
        "minFeeTvl",
        `Taxas/TVL ${period} ${compare(ratio, "<", filters.minFeeTvl, percentFormats)}`,
      );
  }
  const { risks } = context;
  if (risks) {
    const tokens = poolMarketTokens(pool);
    for (const [filter, key, label, max] of [
      ["maxTop10", "top10", "Top 10", filters.maxTop10],
      ["maxBundles", "bundles", "Bundles", filters.maxBundles],
    ] as const) {
      if (max === null) continue;
      const parts = tokens.flatMap((token) => {
        const value = risks[token.mint]?.[key];
        // The matchesRisk condition, verbatim.
        if (value !== undefined && value <= max) return [];
        const known = typeof value === "number" && Number.isFinite(value);
        if (!known && context.risksRead === false) return [];
        const name = tokens.length > 1 ? `${label} ${token.symbol}` : label;
        return [
          known
            ? `${name} ${compare(value, ">", max, percentFormats)}`
            : `${name} indisponível`,
        ];
      });
      if (parts.length) add(filter, parts.join(" · "));
    }
  }
  if (filters.binStep && pool.binStep !== filters.binStep)
    add(
      "binStep",
      Number.isFinite(pool.binStep)
        ? `Bin step ${pool.binStep} ≠ ${filters.binStep}`
        : "Bin step indisponível",
    );
  if (filters.solOnly && ![pool.x.mint, pool.y.mint].includes(SOL))
    add("solOnly", "Sem SOL");
  if (filters.feeInSolOnly && !singleTokenFees(pool)?.sol)
    add(
      "feeInSolOnly",
      pool.collectFeeMode === undefined
        ? "Token da taxa indisponível"
        : "Taxa também em token",
    );
  if (
    filters.hideMajors &&
    [pool.x.mint, pool.y.mint].every((m) => MAJOR_MINTS.includes(m))
  )
    add("hideMajors", "Par entre majors");
  if (filters.hideSuspicious) {
    // Pool quality flags (isSuspectPool) plus the Jupiter safety flags.
    const suspect = scannerPoolFlags(pool, context.marketCaps ?? {}).filter(
      (f) => f.level === "suspect",
    );
    if (suspect.length)
      add(
        "hideSuspicious",
        `Suspeita: ${[...new Set(suspect.map((f) => f.label))].join(", ")}`,
      );
  }
  return reasons;
}
