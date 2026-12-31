import { cachedTokenMetadata, tokenMetadata } from "./token-images";
import DLMM, {
  StrategyType,
  MAX_BINS_PER_POSITION,
  deriveLbPairWithPresetParamWithIndexKey,
  LBCLMM_PROGRAM_IDS,
  deriveTokenBadge,
  createProgram,
  wrapPosition,
  decodeAccount,
  ClockLayout,
} from "./sdk";
import type DlmmClient from "@meteora-ag/dlmm";
import type {
  BinArray,
  Clock,
  IPosition,
  LbPair,
  PositionData,
  PositionInfo,
} from "@meteora-ag/dlmm";
import {
  Connection,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  clusterApiUrl,
  type AccountInfo,
} from "@solana/web3.js";
import { createHash } from "node:crypto";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  NATIVE_MINT,
  unpackMint,
  getExtensionTypes,
  ExtensionType,
  getPausableConfig,
  getTransferHook,
  type Mint,
} from "@solana/spl-token";
import Decimal from "decimal.js";
import type { Pool, Position, Token, TokenExtensions, Strategy } from "./types";
import { list, operationVersions, operationsForPositions } from "./store";
import type { Operation } from "./types";
import { backupRpcUrls, runtimeSettings, serverEnv } from "./runtime-config";
import { currentRpcReadLane, scheduledRpcFetch } from "./rpc-scheduler";
import { clusterGenesis, readFailoverFetch } from "./rpc-read-failover";
import { BuildConnection } from "./build-account-reads";
import {
  CoalescedReader,
  FollowReadGroup,
  sharedAccountObserver,
} from "./range-follow-monitor";
import { enrichPositions } from "./position-pnl";
import { observeRangePresence } from "./range-presence";
import { observeFeeIncome } from "./fee-income-history";
import { observePositionSeries } from "./position-series";
import { observePoolTvl } from "./pool-quality";
import { clearTransactionObservers } from "./transaction-observer";
import { retireWebSocket, tendWebSocket } from "./rpc-websocket";
import { noteRpcStreamUse } from "./rpc-credits";
import { binPrice } from "./math";
import { JsonReadCache } from "./read-json";
import { normalizePoolVolumes } from "./pool-volume";
import { poolFromPositionSnapshot } from "./portfolio-snapshot";
import { knownPoolCreation, rememberPoolCreation } from "./pool-created-at";
import { historyFingerprint } from "./closed-history-cache";
import { tokenTransferTax, needsTransferTaxEpoch } from "./token-transfer-tax";
import { tokenExtensions } from "./token-extensions";
import { transferHookAllowed } from "./transfer-hook-allowance";
import { isTransferHookAllowedMint } from "./transfer-hook-allowlist";
import { isMintPrefixSymbol } from "./tokens";
import { logSwallowed } from "./diagnostic-log";
import { quoteOfPool } from "./quote";
import { feeModeOf } from "./pool-fee-mode";
import { observePoolBins } from "./pool-bin-motion";
import { rememberReshapeLayout } from "./reshape-prefetch";
export const network: "devnet" | "mainnet-beta" =
  serverEnv().SOLANA_NETWORK === "devnet" ? "devnet" : "mainnet-beta";
export const opt = { cluster: network };
let sharedConnection: Connection | undefined;
export const rpc = () => {
  const endpoint = runtimeSettings().rpcUrl || clusterApiUrl(network);
  if (sharedConnection?.rpcEndpoint === endpoint) return sharedConnection;
  clearTransactionObservers();
  const previous = sharedConnection;
  sharedConnection = new BuildConnection(endpoint, {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
    // State reads fall over to the saved backups while this endpoint keeps
    // failing (rpc-read-failover.ts); everything else is always its own.
    fetch: readFailoverFetch(endpoint, scheduledRpcFetch(endpoint), {
      backups: backupRpcUrls,
      fetchOf: scheduledRpcFetch,
      genesis: () => clusterGenesis(network),
      now: Date.now,
    }),
  });
  // Spaced reconnections, and what the socket costs in the credit estimate
  // (rpc-websocket.ts).
  tendWebSocket(sharedConnection, {
    connected: () => noteRpcStreamUse(endpoint, { connections: 1 }),
    streamed: (bytes) => noteRpcStreamUse(endpoint, { bytes }),
  });
  if (previous) {
    sharedAccountObserver().move(previous, sharedConnection);
    retireWebSocket(previous);
  }
  return sharedConnection;
};
export const strategyType = {
  spot: StrategyType.Spot,
  curve: StrategyType.Curve,
  bidask: StrategyType.BidAsk,
} satisfies Record<Exclude<Strategy, "bidask-spot">, unknown>;
export const maxInitialBins = MAX_BINS_PER_POSITION.toNumber();
export const programId = new PublicKey(LBCLMM_PROGRAM_IDS[network]);
const cache = new JsonReadCache();
const indexedUrl = (path: string) => `${serverEnv().METEORA_DATA_URL}${path}`;
/** A data API read, cached 20 s; `fresh` reads anew (JsonReadCache.fresh). */
export async function indexed<T>(
  path: string,
  options: { fresh?: boolean } = {},
): Promise<T> {
  return options.fresh
    ? cache.fresh<T>(indexedUrl(path))
    : cache.get<T>(indexedUrl(path));
}
interface IndexedToken {
  address: string;
  symbol: string;
  decimals: number;
  price?: number;
  is_verified?: boolean;
  holders?: number;
  freeze_authority_disabled?: boolean;
}
const optional = <T>(value: T | undefined, valid: (v: T) => boolean) =>
  value !== undefined && valid(value) ? value : undefined;
