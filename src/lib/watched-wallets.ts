import { serverEnv } from "./runtime-config";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { get, list, put, remove } from "./store";
import { indexed, network, portfolio, rpc } from "./meteora";
import { closedPositionPnl, positionHistory } from "./position-pnl";
import { quoteOfPool } from "./quote";
import { historyFingerprint } from "./closed-history-cache";
import { readJson } from "./read-json";
import {
  SMART_POSITION_KIND,
  SMART_STATE_KIND,
  SMART_WALLET_LIMIT,
  type SmartPositionDetail,
} from "./smart-wallet-view";
import { OUTSIDE_WALLET_LIMIT } from "./outside-wallet";
import { withRpcBackgroundPriority } from "./rpc-scheduler";
import type {
  WatchedWallet,
  WalletHistoryPool,
  WalletHistoryPage,
  WalletClosedPosition,
  WalletPositionEvent,
} from "./types";
import { logSwallowed } from "./diagnostic-log";

const address = z
  .string()
  .trim()
  .max(44)
  .transform((value, ctx) => {
    try {
      return new PublicKey(value).toBase58();
    } catch {
      ctx.addIssue({ code: "custom", message: "Endereço Solana inválido." });
      return z.NEVER;
    }
  });
export const watchWalletSchema = z.discriminatedUnion("command", [
  z
    .object({
      command: z.literal("save"),
      address,
      label: z
        .string()
        .trim()
        .min(1, "Informe um nome para a carteira.")
        .max(60),
      /** Smart wallet (smart-wallets.ts); absent keeps what it was. */
      smart: z.boolean().optional(),
      /** Shown on the Painel and in Telegram (outside-wallet.ts); absent
       * keeps what it was. */
      panel: z.boolean().optional(),
    })
    .strict(),
  z.object({ command: z.literal("remove"), address }).strict(),
]);
const owner = () => `local-watchlist:${network}`;
/** Owner of the watchlist records (and of the smart wallets' ones). */
export const watchlistOwner = owner;
const id = (wallet: string) => `${network}:${wallet}`;
const publicPortfolios = new Map<
  string,
  { until: number; data: Awaited<ReturnType<typeof portfolio>> }
>();
const publicPending = new Map<
  string,
  Promise<Awaited<ReturnType<typeof portfolio>>>
>();
/** `paid: false` (requests outside the vault's sessions) never spends the
 * owner's Jupiter key: chain data only, cached apart from the paid read. */
export async function publicWalletPortfolio(
  wallet: string,
  options: { paid: boolean },
) {
  wallet = address.parse(wallet);
  const paid = options.paid;
  const key = historyFingerprint([
    network,
    serverEnv().METEORA_DATA_URL,
    rpc().rpcEndpoint,
    wallet,
    paid ? "paid" : "free",
  ]);
  const cached = publicPortfolios.get(key);
  if (cached && cached.until > Date.now()) return cached.data;
  const current = publicPending.get(key);
  if (current) return current;
  if (publicPending.size >= 4)
    throw new Error(
      "Consultas de carteiras em andamento. Tente novamente em alguns segundos.",
    );
  const pending = portfolio(wallet, false, { paid });
  publicPending.set(key, pending);
  try {
    const data = await pending;
    publicPortfolios.set(key, { until: Date.now() + 10000, data });
    if (publicPortfolios.size > 20)
      publicPortfolios.delete(publicPortfolios.keys().next().value!);
    return data;
  } finally {
    if (publicPending.get(key) === pending) publicPending.delete(key);
  }
}
export async function watchedWallets(): Promise<WatchedWallet[]> {
  return list<WatchedWallet>("watched-wallet", owner());
}
/** A saved wallet shown in Telegram (outside-wallet.ts), read behind every
 * read of the owner's own; the Painel reads it by its own route. */
export const readOutsideWallet = (address: string) =>
  withRpcBackgroundPriority(() =>
    publicWalletPortfolio(address, { paid: true }),
  );
