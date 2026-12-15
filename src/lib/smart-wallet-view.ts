import { binPrice } from "./math";
import type { Strategy, WatchedWallet } from "./types";

/** Smart wallets: watched wallets whose openings and closings the engine
 * follows (smart-wallets.ts). Types and pure rules shared by the engine's
 * monitor and the panel's "Smart" tab. */

export const SMART_STATE_KIND = "smart-wallet-state";
export const SMART_EVENT_KIND = "smart-wallet-event";
export const SMART_POSITION_KIND = "smart-position";
/** At most this many smart wallets: each one is one Meteora read per cycle. */
export const SMART_WALLET_LIMIT = 30;
/** A position missing from this many reads in a row counts as closed: one
 * read without it may be the indexer catching up. */
export const SMART_CLOSE_CONFIRMATIONS = 2;

export interface SmartToken {
  mint: string;
  symbol: string;
  /** Known once a position of the pool was read on chain. */
  decimals?: number;
}
export interface SmartPool {
  address: string;
  name: string;
  x: SmartToken;
  y: SmartToken;
  binStep: number;
}
/** One pool of a wallet in Meteora's open-positions read: the values are the
 * pool's total for that wallet (all its positions there). */
export interface SmartWalletPool {
  pool: SmartPool;
  /** Pool price (Y per X) at the read. */
  price: number;
  positions: string[];
  valueSol: number;
  valueUsd: number;
  pnlSol?: number;
  pnlSolPercent?: number;
  outOfRange: boolean;
}
/** The chain read of one position, made once when it is first seen. */
export interface SmartPositionDetail {
  position: string;
  wallet: string;
  pool: SmartPool;
  minBin: number;
  maxBin: number;
  /** Estimated from the liquidity shape; undefined when unclear. */
  strategy?: Strategy;
  valueSol?: number;
  readAt: string;
  rangeMarketCap?: SmartWalletEvent["rangeMarketCap"];
}
export interface SmartWalletState {
  wallet: string;
  /** The first successful read: what was already open then raised no
   * event. Absent while every read so far failed. */
  baselineAt?: string;
  checkedAt: string;
  pools: SmartWalletPool[];
  /** Consecutive reads each known position was missing from. */
  missing: Record<string, number>;
  error?: string;
}
export interface SmartWalletEvent {
  id: string;
  kind: "opened" | "closed";
  wallet: string;
  label: string;
  at: string;
  position: string;
  pool: SmartPool;
  price?: number;
  valueSol?: number;
  minBin?: number;
  maxBin?: number;
  strategy?: Strategy;
  /** Token market cap (USD) when the event was seen. */
  marketCapUsd?: number;
  /** Historical opening quote used only to express the closed range in MC.
   * Keep its matching price: the closing price must not rescale this quote. */
  rangeMarketCap?: { usd: number; price: number; at: string };
  /** Closings: the last PnL read of the pool, when it held only this
   * position. */
  pnlSol?: number;
  pnlSolPercent?: number;
}

/** Recover closed-event ranges from saved openings, including older events
 * outside the visible feed. No current quote is presented as historical MC. */
export function withSmartRangeMarketCaps(events: SmartWalletEvent[]) {
  const key = (event: SmartWalletEvent) =>
    JSON.stringify([
      event.wallet,
      event.position,
      event.pool.address,
      event.pool.x.mint,
      event.pool.y.mint,
      event.pool.binStep,
    ]);
  const openings = new Map<string, SmartWalletEvent[]>();
  for (const event of events) {
    if (
      event.kind !== "opened" ||
      !Number.isFinite(event.marketCapUsd) ||
      !(event.marketCapUsd! > 0) ||
      !Number.isFinite(event.price) ||
      !(event.price! > 0)
    )
      continue;
    const id = key(event);
    openings.set(id, [...(openings.get(id) ?? []), event]);
  }
  return events.map((event) => {
    if (event.kind !== "closed" || event.rangeMarketCap) return event;
    const opening = openings
      .get(key(event))
      ?.filter((candidate) => Date.parse(candidate.at) <= Date.parse(event.at))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    return opening
      ? {
          ...event,
          rangeMarketCap: {
            usd: opening.marketCapUsd!,
            price: opening.price!,
            at: opening.at,
          },
        }
      : event;
  });
}
export interface SmartHolder {
  wallet: string;
  label: string;
  valueSol: number;
  pnlSol?: number;
  pnlSolPercent?: number;
  outOfRange: boolean;
  positions: string[];
  details: SmartPositionDetail[];
}
export interface SmartPoolGroup {
  pool: SmartPool;
  price: number;
  valueSol: number;
  holders: SmartHolder[];
}
export interface SmartWalletRow extends WatchedWallet {
  openPositions: number;
  checkedAt?: string;
  error?: string;
}
export interface SmartWalletsView {
  wallets: SmartWalletRow[];
  events: SmartWalletEvent[];
  pools: SmartPoolGroup[];
}