const indexedTokenInfo = (t: IndexedToken) => ({
  verified: optional(t.is_verified, (v) => typeof v === "boolean"),
  holders: optional(t.holders, (v) => Number.isFinite(v) && v >= 0),
  freezeAuthorityDisabled: optional(
    t.freeze_authority_disabled,
    (v) => typeof v === "boolean",
  ),
});
interface IndexedPool {
  address: string;
  name: string;
  token_x: IndexedToken;
  token_y: IndexedToken;
  pool_config: {
    bin_step: number;
    base_fee_pct: number;
    collect_fee_mode?: number;
  };
  dynamic_fee_pct?: number;
  created_at?: number;
  current_price: number;
  tvl: number;
  volume?: Record<string, number>;
  fees?: Record<string, number>;
  is_blacklisted?: boolean;
}
export function normalizePool(p: IndexedPool): Pool {
  return {
    address: p.address,
    name: p.name,
    x: {
      mint: p.token_x.address,
      symbol: p.token_x.symbol,
      decimals: p.token_x.decimals,
      usd: p.token_x.price,
      ...indexedTokenInfo(p.token_x),
    },
    y: {
      mint: p.token_y.address,
      symbol: p.token_y.symbol,
      decimals: p.token_y.decimals,
      usd: p.token_y.price,
      ...indexedTokenInfo(p.token_y),
    },
    binStep: p.pool_config.bin_step,
    fee: p.pool_config.base_fee_pct,
    dynamicFee: optional(
      p.dynamic_fee_pct,
      (v) => Number.isFinite(v) && v >= 0,
    ),
    ...feeModeOf(p.pool_config.collect_fee_mode),
    createdAt:
      Number.isFinite(p.created_at) && p.created_at! > 0
        ? new Date(p.created_at!).toISOString()
        : undefined,
    price: p.current_price,
    tvl: p.tvl,
    // Legacy fields (numbers): 0 when the window is missing. The windows
    // below say which are known; read them with poolVolume/poolFees.
    volume24h: p.volume?.["24h"] ?? 0,
    volume1h: p.volume?.["1h"] ?? 0,
    volumeByWindow: normalizePoolVolumes(p.volume),
    fees24h: p.fees?.["24h"] ?? 0,
    feesByWindow: normalizePoolVolumes(p.fees),
    blacklisted: p.is_blacklisted,
    updatedAt: new Date().toISOString(),
  };
}
export async function pools(
  query = "",
  sort = "volume_24h:desc",
  page = 1,
  options: { filterBy?: string; pageSize?: number } = {},
) {
  if (network !== "mainnet-beta")
    return { pools: [] as Pool[], total: 0, pages: 0 };
  const args = new URLSearchParams({
    page_size: String(options.pageSize || 40),
    ...(options.filterBy ? { filter_by: options.filterBy } : {}),
    page: String(page),
    sort_by: sort,
    ...(query ? { query } : {}),
  });
  const data = await indexed<{
    data: IndexedPool[];
    total: number;
    pages: number;
  }>(`/pools?${args}`);
  // A pool selected from the scanner already has display metadata. Share it
  // with preparation/portfolio reads instead of starting another HTTP request.
  for (const pool of data.data)
    cache.prime(
      indexedUrl(`/pools/${pool.address}`),
      pool,
      cache.remainingTtl(indexedUrl(`/pools?${args}`)),
    );
  return {
    // TVL drain is judged against earlier scanner reads (memory, no request).
    pools: observePoolTvl(
      data.data.map(normalizePool).filter((p) => !p.blacklisted),
    ),
    total: data.total,
    pages: data.pages,
  };
}
/** Indexed 24 h metrics of one pool (cached data API read), or undefined
 * off mainnet / when the index has no matching record. */
export async function indexedPoolMetrics(
  address: string,
  options: { fresh?: boolean } = {},
): Promise<Pool | undefined> {
  if (network !== "mainnet-beta") return undefined;
  const metadata = await indexed<IndexedPool>(`/pools/${address}`, options);
  return metadata?.address === address ? normalizePool(metadata) : undefined;
}
export async function poolClient(address: string) {
  return DLMM.create(rpc(), new PublicKey(address), opt);
}
/** Spread into a token: its extensions or, when the mint account read (it
 * has an owner) could not be decoded, a mark that they are unknown. */
const withExtensions = (
  extensions: Token["mintRisk"],
  owner: PublicKey | undefined,
) =>
  extensions
    ? { mintRisk: extensions }
    : owner
      ? { mintRiskUnknown: true as const }
      : {};
/** Spread into a token: the live mint and freeze authorities of the mint
 * account the pool client read, for the 🛡 authorities limit even without
 * a Jupiter audit. A default key was revoked (nobody signs for it); a field
 * that is neither null nor a key says nothing (unknown, never "revoked"). */
function withAuthorities(
  mint: Partial<Pick<Mint, "mintAuthority" | "freezeAuthority">>,
) {
  const live = (key: PublicKey | null | undefined) =>
    key === null
      ? false
      : typeof key?.toBase58 === "function"
        ? key.toBase58() !== PublicKey.default.toBase58()
        : undefined;
  const authority = live(mint.mintAuthority),
    freeze = live(mint.freezeAuthority);
  return authority === undefined || freeze === undefined
    ? {}
    : { authorities: { mint: authority, freeze } };
}
const isMintPrefix = (t: Token) =>
  t.mint !== NATIVE_MINT.toBase58() && isMintPrefixSymbol(t.mint, t.symbol);
/** Synchronous: only already-cached token metadata, never a network wait. */
function withCachedSymbol(t: Token): Token {
  if (!isMintPrefix(t)) return t;
  const symbol = cachedTokenMetadata(t.mint)?.symbol?.trim();
  return symbol ? { ...t, symbol } : t;
}
/** Resolves mint-prefix tickers (cold pool index) before an operation is
 * persisted. Bounded and best-effort: tickers are cosmetic. */
export async function withResolvedSymbols(info: Pool): Promise<Pool> {
  const unresolved = [info.x, info.y].filter(isMintPrefix);
  if (!unresolved.length || network !== "mainnet-beta") return info;
  try {
    const metadata = await Promise.race([
      tokenMetadata(unresolved.map((t) => t.mint)),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 1500),
      ),
    ]);
    const fix = (t: Token): Token => {
      const symbol = metadata.find((m) => m.mint === t.mint)?.symbol?.trim();
      return isMintPrefix(t) && symbol ? { ...t, symbol } : t;
    };
    const x = fix(info.x),
      y = fix(info.y);
    const prefixName = info.name === `${info.x.symbol}/${info.y.symbol}`;
    return {
      ...info,
      x,
      y,
      name: prefixName ? `${x.symbol}/${y.symbol}` : info.name,
    };
  } catch {
    return info;
  }
}
export async function poolInfo(
  address: string,
  existing?: DlmmClient,
  options: { metadata?: "cached" | "wait" } = {},
): Promise<Pool> {
  const client = existing || (await poolClient(address));
  let index: Pool | undefined;
  if (network === "mainnet-beta")
    try {
      const metadata =
        options.metadata === "wait"
          ? await indexed<IndexedPool>(`/pools/${address}`)
          : cache.getCached<IndexedPool>(indexedUrl(`/pools/${address}`));
      if (metadata) index = normalizePool(metadata);
    } catch (error) {
      logSwallowed("meteora:poolInfo", error);
      /* Indexed metrics are optional; chain data remains authoritative. */
    }
  // Use the same account snapshot as the SDK builds against. getActiveBin()
  // fetches a newer active ID without updating client.lbPair, mixing snapshots.
  const activeId = client.lbPair.activeId;
  if (
    index?.address !== address ||
    index.x.mint !== client.tokenX.publicKey.toBase58() ||
    index.y.mint !== client.tokenY.publicKey.toBase58()
  )
    index = undefined;
  const token = (t: typeof client.tokenX, indexed?: Token): Token => ({
    mint: t.publicKey.toBase58(),
    symbol: t.publicKey.equals(NATIVE_MINT)
      ? "SOL"
      : indexed?.symbol || t.publicKey.toBase58().slice(0, 5),
    decimals: t.mint.decimals,
    transferTax: tokenTransferTax(
      t.mint,
      client.clock?.epoch ? BigInt(client.clock.epoch.toString()) : undefined,
    ),
    ...(indexed?.usd !== undefined ? { usd: indexed.usd } : {}),
    ...withExtensions(tokenExtensions(t.mint, t.owner), t.owner),
    ...withAuthorities(t.mint),
  });
  const x = withCachedSymbol(token(client.tokenX, index?.x)),
    y = withCachedSymbol(token(client.tokenY, index?.y));
  return {
    ...(index || {
      address,
      name: `${token(client.tokenX).symbol}/${token(client.tokenY).symbol}`,
      x: token(client.tokenX),
      y: token(client.tokenY),
      // Placeholders: no index record, so these are unknown, not zero.
      tvl: 0,
      volume24h: 0,
      volume1h: 0,
      fees24h: 0,
      unindexed: true as const,
    }),
    address,
    name: index?.name ?? `${x.symbol}/${y.symbol}`,
    x,
    y,
    binStep: client.lbPair.binStep,
    fee: client.getFeeInfo().baseFeeRatePercentage.toNumber(),
    ...feeModeOf(client.lbPair.parameters?.collectFeeMode),
    price: binPrice(
      activeId,
      client.lbPair.binStep,
      client.tokenX.mint.decimals,
      client.tokenY.mint.decimals,
    ),
    activeId,
    updatedAt: new Date().toISOString(),
  };
}
type PortfolioSnapshot = {
  positions: Position[];
  sol: number;
  updatedAt: string;
};
type TimedPortfolio = { at: number; value: PortfolioSnapshot };
type MintEntry = { until: number; mint: Mint; program: PublicKey };
type PositionLayout = { lbPair: string; binArrays: string[] };
type CheckpointEntry = {
  dataHash: string;
  checkpoint: { signature: string; slot: number };
  /** Seen identically by two independent signature lookups. */
  confirmed: boolean;
};
const portfolioRuntime = globalThis as unknown as {
  binpilotPortfolioReads?: FollowReadGroup<TimedPortfolio>;
  binpilotPortfolioValues?: Map<string, TimedPortfolio & { version: string }>;
  binpilotMintAccounts?: Map<string, MintEntry>;
  binpilotPositionLayouts?: Map<string, PositionLayout>;
  binpilotHistoryCheckpoints?: Map<string, CheckpointEntry>;
  binpilotDlmmPrograms?: WeakMap<Connection, DlmmProgram>;
  binpilotPositionReads?: CoalescedReader<PositionAccounts>;
};
type DlmmProgram = ReturnType<typeof createProgram>;
/** Mint accounts (decimals, Token-2022 fee schedule) are effectively static;
 * a scheduled fee change only applies epochs later, so 10 minutes is safe. */
