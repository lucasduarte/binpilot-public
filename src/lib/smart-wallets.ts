import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { serverEnv } from "./runtime-config";
import { get, list, put, remove } from "./store";
import { network, readKnownPositions } from "./meteora";
import { readJson } from "./read-json";
import { binPrice } from "./math";
import { SOL } from "./tokens";
import { marketCapToken } from "./market-cap-scale";
import { quickMarketCaps } from "./market-cap-lookup";
import { watchedWallets, watchlistOwner } from "./watched-wallets";
import {
  diffSmartWallet,
  estimateStrategy,
  groupSmartPools,
  keptPools,
  withSmartRangeMarketCaps,
  SMART_EVENT_KIND,
  SMART_POSITION_KIND,
  SMART_STATE_KIND,
  type SmartPool,
  type SmartPositionDetail,
  type SmartWalletEvent,
  type SmartWalletPool,
  type SmartWalletState,
  type SmartWalletsView,
} from "./smart-wallet-view";
import type { Position, WatchedWallet } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** Smart wallets: the engine reads each one's open positions from Meteora's
 * indexed API (one HTTP read, no RPC) and keeps what opened and closed since
 * the last read. Only a newly seen position is read on chain, once, for its
 * range and distribution. The panel reads the result from the store. */

/** Each wallet at most this often; more wallets spread to one read/s. */
export const SMART_READ_INTERVAL_MS = 30_000;
export const SMART_TICK_MS = 10_000;
/** Reads per tick: with the tick above, at most one per second. */
const READS_PER_TICK = 10;
/** Chain reads of positions without details, per tick, over all wallets. */
const DETAILS_PER_TICK = 10;
/** Market caps of the openings of one tick, over all wallets: one lookup
 * (one Jupiter token request, the most mints `tokenMarketCaps` takes in
 * one). Read one per wallet, ten wallets that saw an opening in the same
 * tick sent ten requests: the whole 10-per-10 s bucket of the owner's key.
 * Openings past these mints keep their market cap unknown. */
export const SMART_CAP_MINTS_PER_TICK = 30;
const EVENTS_KEPT = 500;

/** Mints already reported as invalid, so each is logged once per process. */
const invalidCapMintsLogged = new Set<string>();
function validCapMint(mint: string) {
  try {
    new PublicKey(mint);
    return true;
  } catch {
    if (!invalidCapMintsLogged.has(mint)) {
      invalidCapMintsLogged.add(mint);
      console.warn(
        `[smart-wallets] mint inválido ignorado no market cap: ${mint.slice(0, 64)}`,
      );
    }
    return false;
  }
}
const EVENTS_SHOWN = 100;

const num = z.coerce.number().refine(Number.isFinite);
const openPoolSchema = z.object({
  poolAddress: z.string().min(32).max(44),
  binStep: num,
  tokenXMint: z.string().min(32).max(44),
  tokenYMint: z.string().min(32).max(44),
  tokenX: z.string().max(40).catch(""),
  tokenY: z.string().max(40).catch(""),
  balances: num.catch(0),
  balancesSol: num.catch(0),
  pnlSol: num.optional().catch(undefined),
  pnlSolPctChange: num.optional().catch(undefined),
  listPositions: z.array(z.string().min(32).max(44)),
  outOfRange: z.boolean().catch(false),
  poolPrice: num,
});
const openPageSchema = z.object({
  hasNext: z.boolean().catch(false),
  pools: z.array(z.unknown()),
});

/** One page of Meteora's open positions of a wallet. Pools that fail the
 * schema are dropped one by one; a page that is not the expected shape
 * throws (the wallet keeps its last read). */
export function parseOpenPositions(raw: unknown) {
  const page = openPageSchema.parse(raw);
  const pools: SmartWalletPool[] = [];
  for (const item of page.pools) {
    const parsed = openPoolSchema.safeParse(item);
    if (!parsed.success) continue;
    const p = parsed.data;
    const x = p.tokenX || p.tokenXMint.slice(0, 4);
    const y = p.tokenY || p.tokenYMint.slice(0, 4);
    pools.push({
      pool: {
        address: p.poolAddress,
        name: `${x}-${y}`,
        x: { mint: p.tokenXMint, symbol: x },
        y: { mint: p.tokenYMint, symbol: y },
        binStep: p.binStep,
      },
      price: p.poolPrice,
      positions: p.listPositions,
      valueSol: p.balancesSol,
      valueUsd: p.balances,
      pnlSol: p.pnlSol,
      pnlSolPercent: p.pnlSolPctChange,
      outOfRange: p.outOfRange,
    });
  }
  return { pools, hasNext: page.hasNext };
}