/** What a wallet leaves behind when it stops being smart: its last read and
 * the ranges read for it. Its events stay, hidden while it is not smart. */
export async function forgetSmartWallet(wallet: string) {
  await remove(SMART_STATE_KIND, id(wallet));
  for (const detail of await list<SmartPositionDetail>(
    SMART_POSITION_KIND,
    owner(),
  ))
    if (detail.wallet === wallet)
      await remove(SMART_POSITION_KIND, id(detail.position));
}
export async function changeWatchedWallet(raw: unknown) {
  const input = watchWalletSchema.parse(raw);
  const previous = await get<WatchedWallet>(
    "watched-wallet",
    id(input.address),
    owner(),
  );
  if (input.command === "remove") {
    await remove("watched-wallet", id(input.address));
    if (previous?.smart) await forgetSmartWallet(input.address);
  } else {
    const all = await watchedWallets();
    if (!previous && all.length >= 100)
      throw new Error("Limite de 100 carteiras acompanhadas.");
    const smart = input.smart ?? previous?.smart ?? false;
    if (
      smart &&
      !previous?.smart &&
      all.filter((w) => w.smart).length >= SMART_WALLET_LIMIT
    )
      throw new Error(`Limite de ${SMART_WALLET_LIMIT} smart wallets.`);
    const panel = input.panel ?? previous?.panel ?? false;
    if (
      panel &&
      !previous?.panel &&
      all.filter((w) => w.panel).length >= OUTSIDE_WALLET_LIMIT
    )
      throw new Error(
        `Limite de ${OUTSIDE_WALLET_LIMIT} carteiras de fora no Painel. Tire uma para mostrar esta.`,
      );
    const now = new Date().toISOString();
    await put("watched-wallet", id(input.address), owner(), {
      address: input.address,
      label: input.label,
      ...(smart ? { smart: true } : {}),
      ...(panel ? { panel: true } : {}),
      createdAt: previous?.createdAt || now,
      updatedAt: now,
    } satisfies WatchedWallet);
    if (previous?.smart && !smart) await forgetSmartWallet(input.address);
  }
  return { wallets: await watchedWallets() };
}
const numeric = z
  .union([z.number(), z.string().trim().min(1)])
  .transform(Number)
  .refine(Number.isFinite);
