import { isExitActive, isFollowActive } from "./rule-state";
import { gridNoticeFlags } from "./auto-grid-policy";
import { binPrice } from "./math";
import { compactUsd } from "./display-format";
import { marketCapEdges, marketCapScale } from "./market-cap-scale";
import { displayedPnlPercent } from "./position-pnl-display";
import { positionRangeSide } from "./position-exit-policy";
import { pricedInDollars, tokenIsInverted } from "./token-side";
import {
  formatPrice,
  formatSignedPercent,
  positionValueText,
  rangeEdges,
} from "./telegram-format";
import { worldOf } from "./portfolio-world";
import { DUAL_PAUSED_OUT_TITLE } from "./telegram-dual";
import {
  observeVolume,
  parseVolumeAlert,
  volumeDropDetails,
  VOLUME_ALERT_KIND,
  VOLUME_DROP_TITLE,
  type PoolVolumeSample,
  type VolumeState,
} from "./volume-alert";
import type { NotificationEvent } from "./notify";
import type { Position, PositionExitRule, RangeFollowRule } from "./types";
import { logSwallowed } from "./diagnostic-log";


type RangePosition = Pick<Position, "minBin" | "maxBin" | "activeId"> & {
  pool: Pick<Position["pool"], "binStep" | "x" | "y">;
};
/** Notice text, never bin ids. With the token's market cap (USD, current):
 * "MC $410K abaixo da faixa MC $420K – $512K (−2.4%)", the range edges
 * scaled by price (supply is the same at every price). Without it, prices:
 * "Preço 0.0₅61 abaixo da faixa 0.0₅62 – 0.0₅76 (−1.6%)". Uses the active
 * bin's price of the same snapshot. The side and the prices are the token's
 * (token-side.ts): an inverted pool's are 1 / the pool's, edges swapped. */
export function rangeNoticeDetails(
  position: RangePosition,
  side = positionRangeSide(position),
  marketCapUsd?: number,
) {
  const { min, max } = rangeEdges(position);
  const { pool } = position;
  const poolPrice = binPrice(
    position.activeId,
    pool.binStep,
    pool.x.decimals,
    pool.y.decimals,
  );
  const inverted = tokenIsInverted(pool);
  const price = inverted ? 1 / poolPrice : poolPrice;
  const [low, high] = inverted ? [1 / max, 1 / min] : [min, max];
  const edge = side === "below" ? low : high;
  const distance =
    edge > 0 && Number.isFinite(price) ? ((price - edge) / edge) * 100 : NaN;
  const tail =
    side && Number.isFinite(distance)
      ? ` (${formatSignedPercent(distance)})`
      : "";
  const where = !side ? "dentro" : side === "below" ? "abaixo" : "acima";
  if (pricedInDollars(pool)) {
    const usd = (value: number) => `US$ ${formatPrice(value)}`;
    return `Preço ${usd(price)} ${where} da faixa ${usd(low)} – ${usd(high)}${tail}.`;
  }
  // The caller reads token X's market cap: an inverted pool falls back.
  const at = marketCapScale(
    pool,
    { mint: pool.x.mint, usd: marketCapUsd },
    poolPrice,
  );
  const edges = at && marketCapEdges(at, min, max);
  if (edges)
    return `MC ${compactUsd(marketCapUsd)} ${where} da faixa MC ${compactUsd(edges.low)} – ${compactUsd(edges.high)}${tail}.`;
  return `Preço ${formatPrice(price)} ${where} da faixa ${formatPrice(low)} – ${formatPrice(high)}${tail}.`;
}

/** Last observation per position: in range, the PnL zone alerted and, while
 * the volume alert is on, its pool's run under the floor. For an Auto Grid
 * under its range: when it was first seen out and when it was last told (ms),
 * both dropped when the price is back. */
export type RangeAlertState = Record<
  string,
  {
    inRange: boolean;
    pnl?: "up" | "down";
    volume?: VolumeState;
    belowSince?: number;
    belowAlertedAt?: number;
    belowToldAt?: number;
  }
