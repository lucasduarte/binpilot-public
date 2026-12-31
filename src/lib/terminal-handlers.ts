import { categoryMints } from "./scanner-category-source";
import { join } from "node:path";
import { dataDirectory } from "./engine-control";
/** Terminal API handlers (GET/POST on /api/terminal/*).
 *
 * Executed only by the engine process (scripts/engine.ts), through the
 * node:http adapter in engine-http.ts. The Next.js route at
 * src/app/api/terminal/[...path]/route.ts is a thin proxy to the engine and
 * never runs this module: Next must not hold vault keys or sign. */
import {
  defaultEntryStore,
  entryBookOrEmpty,
  withOperationEntries,
  withOperationEntry,
  withPositionEntries,
} from "@/lib/position-entry-store";
import { applyClosedEntry } from "@/lib/position-entry";
import { withPositionUnits } from "@/lib/position-unit-store";
import { positionEntryView } from "@/lib/position-entry-io";
import { tokenRisks } from "@/lib/token-risk";
import type { TokenSentiment } from "@/lib/token-sentiment";
import {
  rpcSchedulerStatus,
  withRpcExecutionPriority,
  withRpcMonitorPriority,
} from "@/lib/rpc-scheduler";
import { rpcCreditsView } from "@/lib/rpc-credits";
import { v1Sampler } from "./transaction-v1-sample";
import { searchScannerPools, searchTokenListPools } from "@/lib/scanner-search";
import {
  CATEGORY_MIN_TVL,
  WATCHLIST_LIMIT,
  isScannerCategory,
  isScannerTab,
  tokenListMode,
} from "@/lib/scanner-categories";
import { isPoolSort } from "@/lib/pool-volume";
import { NextRequest, NextResponse } from "next/server";
import { serverServicesSnapshot } from "@/lib/server-services";
import { cookies } from "@/lib/request-context";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { notePanelRequest, requestSummary } from "./panel-log";
import { randomBytes } from "node:crypto";
import {
  createOperationsView,
  operationsViewFile,
  enrichOperationsPnl,
} from "@/lib/operations-view";
import {
  session,
  sameOrigin,
  challenge,
  authenticate,
  sessionDigest,
  sessionMode,
  sessionGrant,
  revokeSession,
  assertElevated,
  sessionElevated,
} from "@/lib/auth";
import { ForbiddenError, HttpError, NotFoundError } from "@/lib/http-errors";
import { dualPanelWorld, enginePanelDeps } from "@/lib/auto-grid-dual-panel";
import { errorResponse } from "@/lib/api-errors";
import {
  vaultStatus,
  requireLoopback,
  assertVaultUnlocked,
} from "@/lib/server-wallet";
import { engineRuntime } from "@/lib/engine-state";
import { isRecoveryActive } from "@/lib/operation-recovery";
import { enrichClosedOperations } from "@/lib/position-pnl";
import { enrichCycleOperations } from "@/lib/cycle-pnl";
import { requestClosureCheck } from "@/lib/rule-closure-signal";
import { listPositionExits } from "@/lib/position-exit";
import { connectionHealth } from "@/lib/connection-health";
import { readAddressKind } from "@/lib/address-kind";
import { feesInRangeView } from "@/lib/fees-above-engine";
import {
  indexedPoolMetrics,
  poolInfo,
  poolClient,
  mintExtensions,
  rpc,
  portfolio,
  network,
  maxInitialBins,
} from "@/lib/meteora";
import { reconcile, allOperations } from "@/lib/execution";
import { filterLedger, ledgerWindowParam } from "@/lib/ledger-filter";
import { get, list, auditEvents, entries } from "@/lib/store";
import {
  NOTIFICATION_HISTORY_KIND,
  noticeHistoryView,
} from "@/lib/notification-history";
import { auditContext } from "@/lib/audit-context";
import { withHistoryOrigin } from "@/lib/history-capture";
import {
  openingCheckPreview,
  readOpeningSettings,
} from "@/lib/opening-checks-io";
import { listRangeFollowers } from "@/lib/range-follow";
import { csv } from "@/lib/math";
import { tokenMetadata } from "@/lib/token-images";
import { tokenMarketCaps } from "@/lib/token-market";
import { poolSparklines, sparklineAddresses } from "@/lib/pool-sparkline";
import { candleFrame, poolCandles, poolLifeCandles } from "@/lib/pool-candles";
import { poolFees as poolFeeHistory } from "@/lib/pool-fee-history";
import { simulatorInput, simulatorPoolBins } from "@/lib/simulator-data";
import { poolDepth } from "@/lib/pool-depth";
import { poolVolatility } from "@/lib/pool-volatility";
import { poolWarnings } from "@/lib/pool-warnings";
import {
  TRIGGER_ADVICE_KIND,
  type TriggerAdviceRecord,
} from "@/lib/trigger-advice";
import type { TriggerAdviceView } from "@/lib/trigger-advice-view";
import { readVolumeAlert } from "@/lib/volume-alert";
import { maskRpcNode, savedRpcNodes } from "@/lib/rpc-nodes";
import { readWalletTokens } from "@/lib/wallet-sweep-io";
import {
  requestedMints,
  walletTokenBalances,
} from "@/lib/wallet-token-balances";
import { USDC_MINT } from "@/lib/quote";
import {
  watchedWallets,
  changeWatchedWallet,
  walletHistory,
  walletClosedPositions,
  walletPositionEvents,
  publicWalletPortfolio,
} from "@/lib/watched-wallets";
import { smartWalletsView } from "@/lib/smart-wallets";
import type { Operation, AlertRule, IntegrationSettings } from "@/lib/types";
import { integrationSettingsStatus } from "@/lib/runtime-config";
import {
  observeClosedOperationsForSafety,
  observePortfolioForSafety,
} from "@/lib/automation-safety";
import {
  assertOwnerSession,
  json,
  type PostArgs,
  vaultView,
  safetyView,
  settingsView,
  usdcWorldView,
} from "./terminal-handlers-common";
import { postVault } from "./terminal-handlers-vault";
import { postSettings, postPreferences } from "./terminal-handlers-settings";
import { postRules } from "./terminal-handlers-rules";
import { postRangeFollow } from "./terminal-handlers-range-follow";
import { postPlans, postOperation } from "./terminal-handlers-operations";