/** Every open position of a wallet (up to 5 pages of 100 pools). */
export async function readOpenPositions(wallet: string) {
  const pools: SmartWalletPool[] = [];
  for (let page = 1; page <= 5; page++) {
    const query = new URLSearchParams({
      user: wallet,
      page: String(page),
      page_size: "100",
    });
    const read = parseOpenPositions(
      await readJson(
        `${serverEnv().METEORA_DATA_URL}/portfolio/open?${query}`,
        {
          timeoutMs: 10000,
        },
      ),
    );
    pools.push(...read.pools);
    if (!read.hasNext) break;
  }
  return pools;
}

const id = (key: string) => `${network}:${key}`;

/** The pool as the panel needs it: the names Meteora gave (the chain read
 * has no token metadata) and the decimals the chain read gave. */
function poolOf(position: Position, known?: SmartPool): SmartPool {
  const { pool } = position;
  return {
    address: pool.address,
    name: known?.name ?? pool.name,
    x: {
      mint: pool.x.mint,
      symbol: known?.x.symbol ?? pool.x.symbol,
      decimals: pool.x.decimals,
    },
    y: {
      mint: pool.y.mint,
      symbol: known?.y.symbol ?? pool.y.symbol,
      decimals: pool.y.decimals,
    },
    binStep: pool.binStep,
  };
}
/** Value in SOL from the token amounts (SOL pairs only). */
function valueSol(position: Position) {
  const x = Number(position.amountX);
  const y = Number(position.amountY);
  const price = position.pool.price;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(price > 0))
    return undefined;
  if (position.pool.y.mint === SOL) return x * price + y;
  if (position.pool.x.mint === SOL) return x + y / price;
  return undefined;
}
export function positionDetail(
  wallet: string,
  position: Position,
  now: number,
  known?: SmartPool,
): SmartPositionDetail {
  const { pool } = position;
  const bins = (position.bins ?? []).map((bin) => ({
    id: bin.id,
    value:
      Number(bin.amountX ?? 0) *
        binPrice(bin.id, pool.binStep, pool.x.decimals, pool.y.decimals) +
      Number(bin.amountY ?? 0),
  }));
  return {
    position: position.address,
    wallet,
    pool: poolOf(position, known),
    minBin: position.minBin,
    maxBin: position.maxBin,
    strategy: estimateStrategy(bins, position.activeId),
    valueSol: valueSol(position),
    readAt: new Date(now).toISOString(),
  };
}

export interface SmartWalletMonitorDependencies {
  wallets: () => Promise<WatchedWallet[]>;
  readOpen: (wallet: string) => Promise<SmartWalletPool[]>;
  readPositions: (wallet: string, addresses: string[]) => Promise<Position[]>;
  /** One call per tick at most, with at most SMART_CAP_MINTS_PER_TICK
   * mints. The engine's goes through Jupiter's optional "scanner" class
   * (jupiter-budget.ts): deferred while a protective exit sells, and never
   * from the share of the bucket kept for one. */
  marketCaps: (mints: string[]) => Promise<Map<string, number>>;
  getState: (wallet: string) => Promise<SmartWalletState | null>;
  saveState: (state: SmartWalletState) => Promise<void>;
  getDetail: (position: string) => Promise<SmartPositionDetail | null>;
  saveDetail: (detail: SmartPositionDetail) => Promise<void>;
  removeDetail: (position: string) => Promise<void>;
  saveEvents: (events: SmartWalletEvent[]) => Promise<void>;
  now?: () => number;
}

