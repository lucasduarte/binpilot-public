import { list, put, remove } from "./store";
import type { Position, RangePresenceSummary } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** Time-in-range from samples taken whenever positions are already read
 * (dashboard portfolio and monitor reads). One record per position holds
 * run-length intervals; nothing here reads the chain. */
export const PRESENCE_KIND = "range-presence";
export const PRESENCE_RETENTION_MS = 30 * 86_400_000;
export const PRESENCE_WINDOW_MS = 7 * 86_400_000;
/** Longer silences are unknown time, excluded from the percentage. */
export const PRESENCE_MAX_GAP_MS = 15 * 60_000;
export const PRESENCE_MAX_INTERVALS = 1500;
/** Extending the current run is persisted at most this often. */
export const PRESENCE_PERSIST_MS = 5 * 60_000;

/** [start ms, end ms, 1 = in range / 0 = out of range] */
export type PresenceInterval = [number, number, 0 | 1];
export interface PresenceRecord {
  v: 1;
  wallet: string;
  position: string;
  intervals: PresenceInterval[];
  updatedAt: number;
}

export function emptyPresence(
  wallet: string,
  position: string,
): PresenceRecord {
  return { v: 1, wallet, position, intervals: [], updatedAt: 0 };
}

/** Drop data older than the retention window and cap the interval count. */
export function compactPresence(
  record: PresenceRecord,
  now: number,
  retentionMs = PRESENCE_RETENTION_MS,
  maxIntervals = PRESENCE_MAX_INTERVALS,
): PresenceRecord {
  const cutoff = now - retentionMs;
  const intervals: PresenceInterval[] = [];
  for (const [start, end, state] of record.intervals) {
    if (end < cutoff) continue;
    const s = Math.max(start, cutoff);
    const last = intervals.at(-1);
    // Merge contiguous runs of the same state (e.g. after clipping).
    if (last && last[2] === state && s <= last[1])
      last[1] = Math.max(last[1], end);
    else intervals.push([s, end, state]);
  }
  return {
    ...record,
    intervals: intervals.slice(-maxIntervals),
  };
}

/** Pure: add one observation. Same state within the gap extends the run; a
 * change splits the unobserved gap at its midpoint; a long gap starts anew. */
export function recordPresence(
  record: PresenceRecord,
  at: number,
  inRange: boolean,
  maxGapMs = PRESENCE_MAX_GAP_MS,
): PresenceRecord {
  const state: 0 | 1 = inRange ? 1 : 0;
  const intervals = record.intervals.map((i) => [...i] as PresenceInterval);
  const last = intervals.at(-1);
  if (!Number.isFinite(at) || (last && at < last[1]))
    return { ...record, intervals }; // out-of-order sample: ignore
  if (!last || at - last[1] > maxGapMs) intervals.push([at, at, state]);
  else if (last[2] === state) last[1] = at;
  else {
    const middle = Math.round((last[1] + at) / 2);
    last[1] = middle;
    intervals.push([middle, at, state]);
  }
  return compactPresence({ ...record, intervals, updatedAt: at }, at);
}

export function summarizePresence(
  record: PresenceRecord,
  now: number,
  windowMs = PRESENCE_WINDOW_MS,
  maxGapMs = PRESENCE_MAX_GAP_MS,
): RangePresenceSummary {
  const from = now - windowMs;
  let observed = 0,
    inside = 0,
    first: number | undefined;
  for (const [start, end, state] of record.intervals) {
    const s = Math.max(start, from),
      e = Math.min(end, now);
    if (e < s) continue;
    first ??= s;
    observed += e - s;
    if (state) inside += e - s;
  }
  const last = record.intervals.at(-1);
  const live = last && now - last[1] <= maxGapMs;
  return {
    windowMs,
    observedMs: observed,
    inRangeMs: inside,
    percent: observed > 0 ? (inside / observed) * 100 : undefined,
    streakInRange: live ? last[2] === 1 : undefined,
    streakMs: live ? Math.max(0, now - last[0]) : undefined,
    firstSampleAt:
      first === undefined ? undefined : new Date(first).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

type Cached = { record: PresenceRecord; persistedAt: number; runs: number };
const runtime = globalThis as unknown as {
  binpilotRangePresence?: Map<string, Cached>;
  binpilotRangePresenceLoads?: Map<string, Promise<void>>;
  binpilotRangePresenceLoaded?: Set<string>;
};
const cache = () => (runtime.binpilotRangePresence ||= new Map());
const loads = () => (runtime.binpilotRangePresenceLoads ||= new Map());
const loaded = () => (runtime.binpilotRangePresenceLoaded ||= new Set());
const recordId = (wallet: string, position: string) => `${wallet}:${position}`;

export function resetRangePresenceCache() {
  cache().clear();
  loads().clear();
  loaded().clear();
}

/** One store query per wallet per process; stale records (positions not seen
 * for the retention period) are removed on that load. */
async function loadWallet(wallet: string, now: number) {
  if (loaded().has(wallet)) return;
  let pending = loads().get(wallet);
  if (!pending) {
    pending = (async () => {
      const rows = await list<PresenceRecord>(PRESENCE_KIND, wallet);
      for (const row of rows) {
        if (
          row?.v !== 1 ||
          row.wallet !== wallet ||
          !Array.isArray(row.intervals)
        )
          continue;
        if (now - row.updatedAt > PRESENCE_RETENTION_MS) {
          await remove(PRESENCE_KIND, recordId(wallet, row.position)).catch(
            (error) => {
              logSwallowed("range-presence:loadWallet", error);
            },
          );
          continue;
        }
        const key = recordId(wallet, row.position);
        if (!cache().has(key))
          cache().set(key, {
            record: row,
            persistedAt: row.updatedAt,
            runs: row.intervals.length,
          });
      }
      loaded().add(wallet);
    })().finally(() => loads().delete(wallet));
    loads().set(wallet, pending);
  }
  await pending;
}

/** Record the in-range state of positions that were just read and attach the
 * 7-day summary. Failures never affect the read that called it. */
export async function observeRangePresence(
  wallet: string,
  positions: Position[],
  now = Date.now(),
): Promise<void> {
  if (!positions.length) return;
  try {
    await loadWallet(wallet, now);
  } catch (error) {
    logSwallowed("range-presence:observeRangePresence#1", error);
    return;
  }
  const writes: Promise<unknown>[] = [];
  for (const p of positions) {
    const key = recordId(wallet, p.address);
    const saved = cache().get(key);
    const record = recordPresence(
      saved?.record || emptyPresence(wallet, p.address),
      now,
      p.inRange,
    );
    const entry: Cached = {
      record,
      persistedAt: saved?.persistedAt ?? 0,
      runs: saved?.runs ?? 0,
    };
    // Persist new runs at once; extensions of the same run are throttled.
    if (
      record.intervals.length !== entry.runs ||
      now - entry.persistedAt >= PRESENCE_PERSIST_MS
    ) {
      entry.persistedAt = now;
      entry.runs = record.intervals.length;
      writes.push(
        put(PRESENCE_KIND, key, wallet, record).catch((error) => {
          logSwallowed("range-presence:observeRangePresence#2", error);
        }),
      );
    }
    cache().delete(key);
    cache().set(key, entry);
    p.rangePresence = summarizePresence(record, now);
  }
  while (cache().size > 5000) {
    const oldest = cache().keys().next().value!;
    cache().delete(oldest);
    // Reload that wallet from the store before writing it again.
    loaded().delete(oldest.slice(0, oldest.indexOf(":")));
  }
  await Promise.all(writes);
}
