import { get, list, put, remove } from "./store";
import type { Position } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The result of the owner's open positions over time ("Resultado ao longo
 * do tempo"), sampled whenever a read already brought their PnL: nothing here
 * reads the chain or asks anyone for a price. It starts counting when this
 * version first reads a position; what came before is not known and is not
 * drawn. One record per position, kept 30 days after its last sample. */
export const SERIES_KIND = "position-series";
export const SERIES_RETENTION_MS = 30 * 86_400_000;
/** Between two samples: a minute at first, ten once it is hours old. */
export const SERIES_MIN_MS = 60_000;
export const SERIES_MAX_MS = 10 * 60_000;
/** Past this many, what is older than a day is spread evenly: a long life
 * keeps its shape, and the last day its detail. */
export const SERIES_MAX_SAMPLES = 600;
const SERIES_OLDER = 300;
const DAY_MS = 86_400_000;

/** [ms, result in SOL, result in US$, fees in SOL, fees in US$]; null is a
 * figure that read did not have (a dollar pool has no SOL side). */
export type SeriesSample = [
  number,
  number | null,
  number | null,
  number | null,
  number | null,
];
export interface SeriesRecord {
  v: 1;
  wallet: string;
  position: string;
  samples: SeriesSample[];
  updatedAt: number;
}

const round = (value: number | undefined, digits: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? +value.toFixed(digits)
    : null;

/** The sample of a position just read: its PnL as calculated (never with the
 * owner's "Entrada" laid over it). Undefined while the PnL is not whole. */
export function seriesSample(
  p: Position,
  at: number,
): SeriesSample | undefined {
  if (p.pnl?.status !== "ready") return undefined;
  const dollar = p.quote === "USDC";
  const split = p.performance?.decomposition;
  const sample: SeriesSample = [
    at,
    dollar ? null : round(p.pnl.sol, 6),
    round(p.pnl.usdHistorical, 3),
    dollar ? null : round(split?.feesSol, 6),
    round(split?.feesUsd, 3),
  ];
  return sample[1] === null && sample[2] === null ? undefined : sample;
}

/** How long after the last sample the next one is due. */
export function seriesEvery(record: Pick<SeriesRecord, "samples">, at: number) {
  const first = record.samples[0]?.[0];
  if (first === undefined) return 0;
  return Math.min(SERIES_MAX_MS, Math.max(SERIES_MIN_MS, (at - first) / 48));
}

/** The samples older than a day, no closer to each other than an even share
 * of that time (never "every other one": done again and again, that empties
 * the beginning). The first one stays. */
function spread(samples: SeriesSample[], at: number) {
  const recent = at - DAY_MS;
  const gap = (recent - samples[0][0]) / SERIES_OLDER;
  let kept = -Infinity;
  return samples.filter(([t]) => {
    if (t < recent && t - kept < gap) return false;
    kept = t;
    return true;
  });
}

/** Pure: the record with the sample, or the same record when it is not due. */
export function recordSeries(
  record: SeriesRecord,
  sample: SeriesSample,
): SeriesRecord {
  const at = sample[0];
  const last = record.samples.at(-1);
  if (!Number.isFinite(at) || (last && at - last[0] < seriesEvery(record, at)))
    return record;
  const samples = [...record.samples, sample];
  return {
    ...record,
    samples:
      samples.length > SERIES_MAX_SAMPLES ? spread(samples, at) : samples,
    updatedAt: at,
  };
}

const runtime = globalThis as unknown as {
  binpilotSeries?: Map<string, SeriesRecord>;
  binpilotSeriesLoads?: Map<string, Promise<void>>;
  binpilotSeriesLoaded?: Set<string>;
};
const cache = () => (runtime.binpilotSeries ||= new Map());
const loads = () => (runtime.binpilotSeriesLoads ||= new Map());
const loaded = () => (runtime.binpilotSeriesLoaded ||= new Set());
const recordId = (wallet: string, position: string) => `${wallet}:${position}`;

export function resetSeriesCache() {
  cache().clear();
  loads().clear();
  loaded().clear();
}

const usable = (row: SeriesRecord | null | undefined, wallet: string) =>
  row?.v === 1 && row.wallet === wallet && Array.isArray(row.samples);

/** One store query per wallet per process; the records of positions gone for
 * the whole retention are removed on it. */
async function loadWallet(wallet: string, now: number) {
  if (loaded().has(wallet)) return;
  let pending = loads().get(wallet);
  if (!pending) {
    pending = (async () => {
      for (const row of await list<SeriesRecord>(SERIES_KIND, wallet)) {
        if (!usable(row, wallet)) continue;
        const key = recordId(wallet, row.position);
        if (now - row.updatedAt > SERIES_RETENTION_MS)
          await remove(SERIES_KIND, key).catch((error) =>
            logSwallowed("position-series:loadWallet", error),
          );
        else if (!cache().has(key)) cache().set(key, row);
      }
      loaded().add(wallet);
    })().finally(() => loads().delete(wallet));
    loads().set(wallet, pending);
  }
  await pending;
}

/** Sample the owner's positions just read. Failures never affect the read
 * that called it. */
export async function observePositionSeries(
  wallet: string,
  positions: Position[],
  now = Date.now(),
): Promise<void> {
  const samples = positions.flatMap((p) => {
    const sample = seriesSample(p, now);
    return sample ? [{ position: p.address, sample }] : [];
  });
  if (!samples.length) return;
  try {
    await loadWallet(wallet, now);
  } catch (error) {
    logSwallowed("position-series:observe#1", error);
    return;
  }
  const writes: Promise<unknown>[] = [];
  for (const { position, sample } of samples) {
    const key = recordId(wallet, position);
    const base: SeriesRecord = cache().get(key) ?? {
      v: 1,
      wallet,
      position,
      samples: [],
      updatedAt: 0,
    };
    const next = recordSeries(base, sample);
    if (next !== base)
      writes.push(
        put(SERIES_KIND, key, wallet, next).catch((error) =>
          logSwallowed("position-series:observe#2", error),
        ),
      );
    cache().delete(key);
    cache().set(key, next);
  }
  while (cache().size > 5000) {
    const oldest = cache().keys().next().value!;
    cache().delete(oldest);
    // Reload that wallet from the store before writing it again.
    loaded().delete(oldest.slice(0, oldest.indexOf(":")));
  }
  await Promise.all(writes);
}

/** What was recorded of one position, open or closed. */
export async function seriesRecord(wallet: string, position: string) {
  const id = recordId(wallet, position);
  const row =
    cache().get(id) ?? (await get<SeriesRecord>(SERIES_KIND, id, wallet));
  return usable(row, wallet) && row!.position === position ? row! : undefined;
}