/** How long a pool read waits for the index's TVL, volume and fees. */
const POOL_INDEX_WAIT_MS = 2500;

/** The wallet's USDC (associated account) in US$, or null when unreadable. */
async function walletUsdcBalance(wallet: string): Promise<number | null> {
  try {
    const { holdings } = await readWalletTokens(wallet);
    const usdc = holdings.find((h) => h.mint === USDC_MINT);
    return usdc ? Number(usdc.amountAtomic) / 10 ** usdc.decimals : 0;
  } catch {
    return null;
  }
}
/** An external-wallet session sees configured flags, not the owner's
 * Telegram account, phone hint or RPC hosts. */
function externalSettingsView(
  view: Awaited<ReturnType<typeof settingsView>>,
): IntegrationSettings {
  const commands = view.telegramCommands;
  return {
    ...view,
    rpcHost: "",
    backupRpcHosts: [],
    bundleSimulationHost: "",
    ...(commands
      ? {
          telegramCommands: {
            enabled: commands.enabled,
            botConfigured: commands.botConfigured,
            phoneConfigured: commands.phoneConfigured,
            paired: commands.paired,
          },
        }
      : {}),
  };
}
/** The paid Jupiter key serves the vault's sessions. A request without a
 * session never spends it; an external-wallet session only on a computer
 * without a vault (no owner's quota for its automations to protect). */
async function paidKeysAllowed() {
  let wallet: string;
  try {
    wallet = await session();
  } catch {
    return false;
  }
  if ((await sessionMode()) === "external") return !vaultStatus().configured;
  try {
    assertVaultUnlocked(await sessionGrant(), wallet);
    return true;
  } catch {
    return false;
  }
}
type Context = { params: Promise<{ path: string[] }> };
const operationsView = createOperationsView({
  persist: operationsViewFile(() =>
    join(dataDirectory(), "operations-view.json"),
  ),
});
let slowOperationsNotedAt = -Infinity;
/** A slow GET /operations is said in the engine log (once a minute at most),
 * with where its time went and how many closes' PnL was computed again. */
function noteSlowOperations(
  totalMs: number,
  observedMs: number,
  count: number,
  pnl: { recomputed: number; cached: number; refreshing: number },
) {
  if (totalMs < 3000 || Date.now() - slowOperationsNotedAt < 60_000) return;
  slowOperationsNotedAt = Date.now();
  const closes = pnl.recomputed + pnl.cached;
  console.warn(
    `[terminal] Lista de operações lenta: ${(totalMs / 1000).toFixed(1)} s (${count} operações; leitura e conferência ${(observedMs / 1000).toFixed(1)} s; PnL ${pnl.recomputed ? `de ${pnl.recomputed} de ${closes} fechamentos recalculado em ${((totalMs - observedMs) / 1000).toFixed(1)} s, ${pnl.cached} do cache` : `dos ${closes} fechamentos do cache`}${pnl.refreshing ? `; ${pnl.refreshing} recalculado(s) em segundo plano` : ""}).`,
  );
}
/** The watchlist's mints from "a,b,c": each a valid address, at most
 * WATCHLIST_LIMIT, repeats dropped. */