export const MINT_CACHE_TTL_MS = 10 * 60_000;
const mintAccounts = () =>
  (portfolioRuntime.binpilotMintAccounts ||= new Map());
const positionLayouts = () =>
  (portfolioRuntime.binpilotPositionLayouts ||= new Map());
const historyCheckpoints = () =>
  (portfolioRuntime.binpilotHistoryCheckpoints ||= new Map());
const bounded = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
};
const accountHash = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("base64");
/** Test hook: forget process-local account caches between scenarios. */
export function resetPositionReadCaches() {
  mintAccounts().clear();
  positionLayouts().clear();
  historyCheckpoints().clear();
  portfolioRuntime.binpilotPortfolioValues?.clear();
}
/** Anchor program per connection: building one parses the whole IDL. */
export function dlmmProgram(c: Connection) {
  const programs = (portfolioRuntime.binpilotDlmmPrograms ||= new WeakMap());
  let program = programs.get(c);
  if (!program) {
    program = createProgram(c, opt);
    programs.set(c, program);
  }
  return program;
}

/** Local operation state that changes what a portfolio shows (open, close,
 * reshape, cancel). A cached value is never reused across such a change. */
async function portfolioVersion(wallet: string) {
  // Every write stamps updated_at: ids and stamps cover any such change
  // without decoding the operation history.
  return historyFingerprint(
    (await operationVersions(wallet)).map((row) => [row.id, row.updatedAt]),
  );
}

/** Full discovery read (getProgramAccounts) for the dashboard. In-flight reads
 * are shared; `maxAgeMs` additionally allows reusing a settled read that
 * started at most that long ago (default 0: always read the chain again).
 * `paid: false` never spends the Jupiter key: chain data only (no prices,
 * history or PnL), as on devnet, cached apart from the paid read. */
export async function portfolio(
  wallet: string,
  includeHistory = true,
  options: { maxAgeMs?: number; paid?: boolean } = {},
): Promise<PortfolioSnapshot> {
  const reads = (portfolioRuntime.binpilotPortfolioReads ||=
    new FollowReadGroup<TimedPortfolio>());
  const values = (portfolioRuntime.binpilotPortfolioValues ||= new Map());
  const paid = options.paid !== false;
  const key = JSON.stringify([
    rpc().rpcEndpoint,
    wallet,
    includeHistory,
    paid ? "paid" : "free",
  ]);
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? 0);
  const version = await portfolioVersion(wallet);
  if (maxAgeMs > 0) {
    const cached = values.get(key);
    if (
      cached &&
      cached.version === version &&
      cached.at <= Date.now() &&
      Date.now() - cached.at <= maxAgeMs
    )
      return structuredClone(cached.value);
  }
  // Each caller owns its copy; the shared value is never handed out mutable.
  // A read running since before an operation ended is not joined: it would
  // answer with the position as it was.
  const read = await reads.read(`${key}|${version}`, async () => ({
    at: Date.now(),
    value: await readPortfolio(wallet, includeHistory, paid),
  }));
  bounded(values, key, { ...read, version }, 50);
  return structuredClone(read.value);
}
/** The freshest wallet read already in memory (any reader: range alerts,
 * the bot, the panel), any age: undefined when none. Never reads the chain. */
function freshestWalletRead(wallet: string) {
  const values = portfolioRuntime.binpilotPortfolioValues;
  let best: (TimedPortfolio & { version: string }) | undefined;
  for (const [key, value] of values ?? []) {
    let owner: unknown;
    try {
      owner = (JSON.parse(key) as unknown[])[1];
    } catch {
      continue;
    }
    if (owner !== wallet || value.at > Date.now()) continue;
    if (!best || value.at > best.at) best = value;
  }
  return best;
}
/** The positions of the freshest wallet read in memory that carries the
 * performance (a priced read with history), else of the freshest read, any
 * age (the reshape analysis). A copy; never reads the chain. */
export function lastWalletPositions(
  wallet: string,
): { at: number; positions: Position[] } | undefined {
  let best: TimedPortfolio | undefined;
  let bestPriced: TimedPortfolio | undefined;
  for (const [key, value] of portfolioRuntime.binpilotPortfolioValues ?? []) {
    let owner: unknown;
    try {
      owner = (JSON.parse(key) as unknown[])[1];
    } catch {
      continue;
    }
    if (owner !== wallet || value.at > Date.now()) continue;
    if (!best || value.at > best.at) best = value;
    if (
      value.value.positions.some((p) => p.performance) &&
      (!bestPriced || value.at > bestPriced.at)
    )
      bestPriced = value;
  }
  const chosen = bestPriced ?? best;
  return chosen
    ? { at: chosen.at, positions: structuredClone(chosen.value.positions) }
    : undefined;
}
export type WalletDollarPosition = {
  address: string;
  pool: string;
  mint?: string;
  symbol?: string;
};
/** The dollar-world positions of a wallet read, judged by the pool's MINTS
 * (never the price). Empty for a SOL-only wallet. */
function dollarPositionsOf(positions: readonly Position[]) {
  const out: WalletDollarPosition[] = [];
  for (const p of positions) {
    const pool = p.pool;
    if (!pool?.address || !pool.x || !pool.y) continue;
    if (quoteOfPool(pool) !== "USDC") continue;
    out.push({
      address: p.address,
      pool: pool.address,
      ...(pool.x.mint ? { mint: pool.x.mint } : {}),
      ...(pool.x.symbol ? { symbol: pool.x.symbol } : {}),
    });
  }
  return out;
}
/** `dollar` exists only when the read holds a dollar-world position, so the
 * view of a SOL-only wallet is exactly what it always was. */
