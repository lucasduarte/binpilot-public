import type { PublicKey, Transaction } from "@solana/web3.js";
import { get, list, put } from "./store";
import {
  cachedJupiterPrices,
  jupiterPrices,
  type MarketPrices,
} from "./jupiter-prices";
import {
  POOL_PRICE_OPENING_MAX_AGE_SLOTS,
  POOL_PRICE_REFERENCE_MINTS,
  poolImpliedUsd,
} from "./pool-price";
import { RefusalError } from "./refusal";
import { logDiscardedError, logSwallowed } from "./diagnostic-log";
import { cachedDepth } from "./lp-concentration";
import { BIN_ARRAY_BITMAP_FEE_BN, BIN_ARRAY_FEE_BN } from "./sdk";
import { SOL, USDC, USDT } from "./tokens";
import {
  entryLimitRefusal,
  entryLimitVerdict,
  entryLimitsOn,
  openingCheckLines,
  openingSettingsSchema,
  parseOpeningSettings,
  type EntryFacts,
  type OpeningSettings,
} from "./opening-checks";
import {
  lowOrganicToken,
  poolQualityFlags,
  riskyExtensionKinds,
} from "./pool-quality";
import { MAJOR_MINTS } from "./tokens";
import type { TokenInsight } from "./token-market";
import type {
  Operation,
  Pool,
  Position,
  PositionExitRule,
  Token,
} from "./types";

/** The checks of an opening's review (opening-checks.ts), read when its plan
 * is built (execution.ts) and before it, for the panel's deposit step. None
 * of them blocks anything but the owner's own rent limit; a failed read
 * leaves a check out (or says the market price is unknown), never the plan. */

type Details = Operation["details"];
type Side = {
  mint: string;
  decimals: number;
  symbol?: string;
  mintRisk?: Token["mintRisk"];
  authorities?: Token["authorities"];
};
export type CheckedPool = { x: Side; y: Side; binStep: number };
const REFERENCE_SYMBOL: Record<string, string> = {
  [SOL]: "SOL",
  [USDC]: "USDC",
  [USDT]: "USDT",
};
const HOUR_MS = 3_600_000;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const stamp = (value?: string) => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : undefined;
};
const significant = (value: number) => Number(value.toPrecision(6));
/** Longest a check may take: past it, it is left out (or the market price
 * is unknown). It runs alongside the build, so it rarely adds anything. */
const CHECK_TIMEOUT_MS = 2500;
/** Longest the plan waits for the review's checks once its transactions are
 * built and simulated (startOpeningReviewChecks): a check still running
 * then is left out (or the market price is unknown). */
export const OPENING_CHECK_GRACE_MS = 300;
/** A slow provider never holds the review: unknown after `ms`, or as soon
 * as `cutoff` settles. */