export function watchlistMints(raw: string) {
  if (raw.length > WATCHLIST_LIMIT * 46)
    throw new Error("Watchlist com tokens demais.");
  const mints = [
    ...new Set(
      raw
        .split(",")
        .map((mint) => mint.trim())
        .filter(Boolean),
    ),
  ];
  if (mints.length > WATCHLIST_LIMIT)
    throw new Error("Watchlist com tokens demais.");
  return mints.map((mint) => new PublicKey(mint).toBase58());
}

function parseJson(text: string, fallback: unknown = {}) {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Corpo da solicitação inválido (JSON).");
  }
}
async function handleGET(request: NextRequest, context: Context) {
  try {
    const { path } = await context.params;
    const url = request.nextUrl;
    if (path[0] === "services" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      let wallet: string | undefined;
      try {
        wallet = await session();
      } catch {
        /* public process health only */
      }
      return json(await serverServicesSnapshot(wallet));
    }
    if (path[0] === "watched-wallets" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      await assertOwnerSession(await session());
      return json({ wallets: await watchedWallets() });
    }
    // The engine's smart wallets monitor writes it; this only reads the store.
    if (path[0] === "smart-wallets" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      await assertOwnerSession(await session());
      return json(await smartWalletsView());
    }
    if (path[0] === "wallet" && path[1] && path[2] === "history") {
      const address = new PublicKey(path[1]).toBase58();
      if (path.length === 3) {
        const page = z.coerce
          .number()
          .int()
          .min(1)
          .max(10000)
          .parse(url.searchParams.get("page") || 1);
        return json(await walletHistory(address, page));
      }
      if (path.length === 4) {
        const closed = await walletClosedPositions(address, path[3]);
        // The indexed history listing a position as closed lets the engine
        // end that position's rules sooner (still with an on-chain check).
        const owner = await session().catch(() => undefined);
        if (owner === address && closed.positions.length)
          requestClosureCheck(
            owner,
            closed.positions.map((p) => p.address),
            { historyClosed: true },
          );
        // The owner's own closes with his "Entrada" (display only); another
        // wallet's history never reads his entries.
        if (owner === address && closed.positions.length) {
          const book = await entryBookOrEmpty(owner, await defaultEntryStore());
          if (Object.keys(book.entries).length)
            return json({
              ...closed,
              positions: closed.positions.map((p) => ({
                ...p,
                pnl: applyClosedEntry(p.pnl, book.entries[p.address]),
              })),
            });
        }
        return json(closed);
      }
      if (path.length === 5)
        return json(await walletPositionEvents(address, path[3], path[4]));
    }
    if (path[0] === "vault" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      return json(await vaultView());
    }
    if (path[0] === "engine" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      const runtime = engineRuntime();
      if (!runtime) throw new HttpError(503, "Engine offline.");
      return json(runtime.status());
    }
    // Public reads: the paid Jupiter source only for the vault's sessions,
    // DexScreener/Raydium otherwise.
    if (path[0] === "token-market")
      return json({
        tokens: await tokenMarketCaps(
          (url.searchParams.get("mints") || "").split(",").filter(Boolean),
          { paid: await paidKeysAllowed() },
        ),
      });
    // The scanner's Trend column: recent closes per pool (cached 60 s).
    if (path[0] === "pool-sparklines")
      return json({
        sparklines: await poolSparklines(
          sparklineAddresses(url.searchParams.get("addresses") || ""),
        ),
      });
    // The Simulador: a pool's candles with volume, fee rates and liquidity
    // per bin (simulator-data.ts); the page runs the strategies itself.
    if (path[0] === "simulator")
      return json(
        await simulatorInput(
          url.searchParams.get("address") || "",
          url.searchParams.get("days"),
        ),
      );
    // The Nova posição's chart: the pool's liquidity per bin (public data).
    if (path[0] === "pool-bins")
      return json(
        await simulatorPoolBins(url.searchParams.get("address") || ""),
      );
    // A closed position's: the candles of its whole life (seconds).
    if (path[0] === "pool-candles" && url.searchParams.has("opened"))
      return json(
        await poolLifeCandles(
          url.searchParams.get("address") || "",
          Number(url.searchParams.get("opened")),
          Number(url.searchParams.get("closed")),
        ),
      );
    // The position card's price chart: one pool's candles (cached 60 s).
    if (path[0] === "pool-candles")
      return json({
        candles: await poolCandles(
          url.searchParams.get("address") || "",
          candleFrame(url.searchParams.get("frame")),
        ),
      });
    // "Taxas" under those candles: what the pool paid its LPs in each one.
    if (path[0] === "pool-fees")
      return json({
        fees: await poolFeeHistory(
          url.searchParams.get("address") || "",
          candleFrame(url.searchParams.get("frame")),
        ),
      });
    // Token-2022 risk extensions of the scanner's tokens: the mint
    // accounts (shared 10 min cache), one batched RPC read for the rest.
    if (path[0] === "token-extensions") {
      if (network !== "mainnet-beta") return json({ tokens: [] });
      return json({
        tokens: await mintExtensions(
          (url.searchParams.get("mints") || "").split(",").filter(Boolean),
        ),
      });
    }
    if (path[0] === "token-metadata")
      return NextResponse.json(
        {
          tokens: await tokenMetadata(
            (url.searchParams.get("mints") || "").split(",").filter(Boolean),
            { paid: await paidKeysAllowed() },
          ),
        },
        {
          // The answer depends on the session cookie.
          headers: { "Cache-Control": "private, max-age=60", Vary: "Cookie" },
        },
      );
    if (path[0] === "config")
      return json({
        network,
        maxInitialBins,
        rpcConfigured: integrationSettingsStatus().rpcConfigured,
        jupiterConfigured: integrationSettingsStatus().jupiterConfigured,
        storage: "SQLite",
      });
    if (path[0] === "session") {
      try {
        return json({ wallet: await session(), mode: await sessionMode() });
      } catch {
        return json({ wallet: null });
      }
    }
    if (path[0] === "scanner") {
      const sort = url.searchParams.get("sort") || "volume_24h:desc";
      if (!isPoolSort(sort)) throw new Error("Ordenação inválida.");
      const page = z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .parse(url.searchParams.get("page") || 1);
      const query = (url.searchParams.get("query") || "").slice(0, 100);
      // Category and watchlist tabs: a token list instead of the filters.
      const scannerTab = url.searchParams.get("tab") || "degen";
      if (!isScannerTab(scannerTab)) throw new Error("Aba inválida.");
      if (scannerTab !== "degen") {
        const mints = isScannerCategory(scannerTab)
          ? await categoryMints(scannerTab)
          : watchlistMints(url.searchParams.get("mints") || "");
        return json(
          await searchTokenListPools(mints, query, sort, page, undefined, {
            mode: tokenListMode(scannerTab),
            minTvl: scannerTab === "watchlist" ? 0 : CATEGORY_MIN_TVL,
          }),
        );
      }
      const filters = url.searchParams.get("filters") || "{}";
      // Reject oversize input instead of parsing a truncated JSON string.
      if (filters.length > 1000) throw new Error("Filtros muito grandes.");
      let parsedFilters: unknown;
      try {
        parsedFilters = JSON.parse(filters);
      } catch {
        throw new Error("Filtros inválidos.");
      }
      return json(
        await searchScannerPools(
          query,
          sort,
          page,
          parsedFilters as Parameters<typeof searchScannerPools>[3],
        ),
      );
    }
    if (path[0] === "pool" && path[1] && path[2] === "depth")
      return json({ depth: await poolDepth(path[1]) });
    // On demand (the scanner's "Calcular"): one OHLCV read of the index.
    if (path[0] === "pool" && path[1] && path[2] === "volatility")
      return json({ volatility: await poolVolatility(path[1]) });
    // Open/add review: informational only, never a refusal.
    if (path[0] === "pool" && path[1] && path[2] === "warnings")
      return json({ warnings: await poolWarnings(path[1]) });
    // The deposit step's checks (price against the market, a recent exit of
    // this wallet): the same ones the plan carries.
    if (path[0] === "pool" && path[1] && path[2] === "opening-checks") {
      const owner = await session();
      new PublicKey(path[1]);
      return json({
        lines: await openingCheckPreview(owner, path[1], {
          paid: await paidKeysAllowed(),
        }),
      });
    }
    if (path[0] === "pool" && path[1]) {
      new PublicKey(path[1]);
      // TVL, volume and fees come from the index: waited for a moment beside
      // the chain reads (poolInfo then finds them in the cache), so a pool
      // picked after the list's cache expired does not lose them.
      const metrics = Promise.race([
        indexedPoolMetrics(path[1]).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, POOL_INDEX_WAIT_MS)),
      ]);
      const client = await poolClient(path[1]);
      const bins = await client.getBinsAroundActiveBin(20, 20);
      await metrics;
      const info = await poolInfo(path[1], client);
      return json({
        pool: info,
        bins: bins.bins.map((b) => ({
          id: b.binId,
          price: b.pricePerToken,
          x: b.xAmount.toString(),
          y: b.yAmount.toString(),
        })),
      });
    }
    // The "/" search: what an address is (public chain data, one read).
    if (path[0] === "address-kind" && path.length === 1) {
      const address = new PublicKey(
        url.searchParams.get("address") ?? "",
      ).toBase58();
      return json(await readAddressKind(address));
    }
    if (path[0] === "wallet" && path.length === 2) {
      const address = new PublicKey(path[1]).toBase58();
      // Public chain data only. Never include the wallet's private terminal history.
      // Prices and PnL (the paid Jupiter key) only for the vault's sessions.
      return json(
        await publicWalletPortfolio(address, {
          paid: await paidKeysAllowed(),
        }),
      );
    }
    const wallet = await session();
    if (path[0] === "audit") {
      requireLoopback(request.url, request.headers.get("host"));
      const filters = z
        .object({
          before: z.string().max(100).optional(),
          level: z.enum(["info", "warning", "error"]).optional(),
          category: z.enum(["operation", "automation"]).optional(),
          search: z.string().max(150).optional(),
        })
        .parse(Object.fromEntries(url.searchParams));
      if (url.searchParams.get("format") === "ndjson") {
        let cursor = filters.before;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              const page = await auditEvents(wallet, {
                ...filters,
                before: cursor,
                limit: 500,
              });
              for (const event of page.events)
                controller.enqueue(
                  encoder.encode(JSON.stringify(event) + "\n"),
                );
              cursor = page.nextCursor;
              if (!cursor) controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        });
        return new NextResponse(stream, {
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Content-Disposition":
              'attachment; filename="binpilot-auditoria.ndjson"',
            "Cache-Control": "no-store",
          },
        });
      }
      return json(await auditEvents(wallet, filters));
    }
    if (path[0] === "rpc-status") {
      requireLoopback(request.url, request.headers.get("host"));
      const sample = v1Sampler.status();
      return json({
        rpc: rpcSchedulerStatus(rpc().rpcEndpoint),
        ...(sample.running ||
        sample.simulated ||
        sample.failed ||
        sample.skipped
          ? { v1Sample: sample }
          : {}),
      });
    }
    if (path[0] === "rpc-credits") {
      requireLoopback(request.url, request.headers.get("host"));
      const view = rpcCreditsView();
      // An external-wallet session never sees the owner's Helius project.
      return json({
        credits:
          view && (await sessionMode()) === "external"
            ? { ...view, settings: { ...view.settings, projectId: "" } }
            : view,
      });
    }
    if (path[0] === "diagnostics") {
      requireLoopback(request.url, request.headers.get("host"));
      const health = await connectionHealth();
      // Same rule as settings: an external-wallet session never sees the
      // owner's RPC host.
      return json(
        (await sessionMode()) === "external"
          ? { ...health, rpc: { ...health.rpc, host: "" } }
          : health,
      );
    }
    if (path[0] === "range-follow")
      return json({ followers: await listRangeFollowers(wallet) });
    if (path[0] === "position-exit")
      return json({ rules: await listPositionExits(wallet) });
    if (path[0] === "position-entry") {
      // "Entrada" of one position: what is set and, when the bot bought the
      // token right before opening it, a suggestion the owner may take.
      requireLoopback(request.url, request.headers.get("host"));
      const position = new PublicKey(
        url.searchParams.get("position") || "",
      ).toBase58();
      return json(await positionEntryView(wallet, position));
    }
    if (path[0] === "fees-in-range") {
      // "Coletar na faixa": the cost estimate its setting shows. The vault's
      // automation, with the bot's Ajustes: vault sessions only.
      requireLoopback(request.url, request.headers.get("host"));
      assertVaultUnlocked(await sessionGrant(), wallet);
      const position = url.searchParams.get("position") || "";
      new PublicKey(position);
      return json(await feesInRangeView(wallet, position));
    }
    if (path[0] === "token-risk") {
      requireLoopback(request.url, request.headers.get("host"));
      // Spends the owner's paid provider keys: vault/local sessions only.
      assertVaultUnlocked(await sessionGrant(), wallet);
      return json({
        tokens: await tokenRisks(
          (url.searchParams.get("mints") || "").split(","),
        ),
      });
    }
    if (path[0] === "sentiments")
      return json({
        reports:
          (await get<TokenSentiment[]>("sentiments", wallet, wallet)) || [],
      });
    if (path[0] === "settings") {
      const view = await settingsView();
      return json(
        (await sessionMode()) === "external"
          ? externalSettingsView(view)
          : view,
      );
    }
    if (path[0] === "rpc-nodes") {
      requireLoopback(request.url, request.headers.get("host"));
      assertVaultUnlocked(await sessionGrant(), wallet);
      // The URLs carry provider keys: in full only after a recent password
      // entry (?reveal=1 asks for it); masked otherwise.
      if (url.searchParams.get("reveal") === "1") await assertElevated(wallet);
      const masked = !(await sessionElevated(wallet));
      const nodes = savedRpcNodes();
      return json({ masked, nodes: masked ? nodes.map(maskRpcNode) : nodes });
    }
    if (path[0] === "automation-safety") {
      requireLoopback(request.url, request.headers.get("host"));
      return json(await safetyView(wallet));
    }
    if (path[0] === "portfolio") {
      const snapshot = await portfolio(wallet, true, { maxAgeMs: 10_000 });
      // TVL auto-trip reuses this read (pools with active rules only).
      observePortfolioForSafety(wallet, snapshot.positions);
      // The owner's "Entrada" and the unit he counts each position in (both
      // display only), laid over after every automation above read the
      // calculated PnL.
      const store = await defaultEntryStore();
      return json(
        await withPositionUnits(
          wallet,
          await withPositionEntries(wallet, snapshot, store),
          store,
        ),
      );
    }
    if (path[0] === "operations") {
      const started = Date.now();
      // Observation only: a GET never signs or broadcasts.
      const listed = await allOperations(wallet, isRecoveryActive, {
        advance: false,
      });
      const observedMs = Date.now() - started;
      // The closed positions' and cycles' PnL: a close's is computed again
      // before answering only when an operation it depends on changed; past
      // its time, in the background for the next poll (operations-view.ts).
      const { operations, ...pnl } = await operationsView.read(
        wallet,
        listed,
        (all, targets) => enrichOperationsPnl(wallet, all, targets),
      );
      // Realized-loss auto-trip reuses the closed and cycle PnL of this view:
      // a Zap Out's realized result counts only over a proven cycle.
      observeClosedOperationsForSafety(wallet, operations);
      noteSlowOperations(
        Date.now() - started,
        observedMs,
        operations.length,
        pnl,
      );
      return json({
        operations: await withOperationEntries(
          wallet,
          operations,
          await defaultEntryStore(),
        ),
      });
    }
    if (path[0] === "operation" && path[1]) {
      const op = await get<Operation>("operation", path[1], wallet);
      if (!op) throw new Error("Operação não encontrada.");
      if (path[2] === "progress") return json(op);
      // The recovery job owns chain observation while active. UI polling reads
      // its persisted progress instead of competing for the same RPC budget.
      // Observe confirmations only (advance=false): a GET never signs,
      // simulates or broadcasts. Sending belongs to recovery and the worker.
      const observed = isRecoveryActive(op.id)
        ? op
        : await reconcile(op, false);
      if (observed.input.action !== "close" || observed.status !== "completed")
        return json(observed);
      const history = (await list<Operation>("operation", wallet)).filter(
        (item) => item.id !== observed.id,
      );
      const enriched = (
        await enrichClosedOperations(wallet, [...history, observed], [observed])
      )[0];
      const cycled = (
        await enrichCycleOperations(wallet, [...history, enriched], [enriched])
      )[0];
      return json(
        withOperationEntry(
          cycled,
          await entryBookOrEmpty(wallet, await defaultEntryStore()),
        ),
      );
    }
    if (path[0] === "opening-settings")
      return json(await readOpeningSettings(wallet));
    if (path[0] === "rules")
      return json(
        (await get<AlertRule>("rules", wallet, wallet)) || {
          edgePercent: 10,
          minLiquidityUsd: 10000,
          enabled: true,
        },
      );
    if (path[0] === "volume-alert")
      return json(await readVolumeAlert(wallet, { get }));
    // The last "Analisar com Claude" of this wallet (reshape-analysis.ts):
    // the store only.
    if (path[0] === "reshape-analysis" && path.length === 1) {
      const { reshapeAnalysisView } = await import("@/lib/reshape-analysis");
      const { reshapeAnalysisDeps } = await import("@/lib/reshape-analysis-io");
      return json({
        record: await reshapeAnalysisView(wallet, reshapeAnalysisDeps()),
      });
    }
    // The trigger advisor's suggestions of this wallet (trigger-advice.ts):
    // the store only, no network.
    if (path[0] === "trigger-advice") {
      const record = await get<TriggerAdviceRecord>(
        TRIGGER_ADVICE_KIND,
        wallet,
        wallet,
      );
      const view: TriggerAdviceView = {
        lastRunAt: record?.lastRunAt,
        advice: record?.advice ?? [],
      };
      return json(view);
    }
    // The notices the bot raised (Telegram's, silenced ones too), newest
    // first, for /alertas: read-only, this wallet's and the global ones.
    if (path[0] === "notices") {
      requireLoopback(request.url, request.headers.get("host"));
      const rows = [
        ...(await entries(NOTIFICATION_HISTORY_KIND, wallet)).map((row) => ({
          wallet,
          value: row.value,
        })),
        ...(await entries(NOTIFICATION_HISTORY_KIND, "")).map((row) => ({
          wallet: "",
          value: row.value,
        })),
      ];
      return json({ notices: noticeHistoryView(rows, wallet, Date.now()) });
    }
    if (path[0] === "usdc-world") {
      requireLoopback(request.url, request.headers.get("host"));
      // `?balance=1` (the opening wizard): also the wallet's USDC balance in
      // US$ (null when it cannot be read). Read-only.
      if (url.searchParams.get("balance") !== "1") return json(usdcWorldView());
      return json({
        ...usdcWorldView(),
        walletUsdc: await walletUsdcBalance(wallet),
      });
    }
    // The wallet's balances of a pool's tokens (the opening wizard's "Saldo"
    // and "Máx" of a token side): mint → amount, null when unreadable.
    if (path[0] === "token-balances") {
      requireLoopback(request.url, request.headers.get("host"));
      const mints = requestedMints(url.searchParams.get("mints"));
      return json({
        balances: await walletTokenBalances(
          () => readWalletTokens(wallet),
          mints,
        ),
      });
    }
    // The Auto Grid dual's switch (and, with ?pool=, the wallet's balances of
    // its two tokens): off = nothing of the dual shows on the panel.
    if (path[0] === "auto-grid-dual-world") {
      requireLoopback(request.url, request.headers.get("host"));
      return json(
        await dualPanelWorld(
          enginePanelDeps(),
          wallet,
          url.searchParams.get("pool") || undefined,
          { rules: url.searchParams.get("rules") === "1" },
        ),
      );
    }
    // The fixed mark of the opening of positions (the bin and price the bot
    // opened them at), from the opening operations it saved. Read-only, no
    // network; a position without a record has no entry (position-opening-read.ts).
    if (path[0] === "position-openings") {
      requireLoopback(request.url, request.headers.get("host"));
      const positions = (url.searchParams.get("positions") || "")
        .split(",")
        .filter(Boolean);
      const { engineOpeningMarks } = await import(
        "@/lib/position-opening-read"
      );
      return json({
        marks: await engineOpeningMarks(wallet, network, positions),
      });
    }
    // What the bot recorded of one position (position-history-read.ts).
    if (path[0] === "position-history" && path.length === 2) {
      requireLoopback(request.url, request.headers.get("host"));
      const { engineReadPositionHistory } = await import(
        "@/lib/position-history-read"
      );
      return json(await engineReadPositionHistory(wallet, path[1]));
    }
    if (path[0] === "export") {
      // Observation only (advance=false): exporting never signs or sends.
      // The period and the search of Histórico (absent: everything), so the
      // file holds what the table shows.
      const operations = filterLedger(
        await allOperations(wallet, isRecoveryActive, { advance: false }),
        ledgerWindowParam(url.searchParams.get("window")),
        url.searchParams.get("q") ?? "",
        Date.now(),
      );
      const rows = operations.flatMap((op) =>
        (op.events || []).map((e) => ({
          operacao: op.id,
          acao: e.action,
          data: e.timestamp,
          pool: e.pool,
          posicao: e.position,
          assinatura: e.signature,
          fluxo_sol: e.solDelta,
          taxa_rede_sol: e.feeLamports / 1e9,
          tokens: JSON.stringify(e.tokens),
          estado: op.status,
        })),
      );
      return new NextResponse("\ufeff" + csv(rows), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="meteora-ledger.csv"',
          "Cache-Control": "no-store",
        },
      });
    }
    throw new NotFoundError();
  } catch (e) {
    return errorResponse(e);
  }
}
async function handlePOST(request: NextRequest, context: Context) {
  try {
    await sameOrigin();
    const { path } = await context.params;
    const limit =
      path[0] === "operation" && path[2] === "submit-opening" ? 140000 : 20000;
    if (Number(request.headers.get("content-length") || 0) > limit)
      throw new Error("Solicitação muito grande.");
    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody) > limit)
      throw new Error("Solicitação muito grande.");
    const body = parseJson(rawBody);
    if (path[0] === "watched-wallets" && path.length === 1) {
      requireLoopback(request.url, request.headers.get("host"));
      await assertOwnerSession(await session());
      return json(await changeWatchedWallet(body));
    }
    if (path[0] === "vault") return await postVault(request, path, body);
    if (path[0] === "engine" && path[1] === "restart" && path.length === 2) {
      requireLoopback(request.url, request.headers.get("host"));
      z.object({}).strict().parse(body);
      // Only a vault/local session (both need the open vault) may restart the
      // engine. After an emergency lock the way back is a password unlock: a
      // restart would not reopen the vault anyway.
      await session();
      if ((await sessionMode()) === "external")
        throw new ForbiddenError("Desbloqueie o cofre local para executar.");
      const runtime = engineRuntime();
      if (
        !runtime ||
        !runtime.requestRestart("Reinício solicitado pelo painel.")
      )
        throw new HttpError(
          409,
          "Este engine não foi iniciado pela tarefa do Windows. Encerre-o (Ctrl+C) e rode npm run engine novamente.",
        );
      return json({ ok: true, restarting: true });
    }
    if (path[0] === "challenge") {
      const { wallet } = z.object({ wallet: z.string().max(44) }).parse(body);
      return json(challenge(wallet, request.nextUrl.origin));
    }
    if (path[0] === "session") {
      const { nonce, signature } = z
        .object({
          nonce: z.string().length(48),
          signature: z.string().max(128),
        })
        .parse(body);
      return json({ wallet: await authenticate(nonce, signature) });
    }
    if (path[0] === "logout") {
      z.object({}).strict().parse(body);
      await revokeSession(await sessionDigest());
      (await cookies()).delete("binpilot-community-session");
      return json({ ok: true });
    }
    const wallet = await session();
    // "Analisar com Claude": starts the reshape analysis in the background
    // (read-only: it never signs, sends or changes a rule).
    if (path[0] === "reshape-analysis" && path.length === 1) {
      const { language } = z
        .object({ language: z.enum(["en", "pt-BR"]).optional() })
        .strict()
        .parse(body);
      await assertOwnerSession(wallet);
      const { startReshapeAnalysis } = await import("@/lib/reshape-analysis");
      const { reshapeAnalysisDeps } = await import("@/lib/reshape-analysis-io");
      return json({
        record: await startReshapeAnalysis(wallet, {
          ...reshapeAnalysisDeps(),
          language,
        }),
      });
    }
    const args: PostArgs = { request, path, body, wallet };
    const settings = await postSettings(args);
    if (settings) return settings;
    const rules = await postRules(args);
    if (rules) return rules;
    if (path[0] === "range-follow") return await postRangeFollow(args);
    if (path[0] === "plans") return await postPlans(args);
    const operation = await postOperation(args);
    if (operation) return operation;
    const preferences = await postPreferences(args);
    if (preferences) return preferences;
    throw new NotFoundError();
  } catch (e) {
    return errorResponse(e);
  }
}