const readView = (read: TimedPortfolio) => {
  const dollar = dollarPositionsOf(read.value.positions);
  return {
    at: new Date(read.at).toISOString(),
    addresses: read.value.positions.map((p) => p.address),
    ...(dollar.length ? { dollar } : {}),
  };
};

/** The positions of the freshest wallet read already in memory, at most
 * `maxAgeMs` old and still valid for the local operation state (an
 * open/close since then discards it). Never reads the chain: undefined when
 * no such read is cached. */
export async function cachedWalletPositions(
  wallet: string,
  maxAgeMs: number,
): Promise<
  | { at: string; addresses: string[]; dollar?: WalletDollarPosition[] }
  | undefined
> {
  const best = freshestWalletRead(wallet);
  if (!best || Date.now() - best.at > maxAgeMs) return undefined;
  if (best.version !== (await portfolioVersion(wallet))) return undefined;
  return readView(best);
}

/** A position's value (SOL; US$ in the dollar world) as the freshest priced
 * wallet read in memory saw it (any reader: range alerts, the bot, the
 * panel), no older than `maxAgeMs`. Never reads the chain nor the prices:
 * undefined when no such read is cached. */
export function cachedPositionValue(
  wallet: string,
  position: string,
  maxAgeMs: number,
): { sol?: number; usd?: number } | undefined {
  let best: { at: number; sol?: number; usd?: number } | undefined;
  for (const [key, read] of portfolioRuntime.binpilotPortfolioValues ?? []) {
    let owner: unknown;
    try {
      owner = (JSON.parse(key) as unknown[])[1];
    } catch {
      continue;
    }
    if (owner !== wallet || read.at > Date.now()) continue;
    if (Date.now() - read.at > maxAgeMs || (best && best.at >= read.at))
      continue;
    const found = read.value.positions.find((p) => p.address === position);
    const priced = (n: number | undefined) =>
      typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
    const sol = priced(found?.valueSol);
    const usd = priced(found?.valueUsd);
    if (sol !== undefined || usd !== undefined)
      best = { at: read.at, sol, usd };
  }
  return best && { sol: best.sol, usd: best.usd };
}

/** The last wallet read in memory, whatever its age or the local changes
 * since (the caller compares openings with its time). Never reads the chain. */
export function lastWalletRead(
  wallet: string,
):
  | { at: string; addresses: string[]; dollar?: WalletDollarPosition[] }
  | undefined {
  const best = freshestWalletRead(wallet);
  return best ? readView(best) : undefined;
}
async function readPortfolio(
  wallet: string,
  includeHistory: boolean,
  paid: boolean,
): Promise<PortfolioSnapshot> {
  const c = rpc();
  const key = new PublicKey(wallet);
  // Checkpoints, history and prices only serve the PnL (Jupiter prices).
  const priced = network === "mainnet-beta" && paid;
  // The balances below span several RPC reads. A position modified after this
  // slot must wait for the next snapshot before combining balances and history.
  let snapshotSlot: number | undefined;
  if (priced) {
    try {
      snapshotSlot = await c.getSlot("confirmed");
    } catch (error) {
      logSwallowed("meteora:readPortfolio#1", error);
      /* Keep balances available; PnL requires a verified checkpoint. */
    }
  }
  const hashes = new Map<string, string>();
  const [map, lamports, operations] = await Promise.all([
    DLMM.getAllLbPairPositionsByUser(c, key, opt, {
      chunkSize: 20,
      isParallelExecution: false,
      // Raw position bytes let unchanged positions reuse their checkpoint.
      onChunkFetched: (accounts) => {
        for (const { pubkey, account } of accounts)
          hashes.set(pubkey.toBase58(), accountHash(account.data));
      },
    }),
    c.getBalance(key),
    includeHistory
      ? list<Operation>("operation", wallet)
      : Promise.resolve([] as Operation[]),
  ]);
  const positions = await snapshotPositions(
    c,
    wallet,
    map,
    operations,
    snapshotSlot,
    () =>
      c
        .getEpochInfo("confirmed")
        .then((value) => BigInt(value.epoch))
        .catch(
          (error) => (
            logSwallowed("meteora:readPortfolio#2", error),
            undefined
          ),
        ),
    paid,
  );
  if (snapshotSlot !== undefined)
    await attachHistoryCheckpoints(c, positions, snapshotSlot, hashes);
  const marked = priced
    ? await enrichPositions(wallet, positions, operations)
    : positions;
  // Time-in-range sample from this read (store only, no RPC).
  await observeRangePresence(wallet, marked);
  await observeFeeIncome(wallet, marked);
  // The result over time, of the owner's own positions only: a saved or a
  // smart wallet is read without the local history.
  if (includeHistory) await observePositionSeries(wallet, marked);
  return {
    positions: marked,
    sol: lamports / 1e9,
    updatedAt: new Date().toISOString(),
  };
}

async function readMints(c: Connection, addresses: string[]) {
  const cache = mintAccounts();
  const now = Date.now();
  const result = new Map<string, MintEntry>();
  const missing: PublicKey[] = [];
  for (const address of new Set(addresses)) {
    const cached = cache.get(`${network}:${address}`);
    if (cached && cached.until > now && cached.until - now <= MINT_CACHE_TTL_MS)
      result.set(address, cached);
    else missing.push(new PublicKey(address));
  }
  for (let offset = 0; offset < missing.length; offset += 100) {
    const keys = missing.slice(offset, offset + 100);
    const accounts = await c.getMultipleAccountsInfo(keys, "confirmed");
    if (accounts.length !== keys.length)
      throw new Error("Resposta incompleta dos mints da posição.");
    keys.forEach((key, i) => {
      const account = accounts[i];
      if (!account) throw new Error("Mint da posição indisponível.");
      const entry = {
        until: now + MINT_CACHE_TTL_MS,
        mint: unpackMint(key, account, account.owner),
        program: account.owner,
      };
      bounded(cache, `${network}:${key.toBase58()}`, entry, 2000);
      result.set(key.toBase58(), entry);
    });
  }
  return result;
}

/** Token-2022 risk extensions of up to 100 mints (the scanner's tokens),
 * from the shared mint cache (10 min) or one getMultipleAccountsInfo. A
 * mint whose account is missing or unreadable is left out: unknown. */
export async function mintExtensions(
  mints: string[],
  c: Connection = rpc(),
): Promise<{ mint: string; extensions: TokenExtensions }[]> {
  const unique = [...new Set(mints)].sort();
  if (!unique.length || unique.length > 100)
    throw new Error("Informe de 1 a 100 mints.");
  const keys = unique.map((mint) => new PublicKey(mint));
  const cache = mintAccounts();
  const now = Date.now();
  const missing = keys.filter((key) => {
    const cached = cache.get(`${network}:${key.toBase58()}`);
    return !(
      cached &&
      cached.until > now &&
      cached.until - now <= MINT_CACHE_TTL_MS
    );
  });
  if (missing.length) {
    const accounts = await c.getMultipleAccountsInfo(missing, "confirmed");
    if (accounts.length !== missing.length)
      throw new Error("Resposta incompleta dos mints.");
    missing.forEach((key, i) => {
      const account = accounts[i];
      if (!account) return;
      try {
        bounded(
          cache,
          `${network}:${key.toBase58()}`,
          {
            until: now + MINT_CACHE_TTL_MS,
            mint: unpackMint(key, account, account.owner),
            program: account.owner,
          },
          2000,
        );
      } catch (error) {
        logSwallowed("meteora:mintExtensions", error);
      }
    });
  }
  return unique.flatMap((mint) => {
    const entry = cache.get(`${network}:${mint}`);
    const extensions = entry && tokenExtensions(entry.mint, entry.program);
    return extensions ? [{ mint, extensions }] : [];
  });
}