const optionalNumeric = numeric.nullish();
const poolSchema = z.object({
  poolAddress: address,
  tokenXMint: address,
  tokenYMint: address,
  tokenX: z.string(),
  tokenY: z.string(),
  binStep: numeric,
  baseFee: numeric,
  pnlUsd: optionalNumeric,
  pnlSol: optionalNumeric,
  totalDeposit: optionalNumeric,
  totalWithdrawal: optionalNumeric,
  totalFee: optionalNumeric,
  lastClosedAt: z.number().int().nonnegative().nullish(),
});
export function parseWalletHistory(raw: unknown): WalletHistoryPage {
  const data = z
    .object({
      pools: z.array(poolSchema).max(50),
      page: z.number().int().positive(),
      hasNext: z.boolean(),
      totalCount: z.number().int().nonnegative(),
    })
    .parse(raw);
  return {
    pools: data.pools.map((p) => ({
      address: p.poolAddress,
      name: `${p.tokenX}-${p.tokenY}`,
      tokenX: p.tokenXMint,
      tokenY: p.tokenYMint,
      symbolX: p.tokenX,
      symbolY: p.tokenY,
      binStep: p.binStep,
      baseFee: p.baseFee,
      pnlUsd: p.pnlUsd ?? undefined,
      pnlSol: p.pnlSol ?? undefined,
      depositsUsd: p.totalDeposit ?? undefined,
      withdrawalsUsd: p.totalWithdrawal ?? undefined,
      feesUsd: p.totalFee ?? undefined,
      lastClosedAt: p.lastClosedAt
        ? new Date(p.lastClosedAt * 1000).toISOString()
        : undefined,
    })),
    page: data.page,
    hasNext: data.hasNext,
    totalPools: data.totalCount,
    updatedAt: new Date().toISOString(),
  };
}
function assertMainnet() {
  if (network !== "mainnet-beta")
    throw new Error("O histórico público indexado está disponível na Mainnet.");
}
const walletHistoryPending = new Map<string, Promise<WalletHistoryPage>>();
export async function walletHistory(
  wallet: string,
  page: number,
): Promise<WalletHistoryPage> {
  assertMainnet();
  page = z.number().int().min(1).max(10000).parse(page);
  wallet = address.parse(wallet);
  const base = serverEnv().METEORA_DATA_URL;
  const key = historyFingerprint([
    "wallet-history-v1",
    network,
    base,
    wallet,
    page,
    20,
    365,
  ]);
  let pending = walletHistoryPending.get(key);
  if (!pending) {
    pending = (async () => {
      // A numbered page can move when a newly closed pool appears. Its cache
      // belongs to the current head, not merely to the requested page number.
      const head = page === 1 ? undefined : await walletHistory(wallet, 1);
      const boundary = head
        ? historyFingerprint({
            pools: head.pools,
            totalPools: head.totalPools,
            hasNext: head.hasNext,
          })
        : undefined;
      const saved = await get<{ raw: unknown; at: number; boundary?: string }>(
        "wallet-history-page",
        key,
        wallet,
      ).catch(
        (error) => (
          logSwallowed("watched-wallets:walletHistory#1", error),
          null
        ),
      );
      if (
        saved &&
        saved.at <= Date.now() &&
        Date.now() - saved.at < 20000 &&
        saved.boundary === boundary
      ) {
        try {
          const parsed = parseWalletHistory(saved.raw);
          if (
            parsed.page === page &&
            (!head || parsed.totalPools === head.totalPools)
          )
            return { ...parsed, updatedAt: new Date(saved.at).toISOString() };
        } catch (error) {
          logSwallowed("watched-wallets:walletHistory#2", error);
          /* An invalid persisted page is fetched again. */
        }
      }
      const query = new URLSearchParams({
        user: wallet,
        page: String(page),
        page_size: "20",
        days_back: "365",
      });
      const raw = await readJson(`${base}/portfolio?${query}`, {
        timeoutMs: 10000,
      });
      const parsed = parseWalletHistory(raw);
      if (
        parsed.page !== page ||
        (head && parsed.totalPools !== head.totalPools) ||
        new Set(parsed.pools.map((pool) => pool.address)).size !==
          parsed.pools.length ||
        (parsed.hasNext && !parsed.pools.length)
      )
        throw new Error(
          "O histórico mudou durante a paginação. Atualize novamente.",
        );
      await put("wallet-history-page", key, wallet, {
        raw,
        at: Date.now(),
        boundary,
      }).catch((error) => {
        logSwallowed("watched-wallets:walletHistory#3", error);
      });
      return parsed;
    })();
    walletHistoryPending.set(key, pending);
  }
  try {
    return structuredClone(await pending);
  } finally {
    if (walletHistoryPending.get(key) === pending)
      walletHistoryPending.delete(key);
  }
}
export async function walletClosedPositions(
  wallet: string,
  pool: string,
): Promise<{ positions: WalletClosedPosition[] }> {
  assertMainnet();
  wallet = address.parse(wallet);
  pool = address.parse(pool);
  const [history, metadata] = await Promise.all([
    positionHistory(wallet, pool, "closed"),
    indexed<{
      address: string;
      name: string;
      tvl?: number;
      token_x: { address: string; symbol: string };
      token_y: { address: string; symbol: string };
      pool_config: { bin_step: number; base_fee_pct: number };
    }>(`/pools/${pool}`),
  ]);
  if (history.message) throw new Error(history.message);
  if (
    metadata.address !== pool ||
    (history.rows.size &&
      (history.tokenX !== metadata.token_x.address ||
        history.tokenY !== metadata.token_y.address))
  )
    throw new Error("Histórico da pool ainda não reconciliado.");
  const info: WalletHistoryPool = {
    address: pool,
    name: metadata.name,
    tokenX: metadata.token_x.address,
    tokenY: metadata.token_y.address,
    symbolX: metadata.token_x.symbol,
    symbolY: metadata.token_y.symbol,
    binStep: metadata.pool_config.bin_step,
    baseFee: metadata.pool_config.base_fee_pct,
    tvl:
      typeof metadata.tvl === "number" &&
      Number.isFinite(metadata.tvl) &&
      metadata.tvl >= 0
        ? metadata.tvl
        : undefined,
  };
  const quote = quoteOfPool({
    mintX: info.tokenX,
    mintY: info.tokenY,
    symbolX: info.symbolX,
  });
  return {
    positions: [...history.rows.values()]
      .map((row) => {
        const pnl = closedPositionPnl(row, undefined, quote);
        // A gross /pnl aggregate cannot distinguish new funding from an
        // internal remove+redeposit. Keep the absolute result (internal flows
        // cancel), without presenting a misleading return on invested capital.
        // Do not fetch thousands of historical event lists in this overview.
        if (pnl.status !== "unavailable") {
          pnl.status = "partial";
          pnl.usdPercent = undefined;
          pnl.usdHistoricalPercent = undefined;
          pnl.solPercent = undefined;
          pnl.depositsUsd = undefined;
          pnl.depositsSol = undefined;
          pnl.withdrawalsUsd = undefined;
          pnl.withdrawalsSol = undefined;
          pnl.reason =
            "O lucro absoluto usa os fluxos históricos. Aportes e percentuais aguardam a conferência individual de redistribuições internas desta carteira.";
        }
        return { address: row.positionAddress, pool: info, pnl };
      })
      .sort((a, b) =>
        (b.pnl.closedAt || "").localeCompare(a.pnl.closedAt || ""),
      ),
  };
}
const quantity = z
  .string()
  .refine(
    (value) =>
      value.trim().length > 0 &&
      Number.isFinite(Number(value)) &&
      Number(value) >= 0,
  );