async function correlatedRequest(
  request: NextRequest,
  context: Context,
  handler: typeof handleGET,
) {
  // Correlate backend chain events without recording HTTP traffic.
  const requestId = randomBytes(12).toString("hex");
  const startedAt = Date.now();
  let path: string[] = [];
  let body: unknown;
  try {
    path = (await context.params).path ?? [];
    body = await requestSummary(request, path);
  } catch {
    /* the request is judged by the handler, not by its log */
  }
  try {
    // Operation history: what this request writes was asked from the panel.
    const response = await withHistoryOrigin("manual_panel", () =>
      auditContext.run({ requestId }, () => handler(request, context)),
    );
    // What the owner changed (and every failing request) leaves a line, a
    // refused one with its reason (the message the panel showed): without it
    // a 400 only says "refused".
    notePanelRequest({
      method: request.method,
      path,
      status: response?.status,
      ms: Date.now() - startedAt,
      requestId,
      body,
      reason: await refusalReason(response),
    });
    return response;
  } catch (error) {
    notePanelRequest({
      method: request.method,
      path,
      ms: Date.now() - startedAt,
      requestId,
      body,
      error,
    });
    throw error;
  }
}
/** The text of a refused (4xx) answer, read from a copy so the response the
 * panel gets is untouched; undefined for anything else or when unreadable. */
