export const POOL_TVL_RETENTION_MS = 72 * 3_600_000; // longest auto-trip window
export const POOL_TVL_BUCKET_MS = 15 * 60_000;
export const POOL_TVL_MAX_POOLS = 1_000;
/** A level is held when every reading over at least this span (from the
 * last one before it to this one) was at or above it. Longer than the 20 s
 * the pool data is cached (read-json): two reads of the indexer at least. */
export const POOL_TVL_HOLD_MS = 60_000;
const MAX_POINTS = Math.ceil(POOL_TVL_RETENTION_MS / POOL_TVL_BUCKET_MS) + 1;
/** Readings kept for the held level (a span of POOL_TVL_HOLD_MS). */
const RECENT_MAX = 64;

export type TvlPoint = { at: number; tvl: number };
type History = {
  peaks: TvlPoint[];
  /** Per bucket, the highest level the readings held (POOL_TVL_HOLD_MS).
   * Absent in a history an older version of this module wrote. */
  held?: TvlPoint[];
  /** The readings of the last POOL_TVL_HOLD_MS, and the one before them. */
  recent?: TvlPoint[];
  last: TvlPoint;
  /** Pools watched by an automation are evicted last until this instant. */
  pinnedUntil: number;
};
/** `points` with `point` as the maximum of its bucket, within retention. */
function bucketMax(points: TvlPoint[], point: TvlPoint, now: number) {
  const kept = points.filter(
    (p) => p.at <= now && now - p.at <= POOL_TVL_RETENTION_MS,
  );
  const bucket = Math.floor(point.at / POOL_TVL_BUCKET_MS);
  const tail = kept.at(-1);
  if (tail && Math.floor(tail.at / POOL_TVL_BUCKET_MS) === bucket) {
    if (point.tvl >= tail.tvl) kept[kept.length - 1] = point;
  } else kept.push(point);
  while (kept.length > MAX_POINTS) kept.shift();
  return kept;
}
const runtime = globalThis as unknown as {
  binpilotPoolTvlHistory?: Map<string, History>;
};
const histories = (): Map<string, History> =>
  (runtime.binpilotPoolTvlHistory ||= new Map());

export function resetPoolTvlHistory() {
  histories().clear();
}
export function poolTvlHistorySize() {
  let points = 0;
  for (const history of histories().values()) points += history.peaks.length;
  return { pools: histories().size, points };
}

/** Record one reading. `pin` marks a pool watched by an automation rule so a
 * busy scanner cannot evict its history. Invalid readings are ignored. */
export function recordPoolTvl(
  pool: string,
  tvl: number,
  now = Date.now(),
  options: { pin?: boolean } = {},
) {
  if (!pool || typeof tvl !== "number" || !Number.isFinite(tvl) || tvl < 0)
    return;
  const map = histories();
  const history: History = map.get(pool) || {
    peaks: [],
    last: { at: now, tvl },
    pinnedUntil: 0,
  };
  history.peaks = bucketMax(history.peaks, { at: now, tvl }, now);
  // The level every reading held since the last one at least
  // POOL_TVL_HOLD_MS old. A reading older than the newest is left out of it.
  const recent = history.recent ?? [];
  if (!recent.length || now >= recent[recent.length - 1].at) {
    recent.push({ at: now, tvl });
    let from = -1;
    for (let i = recent.length - 1; i >= 0; i--)
      if (recent[i].at <= now - POOL_TVL_HOLD_MS) {
        from = i;
        break;
      }
    let kept = from >= 0 ? recent.slice(from) : recent;
    if (kept.length > RECENT_MAX) kept = kept.slice(-RECENT_MAX);
    history.recent = kept;
    if (kept[0].at <= now - POOL_TVL_HOLD_MS)
      history.held = bucketMax(
        history.held ?? [],
        { at: now, tvl: Math.min(...kept.map((point) => point.tvl)) },
        now,
      );
  }
  if (now >= history.last.at) history.last = { at: now, tvl };
  if (options.pin)
    history.pinnedUntil = Math.max(
      history.pinnedUntil,
      now + POOL_TVL_RETENTION_MS,
    );
  // Most recently observed last (LRU order).
  map.delete(pool);
  map.set(pool, history);
  while (map.size > POOL_TVL_MAX_POOLS) {
    let victim: string | undefined;
    for (const [key, entry] of map)
      if (entry.pinnedUntil <= now) {
        victim = key;
        break;
      }
    map.delete(victim ?? map.keys().next().value!);
  }
}

/** Highest reading in [since, now - minAgeMs], or undefined. */
export function poolTvlPeak(
  pool: string,
  options: { since: number; now?: number; minAgeMs?: number },
): TvlPoint | undefined {
  const now = options.now ?? Date.now();
  const latest = now - (options.minAgeMs ?? 0);
  let best: TvlPoint | undefined;
  for (const point of histories().get(pool)?.peaks || [])
    if (
      point.at >= options.since &&
      point.at <= latest &&
      (!best || point.tvl > best.tvl)
    )
      best = point;
  return best;
}

export function poolTvlSamples(
  pool: string,
  since: number,
  now = Date.now(),
): TvlPoint[] {
  const history = histories().get(pool);
  if (!history) return [];
  const points = (history.held ?? []).filter(
    (point) => point.at >= since && point.at <= now,
  );
  if (history.last.at >= since && history.last.at <= now)
    points.push(history.last);
  return points;
}