export function parseWalletEvents(
  raw: unknown,
  wallet: string,
  pool: string,
  position: string,
): WalletPositionEvent[] {
  const data = z
    .object({
      events: z
        .array(
          z.object({
            signature: z.string().min(1),
            ixIndex: z.number().int().nonnegative(),
            eventType: z.enum(["add", "remove", "claim_fee", "claim_reward"]),
            positionAddress: z.string(),
            poolAddress: z.string(),
            userAddress: z.string(),
            blockTime: z.number().int().nonnegative(),
            tokenX: z.string(),
            tokenY: z.string(),
            amountX: quantity,
            amountY: quantity,
            totalUsd: numeric,
          }),
        )
        .max(10000),
    })
    .parse(raw);
  const seen = new Set<string>();
  return data.events
    .filter((e) => {
      const key = `${e.signature}:${e.ixIndex}:${e.eventType}`;
      if (
        e.userAddress !== wallet ||
        e.poolAddress !== pool ||
        e.positionAddress !== position ||
        seen.has(key)
      )
        return false;
      seen.add(key);
      return true;
    })
    .map((e) => ({
      signature: e.signature,
      ixIndex: e.ixIndex,
      action: e.eventType,
      // Events can use milliseconds; portfolio/PnL timestamps use seconds.
      timestamp: new Date(
        e.blockTime >= 1e12 ? e.blockTime : e.blockTime * 1000,
      ).toISOString(),
      amountX: e.amountX,
      amountY: e.amountY,
      tokenX: e.tokenX,
      tokenY: e.tokenY,
      usd: e.totalUsd,
    }))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}
export async function walletPositionEvents(
  wallet: string,
  pool: string,
  position: string,
) {
  assertMainnet();
  wallet = address.parse(wallet);
  pool = address.parse(pool);
  position = address.parse(position);
  return {
    events: parseWalletEvents(
      await indexed(`/positions/${position}/historical`),
      wallet,
      pool,
      position,
    ),
  };
}
