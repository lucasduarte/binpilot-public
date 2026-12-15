import type { Connection, PublicKey } from "@solana/web3.js";
import type BN from "bn.js";
import { POOL_PRICE_REFERENCE_MINTS } from "./pool-price";
import { withRpcBackgroundPriority } from "./rpc-scheduler";
import { positionLbPairFilter, positionV2Filter, wrapPosition } from "./sdk";
import type { Operation } from "./types";

/** Who holds the depth a sale of the token would meet: the reference asset
 * (SOL, USDC, USDT) other LPs keep in the bins from the active one down to
 * a fall of DEPTH_WINDOW_PERCENT. When one or three wallets hold most of it
 * and pull out, the sale of the token left in a position costs far more
 * than its quote said. A note on the opening's review (its line:
 * depthConcentrationLine, opening-checks.ts), never a refusal; the owner's own positions leave on the exit anyway, so
 * they count neither as depth nor as holders. Limit orders resting there
 * count as depth (their makers are not told apart). */

export const DEPTH_WINDOW_PERCENT = 30;
/** Bins read at most (two bin arrays): a pool with a small bin step would
 * otherwise read thousands of bins for the same 30%. */
export const DEPTH_MAX_BINS = 140;
/** One wallet with at least this share of the depth is said. */
export const DEPTH_TOP1_NOTICE_PERCENT = 50;
/** Three wallets with at least this share, when one alone is below its
 * mark, are said. */
export const DEPTH_TOP3_NOTICE_PERCENT = 80;
export const DEPTH_MAX_POSITIONS = 1000;
/** A result is reused this long for the same pool: positions change slowly
 * and a review re-planned in a minute does not read them again. */
export const DEPTH_CACHE_MS = 5 * 60_000;

export type DepthBin = {
  binId: number;
  /** LP liquidity of the reference side, atomic units. */
  lp: bigint;
  /** Limit orders of the reference side resting in the bin. */
  orders: bigint;
  /** The bin's total LP shares. */
  supply: bigint;
};
export type DepthPosition = {
  owner: string;
  lowerBinId: number;
  /** LP shares from `lowerBinId` up, one per bin. */
  shares: bigint[];
};

/** Bins the sale walks through: from the active one, down for a token X
 * sold for a reference Y, up for a token Y sold for a reference X. */
export function depthWindow(
  activeId: number,
  binStep: number,
  referenceIsY: boolean,
) {
  const fall = 1 - DEPTH_WINDOW_PERCENT / 100;
  const count = Math.min(
    DEPTH_MAX_BINS,
    Math.ceil(Math.log(1 / fall) / Math.log(1 + binStep / 10_000)),
  );
  return referenceIsY
    ? { lower: activeId - count, upper: activeId }
    : { lower: activeId, upper: activeId + count };
}

/** Share of the depth each of the biggest holders has, biggest first. */
export function depthHolders(
  bins: readonly DepthBin[],
  positions: readonly DepthPosition[],
  ownWallet: string,
) {
  const held = new Map<string, bigint>();
  let total = 0n;
  for (const bin of bins) {
    total += bin.lp + bin.orders;
    if (bin.supply <= 0n || bin.lp <= 0n) continue;
    for (const position of positions) {
      const share = position.shares[bin.binId - position.lowerBinId];
      if (!share || share <= 0n) continue;
      const amount = (bin.lp * share) / bin.supply;
      if (position.owner === ownWallet) {
        total -= amount;
        continue;
      }
      held.set(position.owner, (held.get(position.owner) ?? 0n) + amount);
    }
  }
  if (total <= 0n) return { total: 0n, top: [] as number[] };
  const top = [...held.values()]
    .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    .slice(0, 3)
    // Basis points, then percent: exact enough and never above 100.
    .map((amount) => Number((amount * 10_000n) / total) / 100);
  return { total, top };
}

type Details = Operation["details"];
/** What the review keeps of the reading (hashed with it): one or three
 * wallets and their share, only past a mark; nothing otherwise. */
export function depthDetails(
  top: readonly number[],
  reference: string,
): Details {
  const one = top[0] ?? 0;
  const three = top.slice(0, 3).reduce((sum, share) => sum + share, 0);
  const noted =
    one >= DEPTH_TOP1_NOTICE_PERCENT
      ? { wallets: 1, percent: one }
      : top.length >= 3 && three >= DEPTH_TOP3_NOTICE_PERCENT
        ? { wallets: 3, percent: three }
        : undefined;
  return noted
    ? {
        depthTopWallets: noted.wallets,
        depthTopPercent: Math.min(100, Math.round(noted.percent)),
        depthWindowPercent: DEPTH_WINDOW_PERCENT,
        depthReference: reference,
      }
    : {};
}

/** The pool client's parts the reading uses (a DLMM instance). */
export type DepthPool = {
  pubkey: PublicKey;
  program: Parameters<typeof wrapPosition>[0];
  getBinsBetweenLowerAndUpperBound(
    lower: number,
    upper: number,
  ): Promise<{
    bins: {
      binId: number;
      xAmount: BN;
      yAmount: BN;
      supply: BN;
      openOrderAmount?: BN;
      processedOrderRemainingAmount?: BN;
      limitOrderAskSide?: boolean;
    }[];
  }>;
};

