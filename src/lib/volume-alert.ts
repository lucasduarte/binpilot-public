import { z } from "zod";
import { compactUsd, shortDuration } from "./display-format";
import type { Pool } from "./types";

/** "Alerta de volume": warn when the 24 h volume of a position's pool stays
 * under a floor for some hours (a pool whose volume died earns no fees while
 * the position still carries price risk). One record per wallet (kind
 * "volume-alert", id = the wallet), edited in the panel's Configurações and
 * in the bot's ⚙️ Ajustes, off by default. The range alerts' monitor
 * (range-alerts.ts) observes it; nothing here exits a position. */
export const VOLUME_ALERT_KIND = "volume-alert";
export type VolumeAlertConfig = {
  enabled: boolean;
  /** USD: the pool's rolling 24 h volume under it starts a run. */
  floorUsd: number;
  /** A run this long alerts. */
  hours: number;
};
/** Suggested in the UI: $10K for 2 h. */
export const VOLUME_ALERT_DEFAULTS: VolumeAlertConfig = {
  enabled: false,
  floorUsd: 10_000,
  hours: 2,
};
export const VOLUME_ALERT_MAX_HOURS = 72;
/** An alerted episode ends only at this multiple of the floor. */
export const VOLUME_ALERT_HYSTERESIS = 1.2;
/** Observations further apart than this do not continue one run: what the
 * volume did in between is unknown. */
export const VOLUME_ALERT_GAP_MS = 30 * 60_000;
const HOUR = 60 * 60_000;

/** What the panel and the bot may save. */
export const volumeAlertInputSchema = z
  .object({
    enabled: z.boolean(),
    floorUsd: z.number().finite().positive().max(1e12),
    hours: z.number().int().min(1).max(VOLUME_ALERT_MAX_HOURS),
  })
  .strict();