async function within<T>(
  read: Promise<T>,
  ms: number,
  fallback: T,
  cutoff?: Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
        cutoff?.then(() => resolve(fallback));
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const SETTINGS_KIND = "opening-settings";
/** The wallet's own record (panel and bot): defaults until one is saved,
 * and when it cannot be read (an opening never fails on it; saving again
 * replaces it). */
export async function readOpeningSettings(
  wallet: string,
  read: typeof get = get,
) {
  try {
    return parseOpeningSettings(
      await read<unknown>(SETTINGS_KIND, wallet, wallet),
    );
  } catch (error) {
    logDiscardedError("opening-settings", error, { wallet });
    return parseOpeningSettings(undefined);
  }
}
export async function saveOpeningSettings(wallet: string, value: unknown) {
  const settings = openingSettingsSchema.parse(value);
  await put(SETTINGS_KIND, wallet, wallet, settings);
  return settings;
}

/** The pair's token and its reference asset, when exactly one side is one
 * (SOL, USDC, USDT): only then is "the market" one Jupiter price. */
function tokenAndReference(pool: CheckedPool) {
  const x = POOL_PRICE_REFERENCE_MINTS.includes(pool.x.mint);
  const y = POOL_PRICE_REFERENCE_MINTS.includes(pool.y.mint);
  if (x === y) return undefined;
  return x
    ? { token: pool.y, reference: pool.x }
    : { token: pool.x, reference: pool.y };
}
const usable = (
  price: MarketPrices[string] | undefined,
  decimals: number,
  slot: number | undefined,
) =>
  !!price &&
  price.decimals === decimals &&
  finite(price.usd) &&
  price.usd > 0 &&
  // Its age is told by the pool's own clock read: without it, unknown.
  slot !== undefined &&
  slot - price.blockId >= -150 &&
  slot - price.blockId <= POOL_PRICE_OPENING_MAX_AGE_SLOTS;
export const openingMarketPrices = async (mints: string[]) =>
  (await jupiterPrices(mints, { origin: "opening" })).prices;

/** The pool's active price against the Jupiter price of its token, both in
 * the reference asset. Nothing off mainnet or for a pair without exactly
 * one reference side; `marketPriceUnavailable` when Jupiter has no usable
 * price. `prices`: a quote already in hand (no request then). */
export async function marketPriceCheck(
  pool: CheckedPool,
  activeId: number,
  slot: number | undefined,
  options: {
    network: string;
    prices?: MarketPrices;
    read?: (mints: string[]) => Promise<MarketPrices>;
    timeoutMs?: number;
    cutoff?: Promise<void>;
  },
): Promise<Details> {
  if (options.network !== "mainnet-beta") return {};
  const pair = tokenAndReference(pool);
  if (!pair) return {};
  const mints = [pair.token.mint, pair.reference.mint];
  const prices =
    options.prices && mints.every((mint) => options.prices![mint])
      ? options.prices
      : await within(
          (options.read ?? openingMarketPrices)(mints),
          options.timeoutMs ?? CHECK_TIMEOUT_MS,
          {} as MarketPrices,
          options.cutoff,
        );
  const token = prices[pair.token.mint];
  const reference = prices[pair.reference.mint];
  const unavailable = { marketPriceUnavailable: true };
  if (
    !usable(token, pair.token.decimals, slot) ||
    !usable(reference, pair.reference.decimals, slot)
  )
    return unavailable;
  const implied = poolImpliedUsd(
    {
      pool: { x: pool.x, y: pool.y, binStep: pool.binStep } as Position["pool"],
      activeId,
      snapshotSlot: slot,
    },
    pair.token.mint,
    reference!.usd,
  );
  if (implied === undefined) return unavailable;
  const percent = (implied / token!.usd - 1) * 100;
  if (!finite(percent)) return unavailable;
  return {
    marketGapPercent: Math.round(percent * 100) / 100,
    marketPoolPrice: significant(implied / reference!.usd),
    marketPrice: significant(token!.usd / reference!.usd),
    marketPriceUnit: REFERENCE_SYMBOL[pair.reference.mint],
  };
}

/** The most recent completed TP/SL exit of this wallet, inside the window,
 * of a position that held one of the pair's tokens (SOL, USDC and USDT do
 * not count). From the rules and their exits in the store: no RPC. */
export async function recentExitCheck(
  wallet: string,
  network: string,
  pool: { x: { mint: string }; y: { mint: string } },
  hours: number,
  now: number,
  d: {
    rules: (wallet: string) => Promise<PositionExitRule[]>;
    operation: (id: string, wallet: string) => Promise<Operation | null>;
  } = {
    rules: (owner) => list<PositionExitRule>("position-exit", owner),
    operation: (id, owner) => get<Operation>("operation", id, owner),
  },
): Promise<Details> {
  const tokens = [pool.x.mint, pool.y.mint].filter(
    (mint) => !POOL_PRICE_REFERENCE_MINTS.includes(mint),
  );
  if (!(hours > 0) || !tokens.length) return {};
  const since = now - hours * HOUR_MS;
  let found: { at: number; rule: PositionExitRule } | undefined;
  for (const rule of await d.rules(wallet)) {
    if (
      rule.network !== network ||
      rule.state !== "completed" ||
      !rule.trigger ||
      // Written when it completed (and later only by its archive): an
      // older record did not end inside the window.
      !((stamp(rule.updatedAt) ?? -Infinity) >= since)
    )
      continue;
    const exit = rule.pendingOperation
      ? await d
          .operation(rule.pendingOperation, wallet)
          .catch(
            (error) => (
              logSwallowed("opening-checks-io:recentExitCheck", error),
              null
            ),
          )
      : null;
    // When the liquidity left, else when the trigger fired.
    const at =
      stamp(exit?.metrics?.completedAt) ?? stamp(rule.trigger.observedAt);
    if (at === undefined || at < since) continue;
    const mints =
      rule.mintX && rule.mintY
        ? [rule.mintX, rule.mintY]
        : [exit?.details.tokenX, exit?.details.tokenY];
    if (
      !mints.some((mint) => typeof mint === "string" && tokens.includes(mint))
    )
      continue;
    if (!found || at > found.at) found = { at, rule };
  }
  if (!found) return {};
  const pnl = found.rule.trigger!.pnlPercent;
  return {
    recentExitAt: new Date(found.at).toISOString(),
    recentExitKind: found.rule.trigger!.kind,
    ...(finite(pnl) ? { recentExitPnlPercent: Math.round(pnl * 10) / 10 } : {}),
  };
}

/** DexScreener's 5-minute change of the pool's own pair (free, outside the
 * Jupiter budget), in percent. undefined: unknown (no pair, no change, a
 * failed or slow read). Kept 20 s per pool. */
const RECENT_MOVE_MINUTES = 5;
const RECENT_MOVE_CACHE_MS = 20_000;
const recentMoves = new Map<string, { at: number; percent: number }>();
export function resetRecentMoves() {
  recentMoves.clear();
}
/** The cached move of a pool, when read in the last 20 s. */
export function cachedRecentMove(address: string, now = Date.now()) {
  const saved = recentMoves.get(address);
  return saved && now - saved.at < RECENT_MOVE_CACHE_MS
    ? saved.percent
    : undefined;
}
/** A move read in the last 20 s is answered from the cache: no request. */
export async function readRecentMove(
  address: string,
  fetcher: typeof fetch = fetch,
): Promise<number | undefined> {
  const cached = cachedRecentMove(address);
  if (cached !== undefined) return cached;
  const response = await fetcher(
    `https://api.dexscreener.com/latest/dex/pairs/solana/${address}`,
    { cache: "no-store", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) },
  );
  if (!response.ok) return undefined;
  const body = (await response.json()) as {
    pairs?: unknown;
    pair?: unknown;
  } | null;
  const pairs = [
    ...(Array.isArray(body?.pairs) ? body.pairs : []),
    ...(body?.pair ? [body.pair] : []),
  ] as { pairAddress?: unknown; priceChange?: { m5?: unknown } }[];
  const change = pairs.find((pair) => pair?.pairAddress === address)
    ?.priceChange?.m5;
  if (typeof change !== "number" || !Number.isFinite(change)) return undefined;
  recentMoves.set(address, { at: Date.now(), percent: change });
  if (recentMoves.size > 200)
    recentMoves.delete(recentMoves.keys().next().value!);
  return change;
}
/** The pool's price move in the last 5 min, for the review's risk notes
 * (opening-checks.ts). Nothing off mainnet or when unknown. */
