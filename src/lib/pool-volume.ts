import type { Pool, PoolWindow, VolumeWindow } from "./types";

/** Windows the scanner can select (period, sorts, filters). */
export const volumeWindows = ["30m", "1h", "2h", "4h", "24h"] as const;
/** Every window kept from the index. 12h feeds the projected yield and the
 * pool detail only: the server sort/filter args stay the selectable ones. */
export const poolWindows = ["30m", "1h", "2h", "4h", "12h", "24h"] as const;
export const volumeWindowLabel = (window: PoolWindow) =>
  window === "30m" ? "30min" : window;
export const volumeSort = (window: VolumeWindow) => `volume_${window}:desc`;
export function windowFromSort(sort: string): VolumeWindow | undefined {
  return volumeWindows.find((window) => volumeSort(window) === sort);
}
export function isPoolSort(sort: string) {
  return (
    Boolean(windowFromSort(sort)) ||
    sort === "tvl:desc" ||
    volumeWindows.some(
      (w) => sort === `fee_${w}:desc` || sort === `fee_tvl_ratio_${w}:desc`,
    )
  );
}
function validVolume(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
export function normalizePoolVolumes(volume?: Record<string, number>) {
  const result: Partial<Record<PoolWindow, number>> = {};
  for (const window of poolWindows) {
    const value = volume?.[window];
    if (validVolume(value)) result[window] = value;
  }
  return result;
}
/** The pool's TVL in USD; undefined when unknown (no index record at hand:
 * the 0 is a placeholder; or not a valid figure). */
export function poolTvl(pool: Pick<Pool, "tvl" | "unindexed">) {
  return pool.unindexed || !validVolume(pool.tvl) ? undefined : pool.tvl;
}
export function poolVolume(
  pool: Pick<Pool, "volumeByWindow" | "volume1h" | "volume24h" | "unindexed">,
  window: PoolWindow,
): number | undefined {
  // Without an index record the legacy fields are 0 placeholders.
  if (pool.unindexed) return undefined;
  // Once indexed windows are present, a missing window is unavailable, not zero.
  const value =
    pool.volumeByWindow !== undefined
      ? pool.volumeByWindow[window]
      : window === "1h"
        ? pool.volume1h
        : window === "24h"
          ? pool.volume24h
          : undefined;
  return validVolume(value) ? value : undefined;
}
/** Fees of `window` in USD, by the same rule as poolVolume (older snapshots
 * only know 24h). */
export function poolFees(
  pool: Pick<Pool, "feesByWindow" | "fees24h" | "unindexed">,
  window: PoolWindow,
): number | undefined {
  if (pool.unindexed) return undefined;
  const value =
    pool.feesByWindow !== undefined
      ? pool.feesByWindow[window]
      : window === "24h"
        ? pool.fees24h
        : undefined;
  return validVolume(value) ? value : undefined;
}
export function meetsVolumeMinimum(
  pool: Pick<Pool, "volumeByWindow" | "volume1h" | "volume24h">,
  window: VolumeWindow,
  minimum: number,
) {
  if (!(minimum > 0)) return true;
  const volume = poolVolume(pool, window);
  return volume !== undefined && volume >= minimum;
}

/** The window's volume against the same length just before it (HawkFi
 * review, package 4), from the index's cumulative windows: 30m against the
 * 30 min before (1h − 30m), 1h against the hour before (2h − 1h), 2h
 * against the 2 h before (4h − 2h), 4h against the mean 4 h of the 8 h
 * before ((12h − 4h) ÷ 2). There is no 48h window: 12h and 24h say how the
 * last 12 h did against the 12 h before (24h − 12h). Undefined when a
 * window is missing or the stretch before had under $1 of volume. */
export type VolumeChange = { percent: number; against: string };
export function volumeChange(
  pool: Pick<Pool, "volumeByWindow" | "volume1h" | "volume24h" | "unindexed">,
  window: PoolWindow,
): VolumeChange | undefined {
  const spec: Record<
    PoolWindow,
    [recent: PoolWindow, longer: PoolWindow, spans: number, against: string]
  > = {
    "30m": ["30m", "1h", 1, "contra os 30 min anteriores"],
    "1h": ["1h", "2h", 1, "contra a hora anterior"],
    "2h": ["2h", "4h", 1, "contra as 2 h anteriores"],
    "4h": ["4h", "12h", 2, "contra a média de 4 h das 8 h anteriores"],
    "12h": ["12h", "24h", 1, "contra as 12 h anteriores"],
    "24h": ["12h", "24h", 1, "nas últimas 12 h contra as 12 h anteriores"],
  };
  const [recentWindow, longerWindow, spans, against] = spec[window];
  const recent = poolVolume(pool, recentWindow);
  const longer = poolVolume(pool, longerWindow);
  if (recent === undefined || longer === undefined) return undefined;
  const before = (longer - recent) / spans;
  if (!(before >= 1)) return undefined;
  return { percent: (recent / before - 1) * 100, against };
}