>;
export const RANGE_ALERT_KIND = "range-alert";
/** An Auto Grid out of its range, under the price, is told again this often. */
export const ACCUMULATE_BELOW_REPEAT_MS = 6 * 3_600_000;
export const ACCUMULATE_BELOW_TITLE = "Auto Grid abaixo da faixa";
/** Leaving the range again this soon after the last notice is not told: the
 * run goes on with that notice's 6 h repeat. */
export const ACCUMULATE_BELOW_RETURN_QUIET_MS = 3_600_000;
/** A position missing from one snapshot keeps its out-of-range clock this
 * long (a position that closed leaves the state after it). */
export const ACCUMULATE_BELOW_KEEP_MS = 2 * ACCUMULATE_BELOW_REPEAT_MS;
const DELIVERY_WAIT_MS = 10_000;
/** "há 7 h" / "há 1 dia e 3 h" / "há 25 min": how long it has been out. */
export function outForText(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "há menos de 1 min";
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  return `há ${days} ${days === 1 ? "dia" : "dias"}${hours % 24 ? ` e ${hours % 24} h` : ""}`;
}
/** A discovery snapshot at most this old is used as is (no targeted read). */
export const RANGE_ALERT_FRESH_MS = 30_000;
export type RangeAlertDependencies = {
  wallet: () => string | null;
  /** Discovery of the open positions (the cached portfolio read). */
  portfolio: (
    wallet: string,
  ) => Promise<{ positions: Position[]; updatedAt?: string }>;
  /** Current state of the discovered positions with one targeted read (no
   * getProgramAccounts), like the TP/SL monitor; absent = the discovery
   * snapshot as is. `pnl: false` (no PnL alert set): chain state only, no
   * history or prices. */
  readKnown?: (
    wallet: string,
    addresses: string[],
    options: { pnl: boolean },
  ) => Promise<{ positions: Position[] }>;
  /** False while no notification channel is configured: nothing is read. */
  enabled?: () => boolean;
  /** Current market caps (USD) of the tokens for the notices, one lookup per
   * cycle; a missing one = that notice falls back to prices. */
  marketCaps?: (mints: string[]) => Promise<Map<string, number>>;
  now?: () => number;
  exits: (wallet: string) => Promise<PositionExitRule[]>;
  /** Range followers; absent = none. */
  followers?: (wallet: string) => Promise<RangeFollowRule[]>;
  /** The live positions of the Auto Grid dual; absent = none (the switch off). */
  duals?: (
    wallet: string,
  ) => Promise<readonly { position: string; state?: string }[]>;
  /** The positions of the ladders ("escada", split-ladder-watch.ts): their
   * parts sit out of range by design (below the price until it gets there),
   * and the ladder says its own notices. Absent = none. */
  ladderPositions?: (wallet: string) => Promise<string[]>;
  /** The owner's "Alerta de PnL ±X%"; undefined = off. */
  pnlAlertPercent: () => Promise<number | undefined>;
  /** 24 h volume and fees (USD) of these pools, one read per pool; a pool
   * left out has no figure this cycle. Absent = no volume alert. Called only
   * while the wallet's volume alert (volume-alert.ts) is on. */
  poolVolumes?: (pools: string[]) => Promise<Map<string, PoolVolumeSample>>;
  notify: (event: NotificationEvent) => void;
  /** Like `notify` but resolves once the delivery ended (notify.ts
   * `notifyDelivered`: true when a channel delivered it or the owner
   * silenced it, false when it was dropped or every channel failed). Only
   * the repeating "below the range" notice uses it: its 6 h clock moves forward only
   * once the notice was not lost. Absent: `notify` is used and the clock
   * moves at once. */
  notifyDelivered?: (event: NotificationEvent) => Promise<boolean>;
  /** How long a tick waits for that delivery (ms); a notice still being
   * retried after it counts as sent. */
  deliveryWaitMs?: number;
  get: <T>(kind: string, id: string, wallet: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
};

export function createRangeAlerts(d: RangeAlertDependencies) {
  return {
    /** One observation of every open position. The first sight of a
     * position only records it (no notice). */
    async tick() {
      if (d.enabled && !d.enabled()) return;
      const wallet = d.wallet();
      if (!wallet) return;
      const [discovered, exits, followers, threshold, saved, volumeAlert] =
        await Promise.all([
          d.portfolio(wallet),
          d
            .exits(wallet)
            .catch(
              (error) => (
                logSwallowed("range-alerts:tick#1", error),
                [] as PositionExitRule[]
              ),
            ),
          // null: unreadable (not "no follower"): what depends on the rules
          // keeps its last state this cycle.
          (d.followers?.(wallet) ?? Promise.resolve([])).catch(
            (error) => (logSwallowed("range-alerts:tick#2", error), null),
          ),
          d
            .pnlAlertPercent()
            .catch(
              (error) => (
                logSwallowed("range-alerts:tick#3", error),
                undefined
              ),
            ),
          d.get<RangeAlertState>(RANGE_ALERT_KIND, wallet, wallet),
          d.poolVolumes
            ? d
                .get(VOLUME_ALERT_KIND, wallet, wallet)
                .then(parseVolumeAlert, () => null)
            : undefined,
        ]);
      const age =
        (d.now ?? Date.now)() - Date.parse(discovered.updatedAt ?? "");
      const snapshot =
        d.readKnown &&
        discovered.positions.length &&
        !(age >= 0 && age <= RANGE_ALERT_FRESH_MS)
          ? await d.readKnown(
              wallet,
              discovered.positions.map((p) => p.address),
              { pnl: threshold !== undefined },
            )
          : discovered;
      const watched = new Set(
        exits.filter((rule) => isExitActive(rule)).map((rule) => rule.position),
      );
      const rules = followers ?? [];
      // The Auto Grid dual's positions (only offered while it is on).
      const dualPositions = new Map<string, string | undefined>();
      const listedDuals = d.duals
        ? await d
            .duals(wallet)
            .catch((error) => logSwallowed("range-alerts:tick#4", error))
        : undefined;
      for (const rule of listedDuals ?? [])
        dualPositions.set(rule.position, rule.state);
      const ladderParts = new Set(
        d.ladderPositions
          ? ((await d
              .ladderPositions(wallet)
              .catch((error) => logSwallowed("range-alerts:tick#6", error))) ??
            [])
          : [],
      );
      const followed = new Set(
        rules
          .filter((rule) => isFollowActive(rule))
          .map((rule) => rule.position),
      );
      // Every position with a grid rule (not ended; a paused one still
      // holds its position and its token): its notices carry the Telegram
      // flags that leave out Zap Out and Reshape, which an Auto Grid refuses,
      // and it gets the "below the range" notice.
      const gridFlags = new Map(
        rules
          .filter((rule) => !rule.endedAt && rule.grid)
          .map((rule) => [rule.position, gridNoticeFlags(rule.grid)] as const),
      );
      const now = (d.now ?? Date.now)();
      const state = saved ?? {};
      const next: RangeAlertState = {};
      /** The flags of the notices about each grid position this cycle. */
      const marked = new Map<string, ReturnType<typeof gridNoticeFlags>>();
      // Notices in order; range ones get the market caps of one lookup for
      // the whole cycle, so a crash across many positions is one digest.
      const queued: {
        event: NotificationEvent;
        range?: {
          position: Position;
          side: ReturnType<typeof positionRangeSide>;
          /** Lines after the range one. */
          after?: string[];
        };
      }[] = [];
      for (const position of snapshot.positions) {
        const side = positionRangeSide(position);
        const inRange = !side;
        const before = state[position.address];
        const entry: RangeAlertState[string] = {
          inRange,
          ...(before?.pnl ? { pnl: before.pnl } : {}),
          // An unreadable setting keeps the run as it was; off drops it.
          ...(before?.volume && (volumeAlert === null || volumeAlert?.enabled)
            ? { volume: before.volume }
            : {}),
        };
        // Follower list unreadable: a position that was in its out-of-range
        // run keeps being treated as the Auto Grid it was (no reset, no
        // duplicate "há 0 min").
        const grid =
          gridFlags.has(position.address) ||
          (followers === null && before?.belowSince !== undefined);
        const dual = dualPositions.has(position.address);
        // The dual says its own notice while it runs (watching or moving); a
        // PAUSED one moves nothing, so the range notice stays, with its name.
        const dualPaused = dualPositions.get(position.address) === "paused";
        const flags = grid
          ? (gridFlags.get(position.address) ?? ({ autoGrid: true } as const))
          : dual
            ? // An Auto Grid dual position refuses Zap Out and Reshape on its
              // notices too (its card has what it offers).
              ({ autoGrid: true } as const)
            : {};
        const base = {
          wallet,
          pool: position.pool.address,
          pair: position.pool.name,
          position: position.address,
          // Every notice about an Auto Grid: no Zap Out or Reshape buttons.
          ...flags,
        };
        if (grid) marked.set(position.address, flags);
        // An Auto Grid under its range: its own notice, now and every 6 h
        // while it stays out; the plain "saiu da faixa" is not sent besides.
        const below = side === "below" && grid;
        // The last notice of a run the price ended by coming back, while
        // still recent.
        const toldBefore =
          before?.belowToldAt !== undefined &&
          now - before.belowToldAt >= 0 &&
          now - before.belowToldAt < ACCUMULATE_BELOW_RETURN_QUIET_MS
            ? before.belowToldAt
            : undefined;
        if (below) {
          const since = before?.belowSince ?? now;
          entry.belowSince = since;
          const told = before?.belowAlertedAt ?? toldBefore;
          if (told === undefined || now - told >= ACCUMULATE_BELOW_REPEAT_MS) {
            entry.belowAlertedAt = now;
            queued.push({
              event: {
                ...base,
                type: "accumulate-below",
                level: "warning",
                title: ACCUMULATE_BELOW_TITLE,
              },
              range: {
                position,
                side,
                after: [
                  `${now - since < 60_000 ? "Acabou de sair da faixa" : `Fora da faixa ${outForText(now - since)}`}: está só em token e não rende taxas até o preço voltar. O bot não vende o token da carteira; na pool, ele fica à venda acima do preço e é vendido se o preço voltar a subir.`,
                  `Repito este aviso a cada 6 h enquanto continuar fora. Para sair, feche a pool: ${worldOf(position) === "USDC" ? "USDC" : "SOL"}, token e taxas vão para a carteira.`,
                ],
              },
            });
          } else entry.belowAlertedAt = told;
        } else {
          const told = before?.belowAlertedAt ?? toldBefore;
          if (
            told !== undefined &&
            now - told >= 0 &&
            now - told < ACCUMULATE_BELOW_RETURN_QUIET_MS
          )
            entry.belowToldAt = told;
        }
        if (
          before &&
          before.inRange !== inRange &&
          !below &&
          // An Auto Grid dual says its own: the move, or the price out on a
          // side it does not follow (auto-grid-dual-alerts.ts).
          !(dual && !dualPaused) &&
          !ladderParts.has(position.address) &&
          !watched.has(position.address) &&
          !(inRange && followed.has(position.address)) &&
          !(grid && side === "above" && followed.has(position.address))
        )
          queued.push({
            event: {
              ...base,
              type: inRange ? "range-enter" : "range-exit",
              level: inRange ? "info" : "warning",
              // The paused dual's words stay out of the digest of exits.
              ...(dualPaused && !inRange ? { noDigest: true as const } : {}),
              title: inRange
                ? "Posição voltou para a faixa"
                : dualPaused
                  ? DUAL_PAUSED_OUT_TITLE
                  : "Posição saiu da faixa",
            },
            range: { position, side },
          });
        const percent =
          threshold !== undefined &&
          position.pnl &&
          position.pnl.status !== "unavailable"
            ? displayedPnlPercent(position, "sol")?.percent
            : undefined;
        if (
          threshold !== undefined &&
          percent !== undefined &&
          Number.isFinite(percent)
        ) {
          // Alert once per crossing; re-armed back inside half the threshold.
          const zone =
            percent >= threshold
              ? "up"
              : percent <= -threshold
                ? "down"
                : Math.abs(percent) < threshold / 2
                  ? undefined
                  : entry.pnl;
          if (zone && zone !== before?.pnl)
            queued.push({
              event: {
                ...base,
                type: "pnl-alert",
                level: zone === "up" ? "info" : "warning",
                subject: `${position.address}:${zone}`,
                title: `PnL ${zone === "up" ? "acima de +" : "abaixo de −"}${threshold}%`,
                details: [
                  `Agora ${formatSignedPercent(percent)} · ${positionValueText(position)}`,
                ],
              },
            });
          if (zone) entry.pnl = zone;
          else delete entry.pnl;
        }
        next[position.address] = entry;
      }
      // A position missing from this snapshot (a read that came back short)
      // keeps its out-of-range clock for a while, so it comes back with the
      // run it had instead of a new one told at once.
      const present = new Set(snapshot.positions.map((p) => p.address));
      for (const [address, before] of Object.entries(state))
        if (
          !present.has(address) &&
          before.belowSince !== undefined &&
          now - (before.belowAlertedAt ?? before.belowSince) <
            ACCUMULATE_BELOW_KEEP_MS
        )
          next[address] = before;
      const mints = [
        ...new Set(
          queued.flatMap((n) =>
            n.range && !pricedInDollars(n.range.position.pool)
              ? [n.range.position.pool.x.mint]
              : [],
          ),
        ),
      ];
      const caps =
        mints.length && d.marketCaps
          ? await d
              .marketCaps(mints)
              .catch(
                (error) => (
                  logSwallowed("range-alerts:tick#4", error),
                  new Map<string, number>()
                ),
              )
          : new Map<string, number>();
      const ready = queued.map(({ event, range }) =>
        range
          ? {
              ...event,
              details: [
                rangeNoticeDetails(
                  range.position,
                  range.side,
                  caps.get(range.position.pool.x.mint),
                ),
                ...(range.after ?? []),
              ],
            }
          : event,
      );
      for (const event of ready)
        if (!(event.type === "accumulate-below" && d.notifyDelivered))
          d.notify(event);
      // The repeating "below the range" notice, after the others (it may wait for
      // its delivery): one that was dropped or failed for good does not
      // start the 6 h wait, the next tick tries again.
      for (const event of ready) {
        if (event.type !== "accumulate-below" || !d.notifyDelivered) continue;
        const lost = await deliveredWithin(
          d.notifyDelivered(event),
          d.deliveryWaitMs ?? DELIVERY_WAIT_MS,
        );
        const entry = next[event.position!];
        if (lost === false && entry) {
          const told = state[event.position!]?.belowAlertedAt;
          if (told === undefined) delete entry.belowAlertedAt;
          else entry.belowAlertedAt = told;
        }
      }
      // Volume alert, after the range notices (never delays them): one
      // read per pool, only while the wallet has it on. One notice per
      // position, with its buttons, cooldown and "🔕 1h".
      if (volumeAlert?.enabled && d.poolVolumes && snapshot.positions.length) {
        const samples = await d
          .poolVolumes([
            ...new Set(snapshot.positions.map((p) => p.pool.address)),
          ])
          .catch(
            (error) => (
              logSwallowed("range-alerts:tick#5", error),
              new Map<string, PoolVolumeSample>()
            ),
          );
        for (const position of snapshot.positions) {
          const sample = samples.get(position.pool.address);
          const seen = observeVolume(
            state[position.address]?.volume,
            sample?.volume24h,
            volumeAlert,
            now,
          );
          const entry = next[position.address];
          if (seen.state) entry.volume = seen.state;
          else delete entry.volume;
          if (seen.alert && sample && seen.state)
            d.notify({
              type: "volume-drop",
              level: "warning",
              // The notice of an Auto Grid carries no Zap Out or
              // Reshape.
              ...marked.get(position.address),
              wallet,
              pool: position.pool.address,
              pair: position.pool.name,
              position: position.address,
              title: VOLUME_DROP_TITLE,
              details: [volumeDropDetails(sample, seen.state, now)],
            });
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(state))
        await d.put(RANGE_ALERT_KIND, wallet, wallet, next);
    },
  };
}

/** The outcome of a delivery, or undefined when it is still going on after
 * `ms` (the notifier keeps retrying: counted as sent). */
async function deliveredWithin(
  delivery: Promise<boolean>,
  ms: number,
): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      delivery.catch(
        (error) => (
          logSwallowed("range-alerts:deliveredWithin", error),
          undefined
        ),
      ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