export function createSmartWalletMonitor(d: SmartWalletMonitorDependencies) {
  const now = d.now ?? Date.now;
  /** Reads the details of positions not read yet; returns those it got. */
  async function readDetails(
    wallet: string,
    addresses: string[],
    pools: SmartWalletPool[],
  ) {
    const details = new Map<string, SmartPositionDetail>();
    if (!addresses.length) return details;
    const poolOfPosition = (address: string) =>
      pools.find((entry) => entry.positions.includes(address))?.pool;
    try {
      for (const position of await d.readPositions(wallet, addresses)) {
        const detail = positionDetail(
          wallet,
          position,
          now(),
          poolOfPosition(position.address),
        );
        details.set(position.address, detail);
        await d.saveDetail(detail);
      }
    } catch (error) {
      logSwallowed("smart-wallets:readDetails", error);
      /* the range is read again on a later tick */
    }
    return details;
  }
  async function readWallet(
    wallet: WatchedWallet,
    budget: { left: number },
    capMints: Map<SmartWalletEvent, string>,
  ) {
    const previous = (await d.getState(wallet.address)) ?? undefined;
    const at = now();
    let pools: SmartWalletPool[];
    try {
      pools = await d.readOpen(wallet.address);
    } catch (error) {
      logSwallowed("smart-wallets:readWallet", error);
      // Without a baseline yet, the next successful read is the baseline.
      await d.saveState({
        ...(previous ?? {
          wallet: wallet.address,
          pools: [],
          missing: {},
        }),
        checkedAt: new Date(at).toISOString(),
        error:
          error instanceof Error
            ? error.message.slice(0, 200)
            : "Falha na leitura.",
      });
      return [];
    }
    const diff = diffSmartWallet(previous, pools);
    const stamp = new Date(at).toISOString();
    const events: SmartWalletEvent[] = [];
    if (diff.opened.length) {
      const details = await readDetails(
        wallet.address,
        diff.opened.map((o) => o.position),
        pools,
      );
      budget.left -= diff.opened.length;
      for (const { position, entry } of diff.opened) {
        const detail = details.get(position);
        const capMint = marketCapToken(entry.pool)?.mint;
        const event: SmartWalletEvent = {
          id: `${wallet.address}:${position}:opened`,
          kind: "opened",
          wallet: wallet.address,
          label: wallet.label,
          at: stamp,
          position,
          pool: detail?.pool ?? entry.pool,
          price: entry.price,
          valueSol:
            detail?.valueSol ??
            (entry.positions.length === 1 ? entry.valueSol : undefined),
          minBin: detail?.minBin,
          maxBin: detail?.maxBin,
          strategy: detail?.strategy,
          marketCapUsd: undefined,
        };
        if (capMint) capMints.set(event, capMint);
        events.push(event);
      }
    }
    for (const { position, entry } of diff.closed) {
      const detail = await d.getDetail(position);
      const alone = entry.positions.length === 1;
      events.push({
        id: `${wallet.address}:${position}:closed`,
        kind: "closed",
        wallet: wallet.address,
        label: wallet.label,
        at: stamp,
        position,
        pool: detail?.pool ?? entry.pool,
        price: entry.price,
        valueSol: alone ? entry.valueSol : detail?.valueSol,
        minBin: detail?.minBin,
        maxBin: detail?.maxBin,
        strategy: detail?.strategy,
        pnlSol: alone ? entry.pnlSol : undefined,
        pnlSolPercent: alone ? entry.pnlSolPercent : undefined,
        rangeMarketCap: detail?.rangeMarketCap,
      });
      await d.removeDetail(position);
    }
    await d.saveState({
      wallet: wallet.address,
      baselineAt: previous?.baselineAt ?? stamp,
      checkedAt: stamp,
      pools: keptPools(previous, pools, diff.missing),
      missing: diff.missing,
    });
    // Positions open before the first read (or whose read failed) get
    // their range later, a few per tick.
    if (budget.left > 0) {
      const unread: string[] = [];
      for (const entry of pools)
        for (const position of entry.positions)
          if (
            unread.length < budget.left &&
            !diff.opened.some((o) => o.position === position) &&
            !(await d.getDetail(position))
          )
            unread.push(position);
      budget.left -= unread.length;
      await readDetails(wallet.address, unread, pools);
    }
    return events;
  }
  return {
    async tick() {
      const wallets = (await d.wallets()).filter((w) => w.smart);
      if (!wallets.length) return [];
      const interval = Math.max(SMART_READ_INTERVAL_MS, wallets.length * 1000);
      const states = new Map<string, SmartWalletState | null>();
      for (const wallet of wallets)
        states.set(wallet.address, await d.getState(wallet.address));
      const checked = (w: WatchedWallet) => {
        const at = states.get(w.address)?.checkedAt;
        return at ? Date.parse(at) : 0;
      };
      const due = wallets
        .filter((w) => now() - checked(w) >= interval)
        .sort((a, b) => checked(a) - checked(b))
        .slice(0, READS_PER_TICK);
      const budget = { left: DETAILS_PER_TICK };
      const events: SmartWalletEvent[] = [];
      const capMints = new Map<SmartWalletEvent, string>();
      for (const wallet of due)
        events.push(...(await readWallet(wallet, budget, capMints)));
      // One market cap lookup for the openings of every wallet read now. An
      // invalid mint is dropped before it: the lookup validates every mint
      // and throws on one, which would leave every wallet's cap unknown.
      const mints = [...new Set(capMints.values())]
        .filter(validCapMint)
        .slice(0, SMART_CAP_MINTS_PER_TICK);
      if (mints.length) {
        const caps = await d
          .marketCaps(mints)
          .catch(
            (error) => (
              logSwallowed("smart-wallets:tick", error),
              new Map<string, number>()
            ),
          );
        for (const [event, mint] of capMints) {
          event.marketCapUsd = caps.get(mint);
          // Save the matching quote/price with the position so its eventual
          // closing keeps an MC range even after the opening leaves the feed.
          if (
            Number.isFinite(event.marketCapUsd) &&
            event.marketCapUsd! > 0 &&
            Number.isFinite(event.price) &&
            event.price! > 0
          ) {
            const detail = await d.getDetail(event.position);
            if (
              detail &&
              detail.wallet === event.wallet &&
              detail.pool.address === event.pool.address
            )
              await d.saveDetail({
                ...detail,
                rangeMarketCap: {
                  usd: event.marketCapUsd!,
                  price: event.price!,
                  at: event.at,
                },
              });
          }
        }
      }
      if (events.length) await d.saveEvents(events);
      return events;
    },
  };
}