export async function recentMoveCheck(
  address: string | undefined,
  options: {
    network: string;
    read?: (address: string) => Promise<number | undefined>;
    timeoutMs?: number;
    cutoff?: Promise<void>;
  },
): Promise<Details> {
  if (options.network !== "mainnet-beta" || !address) return {};
  const percent = await within(
    (options.read ?? readRecentMove)(address),
    options.timeoutMs ?? CHECK_TIMEOUT_MS,
    undefined,
    options.cutoff,
  );
  return finite(percent)
    ? {
        recentMovePercent: Math.round(percent * 10) / 10,
        recentMoveMinutes: RECENT_MOVE_MINUTES,
      }
    : {};
}

/** The informational checks; never throws, never takes much longer than
 * CHECK_TIMEOUT_MS, and settles at once when `cutoff` does (what is still
 * being read is then left out, or the market price is unknown).
 *
 * "💹 Comparar preço com o mercado" off (`marketPriceOff`): neither Jupiter
 * nor DexScreener is asked (the pool's address never leaves), so there is
 * no market price and no recent move on the plan.
 *
 * `cachedOnly` (the bot's automatic re-plan after a 6004): no request at
 * all, only a Jupiter price and a pool move read in the last 20 s; without
 * one, the market price is unknown and the move is left out. */