// Shared by the discovery (dashboard) and known-position (monitor) reads so
// both expose exactly the same Position fields from one account snapshot.
async function snapshotPositions(
  c: Connection,
  wallet: string,
  map: Map<string, PositionInfo>,
  operations: Operation[],
  snapshotSlot: number | undefined,
  epoch: () => Promise<bigint | undefined>,
  /** false: ticker look-ups never use the Jupiter key. */
  paid = true,
): Promise<Position[]> {
  const key = new PublicKey(wallet);
  const tracked = new Set(
    operations
      .filter(
        (o) =>
          o.input.action === "open" &&
          o.steps.some((s) => s.status === "confirmed"),
      )
      .map((o) => o.input.position),
  );
  const metadata = new Map<string, Pool>();
  const addresses = [...map.keys()];
  const rewardMints = [
    ...new Set(
      [...map.values()].flatMap((group) =>
        group.lbPair.rewardInfos
          .map((reward) => reward.mint.toBase58())
          .filter((mint) => mint !== PublicKey.default.toBase58()),
      ),
    ),
  ];
  if (network === "mainnet-beta")
    for (const address of addresses) {
      try {
        const cached = cache.getCached<IndexedPool>(
          indexedUrl(`/pools/${address}`),
        );
        if (cached) {
          const pool = normalizePool(cached);
          metadata.set(address, pool);
          rememberPoolCreation(address, pool.createdAt);
        }
      } catch (error) {
        logSwallowed("meteora:snapshotPositions", error);
        /* Chain snapshots remain available without indexed metrics. */
      }
    }
  const rewardDecimals = new Map(
    [...(await readMints(c, rewardMints))].map(([mint, entry]) => [
      mint,
      entry.mint.decimals,
    ]),
  );
  const positions: Position[] = [];
  // One epoch lookup for the whole portfolio, only if fees need resolving.
  const needsFeeEpoch = [...map.values()].some((group) =>
    [group.tokenX, group.tokenY].some((token) =>
      needsTransferTaxEpoch(token.mint),
    ),
  );
  const feeEpoch = needsFeeEpoch ? await epoch() : undefined;
  for (const [address, group] of map) {
    observePoolBins(c, address, group.lbPair, snapshotSlot);
    const pool = poolFromPositionSnapshot(
      address,
      group,
      metadata.get(address),
      feeEpoch,
      { paid, createdAt: knownPoolCreation(address) },
    );
    for (const position of group.lbPairPositionsData) {
      const d = position.positionData;
      rememberReshapeLayout(c, key, group, position, programId);
      const address = position.publicKey.toBase58();
      const opening = operations
        .filter(
          (o) =>
            o.input.action === "open" &&
            o.input.position === address &&
            o.events?.some((e) => e.action === "open"),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      const lastReshape = operations
        .filter(
          (o) =>
            o.input.action === "reshape" &&
            o.input.position === address &&
            o.status === "completed" &&
            o.verified,
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      // A reposition (manual or by the follower) also rebuilds the whole
      // position in its own distribution: the latest of the two is what is
      // on chain.
      const lastShaped = operations
        .filter(
          (o) =>
            (o.input.action === "reshape" || o.input.action === "reposition") &&
            o.input.position === address &&
            o.status === "completed" &&
            o.verified &&
            !!o.input.strategy,
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      const amountX = new Decimal(d.totalXAmount)
        .div(new Decimal(10).pow(pool.x.decimals))
        .toString();
      const amountY = new Decimal(d.totalYAmount)
        .div(new Decimal(10).pow(pool.y.decimals))
        .toString();
      const feeX = new Decimal(d.feeX.toString())
        .div(new Decimal(10).pow(pool.x.decimals))
        .toString();
      const feeY = new Decimal(d.feeY.toString())
        .div(new Decimal(10).pow(pool.y.decimals))
        .toString();
      const feesOwnedByWallet =
        d.feeOwner.equals(PublicKey.default) || d.feeOwner.equals(key);
      positions.push({
        address,
        pool,
        ...(quoteOfPool(pool) === "USDC" ? { quote: "USDC" as const } : {}),
        minBin: d.lowerBinId,
        maxBin: d.upperBinId,
        activeId: group.lbPair.activeId,
        amountX,
        amountY,
        feeX,
        feeY,
        feeOwner: d.feeOwner.equals(PublicKey.default)
          ? wallet
          : d.feeOwner.toBase58(),
        feesOwnedByWallet,
        snapshotSlot,
        rewards: group.lbPair.rewardInfos.flatMap((reward, index) =>
          !reward.mint.equals(PublicKey.default)
            ? [
                {
                  mint: reward.mint.toBase58(),
                  amount: new Decimal(
                    (index === 0 ? d.rewardOne : d.rewardTwo).toString(),
                  )
                    .div(
                      new Decimal(10).pow(
                        rewardDecimals.get(reward.mint.toBase58())!,
                      ),
                    )
                    .toString(),
                  decimals: rewardDecimals.get(reward.mint.toBase58())!,
                },
              ]
            : [],
        ),
        valueUsd:
          pool.x.usd !== undefined && pool.y.usd !== undefined
            ? Number(amountX) * pool.x.usd + Number(amountY) * pool.y.usd
            : undefined,
        feesUsd:
          pool.x.usd !== undefined && pool.y.usd !== undefined
            ? Number(feeX) * pool.x.usd + Number(feeY) * pool.y.usd
            : undefined,
        inRange:
          group.lbPair.activeId >= d.lowerBinId &&
          group.lbPair.activeId <= d.upperBinId,
        imported: !tracked.has(position.publicKey.toBase58()),
        openedAt: opening?.events
          ?.filter((e) => e.action === "open")
          .map((e) => e.timestamp)
          .sort()[0],
        strategy: lastShaped?.input.strategy || opening?.input.strategy,
        reshapeMode: lastReshape?.input.reshapeMode,
        bins: d.positionBinData.map((bin) => ({
          id: bin.binId,
          liquidity: bin.positionLiquidity,
          amountX: bin.positionXAmount,
          amountY: bin.positionYAmount,
          sharePercent: new Decimal(bin.binLiquidity).gt(0)
            ? new Decimal(bin.positionLiquidity)
                .div(bin.binLiquidity)
                .mul(100)
                .toNumber()
            : 0,
        })),
      });
    }
  }
  return positions;
}

/** Last successful signature touching each position, at or before the snapshot.
 * When a position's account bytes are unchanged since a checkpoint that two
 * independent lookups agreed on, no deposit/withdrawal/claim can have happened
 * since, so that checkpoint is reused instead of calling getSignaturesForAddress. */
async function attachHistoryCheckpoints(
  c: Connection,
  positions: Position[],
  snapshotSlot: number,
  hashes: Map<string, string>,
) {
  const saved = historyCheckpoints();
  const lookup: Position[] = [];
  for (const p of positions) {
    const dataHash = hashes.get(p.address);
    const entry = saved.get(`${network}:${p.address}`);
    if (
      dataHash &&
      entry?.confirmed &&
      entry.dataHash === dataHash &&
      entry.checkpoint.slot <= snapshotSlot
    )
      p.historyCheckpoint = { ...entry.checkpoint, snapshotSlot };
    else lookup.push(p);
  }
  for (let offset = 0; offset < lookup.length; offset += 3) {
    await Promise.all(
      lookup.slice(offset, offset + 3).map(async (p) => {
        try {
          const signatures = await c.getSignaturesForAddress(
            new PublicKey(p.address),
            { limit: 20 },
            "confirmed",
          );
          const latest = signatures.find((entry) => !entry.err);
          if (!latest) return;
          p.historyCheckpoint = {
            signature: latest.signature,
            slot: latest.slot,
            snapshotSlot,
          };
          const dataHash = hashes.get(p.address);
          if (!dataHash || latest.slot > snapshotSlot) return;
          const key = `${network}:${p.address}`;
          const prior = saved.get(key);
          bounded(
            saved,
            key,
            {
              dataHash,
              checkpoint: { signature: latest.signature, slot: latest.slot },
              confirmed:
                prior?.dataHash === dataHash &&
                prior.checkpoint.signature === latest.signature &&
                prior.checkpoint.slot === latest.slot,
            },
            1000,
          );
        } catch (error) {
          logSwallowed("meteora:attachHistoryCheckpoints", error);
          /* Never infer synchronized history after a failed RPC read. */
        }
      }),
    );
  }
}

async function accountsWithContext(c: Connection, keys: PublicKey[]) {
  const accounts = new Map<string, AccountInfo<Buffer> | null>();
  let slot: number | undefined;
  for (let offset = 0; offset < keys.length; offset += 100) {
    const batch = keys.slice(offset, offset + 100);
    // Later chunks may not be older than the first; the snapshot slot is the
    // oldest bank among them (a change after it is treated as unverified).
    const result = await c.getMultipleAccountsInfoAndContext(batch, {
      commitment: "confirmed",
      ...(slot !== undefined ? { minContextSlot: slot } : {}),
    });
    if (
      result.value.length !== batch.length ||
      !Number.isSafeInteger(result.context?.slot)
    )
      throw new Error("Resposta incompleta do RPC para as posições.");
    slot =
      slot === undefined
        ? result.context.slot
        : Math.min(slot, result.context.slot);
    batch.forEach((key, i) => accounts.set(key.toBase58(), result.value[i]));
  }
  return { slot: slot!, accounts };
}

export type PositionAccounts = {
  /** Context slot of the account snapshot (oldest chunk). */
  slot: number;
  clock: Clock;
  /** Same structure as DLMM.getAllLbPairPositionsByUser (reserve amounts are
   * not read on this path and are reported as zero). */
  groups: Map<string, PositionInfo>;
  hashes: Map<string, string>;
  /** Closed (absent) positions. */
  missing: string[];
  /** Existing positions owned by another wallet. */
  foreign: string[];
};
type ProcessPosition = {
  processPosition(
    program: DlmmProgram,
    lbPair: LbPair,
    clock: Clock,
    position: IPosition,
    mintX: Mint,
    mintY: Mint,
    rewardMint0: Mint | null,
    rewardMint1: Mint | null,
    binArrayMap: Map<string, BinArray>,
  ): Promise<PositionData | null>;
};

/** Targeted read of already known positions: ONE getMultipleAccountsInfo over
 * [clock, positions, their pairs, their bin arrays] decoded with the SDK's own
 * decoders. Pair/bin-array keys are remembered per position; if a position's
 * range changed (or it is new), the whole set is read again so that all
 * accounts always come from one snapshot. Mints come from a 10-minute cache. */
export async function readPositionAccounts(
  positions: string[],
  owner?: string,
): Promise<PositionAccounts> {
  const c = rpc();
  const program = dlmmProgram(c);
  const layouts = positionLayouts();
  const wanted = [...new Set(positions)];
  const clockKey = SYSVAR_CLOCK_PUBKEY.toBase58();
  const ownerKey = owner ? new PublicKey(owner) : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const requested = new Set<string>([clockKey, ...wanted]);
    for (const address of wanted) {
      const layout = layouts.get(`${network}:${address}`);
      if (!layout) continue;
      requested.add(layout.lbPair);
      for (const key of layout.binArrays) requested.add(key);
    }
    const { slot, accounts } = await accountsWithContext(
      c,
      [...requested].map((key) => new PublicKey(key)),
    );
    const clockInfo = accounts.get(clockKey);
    if (!clockInfo) throw new Error("Clock account not found");
    const clock = ClockLayout.decode(clockInfo.data) as Clock;
    const missing: string[] = [],
      foreign: string[] = [];
    const hashes = new Map<string, string>();
    const wrapped: { wrapper: IPosition; layout: PositionLayout }[] = [];
    let incomplete = false;
    for (const address of wanted) {
      const info = accounts.get(address);
      if (!info || !info.owner.equals(programId)) {
        missing.push(address);
        layouts.delete(`${network}:${address}`);
        continue;
      }
      const wrapper = wrapPosition(program, new PublicKey(address), info);
      const layout = {
        lbPair: wrapper.lbPair().toBase58(),
        binArrays: wrapper
          .getBinArrayKeysCoverage(programId)
          .map((key) => key.toBase58()),
      };
      bounded(layouts, `${network}:${address}`, layout, 1000);
      if (
        !requested.has(layout.lbPair) ||
        layout.binArrays.some((key) => !requested.has(key))
      )
        incomplete = true;
      if (ownerKey && !wrapper.owner().equals(ownerKey)) {
        foreign.push(address);
        continue;
      }
      hashes.set(address, accountHash(info.data));
      wrapped.push({ wrapper, layout });
    }
    if (incomplete) continue;
    const pairs = new Map<string, LbPair>();
    const binArrays = new Map<string, BinArray>();
    for (const { layout } of wrapped) {
      if (!pairs.has(layout.lbPair)) {
        const info = accounts.get(layout.lbPair);
        if (!info)
          throw new Error(`LB Pair account ${layout.lbPair} not found`);
        pairs.set(
          layout.lbPair,
          decodeAccount<LbPair>(program, "lbPair", info.data),
        );
      }
      for (const key of layout.binArrays) {
        const info = accounts.get(key);
        if (info && !binArrays.has(key))
          binArrays.set(
            key,
            decodeAccount<BinArray>(program, "binArray", info.data),
          );
      }
    }
    const mints = await readMints(
      c,
      [...pairs.values()].flatMap((pair) => [
        pair.tokenXMint.toBase58(),
        pair.tokenYMint.toBase58(),
        ...pair.rewardInfos
          .map((reward) => reward.mint)
          .filter((mint) => !mint.equals(PublicKey.default))
          .map((mint) => mint.toBase58()),
      ]),
    );
    const groups = new Map<string, PositionInfo>();
    const reserve = (
      mint: PublicKey,
      vault: PublicKey,
    ): PositionInfo["tokenX"] => {
      const entry = mints.get(mint.toBase58())!;
      return {
        publicKey: mint,
        reserve: vault,
        amount: BigInt(0),
        mint: entry.mint,
        owner: entry.program,
        transferHookAccountMetas: [],
      };
    };
    for (const { wrapper, layout } of wrapped) {
      const pair = pairs.get(layout.lbPair)!;
      const reward = (index: number) =>
        pair.rewardInfos[index].mint.equals(PublicKey.default)
          ? null
          : mints.get(pair.rewardInfos[index].mint.toBase58())!.mint;
      const positionData = await (
        DLMM as unknown as ProcessPosition
      ).processPosition(
        program,
        pair,
        clock,
        wrapper,
        mints.get(pair.tokenXMint.toBase58())!.mint,
        mints.get(pair.tokenYMint.toBase58())!.mint,
        reward(0),
        reward(1),
        binArrays,
      );
      if (!positionData) continue;
      const group = groups.get(layout.lbPair) || {
        publicKey: new PublicKey(layout.lbPair),
        lbPair: pair,
        tokenX: reserve(pair.tokenXMint, pair.reserveX),
        tokenY: reserve(pair.tokenYMint, pair.reserveY),
        lbPairPositionsData: [],
      };
      group.lbPairPositionsData.push({
        publicKey: wrapper.address(),
        positionData,
        version: wrapper.version(),
      });
      groups.set(layout.lbPair, group);
    }
    return { slot, clock, groups, hashes, missing, foreign };
  }
  throw new Error(
    "As contas das posições mudaram durante a leitura. Tente novamente.",
  );
}

/** readPositionAccounts for one wallet, shared by its monitors: followers'
 * periodic reads wait up to 100 ms for each other, an `immediate` read (TP/SL,
 * a websocket wake, a user action) never waits but takes along the reads
 * already queued. Each caller sees only its own positions, exactly as a read
 * of them alone, from one snapshot read after its request. */
export async function readOwnedPositionAccounts(
  owner: string,
  positions: string[],
  options: { immediate?: boolean } = {},
): Promise<PositionAccounts> {
  const reads = (portfolioRuntime.binpilotPositionReads ||= new CoalescedReader(
    (wallet, wanted) => readPositionAccounts(wanted, wallet),
    { rank: currentRpcReadLane },
  ));
  const wanted = new Set(positions);
  const read = await reads.read(owner, [...wanted], options.immediate);
  const groups = new Map<string, PositionInfo>();
  for (const [pair, group] of read.groups) {
    const own = group.lbPairPositionsData.filter((p) =>
      wanted.has(p.publicKey.toBase58()),
    );
    if (own.length) groups.set(pair, { ...group, lbPairPositionsData: own });
  }
  return {
    slot: read.slot,
    clock: read.clock,
    groups,
    hashes: new Map([...read.hashes].filter(([key]) => wanted.has(key))),
    missing: read.missing.filter((key) => wanted.has(key)),
    foreign: read.foreign.filter((key) => wanted.has(key)),
  };
}

export type KnownPositionsSnapshot = {
  positions: Position[];
  /** Requested positions that are closed or not owned by the wallet. */
  missing: string[];
  /** Context slot of the account snapshot (also the snapshotSlot on mainnet). */
  contextSlot: number;
  updatedAt: string;
};

/** Monitor read for positions the app already knows (TP/SL, range-follow):
 * same Position output as portfolio(), without getProgramAccounts, reserves,
 * wallet balance or a separate getSlot. Discovery stays with portfolio(). */
export async function readKnownPositions(
  wallet: string,
  addresses: string[],
  options: {
    includeHistory?: boolean;
    /** false: chain state only (range, amounts), no PnL. Skips the history
     * checkpoints (RPC), Meteora history and Jupiter prices. */
    pnl?: boolean;
  } = {},
): Promise<KnownPositionsSnapshot> {
  const c = rpc();
  const pnl = options.pnl ?? true;
  const includeHistory = (options.includeHistory ?? true) && pnl;
  // Monitors read a few known positions every few seconds: only operations
  // of those positions matter below (openings, reshapes, internal flows).
  const [read, operations] = await Promise.all([
    // Never waits: it may only take along reads already queued (followers).
    readOwnedPositionAccounts(wallet, addresses, { immediate: true }),
    includeHistory
      ? operationsForPositions(wallet, addresses)
      : Promise.resolve([] as Operation[]),
  ]);
  const snapshotSlot = network === "mainnet-beta" ? read.slot : undefined;
  const positions = await snapshotPositions(
    c,
    wallet,
    read.groups,
    operations,
    snapshotSlot,
    async () => BigInt(read.clock.epoch.toString()),
  );
  if (snapshotSlot !== undefined && pnl)
    await attachHistoryCheckpoints(c, positions, snapshotSlot, read.hashes);
  const marked =
    network === "mainnet-beta" && pnl
      ? await enrichPositions(wallet, positions, operations)
      : positions;
  await observeRangePresence(wallet, marked);
  await observeFeeIncome(wallet, marked);
  // The result over time, of the owner's own positions only: a saved or a
  // smart wallet is read without the local history.
  if (includeHistory) await observePositionSeries(wallet, marked);
  return {
    positions: marked,
    missing: [...read.missing, ...read.foreign],
    contextSlot: read.slot,
    updatedAt: new Date().toISOString(),
  };
}
const PERMITTED_EXTENSIONS = [
  ExtensionType.TransferFeeConfig,
  ExtensionType.MetadataPointer,
  ExtensionType.TokenMetadata,
  ExtensionType.TransferHook,
];
/** Mints this terminal deposits: SPL Token, or Token-2022 not paused,
 * without a transfer hook (active, or one its authority can switch on:
 * only the owner's allowlist waives the second, `hookRisk`) and, without a
 * protocol token badge, without unsupported extensions or a freeze
 * authority. */
function assertMintSupported(
  mint: Mint,
  owner: PublicKey,
  badge: boolean,
): { hookRisk: boolean } {
  if (!owner.equals(TOKEN_2022_PROGRAM_ID)) return { hookRisk: false };
  if (
    getExtensionTypes(mint.tlvData).some(
      (e) => !PERMITTED_EXTENSIONS.includes(e),
    ) &&
    !badge
  )
    throw new Error(
      "Este Token-2022 tem extensões que exigem aprovação/token badge do protocolo.",
    );
  // Only a badged mint gets here with PausableConfig. Paused, no transfer
  // goes through: the deposit would be stuck until the issuer resumes it.
  if (getPausableConfig(mint)?.paused)
    throw new Error(
      "Token pausado pelo emissor: nenhuma transferência passa agora, nem a retirada da pool.",
    );
  const hook = getTransferHook(mint);
  if (hook && !hook.programId.equals(PublicKey.default))
    throw new Error("TransferHook ativo não é suportado neste terminal.");
  // No hook now, but its authority can switch one on after the deposit.
  // Only a mint of the owner's allowlist, exactly as it was audited, passes
  // (transfer-hook-allowlist.ts): its deposits then need the owner's
  // acknowledgement (hookRisk).
  const hookRisk = !!hook && !hook.authority.equals(PublicKey.default);
  if (hookRisk && !transferHookAllowed(mint))
    throw new Error(
      "TransferHook ativável não é suportado neste terminal: a autoridade do mint pode ligar um programa que bloqueie transferências.",
    );
  if (mint.freezeAuthority && !badge)
    throw new Error("Token-2022 com freeze authority precisa de token badge.");
  return { hookRisk };
}
/** The check of a token SOLD into SOL or USDC (the 2-step Zap Out, sell-token,
 * the sweeps, "Coletar + vender") when it is a mint of the owner's
 * transfer-hook allowlist: the deposit checks above judge whether a deposit
 * is still the one audited (badge, hook authority, extensions), which a sale
 * does not need. A held listed token must keep leaving as the allowlist
 * promises, also after its issuer changed that profile. What a sale still
 * refuses: a paused token (nothing transfers) and a hook PROGRAM set (it would
 * run inside the sale: refused here, never allowed). Every other mint, and
 * every deposit or purchase, keeps `assertMintSupported`. */
function assertListedSaleSupported(mint: Mint, owner: PublicKey) {
  if (!owner.equals(TOKEN_2022_PROGRAM_ID)) return;
  if (getPausableConfig(mint)?.paused)
    throw new Error(
      "Token pausado pelo emissor: nenhuma transferência passa agora, nem a venda.",
    );
  const hook = getTransferHook(mint);
  if (hook && !hook.programId.equals(PublicKey.default))
    throw new Error(
      "O emissor ligou um programa de transfer hook neste token: o bot não vende com ele ligado (venda por outro app, se precisar).",
    );
}
/** tokenInfo's deposit checks on the mints a pool client already read: no
 * mint re-read, and a badge lookup (one batched read) only for Token-2022. */
export async function assertPoolTokensSupported(
  c: Connection,
  pool: Pick<DlmmClient, "tokenX" | "tokenY">,
): Promise<{ hookRiskMints: string[] }> {
  const tokens = [pool.tokenX, pool.tokenY];
  for (const token of tokens)
    if (
      !token.owner.equals(TOKEN_PROGRAM_ID) &&
      !token.owner.equals(TOKEN_2022_PROGRAM_ID)
    )
      throw new Error("O endereço não corresponde a um mint SPL válido.");
  const extended = tokens.filter((token) =>
    token.owner.equals(TOKEN_2022_PROGRAM_ID),
  );
  const badges = extended.length
    ? await c.getMultipleAccountsInfo(
        extended.map(
          (token) => deriveTokenBadge(token.publicKey, programId)[0],
        ),
      )
    : [];
  const hookRiskMints: string[] = [];
  extended.forEach((token, index) => {
    if (assertMintSupported(token.mint, token.owner, !!badges[index]).hookRisk)
      hookRiskMints.push(token.publicKey.toBase58());
  });
  return { hookRiskMints };
}
/** A mint the terminal reads. `use` "sale": the token is the input of a sale
 * into SOL or USDC (quoteSwap), and a mint of the transfer-hook allowlist is
 * judged by `assertListedSaleSupported` instead of the deposit checks. */
export async function tokenInfo(
  address: string,
  use: "deposit" | "sale" = "deposit",
) {
  const key = new PublicKey(address),
    c = rpc(),
    info = await c.getAccountInfo(key);
  if (
    !info ||
    (!info.owner.equals(TOKEN_PROGRAM_ID) &&
      !info.owner.equals(TOKEN_2022_PROGRAM_ID))
  )
    throw new Error("O endereço não corresponde a um mint SPL válido.");
  // The owner check and extension validation must use the exact account we
  // just read. getMint would issue a second RPC read for that same account.
  const mint = unpackMint(key, info, info.owner);
  const extensions = getExtensionTypes(mint.tlvData);
  // The badge only matters to Token-2022 (assertMintSupported): a classic SPL
  // mint, known from the owner of the account above, skips that read. Any
  // other owner still reads it.
  const badge = info.owner.equals(TOKEN_PROGRAM_ID)
    ? null
    : await c.getAccountInfo(deriveTokenBadge(key, programId)[0]);
  if (use === "sale" && isTransferHookAllowedMint(address))
    assertListedSaleSupported(mint, info.owner);
  else assertMintSupported(mint, info.owner, !!badge);
  return {
    mint: address,
    decimals: mint.decimals,
    program: info.owner.toBase58(),
    extensions: extensions.map((e) => ExtensionType[e]),
    freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
    mintAuthority: mint.mintAuthority?.toBase58() ?? null,
    transferFee: extensions.includes(ExtensionType.TransferFeeConfig),
    transferTax: tokenTransferTax(
      mint,
      extensions.includes(ExtensionType.TransferFeeConfig)
        ? await c
            .getEpochInfo("confirmed")
            .then((value) => BigInt(value.epoch))
            .catch(
              (error) => (logSwallowed("meteora:tokenInfo", error), undefined),
            )
        : undefined,
    ),
    badge: !!badge, // always false for SPL Token: not read
  };
}
export async function newPoolAddress(
  tokenX: string,
  tokenY: string,
  preset: string,
) {
  return deriveLbPairWithPresetParamWithIndexKey(
    new PublicKey(preset),
    new PublicKey(tokenX),
    new PublicKey(tokenY),
    programId,
  )[0].toBase58();
}

export type RuleAccountsSnapshot = {
  /** Oldest finalized context slot among the chunks of this read. */
  slot: number;
  /** Position address -> true when a DLMM account exists, false when the
   * account is absent (closed) at `slot`. Owned by another program: omitted
   * (never evidence of closure). */
  positions: Map<string, boolean>;
  /** Pair address -> token mints, for pairs that could be decoded. */
  pools: Map<string, { mintX: string; mintY: string }>;
};

/** Closure check for automation rules: ONE getMultipleAccountsInfo (per 100
 * keys) at finalized commitment over every rule position of a wallet plus the
 * pairs whose mints are still unknown. Throws on any incomplete response:
 * an RPC failure is never evidence that a position was closed. */
export async function readRuleAccounts(
  positions: string[],
  pools: string[] = [],
): Promise<RuleAccountsSnapshot> {
  const c = rpc();
  const wantedPositions = [...new Set(positions)];
  const wantedPools = [...new Set(pools)].filter(
    (pool) => !wantedPositions.includes(pool),
  );
  const keys = [...wantedPositions, ...wantedPools];
  const result: RuleAccountsSnapshot = {
    slot: 0,
    positions: new Map(),
    pools: new Map(),
  };
  if (!keys.length) return result;
  let slot: number | undefined;
  const accounts = new Map<string, AccountInfo<Buffer> | null>();
  for (let offset = 0; offset < keys.length; offset += 100) {
    const batch = keys.slice(offset, offset + 100);
    const read = await c.getMultipleAccountsInfoAndContext(
      batch.map((key) => new PublicKey(key)),
      {
        commitment: "finalized",
        ...(slot !== undefined ? { minContextSlot: slot } : {}),
      },
    );
    if (
      !Array.isArray(read?.value) ||
      read.value.length !== batch.length ||
      !Number.isSafeInteger(read.context?.slot) ||
      read.context.slot <= 0
    )
      throw new Error("Resposta incompleta do RPC para as contas das regras.");
    slot =
      slot === undefined
        ? read.context.slot
        : Math.min(slot, read.context.slot);
    batch.forEach((key, i) => accounts.set(key, read.value[i]));
  }
  result.slot = slot!;
  for (const address of wantedPositions) {
    const info = accounts.get(address);
    if (info === null) result.positions.set(address, false);
    else if (info && info.owner.equals(programId))
      result.positions.set(address, true);
  }
  if (wantedPools.length) {
    const program = dlmmProgram(c);
    for (const address of wantedPools) {
      const info = accounts.get(address);
      if (!info || !info.owner.equals(programId)) continue;
      try {
        const pair = decodeAccount<LbPair>(program, "lbPair", info.data);
        result.pools.set(address, {
          mintX: pair.tokenXMint.toBase58(),
          mintY: pair.tokenYMint.toBase58(),
        });
      } catch {
        /* Not a pair account: the name stays unresolved. */
      }
    }
  }
  return result;
}