/** What changed between two reads of a wallet. Without a previous
 * successful read it is the baseline: nothing opened. A position counts as
 * closed only after `SMART_CLOSE_CONFIRMATIONS` reads in a row without it. */
export function diffSmartWallet(
  previous: SmartWalletState | undefined,
  pools: SmartWalletPool[],
) {
  const now = new Map<string, SmartWalletPool>();
  for (const entry of pools)
    for (const position of entry.positions) now.set(position, entry);
  const opened: { position: string; entry: SmartWalletPool }[] = [];
  const closed: { position: string; entry: SmartWalletPool }[] = [];
  const missing: Record<string, number> = {};
  if (!previous?.baselineAt) return { opened, closed, missing };
  const before = new Map<string, SmartWalletPool>();
  for (const entry of previous.pools)
    for (const position of entry.positions) before.set(position, entry);
  for (const [position, entry] of now)
    if (!before.has(position) && !(position in previous.missing))
      opened.push({ position, entry });
  for (const [position, entry] of before) {
    if (now.has(position)) continue;
    const count = (previous.missing[position] ?? 0) + 1;
    if (count >= SMART_CLOSE_CONFIRMATIONS) closed.push({ position, entry });
    else missing[position] = count;
  }
  return { opened, closed, missing };
}

/** The pools still to show for a wallet: the latest read, plus the ones a
 * position waits for its closing confirmation in (still open for us). */
export function keptPools(
  previous: SmartWalletState | undefined,
  pools: SmartWalletPool[],
  missing: Record<string, number>,
) {
  const kept = pools.map((entry) => ({
    ...entry,
    positions: [...entry.positions],
  }));
  for (const entry of previous?.pools ?? []) {
    const waiting = entry.positions.filter((p) => p in missing);
    if (!waiting.length) continue;
    const same = kept.find((k) => k.pool.address === entry.pool.address);
    if (same)
      same.positions.push(
        ...waiting.filter((p) => !same.positions.includes(p)),
      );
    else kept.push({ ...entry, positions: waiting });
  }
  return kept;
}

/** The open positions of every smart wallet, by pool: pools held by more
 * smart wallets first, then by the SOL they hold there. */
export function groupSmartPools(
  wallets: WatchedWallet[],
  states: SmartWalletState[],
  details: SmartPositionDetail[],
): SmartPoolGroup[] {
  const labels = new Map(wallets.map((w) => [w.address, w.label]));
  const byPosition = new Map(details.map((d) => [d.position, d]));
  const groups = new Map<string, SmartPoolGroup>();
  for (const state of states) {
    const label = labels.get(state.wallet);
    if (label === undefined) continue;
    for (const entry of state.pools) {
      if (!entry.positions.length) continue;
      const group = groups.get(entry.pool.address) ?? {
        pool: entry.pool,
        price: entry.price,
        valueSol: 0,
        holders: [],
      };
      const decimals = entry.positions
        .map((p) => byPosition.get(p)?.pool)
        .find((pool) => pool?.x.decimals !== undefined);
      if (decimals && group.pool.x.decimals === undefined)
        group.pool = decimals;
      group.valueSol += entry.valueSol;
      group.holders.push({
        wallet: state.wallet,
        label,
        valueSol: entry.valueSol,
        pnlSol: entry.pnlSol,
        pnlSolPercent: entry.pnlSolPercent,
        outOfRange: entry.outOfRange,
        positions: entry.positions,
        details: entry.positions
          .map((p) => byPosition.get(p))
          .filter((d): d is SmartPositionDetail => !!d),
      });
      groups.set(entry.pool.address, group);
    }
  }
  const list = [...groups.values()];
  for (const group of list)
    group.holders.sort((a, b) => b.valueSol - a.valueSol);
  return list.sort(
    (a, b) => b.holders.length - a.holders.length || b.valueSol - a.valueSol,
  );
}