export async function openingReviewChecks(
  args: {
    wallet: string;
    network: string;
    pool: CheckedPool;
    activeId: number;
    slot?: number;
    settings: OpeningSettings;
    now?: number;
    /** The pool's address: its recent move is read only with it. */
    address?: string;
  },
  io: {
    prices?: MarketPrices;
    read?: (mints: string[]) => Promise<MarketPrices>;
    rules?: Parameters<typeof recentExitCheck>[5];
    move?: (address: string) => Promise<number | undefined>;
    /** Who holds the depth below the price (lp-concentration.ts), read by
     * the plan's own pool client; absent = not read. */
    depth?: () => Promise<Details>;
    timeoutMs?: number;
    cutoff?: Promise<void>;
    cachedOnly?: boolean;
  } = {},
): Promise<Details> {
  const timeoutMs = io.timeoutMs ?? CHECK_TIMEOUT_MS;
  const cutoff = io.cutoff;
  const read = io.cachedOnly
    ? async (mints: string[]) => cachedJupiterPrices(mints)
    : io.read;
  const move = io.cachedOnly
    ? async (address: string) => cachedRecentMove(address)
    : io.move;
  const depth = io.cachedOnly
    ? Promise.resolve(
        (args.address && cachedDepth(args.address)) || ({} as Details),
      )
    : io.depth
      ? within(io.depth(), timeoutMs, {} as Details, cutoff)
      : Promise.resolve({} as Details);
  const [price, exit, moved, holders] = await Promise.all([
    args.settings.marketPriceOff
      ? ({} as Details)
      : marketPriceCheck(args.pool, args.activeId, args.slot, {
          network: args.network,
          prices: io.prices,
          read,
          timeoutMs,
          cutoff,
        }).catch(
          (error) => (
            logSwallowed("opening-checks-io:openingReviewChecks#1", error),
            { marketPriceUnavailable: true }
          ),
        ),
    // Store reads only, bounded all the same: a slow store never holds the
    // plan, and a failed read leaves the warning out.
    within(
      recentExitCheck(
        args.wallet,
        args.network,
        args.pool,
        args.settings.recentExitHours,
        args.now ?? Date.now(),
        io.rules,
      ),
      timeoutMs,
      {} as Details,
      cutoff,
    ),
    args.settings.marketPriceOff
      ? ({} as Details)
      : recentMoveCheck(args.address, {
          network: args.network,
          read: move,
          timeoutMs,
          cutoff,
        }).catch(
          (error) => (
            logSwallowed("opening-checks-io:openingReviewChecks#2", error),
            {}
          ),
        ),
    depth,
  ]);
  return {
    ...tokenExtensionCheck(args.pool),
    ...tokenFreezeCheck(args.pool),
    ...price,
    ...exit,
    ...moved,
    ...holders,
  };
}
/** The checks of a plan, started before its build: `settle` waits at most
 * `graceMs` more for them (the build already took its time), so a slow
 * provider never holds the plan past that. */
export function startOpeningReviewChecks(
  ...[args, io = {}]: Parameters<typeof openingReviewChecks>
) {
  let release: () => void = () => {};
  const cutoff = new Promise<void>((resolve) => (release = resolve));
  const result = openingReviewChecks(args, { ...io, cutoff });
  return {
    async settle(graceMs = OPENING_CHECK_GRACE_MS): Promise<Details> {
      const timer = setTimeout(release, graceMs);
      timer.unref?.();
      try {
        return await result;
      } finally {
        clearTimeout(timer);
        release();
      }
    },
  };
}

