import { logSwallowed } from "./diagnostic-log"; // Dynamic Jito tip from the public landed-tip floor. Idea adapted from
// helius-labs/helius-sdk (MIT) fetchTipFloor.ts / determineTip.ts; see
// THIRD_PARTY_NOTICES.md. Reimplemented with a cache, a short timeout, the
// p50/p75/p95/p99 percentiles and a configured minimum/cap.

export const JITO_TIP_FLOOR_URL =
  "https://bundles.jito.wtf/api/v1/bundles/tip_floor";
type FloorPercentile = "p50" | "p75" | "p95" | "p99";
/** Landed-tip percentiles, plus "ultra" = 3 × p99. The public floor mixes
 * every landed bundle (mostly tiny arbitrage tips), so heavy DLMM
 * transactions need the top of it to land fast; Meteora's own "Ultra" level
 * sits around 3 × p99. */
export type TipPercentile = FloorPercentile | "ultra";
export type TipFloor = Record<FloorPercentile, number>;
export const ULTRA_MULTIPLIER = 3;
const FIELDS: Record<FloorPercentile, string> = {
  p50: "landed_tips_50th_percentile",
  p75: "landed_tips_75th_percentile",
  p95: "landed_tips_95th_percentile",
  p99: "landed_tips_99th_percentile",
};
const CACHE_MS = 10000;
// A failed read is remembered briefly so a batch of builds does not wait for
// the 2s timeout once per transaction while the endpoint is down.
const FAILURE_CACHE_MS = 5000;
const TIMEOUT_MS = 2000;
const MAX_FLOOR_LAMPORTS = 100_000_000;

let cached: { until: number; value: Promise<TipFloor | undefined> } | null =
  null;

function lamports(sol: unknown) {
  if (typeof sol !== "number" || !Number.isFinite(sol) || sol < 0)
    return undefined;
  const value = Math.round(sol * 1e9);
  return Number.isSafeInteger(value) && value <= MAX_FLOOR_LAMPORTS
    ? value
    : undefined;
}
export function parseTipFloor(body: unknown): TipFloor | undefined {
  const entry = Array.isArray(body) ? body[0] : body;
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  const floor = {} as TipFloor;
  for (const [key, field] of Object.entries(FIELDS) as [
    FloorPercentile,
    string,
  ][]) {
    const value = lamports(record[field]);
    // p99 is newer in the response: fall back to p95 rather than lose the
    // whole floor.
    if (value === undefined && key === "p99") continue;
    if (value === undefined) return undefined;
    floor[key] = value;
  }
  floor.p99 ??= floor.p95;
  return floor;
}
async function readTipFloor(): Promise<TipFloor | undefined> {
  try {
    const response = await fetch(JITO_TIP_FLOOR_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    return parseTipFloor(await response.json());
  } catch (error) {
    logSwallowed("jito-tip-floor:readTipFloor", error);
    return undefined;
  }
}
/** Lamports per landed-tip percentile, or undefined when unavailable. Shared
 * 10s cache; concurrent callers share one in-flight request. */
export function jitoTipFloor(now = Date.now()) {
  if (cached && cached.until > now) return cached.value;
  const entry = { until: Infinity, value: readTipFloor() };
  cached = entry;
  void entry.value.then((value) => {
    if (cached === entry)
      entry.until = Date.now() + (value ? CACHE_MS : FAILURE_CACHE_MS);
  });
  return entry.value;
}
export function clearTipFloorCache() {
  cached = null;
}
export type TipChoice = {
  lamports: number;
  source: "fixed" | "fallback" | TipPercentile;
  floorLamports?: number;
  /** The cap clipped the chosen percentile (or the minimum). */
  capped?: true;
};
/** tip = min(cap, max(minimum, floor[percentile])); the configured fixed tip
 * (the minimum) is used when the floor is unavailable or dynamic is off. */
export function chooseJitoTip(options: {
  floor: TipFloor | undefined;
  percentile: TipPercentile | "fixed";
  minimum: number;
  cap: number;
}): TipChoice {
  const { floor, percentile, minimum, cap } = options;
  const ceiling = Math.max(1, cap);
  const clip = (wanted: number) =>
    wanted > ceiling
      ? { lamports: ceiling, capped: true as const }
      : { lamports: wanted };
  if (percentile === "fixed") return { ...clip(minimum), source: "fixed" };
  if (!floor) return { ...clip(minimum), source: "fallback" };
  const market =
    percentile === "ultra" ? floor.p99 * ULTRA_MULTIPLIER : floor[percentile];
  return {
    ...clip(Math.max(minimum, market)),
    source: percentile,
    floorLamports: market,
  };
}