const big = (value: BN | undefined) => (value ? BigInt(value.toString()) : 0n);
/** Reference-side limit orders resting in a bin: bids hold Y, asks hold X
 * (the SDK's getLimitOrderLiquidity, on its BinLiquidity). */
function restingOrders(
  bin: Awaited<
    ReturnType<DepthPool["getBinsBetweenLowerAndUpperBound"]>
  >["bins"][number],
  referenceIsY: boolean,
) {
  const amount =
    big(bin.openOrderAmount) + big(bin.processedOrderRemainingAmount);
  const ask = !!bin.limitOrderAskSide;
  return referenceIsY === !ask ? amount : 0n;
}

const cache = new Map<string, { at: number; details: Details }>();
export function resetDepthCache() {
  cache.clear();
}
/** The reading of a pool made in the last DEPTH_CACHE_MS, if any. */
export function cachedDepth(address: string, now = Date.now()) {
  const saved = cache.get(address);
  return saved && now - saved.at < DEPTH_CACHE_MS ? saved.details : undefined;
}

function keep(address: string, details: Details, now: number) {
  cache.set(address, { at: now, details });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return details;
}
/** Reads the pool's positions (their count first, without data, then one
 * getProgramAccounts of at most DEPTH_MAX_POSITIONS) and the window's bins,
 * and keeps the result for DEPTH_CACHE_MS. Throws on a failed read: the
 * caller leaves the note out. */
export async function readDepthConcentration(args: {
  connection: Pick<Connection, "getProgramAccounts">;
  pool: DepthPool;
  activeId: number;
  binStep: number;
  referenceIsY: boolean;
  reference: string;
  wallet: string;
  now?: number;
}): Promise<Details> {
  const address = args.pool.pubkey.toBase58();
  const window = depthWindow(args.activeId, args.binStep, args.referenceIsY);
  const filters = [positionV2Filter(), positionLbPairFilter(args.pool.pubkey)];
  const counted = await args.connection.getProgramAccounts(
    args.pool.program.programId,
    { filters, dataSlice: { offset: 0, length: 0 } },
  );
  if (counted.length > DEPTH_MAX_POSITIONS)
    return keep(address, {}, args.now ?? Date.now());
  const [accounts, { bins }] = await Promise.all([
    args.connection.getProgramAccounts(args.pool.program.programId, {
      filters,
    }),
    args.pool.getBinsBetweenLowerAndUpperBound(window.lower, window.upper),
  ]);
  const positions: DepthPosition[] = [];
  for (const { pubkey, account } of accounts) {
    const wrapped = wrapPosition(args.pool.program, pubkey, account);
    const lower = wrapped.lowerBinId().toNumber();
    const upper = wrapped.upperBinId().toNumber();
    if (upper < window.lower || lower > window.upper) continue;
    positions.push({
      owner: wrapped.owner().toBase58(),
      lowerBinId: lower,
      shares: wrapped.liquidityShares().map((share) => big(share)),
    });
  }
  const depth: DepthBin[] = bins
    .filter((bin) => bin.binId >= window.lower && bin.binId <= window.upper)
    .map((bin) => ({
      binId: bin.binId,
      lp: big(args.referenceIsY ? bin.yAmount : bin.xAmount),
      orders: restingOrders(bin, args.referenceIsY),
      supply: big(bin.supply),
    }));
  const { top } = depthHolders(depth, positions, args.wallet);
  return keep(
    address,
    depthDetails(top, args.reference),
    args.now ?? Date.now(),
  );
}

/** The opening review's reader for a pool (opening-checks-io.ts), or
 * undefined for a pair without exactly one reference asset (SOL, USDC,
 * USDT). A reading of the last DEPTH_CACHE_MS is reused; a new one runs in
 * the background lane, behind the plan's own reads. */
export function openingDepthReader(args: {
  connection: Pick<Connection, "getProgramAccounts">;
  pool: DepthPool;
  activeId: number;
  binStep: number;
  x: { mint: string; symbol: string };
  y: { mint: string; symbol: string };
  wallet: string;
}): (() => Promise<Details>) | undefined {
  const xReference = POOL_PRICE_REFERENCE_MINTS.includes(args.x.mint);
  const yReference = POOL_PRICE_REFERENCE_MINTS.includes(args.y.mint);
  if (xReference === yReference) return undefined;
  const address = args.pool.pubkey.toBase58();
  return async () =>
    cachedDepth(address) ??
    withRpcBackgroundPriority(() =>
      readDepthConcentration({
        connection: args.connection,
        pool: args.pool,
        activeId: args.activeId,
        binStep: args.binStep,
        referenceIsY: yReference,
        reference: yReference ? args.y.symbol : args.x.symbol,
        wallet: args.wallet,
      }),
    );
}