/** Slot of the pool client's last read of the clock, when it has one. */
export function clockSlot(client: {
  clock?: { slot?: { toString(): string } };
}) {
  const slot = Number(client.clock?.slot?.toString());
  return Number.isSafeInteger(slot) && slot >= 0 ? slot : undefined;
}

/** "🛡 Limites de entrada" of an opening or an add, judged when its plan is
 * built (execution.ts: every path that opens or adds, the bot's fast mode
 * included; never an exit or a follower's move). All off: nothing is read.
 * A limit broken refuses the plan with its reason; one that could not be
 * checked (a slow or failing index or token read: unknown, never "fine")
 * refuses only with `blockUnknown`, else it goes on the plan and the review
 * says so. */
export async function entryLimitCheck(
  pool: { address: string; x: Token; y: Token },
  settings: OpeningSettings,
  io: {
    index?: (address: string) => Promise<Pool | null | undefined>;
    insights?: (mints: string[]) => Promise<Map<string, TokenInsight>>;
    timeoutMs?: number;
  } = {},
): Promise<Details> {
  if (!entryLimitsOn(settings)) return {};
  const timeoutMs = io.timeoutMs ?? CHECK_TIMEOUT_MS;
  const tokens = [pool.x, pool.y].filter(
    (token, i, all) =>
      !MAJOR_MINTS.includes(token.mint) &&
      all.findIndex((other) => other.mint === token.mint) === i,
  );
  const needsTokens =
    !!settings.blockAuthorities || settings.maxTopHoldersPercent !== undefined;
  const needsIndex =
    settings.minTvlUsd !== undefined || !!settings.blockFlagged;
  const [index, insights] = await Promise.all([
    needsIndex
      ? within(
          (io.index ?? defaultIndex)(pool.address),
          timeoutMs,
          undefined as Pool | null | undefined,
        )
      : undefined,
    needsTokens && tokens.length
      ? within(
          (io.insights ?? defaultInsights)(tokens.map((t) => t.mint)),
          timeoutMs,
          undefined as Map<string, TokenInsight> | undefined,
        )
      : new Map<string, TokenInsight>(),
  ]);
  const facts: EntryFacts = {
    index:
      index === null || index === undefined
        ? index
        : {
            tvl: index.tvl,
            blacklisted: !!index.blacklisted,
            // A low organic score backs a high turnover as wash trading,
            // as in the scanner (when the token limits read Jupiter).
            // With the pool client's mint read: a permanent delegate is
            // suspect as in the scanner.
            suspect: poolQualityFlags(
              withPoolExtensions(index, pool),
              Date.now(),
              {
                lowOrganic: tokens
                  .filter((token) =>
                    lowOrganicToken(token, insights?.get(token.mint)),
                  )
                  .map((token) => token.symbol),
              },
            )
              .filter((flag) => flag.level === "suspect")
              .map((flag) => flag.label),
          },
    // Always judged on what the pool client's own mint read (poolInfo)
    // knows, which needs no request: a slow or failing Jupiter read
    // (insights undefined) leaves unknown only what Jupiter alone tells.
    tokens: tokens.map((token) => {
      const insight = insights?.get(token.mint);
      // On chain wins over Jupiter's audit; the token's own freeze flag
      // (an index record) stands when neither says.
      const mintActive =
        token.authorities?.mint ??
        (insight?.mintAuthorityDisabled === undefined
          ? undefined
          : !insight.mintAuthorityDisabled);
      const freezeOff =
        insight?.freezeAuthorityDisabled ?? token.freezeAuthorityDisabled;
      const freezeActive =
        token.authorities?.freeze ??
        (freezeOff === undefined ? undefined : !freezeOff);
      const risk = token.mintRisk;
      return {
        symbol: token.symbol,
        ...(mintActive !== undefined ? { mintActive } : {}),
        ...(freezeActive !== undefined ? { freezeActive } : {}),
        ...(risk
          ? {
              delegateActive: !!risk.permanentDelegate,
              pauseActive: !!(risk.pauseAuthority || risk.paused),
              defaultFrozen: !!risk.defaultFrozen,
            }
          : {}),
        // Read but not decoded: a delegate or a pause may be there.
        ...(token.mintRiskUnknown ? { extensionsUnknown: true } : {}),
        ...(insight?.topHoldersPercent !== undefined
          ? { topHoldersPercent: insight.topHoldersPercent }
          : {}),
      };
    }),
  };
  const { blocked, unknown } = entryLimitVerdict(settings, facts);
  if (blocked.length)
    throw new RefusalError("limit", entryLimitRefusal(blocked));
  return unknown.length ? { entryLimitsUnknown: unknown.join(", ") } : {};
}
/** The index record with the Token-2022 extensions the pool client read. */
function withPoolExtensions(index: Pool, pool: { x: Token; y: Token }) {
  if (!pool.x.mintRisk && !pool.y.mintRisk) return index;
  // The pool's own tokens stand for a record without them.
  const add = (token: Token | undefined, own: Token) => {
    if (!token) return own;
    const read = [pool.x, pool.y].find((t) => t.mint === token.mint);
    return read?.mintRisk ? { ...token, mintRisk: read.mintRisk } : token;
  };
  return { ...index, x: add(index.x, pool.x), y: add(index.y, pool.y) };
}
const EXTENSION_NAMES: Record<string, string> = {
  delegate: "delegado permanente",
  paused: "pausado pelo emissor",
  pausable: "pausável pelo emissor",
  hook: "transfer hook",
  frozen: "contas nascem congeladas",
  "non-transferable": "intransferível",
};
/** The pair's risky Token-2022 extensions (permanent delegate, pause,
 * active transfer hook, frozen accounts, non-transferable) for the review,
 * from the mint accounts the pool client already read: no request. Majors
 * are not judged; a token whose mint was not read says nothing. */