/** Never throws: an unreadable field falls back to its default (off). */
export function parseVolumeAlert(raw: unknown): VolumeAlertConfig {
  const value =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const field = <K extends keyof VolumeAlertConfig>(key: K) => {
    const parsed = volumeAlertInputSchema.shape[key].safeParse(value[key]);
    return (
      parsed.success ? parsed.data : VOLUME_ALERT_DEFAULTS[key]
    ) as VolumeAlertConfig[K];
  };
  return {
    enabled: field("enabled"),
    floorUsd: field("floorUsd"),
    hours: field("hours"),
  };
}
type VolumeAlertStore = {
  get: <T>(kind: string, id: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
};
export async function readVolumeAlert(
  wallet: string,
  store: Pick<VolumeAlertStore, "get">,
) {
  return parseVolumeAlert(await store.get(VOLUME_ALERT_KIND, wallet));
}
export async function saveVolumeAlert(
  wallet: string,
  config: VolumeAlertConfig,
  store: Pick<VolumeAlertStore, "put">,
) {
  const value = volumeAlertInputSchema.parse(config);
  await store.put(VOLUME_ALERT_KIND, wallet, wallet, value);
  return value;
}
/** "24h abaixo de $10K por 2 h" (the bot's and the panel's line). */
export const volumeAlertRule = (config: VolumeAlertConfig) =>
  `24h abaixo de ${compactUsd(config.floorUsd)} por ${config.hours} h`;

/** One position's run under the floor (kept with the range alerts' state).
 * Outside a run nothing is stored, so a healthy portfolio writes nothing
 * each minute. */
export type VolumeState = {
  /** The floor it was judged against: another floor starts over. */
  floorUsd: number;
  /** First observation under the floor of the current run. */
  since: number;
  /** Last observation with a figure. */
  seenAt: number;
  /** This run was alerted: the episode lasts until the hysteresis. */
  alerted?: true;
};
/** The hook an exit policy may use (nothing calls it to exit): the pool's
 * 24 h volume stayed under the floor for the configured hours, or an episode
 * already alerted has not recovered past the hysteresis, judged on a recent
 * observation. */
export function volumeDry(
  state: VolumeState | undefined,
  config: Pick<VolumeAlertConfig, "floorUsd" | "hours">,
  now: number,
) {
  return (
    !!state &&
    state.floorUsd === config.floorUsd &&
    now - state.seenAt >= 0 &&
    now - state.seenAt <= VOLUME_ALERT_GAP_MS &&
    now - state.since >= config.hours * HOUR
  );
}
/** One observation of a position's pool. `volume` undefined (no figure):
 * nothing is learned and nothing changes, so a missing read never starts nor
 * ends an episode. At or above the floor (past the hysteresis once alerted)
 * the run is over: no state. `alert`: this run just became dry (once per
 * episode). */
export function observeVolume(
  state: VolumeState | undefined,
  volume: number | undefined,
  config: Pick<VolumeAlertConfig, "floorUsd" | "hours">,
  now: number,
): { state?: VolumeState; alert: boolean } {
  if (volume === undefined || !Number.isFinite(volume) || volume < 0)
    return { state, alert: false };
  const floorUsd = config.floorUsd;
  const same = state?.floorUsd === floorUsd ? state : undefined;
  if (same?.alerted)
    return volume >= floorUsd * VOLUME_ALERT_HYSTERESIS
      ? { alert: false }
      : { state: { ...same, seenAt: now }, alert: false };
  if (volume >= floorUsd) return { alert: false };
  const continues =
    same !== undefined &&
    same.since <= now &&
    now - same.seenAt <= VOLUME_ALERT_GAP_MS;
  const next: VolumeState = {
    floorUsd,
    since: continues ? same.since : now,
    seenAt: now,
  };
  return volumeDry(next, config, now)
    ? { state: { ...next, alerted: true }, alert: true }
    : { state: next, alert: false };
}

export type PoolVolumeSample = { volume24h: number; fees24h?: number };
type IndexedFigures = Pick<
  Pool,
  "volume24h" | "volume1h" | "volumeByWindow" | "fees24h" | "feesByWindow"
>;
const figure = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
const SHORTER_WINDOWS = ["30m", "1h", "2h", "4h"] as const;
/** The 24 h figures of an indexed pool record; a record without the 24 h
 * volume window has no figure (never zero), nor one that contradicts itself
 * (an index hiccup): a 24 h volume under a shorter window's (1% slack for
 * windows computed apart), or zero with fees. */
export function poolVolumeSample(
  pool: IndexedFigures | undefined,
): PoolVolumeSample | undefined {
  if (!pool) return undefined;
  const windows = pool.volumeByWindow;
  const volume24h = figure(windows ? windows["24h"] : pool.volume24h);
  if (volume24h === undefined) return undefined;
  const fees24h = figure(
    pool.feesByWindow ? pool.feesByWindow["24h"] : pool.fees24h,
  );
  const shorter = Math.max(
    0,
    ...SHORTER_WINDOWS.map((window) => figure(windows?.[window]) ?? 0),
  );
  if (volume24h * 1.01 < shorter || (volume24h === 0 && (fees24h ?? 0) > 0))
    return undefined;
  return { volume24h, ...(fees24h !== undefined ? { fees24h } : {}) };
}
/** One read per pool, all at once, bounded as a whole: a pool that fails,
 * is not indexed, has no 24 h figure or does not answer in time is left out
 * (no data). */
export async function readPoolVolumes(
  pools: string[],
  read: (pool: string) => Promise<IndexedFigures | undefined>,
  timeoutMs = 5000,
): Promise<Map<string, PoolVolumeSample>> {
  const result = new Map<string, PoolVolumeSample>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([
      Promise.all(
        [...new Set(pools)].map(async (pool) => {
          const sample = poolVolumeSample(
            await read(pool).catch(() => undefined),
          );
          if (sample) result.set(pool, sample);
        }),
      ),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
  return new Map(result);
}
/** "$3.2K em 24 h (abaixo de $10K há 2 h). Taxas 24h: $12." */
export function volumeDropDetails(
  sample: PoolVolumeSample,
  state: Pick<VolumeState, "floorUsd" | "since">,
  now: number,
) {
  const fees =
    sample.fees24h !== undefined
      ? ` Taxas 24h: ${compactUsd(sample.fees24h)}.`
      : "";
  return `${compactUsd(sample.volume24h)} em 24 h (abaixo de ${compactUsd(state.floorUsd)} há ${shortDuration(now - state.since)}).${fees}`;
}
export const VOLUME_DROP_TITLE = "Volume da pool caiu";