/** The distribution a position most likely used, from the value it holds
 * in each bin against the distance to the price: flat is Spot, heavier near
 * the price is Curve, heavier away from it is Bid-Ask. Undefined with too
 * few bins or a shape that fits none. */
export function estimateStrategy(
  bins: { id: number; value: number }[],
  activeId: number,
): Strategy | undefined {
  const funded = bins.filter((b) => Number.isFinite(b.value) && b.value > 0);
  if (funded.length < 5) return undefined;
  const values = funded.map((b) => b.value);
  const distances = funded.map((b) => Math.abs(b.id - activeId));
  const mean = (list: number[]) =>
    list.reduce((sum, v) => sum + v, 0) / list.length;
  const mv = mean(values);
  const md = mean(distances);
  let cov = 0;
  let vv = 0;
  let vd = 0;
  for (let i = 0; i < funded.length; i++) {
    cov += (values[i] - mv) * (distances[i] - md);
    vv += (values[i] - mv) ** 2;
    vd += (distances[i] - md) ** 2;
  }
  const spread = Math.sqrt(vv / funded.length) / mv;
  if (spread < 0.15) return "spot";
  if (!vv || !vd) return undefined;
  const r = cov / Math.sqrt(vv * vd);
  if (r <= -0.6) return "curve";
  if (r >= 0.6) return "bidask";
  return spread < 0.35 ? "spot" : undefined;
}

/** The shortest % (2 decimals, more for thin bins) inside [from, to), kept
 * off both ends so the wizard's rounding lands in the intended bin. */
function percentInside(from: number, to: number) {
  const margin = (to - from) / 100;
  const low = Math.max(from + margin, 0);
  const high = to - margin;
  for (const digits of [2, 3, 4, 6]) {
    const scale = 10 ** digits;
    const value = Math.ceil(low * scale) / scale;
    if (value <= high) return value;
  }
  return (low + high) / 2;
}

/** A position's range as the opening wizard asks for it, against the price
 * now: % below and above it, or one side only when the range lies all on
 * one side (the wizard then starts it next to the price). The % are chosen
 * so the wizard (rangeFromPercent) gives back the same bins. */
export function copyRange(
  range: { minBin: number; maxBin: number },
  pool: { binStep: number; xDecimals: number; yDecimals: number },
  price: number,
) {
  if (!(price > 0)) return undefined;
  const at = (bin: number) =>
    binPrice(bin, pool.binStep, pool.xDecimals, pool.yDecimals);
  const low = at(range.minBin);
  const high = at(range.maxBin + 1);
  const round = (value: number) => Math.round(value * 100) / 100;
  // The wizard's first bin is the first one priced at or above
  // price × (1 − lower%); its last bin the last one at or below
  // price × (1 + upper%).
  const lower = () =>
    percentInside(
      (1 - low / price) * 100,
      (1 - at(range.minBin - 1) / price) * 100,
    );
  const upper = () =>
    percentInside(
      (at(range.maxBin) / price - 1) * 100,
      (high / price - 1) * 100,
    );
  if (high <= price)
    return {
      mode: "bid" as const,
      lower: lower(),
      upper: 0,
      /** The original range ended below the price; the copy starts at it. */
      gap: round((1 - high / price) * 100),
    };
  if (low >= price)
    return {
      mode: "ask" as const,
      lower: 0,
      upper: upper(),
      gap: round((low / price - 1) * 100),
    };
  return { mode: "both" as const, lower: lower(), upper: upper(), gap: 0 };
}