export function tokenExtensionCheck(pool: CheckedPool): Details {
  const risks = [pool.x, pool.y]
    .filter(
      (t, i, all) =>
        !MAJOR_MINTS.includes(t.mint) &&
        all.findIndex((o) => o.mint === t.mint) === i,
    )
    .flatMap((t) =>
      riskyExtensionKinds(t.mintRisk).map(
        (kind) =>
          `${EXTENSION_NAMES[kind]} · ${t.symbol ?? t.mint.slice(0, 5)}`,
      ),
    );
  return risks.length ? { tokenExtensionRisks: risks.join(", ") } : {};
}
/** The pair's tokens with a live freeze authority on chain (the mint
 * accounts the pool client read) for the review, whatever the 🛡 limit:
 * the issuer can freeze the owner's account or the pool's reserve, so the
 * ⚡ Modo rápido stops there. A live mint authority alone says nothing here
 * (most LSTs and wrapped tokens keep one; Jupiter's audit and the limit
 * judge it). Majors are not judged; a mint not read says nothing. */
export function tokenFreezeCheck(pool: CheckedPool): Details {
  const frozen = [pool.x, pool.y]
    .filter(
      (t, i, all) =>
        !MAJOR_MINTS.includes(t.mint) &&
        all.findIndex((o) => o.mint === t.mint) === i &&
        t.authorities?.freeze,
    )
    .map((t) => t.symbol ?? t.mint.slice(0, 5));
  return frozen.length ? { tokenFreezeRisks: frozen.join(", ") } : {};
}
const defaultIndex = async (address: string) =>
  (await import("./pool-warnings")).poolIndexRecord(address);
/** The Jupiter token read (the scanner's own cache); no insight for a mint
 * is unknown. */
async function defaultInsights(mints: string[]) {
  const { tokenMarketCaps } = await import("./token-market");
  const caps = await tokenMarketCaps(mints);
  return new Map(
    caps.flatMap((cap) => (cap.insight ? [[cap.mint, cap.insight]] : [])) as [
      string,
      TokenInsight,
    ][],
  );
}