/** The engine's monitor over the store, Meteora and the chain. */
export function engineSmartWalletMonitor() {
  const owner = watchlistOwner();
  return createSmartWalletMonitor({
    wallets: watchedWallets,
    readOpen: readOpenPositions,
    readPositions: async (wallet, addresses) =>
      (await readKnownPositions(wallet, addresses, { pnl: false })).positions,
    marketCaps: (mints) => quickMarketCaps(mints),
    getState: (wallet) =>
      get<SmartWalletState>(SMART_STATE_KIND, id(wallet), owner),
    saveState: (state) => put(SMART_STATE_KIND, id(state.wallet), owner, state),
    getDetail: (position) =>
      get<SmartPositionDetail>(SMART_POSITION_KIND, id(position), owner),
    saveDetail: (detail) =>
      put(SMART_POSITION_KIND, id(detail.position), owner, detail),
    removeDetail: (position) => remove(SMART_POSITION_KIND, id(position)),
    saveEvents: async (events) => {
      for (const event of events)
        await put(SMART_EVENT_KIND, id(event.id), owner, event);
      const all = await list<SmartWalletEvent>(SMART_EVENT_KIND, owner);
      if (all.length <= EVENTS_KEPT) return;
      const old = all
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(EVENTS_KEPT);
      for (const event of old) await remove(SMART_EVENT_KIND, id(event.id));
    },
  });
}

/** The "Smart" tab: smart wallets, the latest events and the open positions
 * by pool, all from the store (no network read). */
export async function smartWalletsView(): Promise<SmartWalletsView> {
  const owner = watchlistOwner();
  const wallets = (await watchedWallets()).filter((w) => w.smart);
  const labels = new Map(wallets.map((w) => [w.address, w.label]));
  const states = (await list<SmartWalletState>(SMART_STATE_KIND, owner)).filter(
    (s) => labels.has(s.wallet),
  );
  const details = await list<SmartPositionDetail>(SMART_POSITION_KIND, owner);
  // Each event under the wallet's current name (it may have been renamed).
  const events = withSmartRangeMarketCaps(
    await list<SmartWalletEvent>(SMART_EVENT_KIND, owner),
  )
    .filter((e) => labels.has(e.wallet))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, EVENTS_SHOWN)
    .map((e) => ({ ...e, label: labels.get(e.wallet)! }));
  const byWallet = new Map(states.map((s) => [s.wallet, s]));
  return {
    wallets: wallets.map((w) => {
      const state = byWallet.get(w.address);
      return {
        ...w,
        openPositions:
          state?.pools.reduce((sum, p) => sum + p.positions.length, 0) ?? 0,
        checkedAt: state?.checkedAt,
        error: state?.error,
      };
    }),
    events,
    pools: groupSmartPools(wallets, states, details),
  };
}