async function refusalReason(response: Response | undefined) {
  try {
    if (!response || response.status < 400 || response.status >= 500)
      return undefined;
    const body = (await response.clone().json()) as { error?: unknown };
    return typeof body?.error === "string"
      ? body.error.slice(0, 400)
      : undefined;
  } catch {
    return undefined;
  }
}
/** The RPC lane of a panel read. The pool an opening is being prepared on
 * (the pool itself and its opening checks) is read while the owner waits:
 * in the monitor lane, never queued behind the history and portfolio reads
 * of the background lane (a pool read once waited 9 s there); protections
 * share that lane, and executions still go first. Depth and warnings stay
 * in the background lane: the scanner asks them on demand, in bursts, and
 * the monitor lane is FIFO with the stop-loss and follower reads. */
export const panelReadPriority = (path: string[]) =>
  path[0] === "pool" &&
  !!path[1] &&
  (path.length === 2 || (path.length === 3 && path[2] === "opening-checks"))
    ? ("monitor" as const)
    : undefined;
export const GET = async (request: NextRequest, context: Context) => {
  const { path } = await context.params;
  const handle = () => correlatedRequest(request, context, handleGET);
  return panelReadPriority(path) === "monitor"
    ? withRpcMonitorPriority(handle)
    : handle();
};
export const POST = async (request: NextRequest, context: Context) => {
  const { path } = await context.params;
  const handle = () => correlatedRequest(request, context, handlePOST);
  return ["plans", "operation"].includes(path[0])
    ? withRpcExecutionPriority(handle)
    : handle();
};