/** Rent of the pool accounts an opening's (or an add's) instructions
 * create: bin arrays and the bitmap extension. Neither comes back: they
 * belong to the pool and no instruction closes them (the position's own
 * rent returns on its close, and is not counted). Their initialization is
 * idempotent, and the SDK's chunked deposits (every add; a wide, parallel
 * or Spot+Bid-Ask opening) carry it for each bin array of the range, made
 * or not: only an account `read` (the RPC, confirmed) does not have yet
 * is new. */
export async function newAccountRent(
  transactions: Pick<Transaction, "instructions">[],
  program: PublicKey,
  decode: (data: Buffer) => { name: string } | null,
  read: (keys: PublicKey[]) => Promise<readonly unknown[]>,
) {
  const accounts = new Map<string, PublicKey | undefined>();
  let bitmap: string | undefined;
  for (const tx of transactions)
    for (const ix of tx.instructions) {
      if (!ix.programId.equals(program)) continue;
      let name: string | undefined;
      try {
        name = decode(ix.data)?.name;
      } catch {
        continue;
      }
      if (
        name !== "initializeBinArray" &&
        name !== "initializeBinArrayBitmapExtension"
      )
        continue;
      const key = ix.keys[1]?.pubkey;
      // Without its account the instruction proves nothing exists: new.
      const id = key?.toBase58() ?? `#${accounts.size}`;
      accounts.set(id, key);
      if (name === "initializeBinArrayBitmapExtension") bitmap = id;
    }
  const keys = [...accounts.values()].filter((key) => key !== undefined);
  // One read, and only when something may be created.
  const found = keys.length ? await read(keys) : [];
  if (found.length !== keys.length)
    throw new Error(
      "O RPC retornou dados incompletos para o aluguel das contas novas.",
    );
  const existing = new Set(
    keys.filter((_, index) => found[index]).map((key) => key.toBase58()),
  );
  const created = [...accounts.keys()].filter((id) => !existing.has(id));
  const binArrays = created.filter((id) => id !== bitmap).length;
  const newBitmap = bitmap !== undefined && created.includes(bitmap);
  const lamports =
    BigInt(binArrays) * BigInt(BIN_ARRAY_FEE_BN.toString()) +
    (newBitmap ? BigInt(BIN_ARRAY_BITMAP_FEE_BN.toString()) : 0n);
  return { binArrays, bitmap: newBitmap, lamports };
}
/** DLMM instructions that put liquidity in the position. */
const DEPOSIT_INSTRUCTION = /^(addLiquidity|rebalanceLiquidity$)/;
/** Transactions of an opening's (or an add's) plan that deposit: only these
 * can land apart from one another with the price moved between them (a
 * setup transaction, such as the position's or a bin array's creation,
 * deposits nothing; a move after it fails the deposit, never splits it). */
export function depositTransactionCount(
  transactions: Pick<Transaction, "instructions">[],
  program: PublicKey,
  decode: (data: Buffer) => { name: string } | null,
) {
  return transactions.filter((tx) =>
    tx.instructions.some((ix) => {
      if (!ix.programId.equals(program)) return false;
      try {
        return DEPOSIT_INSTRUCTION.test(decode(ix.data)?.name ?? "");
      } catch {
        return false;
      }
    }),
  ).length;
}

/** The panel's deposit step, before any plan: the same checks over the
 * pool as it is now. `paid`: the session may spend the owner's Jupiter key
 * (terminal-handlers, paidKeysAllowed); otherwise the market price is not
 * looked up. */
export async function openingCheckPreview(
  wallet: string,
  address: string,
  options: { paid: boolean },
) {
  const { network, poolClient, poolInfo } = await import("./meteora");
  const client = await poolClient(address);
  const [info, settings] = await Promise.all([
    poolInfo(address, client),
    readOpeningSettings(wallet),
  ]);
  const now = Date.now();
  return openingCheckLines(
    await openingReviewChecks(
      {
        wallet,
        network,
        pool: info,
        activeId: client.lbPair.activeId,
        slot: clockSlot(client),
        settings,
        now,
      },
      options.paid ? {} : { read: async () => ({}) },
    ),
    now,
  );
}
