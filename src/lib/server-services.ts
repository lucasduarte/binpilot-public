import { gridSolSide } from "./grid-mirror";
import { quoteOfPool, ruleQuote, USDC_MINT, type Quote } from "./quote";
import { usdcWorldState } from "./usdc-flag";
import { createServiceSupervisor } from "./service-supervisor";
import { engineSmartWalletMonitor, SMART_TICK_MS } from "./smart-wallets";
import {
  backgroundVaultGrants,
  assertVaultUnlocked,
  engineVaultGrant,
  vaultStatus,
} from "./server-wallet";
import {
  appendAudit,
  appendSystemEvent,
  entries,
  get,
  list,
  observationOperations,
  operationsUpdatedSince,
  put,
  remove,
  removeExact,
  replace,
  zapChildOperations,
} from "./store";
import { describeError } from "./http-errors";
import { logFailure, logSwallowed } from "./diagnostic-log";
import {
  configuredChannels,
  flushNotificationOutbox,
  notify,
  notifyDelivered,
} from "./notify";
import {
  backupRpcUrls,
  integrationSettingsStatus,
  notificationSettings,
  rpcMinIntervalMs,
} from "./runtime-config";
import {
  automationPaused,
  automationSafetyRecord,
  automationSafetyStatus,
  exitAutomationPaused,
  observeClosedOperationsNow,
} from "./automation-safety";
import {
  CLOSED_PNL_TICK_MS,
  createClosedPnlObserver,
  type ClosedPnlObserverDependencies,
} from "./closed-pnl-observer";
import { enrichClosedOperations } from "./position-pnl";
import { enrichCycleOperations } from "./cycle-pnl";
import {
  cachedPositionValue,
  dlmmProgram,
  indexedPoolMetrics,
  network,
  programId,
  poolClient,
  poolInfo,
  portfolio,
  readKnownPositions,
  rpc,
  tokenInfo,
} from "./meteora";
import { cancelOperation, endedOpeningAutomations } from "./operation-recovery";
import {
  AFTERMATH_PENDING_KIND,
  AFTERMATH_STATE_KIND,
  AFTERMATH_TICK_MS,
  createOpeningAftermath,
  OPENING_HELD_KIND,
  setAftermathRunning,
  type AftermathPosition,
  type AftermathState,
  type OpeningAftermathDependencies,
} from "./opening-aftermath";
import { noteMark } from "./operation-log";
import { operationNeverSigned, recoveryJobActive } from "./operation-state";
import {
  createSandwichCheck,
  readSandwichBlock,
  rpcQueueIdle,
  sandwichCheckEnabled,
  SANDWICH_STATE_KIND,
  SANDWICH_TICK_MS,
  type SandwichCheckState,
} from "./sandwich-check";
import { rpcSchedulerStatus, withRpcBackgroundPriority } from "./rpc-scheduler";
import { rpcCreditsTick } from "./rpc-credits";
import {
  assertPositionExitAttemptsResolved,
  PositionExitResolutionPending,
} from "./position-exit-resolution";
import { contextFloor, RpcContextLag } from "./transaction-rpc";
import { SOL } from "./tokens";
import { tokenWorlds, type TokenWorlds } from "./token-worlds";
import { accountRent } from "./account-rent";
import { usdcAccountStatus } from "./usdc-account";
import { USDC_SELL_OFF_TEXT } from "./usdc-flag";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ACCOUNT_SIZE, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import { wrapPosition } from "./sdk";
import Decimal from "decimal.js";
import { reviewHash } from "./server-execution";
import { receivedSol, receivedUsdc } from "./telegram-format";
import { tokenMetadata } from "./token-images";
import { executeVaultOperation, planVaultOperation } from "./vault-commands";
import { randomBytes } from "node:crypto";
import { createSellToken } from "./engine-sell-token";
import { createBuyToken } from "./engine-buy-token";
import { createOpenPosition } from "./engine-open-position";
import { createRebuildMinutes } from "./engine-rebuild-minutes";
import { operationSchema } from "./validation";
import { createDollarSweep } from "./dollar-sweep";
import {
  createExitPosition,
  type ExitPositionDependencies,
} from "./engine-exit-position";
import { createExitSell } from "./exit-and-sell";
import { previewPositionExit } from "./exit-preview";
import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "./operation-defaults";
import { autoGridOf, endAutoGrid } from "./auto-grid-guard";
import { changeKeepList, readKeepList } from "./keep-list";
import {
  keepToken,
  lockedMints,
  releaseToken,
  sweepLocks,
} from "./wallet-sweep";
import {
  holdSweep,
  sweepTurnRequested,
  readWalletTokens,
  sweepHolder,
  sweepChainRefusal,
  sweepEstimates,
  holdingValuesUsd,
  sweepOperationChanges,
  sweepQuote,
  sweepUsage,
} from "./wallet-sweep-io";
import { workerTick } from "./execution";
import {
  ISOLATED_JANITOR_INTERVAL_MS,
  createIsolatedJanitor,
} from "./sale-isolated-io";
import {
  detachAllRangeFollowers,
  listRangeFollowers,
  restoreRangeFollowers,
  rangeFollowerJob,
} from "./range-follow";
import {
  detachAllPositionExits,
  listPositionExits,
  restorePositionExits,
  positionExitJob,
} from "./position-exit";
import { isProtectiveExit } from "./position-exit-policy";
import {
  settleManualPauses,
  tellStuckFollowers,
} from "./manual-automation-pause";
import { sweepClosedRules } from "./rule-closure";
import { createRangeAlerts } from "./range-alerts";
import { createHoldAlerts } from "./hold-time-alert";
import { createSolFuelAlert } from "./sol-fuel-alert";
import { flushDueRebuildDigests } from "./follow-rebuild-digest";
import { readPoolVolumes } from "./volume-alert";
import { quickMarketCaps } from "./market-cap-lookup";
import { jupiterUsage } from "./jupiter-budget";
import { FEES_ABOVE_TICK_MS } from "./fees-above";
import { autoGridDualEnabled } from "./auto-grid-dual-flag";
import {
  createTriggerAdvisor,
  TRIGGER_ADVICE_KIND,
  TRIGGER_ADVICE_TICK_MS,
  type TriggerAdviceRecord,
} from "./trigger-advice";
import { createCandleSource } from "./trigger-advice-candles";
import { readJson } from "./read-json";
import { cachedJupiterPrices } from "./jupiter-prices";
import { engineFeesAbove, listFeesAbove } from "./fees-above-engine";
import { readOwner, readPrefs } from "./telegram-store";
import { tpslExitFee } from "./telegram-prefs";
import { ownerKeepMints } from "./owner-keep-list";
import {
  AUTO_SWEEP_STATE_KIND,
  AUTO_SWEEP_TICK_MS,
  createAutoSweep,
  type AutoSweepDependencies,
  type AutoSweepState,
} from "./wallet-sweep-auto";
import {
  createZapAutoResume,
  ZAP_RESUME_INTERVAL_MS,
  ZAP_RESUME_STATE_KIND,
  type ZapAutoResumeDependencies,
  type ZapResumeState,
} from "./zap-out-auto-resume";
import type {
  Operation,
  OperationInput,
  RangeFollowRule,
  PositionExitRule,
  ServicesSnapshot,
} from "./types";

const runtime = globalThis as unknown as {
  binpilotServiceSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotSignedBatchSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotReconcileSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotRangeAlertSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotZapResumeSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotAutoSweepSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotDollarSweepSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotIsolatedJanitorSupervisor?: ReturnType<
    typeof createServiceSupervisor
  >;
  feesRead?: { wallet: string; reads: Record<string, string> };
  binpilotFeesAboveSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotRpcCreditsSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotAutoGridDualSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotSplitLadderSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotOpeningAftermathSupervisor?: ReturnType<
    typeof createServiceSupervisor
  >;
  binpilotSandwichCheckSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotClosedPnlSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotSmartWalletSupervisor?: ReturnType<typeof createServiceSupervisor>;
  binpilotTriggerAdviceSupervisor?: ReturnType<typeof createServiceSupervisor>;
  /** The trigger advisor (trigger-advice.ts), shared by its supervisor and
   * the control route. */
  binpilotTriggerAdvisor?: ReturnType<typeof createTriggerAdvisor>;
  /** Engine stopping: the automatic sweep starts nothing new. */
  binpilotServicesStopping?: boolean;
  binpilotServiceErrors?: Map<string, number>;
  binpilotRecentServiceErrors?: {
    at: string;
    service: string;
    message: string;
  }[];
  binpilotProcessHandlers?: boolean;
  binpilotShutdown?: Promise<void>;
};
const REPEAT_MS = 60000;
/** Background failures are logged and audited (redacted). The 1 s batch loop
 * can fail on every tick, so an identical error is reported once a minute. */
export function serviceErrorReporter(service: string, now = Date.now) {
  return async (error: unknown) => {
    const detail = describeError(error);
    // Every failing cycle, whether or not the owner is told again.
    logFailure("cycle-failed", `services:${service}`, error);
    const seen = (runtime.binpilotServiceErrors ??= new Map());
    const key = `${service}:${detail}`;
    const last = seen.get(key);
    if (last !== undefined && now() - last < REPEAT_MS) return;
    if (seen.size > 100) seen.clear();
    seen.set(key, now());
    const recent = (runtime.binpilotRecentServiceErrors ??= []);
    recent.unshift({
      at: new Date(now()).toISOString(),
      service,
      message: detail.slice(0, 300),
    });
    recent.splice(10);
    console.error(`[services] ${service}:`, detail);
    notify({
      type: "automation-error",
      level: "error",
      title: `Automações com erro (${service})`,
      details: [detail.slice(0, 300)],
      subject: service,
    });
    await appendSystemEvent({
      wallet: "",
      category: "system",
      level: "error",
      message: `Falha no serviço em segundo plano (${service}).`,
      data: { service, error: detail },
    });
  };
}
/** Recent (redacted) background failures, newest first, for the engine panel. */
export const recentServiceErrors = () => [
  ...(runtime.binpilotRecentServiceErrors ?? []),
];
/** The paired owner's Ajustes; undefined while nobody is paired. */
const ownerPrefs = async () => {
  const owner = await readOwner();
  return owner ? readPrefs(owner.userId) : undefined;
};
/** A protective exit under way: its sale holding the Jupiter quota, or a
 * TP/SL that fired on a protective trigger and has not finished. */
export async function protectiveExitUnderWay(
  wallet: string,
  d: {
    usage: () => { protectiveExits: number };
    exits: (wallet: string) => Promise<PositionExitRule[]>;
  } = { usage: sweepUsage, exits: listPositionExits },
) {
  if (d.usage().protectiveExits) return true;
  return (await d.exits(wallet)).some(
    (rule) =>
      rule.state === "exiting" &&
      !rule.endedAt &&
      !!rule.trigger &&
      isProtectiveExit(rule.trigger.kind),
  );
}
/** A paused Zap Out resumes by itself, through the "Retomar" button's own
 * path (zap-out-auto-resume.ts), with the engine's real dependencies. On
 * unless the owner switched it off. */
export function engineZapAutoResume(
  /** Tests only: the clock and the wallet's balances. */
  overrides: Partial<Pick<ZapAutoResumeDependencies, "now" | "balances">> = {},
) {
  return createZapAutoResume({
    now: Date.now,
    vault: engineVaultGrant,
    enabled: async () => (await ownerPrefs())?.autoResumeZapOut ?? true,
    paused: automationPaused,
    pausedExits: exitAutomationPaused,
    protectiveExit: protectiveExitUnderWay,
    operations: (wallet) => list<Operation>("operation", wallet),
    balances: async (wallet) =>
      Object.fromEntries(
        (await readWalletTokens(wallet)).holdings.map((holding) => [
          holding.mint,
          holding.amountAtomic,
        ]),
      ),
    cancel: cancelOperation,
    children: zapChildOperations,
    rule: (wallet, id) => get<PositionExitRule>("position-exit", id, wallet),
    reviewHash,
    // Not the owner's hand on the button: it never lifts a hold of his.
    execute: (id, wallet, grant, hash) =>
      executeVaultOperation(id, wallet, grant, hash, { automatic: true }),
    state: {
      read: (wallet) =>
        get<ZapResumeState>(ZAP_RESUME_STATE_KIND, wallet, wallet),
      write: (wallet, state) =>
        put(ZAP_RESUME_STATE_KIND, wallet, wallet, state),
    },
    notify,
    log: (message) => console.log(message),
    ...overrides,
  });
}
/** Token mints of the dollar (USDC) world that the engine's sell-token must
 * not sell: the token (mintX) of every LIVE (not `endedAt`) follow rule whose
 * quote is USDC. A rule without its mints (never the case of a rule written
 * by this release) falls back to the token its opening operation names. An
 * ended rule no longer blocks selling its token. Pure, local: no portfolio
 * read, no network (a sale must never wait for, or fail on, one). */
export function dollarWorldMints(
  rules: readonly {
    quote?: Quote;
    mintX?: string;
    mintY?: string;
    endedAt?: string;
    openingOperation?: string;
  }[],
  openings: ReadonlyMap<string, string> = new Map(),
): Set<string> {
  const mints = new Set<string>();
  for (const rule of rules) {
    if (rule.endedAt || ruleQuote(rule) !== "USDC") continue;
    const mint =
      rule.mintX ??
      (rule.openingOperation ? openings.get(rule.openingOperation) : undefined);
    if (mint) mints.add(mint);
  }
  return mints;
}
/** Wallets whose stored rules once showed a live dollar-world rule: from
 * then on a rules read of that wallet that fails refuses the sale (fail
 * closed) instead of guessing that the dollar world is not in use. */
const usdcRuleKnown = new Set<string>();
/** The sell-token's dollar guard, from the LOCAL STORE only (never the live
 * portfolio: that read could time out or fail on a network blip and block a
 * sale, and a sale is never stuck). A wallet that never used the dollar world
 * sells exactly as before; if even the stored rules cannot be read the sale
 * is refused only when the dollar world is in use (switched on, or a live
 * dollar rule was seen), and goes on with an empty set otherwise. */
export async function sellTokenDollarMints(
  wallet: string,
  read: (wallet: string) => Promise<RangeFollowRule[]> = (w) =>
    list<RangeFollowRule>("range-follow", w),
): Promise<Set<string>> {
  let failure: { error: unknown } | undefined;
  const rules = await read(wallet).catch((error) => {
    failure = { error };
    return [] as RangeFollowRule[];
  });
  if (failure) {
    if (usdcWorldState().enabled || usdcRuleKnown.has(wallet))
      throw failure.error;
    logSwallowed("server-services:sellTokenDollarMints", failure.error);
    return new Set<string>();
  }
  const live = rules.filter(
    (rule) => !rule.endedAt && ruleQuote(rule) === "USDC",
  );
  if (live.length) usdcRuleKnown.add(wallet);
  const openings = new Map<string, string>();
  for (const rule of live)
    if (!rule.mintX && rule.openingOperation) {
      const mint = await get<Operation>(
        "operation",
        rule.openingOperation,
        wallet,
      )
        .then((opening) => opening?.input.tokenX ?? opening?.details.tokenX)
        .catch((error) =>
          logSwallowed("server-services:sellTokenDollarMints", error),
        );
      if (typeof mint === "string") openings.set(rule.openingOperation, mint);
    }
  return dollarWorldMints(live, openings);
}
/** The worlds the wallet's tokens are known from, for the explicit direction
 * of the engine's sell-token (`--to usdc` / default SOL): from the LOCAL
 * store only. Unreadable: refused when the dollar world is in use (switched on
 * or a live dollar rule seen), so a sale is never made blind; otherwise
 * empty sets (a wallet that never used the dollar world sells as before). */
export async function sellTokenWorlds(
  wallet: string,
  read: (wallet: string) => Promise<{
    operations: Operation[];
    rules: (RangeFollowRule | PositionExitRule)[];
  }> = async (w) => ({
    operations: await list<Operation>("operation", w),
    rules: [
      ...(await list<RangeFollowRule>("range-follow", w)),
      ...(await listPositionExits(w)),
    ],
  }),
): Promise<TokenWorlds> {
  let failure: { error: unknown } | undefined;
  const stored = await read(wallet).catch((error) => {
    failure = { error };
    return {
      operations: [] as Operation[],
      rules: [] as (RangeFollowRule | PositionExitRule)[],
    };
  });
  if (failure) {
    if (usdcWorldState().enabled || usdcRuleKnown.has(wallet))
      throw failure.error;
    logSwallowed("server-services:sellTokenWorlds", failure.error);
    return { dollar: new Set(), sol: new Set() };
  }
  return tokenWorlds(stored.operations, stored.rules);
}
/** `POST /engine/control/sell-token` (engine-sell-token.ts) with the engine's
 * real dependencies: the sale of "🧹 Vender mesmo assim" for one mint, driven
 * by the local control token. */
export function engineSellToken() {
  return createSellToken({
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    vault: engineVaultGrant,
    paused: automationPaused,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    stopping: () => !!runtime.binpilotServicesStopping,
    // The stored rules only (sellTokenDollarMints): no live portfolio read,
    // so nothing here can wait for the network or block a sale.
    dollarMints: (wallet) => sellTokenDollarMints(wallet),
    tokenWorlds: (wallet) => sellTokenWorlds(wallet),
    outputAccount: (wallet) => usdcAccountStatus(wallet, rpc()),
    receivedUsdc: (op) => receivedUsdc(op),
    settings: async () => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
          }
        : null;
    },
    hold: () => holdSweep("manual"),
    holder: sweepHolder,
    usage: sweepUsage,
    tokens: readWalletTokens,
    locked: async (wallet) => {
      const [operations, exits, followers, feesAbove] = await Promise.all([
        list<Operation>("operation", wallet),
        listPositionExits(wallet),
        listRangeFollowers(wallet),
        listFeesAbove(wallet),
      ]);
      const locks = sweepLocks(operations, { exits, followers, feesAbove });
      // Every held pool must be readable: nothing is sold without proof.
      const poolMints = new Map<string, string[]>();
      for (const pool of locks.pools.keys()) {
        const info = await poolInfo(pool);
        poolMints.set(pool, [info.x.mint, info.y.mint]);
      }
      return lockedMints(locks, poolMints);
    },
    keepList: (wallet) => readKeepList(wallet, network),
    release: async (wallet, mint) =>
      (
        await changeKeepList(wallet, network, (tokens) => {
          const change = releaseToken(tokens, mint);
          return change.ok ? change.list : undefined;
        })
      ).written,
    restoreKeep: async (wallet, mint, symbol) => {
      await changeKeepList(wallet, network, (tokens) => {
        if (tokens.some((token) => token.mint === mint)) return undefined;
        const change = keepToken(tokens, { mint, symbol });
        return change.ok ? change.list : undefined;
      });
    },
    quote: (mint, amountAtomic, slippageBps, priorityFeeLamports, outputMint) =>
      sweepQuote(
        mint,
        amountAtomic,
        slippageBps,
        priorityFeeLamports,
        undefined,
        outputMint,
      ),
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: (id, wallet) =>
      cancelOperation(id, wallet, {
        onlyIf: (op) =>
          op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
      }),
    received: (op) => receivedSol(op),
    audit: appendAudit,
    log: (message) => console.log(message),
    id: () => randomBytes(8).toString("base64url"),
  });
}
/** `POST /engine/control/buy-token` (engine-buy-token.ts) with the engine's
 * real dependencies: a small USDC → token purchase driven by the local
 * control token. It takes no sweep hold, no keep-list and no rule: it never
 * stands in the way of a sale. */
export function engineBuyToken() {
  return createBuyToken({
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    vault: engineVaultGrant,
    paused: automationPaused,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    stopping: () => !!runtime.binpilotServicesStopping,
    world: () => {
      const state = usdcWorldState();
      return { enabled: state.enabled, maxBuyUsd: state.maxBuyUsd };
    },
    confirmCode: () => randomBytes(6).toString("hex"),
    settings: async () => {
      const prefs = await ownerPrefs();
      return prefs ? { priorityFeeLamports: prefs.priorityFeeLamports } : null;
    },
    usage: sweepUsage,
    tokens: readWalletTokens,
    solLamports: (wallet) =>
      rpc().getBalance(new PublicKey(wallet), "confirmed"),
    accountRent: () => accountRent(rpc(), ACCOUNT_SIZE),
    // The mint check every swap runs (quoteSwap runs it again).
    mintInfo: async (mint) => {
      const info = await tokenInfo(mint);
      return {
        decimals: info.decimals,
        program:
          info.program === TOKEN_2022_PROGRAM_ID.toBase58()
            ? "token-2022"
            : "spl-token",
        extensions: info.extensions,
        freezeAuthority: info.freezeAuthority,
        transferFee: info.transferFee,
      };
    },
    tokenWorlds: (wallet) => sellTokenWorlds(wallet),
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: (id, wallet) =>
      cancelOperation(id, wallet, {
        onlyIf: (op) =>
          op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
      }),
    audit: appendAudit,
    notify,
    symbol: async (mint) => (await tokenMetadata([mint]))[0]?.symbol,
    log: (message) => console.log(message),
    id: () => randomBytes(8).toString("base64url"),
  });
}
/** What the closing of an Auto Grid position needs from the
 * engine, minus who asks (the vault) and with which tolerance: shared by
 * `POST /engine/control/exit-position` (engine-exit-position.ts) and the
 * owner's "Fechar e vender" (exit-and-sell.ts). */
function exitPositionCore(): Omit<
  ExitPositionDependencies,
  "vault" | "settings"
> {
  return {
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    paused: automationPaused,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    stopping: () => !!runtime.binpilotServicesStopping,
    protectiveExits: () => sweepUsage().protectiveExits ?? 0,
    position: async (wallet, address) => {
      const found = (
        await portfolio(wallet, true, { maxAgeMs: 2_000 })
      ).positions.find((position) => position.address === address);
      return found
        ? {
            pool: found.pool.address,
            activeId: found.activeId,
            binStep: found.pool.binStep,
            ...(found.feesSol !== undefined ? { feesSol: found.feesSol } : {}),
            // The grid's token: Y in a SOL-TOKEN pool (grid-mirror.ts).
            symbolX: gridSolSide({
              mintX: found.pool.x.mint,
              mintY: found.pool.y.mint,
            })
              ? found.pool.y.symbol
              : found.pool.x.symbol,
            mintX: found.pool.x.mint,
            mintY: found.pool.y.mint,
            quote: quoteOfPool(found.pool),
          }
        : null;
    },
    operations: (wallet) => list<Operation>("operation", wallet),
    hasGrid: async (wallet, position) => !!(await autoGridOf(wallet, position)),
    endGrid: (wallet, position, release) =>
      endAutoGrid(wallet, network, position, release),
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: (id, wallet) =>
      cancelOperation(id, wallet, {
        onlyIf: (op) =>
          op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
      }),
    received: (op) => receivedSol(op),
    // A dollar position: the closing's US$ = the withdrawal's USDC plus what
    // each conversion swap paid, from the receipts (SOL is only cost).
    receivedUsdc: async (op) => {
      const children = (
        await Promise.all(
          (op.zapOut?.tokens ?? [])
            .map((token) => token.operationId)
            .filter((id): id is string => !!id)
            .map((id) => get<Operation>("operation", id, op.wallet)),
        )
      ).filter((child): child is Operation => !!child);
      return receivedUsdc(op, children);
    },
    dollarSaleRefusal: () =>
      usdcWorldState().sell ? undefined : USDC_SELL_OFF_TEXT,
    audit: appendAudit,
    log: (message) => console.log(message),
    id: () => randomBytes(8).toString("base64url"),
  };
}
/** `POST /engine/control/exit-position` (engine-exit-position.ts) with the
 * engine's real dependencies: ends the position's Auto Grid (the
 * panel's "grid-end") and closes it with the manual Zap Out. */
export function engineExitPosition() {
  return createExitPosition({
    ...exitPositionCore(),
    vault: engineVaultGrant,
    settings: async () => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
          }
        : null;
    },
  });
}
/** The trigger advisor (trigger-advice.ts) with the engine's real
 * dependencies, one per process: the vault wallet's open Auto Grid and Auto
 * Grid dual rules (store), the pool's bin step and base fee (Meteora index,
 * cached), GeckoTerminal's candles (paced, cached), its own small record and
 * the notifier. Read-only: nothing is signed, no rule is changed. */
export function engineTriggerAdvisor() {
  if (runtime.binpilotTriggerAdvisor) return runtime.binpilotTriggerAdvisor;
  const source = createCandleSource({
    read: (url) =>
      readJson(url, {
        timeoutMs: 20_000,
        fetcher: (input, init) =>
          fetch(input, {
            ...init,
            headers: { ...init?.headers, accept: "application/json" },
          }),
      }),
  });
  runtime.binpilotTriggerAdvisor = createTriggerAdvisor({
    wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
    grids: async (wallet) =>
      (await list<RangeFollowRule>("range-follow", wallet)).filter(
        (rule) => (!rule.network || rule.network === network) && !rule.endedAt,
      ),
    duals: async (wallet) =>
      autoGridDualEnabled()
        ? (
            await (await import("./auto-grid-dual-store")).listDualRules(wallet)
          ).filter(
            (rule) =>
              (!rule.network || rule.network === network) &&
              rule.state !== "ended",
          )
        : [],
    pool: async (address) => {
      const pool = await indexedPoolMetrics(address);
      return pool && pool.binStep > 0 && Number.isFinite(pool.fee)
        ? {
            binStep: pool.binStep,
            feePercent: pool.fee,
            mintX: pool.x.mint,
            mintY: pool.y.mint,
            name: pool.name,
          }
        : undefined;
    },
    // Only what a wallet read already in memory saw (the range alerts' every
    // 10 min, the bot's, the panel's), up to an hour old: the value only
    // weighs the transactions' cost, never worth a paid read of its own. A
    // miss skips the dual this run.
    dualValue: async (rule) =>
      cachedPositionValue(rule.wallet, rule.position, 60 * 60_000),
    candles: (pool, mint) => source.candles(pool, mint),
    solUsd: () => cachedJupiterPrices([SOL])[SOL]?.usd,
    read: (wallet) =>
      get<TriggerAdviceRecord>(TRIGGER_ADVICE_KIND, wallet, wallet),
    write: (wallet, record) => put(TRIGGER_ADVICE_KIND, wallet, wallet, record),
    // Awaited: an advice is marked as told only once delivered.
    notify: notifyDelivered,
    log: (message) => console.log(message),
    stopping: () => !!runtime.binpilotServicesStopping,
  });
  return runtime.binpilotTriggerAdvisor;
}
/** `POST /engine/control/auto-grid-rebuild-minutes`
 * (engine-rebuild-minutes.ts) with the engine's real dependencies: the
 * dedicated paths that change only the minutes (setAutoGridRebuildMinutes
 * and the dual control's setRebuildMinutes, which keep the clocks and marks)
 * and the dual's stored "último usado". Store only: nothing is signed. */
export async function engineRebuildMinutes() {
  const { setAutoGridRebuildMinutes } = await import("./range-follow");
  const { engineDualControl } = await import("./auto-grid-dual-engine");
  const {
    listDualRules,
    getDualRule,
    dualLastUsedRebuildMinutes,
    setDualLastUsedRebuildMinutes,
  } = await import("./auto-grid-dual-store");
  const dual = engineDualControl();
  return createRebuildMinutes({
    stopping: () => !!runtime.binpilotServicesStopping,
    wallet: () => engineVaultGrant()?.wallet,
    gridRules: async (wallet) =>
      (await list<RangeFollowRule>("range-follow", wallet)).filter(
        (rule) => !rule.network || rule.network === network,
      ),
    // The Auto Grid dual switched off: its rules and "último usado" are left
    // as they are (the dual's control refuses the change too).
    dualRules: async (wallet) =>
      autoGridDualEnabled()
        ? (await listDualRules(wallet)).filter(
            (rule) => !rule.network || rule.network === network,
          )
        : [],
    setGrid: (wallet, position, minutes) =>
      setAutoGridRebuildMinutes(wallet, position, minutes),
    setDual: (wallet, position, minutes) =>
      dual.setRebuildMinutes(wallet, position, minutes),
    rereadGrid: (wallet, position) =>
      get<RangeFollowRule>("range-follow", `${wallet}:${position}`, wallet),
    rereadDual: (wallet, position) =>
      getDualRule(wallet, `${wallet}:${position}`),
    lastUsed: {
      read: async (wallet) => {
        const found: { world: "SOL" | "USDC"; minutes: number }[] = [];
        if (!autoGridDualEnabled()) return found;
        for (const world of ["SOL", "USDC"] as const) {
          const minutes = await dualLastUsedRebuildMinutes(wallet, world);
          if (minutes !== undefined) found.push({ world, minutes });
        }
        return found;
      },
      set: setDualLastUsedRebuildMinutes,
    },
    audit: appendAudit,
    log: (message) => console.log(message),
  });
}
/** `POST /engine/control/open-position` (engine-open-position.ts) with the
 * engine's real dependencies: the dollar-world Auto Grid opening of
 * the Telegram `u`/`v` link (the same planner and submission, the vault the
 * engine holds unlocked), driven by the local control token. */
export function engineOpenPosition() {
  return createOpenPosition({
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    vault: engineVaultGrant,
    paused: automationPaused,
    stopping: () => !!runtime.binpilotServicesStopping,
    settings: async () => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
            depositMinBins: prefs.depositMinBins,
          }
        : null;
    },
    poolInfo,
    poolWarnings: async (address) =>
      (await import("./pool-warnings")).poolWarnings(address),
    // The same source and guard as the bot's review: Jupiter's SOL price.
    solPrice: async () => {
      const price = (
        await (await import("./jupiter-prices")).jupiterPrices([SOL])
      ).prices[SOL];
      return price?.decimals === 9 ? price.usd : undefined;
    },
    balances: async (wallet) => {
      const [tokens, lamports] = await Promise.all([
        readWalletTokens(wallet),
        rpc().getBalance(new PublicKey(wallet), "confirmed"),
      ]);
      const usdc = tokens.holdings.find(
        (holding) => holding.mint === USDC_MINT,
      );
      return {
        usdc: usdc ? Number(usdc.amountAtomic) / 1e6 : 0,
        sol: lamports / 1e9,
      };
    },
    validate: (input) => operationSchema.parse(input) as OperationInput,
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: (id, wallet) =>
      cancelOperation(id, wallet, {
        onlyIf: (op) =>
          op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
      }),
    audit: appendAudit,
    log: (message) => console.log(message),
    id: () => randomBytes(8).toString("base64url"),
  });
}
/** The owner's "Fechar e vender" (exit-and-sell.ts) of the panel and the bot,
 * with the engine's real dependencies. The vault and the tolerance come with
 * each call (the owner's session or the bot's preferences). */
export function ownerExitSell() {
  return createExitSell({
    ...exitPositionCore(),
    settings: async () => null,
    unlocked: (wallet, grant) => {
      try {
        assertVaultUnlocked(grant, wallet);
        return true;
      } catch {
        return false;
      }
    },
    rule: async (wallet, position) => autoGridOf(wallet, position),
    othersHold: async (wallet, position, mint) =>
      (await list<RangeFollowRule>("range-follow", wallet)).some(
        (rule) =>
          rule.grid &&
          !rule.endedAt &&
          rule.position !== position &&
          rule.mintX === mint,
      ),
    keepMints: ownerKeepMints,
    previewExit: previewPositionExit,
  });
}
/** The tolerance and priority fee of the owner's own "Fechar e vender": the
 * paired owner's Ajustes (the same ones the engine's closing uses), else the
 * defaults. */
export async function ownerExitSellSettings() {
  const prefs = await ownerPrefs();
  return {
    slippageBps: prefs?.slippageBps ?? 50,
    priorityFeeLamports:
      prefs?.priorityFeeLamports ?? DEFAULT_PRIORITY_FEE_LAMPORTS,
  };
}
/** The service that gives back what an interrupted isolated sale left in
 * its temporary account (sale-isolated-io.ts), with the engine's real
 * dependencies. */
export function engineIsolatedJanitor() {
  return createIsolatedJanitor({
    vault: engineVaultGrant,
    operations: (wallet) => list<Operation>("operation", wallet),
    get: (wallet, id) => get<Operation>("operation", id, wallet),
    active: recoveryJobActive,
    settle: async (op, grant, recent) =>
      (await import("./zap-out")).settleIsolatedAccounts(
        op,
        grant,
        undefined,
        recent,
      ),
    recentlyClosed: (op) =>
      !!op.zapOut?.tokens.some(
        (token) =>
          token.isolated?.phase === "closed" &&
          Date.now() - Date.parse(token.isolated.closedAt ?? "") <
            24 * 60 * 60_000,
      ),
    log: (message) => console.log(message),
  });
}
/** The automatic wallet sweep (wallet-sweep-auto.ts) with the engine's real
 * dependencies: every token of the vault's wallet except USDC, USDT and
 * SOL, at the owner's interval. Off while nobody is paired: its switch and
 * its notices are the bot's. */
export function engineAutoSweep(
  /** Tests only: the clock and the waits. */
  overrides: Partial<Pick<AutoSweepDependencies, "now" | "sleep">> = {},
) {
  return createAutoSweep({
    now: Date.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms).unref?.();
      }),
    vault: engineVaultGrant,
    settings: async (wallet) => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            intervalMs: prefs.autoSweepMinutes * 60_000,
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
            // The wallet's own record, not the preferences (keep-list.ts).
            keepMints: await ownerKeepMints(wallet),
          }
        : null;
    },
    // Without the list: whether a pass it keeps from running was due.
    interval: async () => {
      const prefs = await ownerPrefs();
      return prefs ? prefs.autoSweepMinutes * 60_000 : null;
    },
    paused: automationPaused,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    hold: () => holdSweep("auto"),
    yieldTo: () => sweepTurnRequested(),
    tokens: readWalletTokens,
    estimates: (holdings) => sweepEstimates(holdings),
    quote: (mint, amountAtomic, slippageBps, priorityFeeLamports) =>
      sweepQuote(mint, amountAtomic, slippageBps, priorityFeeLamports),
    usage: sweepUsage,
    operations: (wallet) => list<Operation>("operation", wallet),
    operationChanges: (wallet, sinceMs) =>
      sweepOperationChanges(wallet, sinceMs),
    exits: listPositionExits,
    followers: listRangeFollowers,
    feesAbove: listFeesAbove,
    poolMints: async (address) => {
      const info = await poolInfo(address);
      return [info.x.mint, info.y.mint];
    },
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: cancelOperation,
    chainRefusal: (op, slippageBps) => sweepChainRefusal(op, slippageBps),
    received: (op) => receivedSol(op),
    symbols: async (mints) =>
      Object.fromEntries(
        (await tokenMetadata([...new Set(mints)].slice(0, 30))).flatMap(
          (row) => (row.symbol ? [[row.mint, row.symbol]] : []),
        ),
      ),
    state: {
      read: (wallet) =>
        get<AutoSweepState>(AUTO_SWEEP_STATE_KIND, wallet, wallet),
      write: (wallet, state) =>
        put(AUTO_SWEEP_STATE_KIND, wallet, wallet, state),
    },
    notify,
    audit: appendAudit,
    log: (message) => console.log(message),
    stopping: () => !!runtime.binpilotServicesStopping,
    ...overrides,
  });
}
export function engineDollarSweep() {
  const sale = engineSellToken();
  return createDollarSweep({
    now: Date.now,
    vault: engineVaultGrant,
    settings: async (wallet) => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            intervalMs: prefs.autoSweepMinutes * 60_000,
            keepMints: await ownerKeepMints(wallet),
          }
        : null;
    },
    enabled: () => usdcWorldState().sell,
    paused: automationPaused,
    available: () =>
      network === "mainnet-beta" &&
      integrationSettingsStatus().jupiterConfigured,
    stopping: () => !!runtime.binpilotServicesStopping,
    tokens: readWalletTokens,
    worlds: (wallet) => sellTokenWorlds(wallet),
    live: (wallet) => sellTokenDollarMints(wallet),
    locked: async (wallet) => {
      const [operations, exits, followers, feesAbove] = await Promise.all([
        list<Operation>("operation", wallet),
        listPositionExits(wallet),
        listRangeFollowers(wallet),
        listFeesAbove(wallet),
      ]);
      const locks = sweepLocks(operations, { exits, followers, feesAbove });
      const poolMints = new Map<string, string[]>();
      for (const pool of locks.pools.keys()) {
        const info = await poolInfo(pool);
        poolMints.set(pool, [info.x.mint, info.y.mint]);
      }
      return lockedMints(locks, poolMints);
    },
    values: (holdings) => holdingValuesUsd(holdings),
    sell: (request) => sale.sell(request),
    symbols: async (mints) =>
      Object.fromEntries(
        (await tokenMetadata([...new Set(mints)].slice(0, 30))).flatMap(
          (row) => (row.symbol ? [[row.mint, row.symbol]] : []),
        ),
      ),
    notify,
    audit: appendAudit,
    log: (message) => console.log(message),
  });
}
/** Everything of production the look at a sale's block (sandwich-check.ts)
 * stays out of the way of, besides the operations themselves: the engine
 * stopping, a protective exit, a TP/SL that fired and has not finished, a
 * follower moving, a wallet sweep (manual or automatic), any transaction in
 * the air. */
export async function sandwichProductionBusy(
  wallet: string,
  d: {
    stopping: () => boolean;
    protectiveExit: (wallet: string) => Promise<boolean>;
    exits: (wallet: string) => Promise<PositionExitRule[]>;
    followers: (wallet: string) => Promise<RangeFollowRule[]>;
    sweeping: () => unknown;
    live: () => Promise<unknown[]>;
  } = {
    stopping: () => !!runtime.binpilotServicesStopping,
    protectiveExit: protectiveExitUnderWay,
    exits: listPositionExits,
    followers: listRangeFollowers,
    sweeping: sweepHolder,
    live: observationOperations,
  },
) {
  return (
    d.stopping() ||
    !!d.sweeping() ||
    (await d.protectiveExit(wallet)) ||
    (await d.exits(wallet)).some(
      (rule) => rule.state === "exiting" && !rule.endedAt,
    ) ||
    (await d.followers(wallet)).some(
      (rule) => rule.state === "moving" && !rule.endedAt,
    ) ||
    (await d.live()).length > 0
  );
}
/** Where a sale's block is asked: the backup RPCs first, when there are
 * any (the endpoint of the monitors is then not touched at all), the
 * primary last. A failed read moves on to the next. */
export function sandwichEndpoints(
  primary: string,
  backups: string[] = backupRpcUrls(),
) {
  return [...new Set(backups.filter((url) => url !== primary)), primary];
}
/** The look at the block of a sale reported far below its quote
 * (sandwich-check.ts) with the engine's real dependencies. */
export function engineSandwichCheck(
  /** Tests only: the clock, the wallet and the transport of the read. */
  overrides: {
    now?: () => number;
    wallet?: () => string | null | undefined;
    fetcher?: typeof fetch;
  } = {},
) {
  return createSandwichCheck({
    now: overrides.now ?? Date.now,
    enabled: () => sandwichCheckEnabled() && network === "mainnet-beta",
    wallet:
      overrides.wallet ??
      (() => engineVaultGrant()?.wallet ?? vaultStatus().address),
    network: () => network,
    operations: operationsUpdatedSince,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    replace: (id, wallet, before, after) =>
      replace("operation", id, wallet, before, after),
    active: recoveryJobActive,
    busy: (wallet) => sandwichProductionBusy(wallet),
    // Every endpoint a read may go to, the monitors' own included.
    rpcIdle: () =>
      sandwichEndpoints(rpc().rpcEndpoint).every((endpoint) =>
        rpcQueueIdle(rpcSchedulerStatus(endpoint), rpcMinIntervalMs()),
      ),
    urgent: () =>
      !!runtime.binpilotServicesStopping ||
      sweepUsage().protectiveExits > 0 ||
      !!(
        globalThis as unknown as { binpilotRecoveryJobs?: Map<string, unknown> }
      ).binpilotRecoveryJobs?.size,
    block: (slot, cancel, attempt) => {
      const endpoints = sandwichEndpoints(rpc().rpcEndpoint);
      return readSandwichBlock(
        endpoints[(attempt - 1) % endpoints.length],
        slot,
        overrides.fetcher ?? fetch,
        undefined,
        cancel,
      );
    },
    state: {
      read: (wallet) =>
        get<SandwichCheckState>(SANDWICH_STATE_KIND, wallet, wallet),
      write: (wallet, state) => put(SANDWICH_STATE_KIND, wallet, wallet, state),
    },
    audit: appendAudit,
    notify,
    log: (message) => console.log(message),
  });
}
/** DLMM instructions that only create or size accounts: the first
 * transaction of an opening may hold nothing else. */
const OPENING_SETUP_INSTRUCTIONS = new Set([
  "initializePosition",
  "initializePosition2",
  "increasePositionLength2",
  "initializeBinArray",
  "initializeBinArrayBitmapExtension",
]);
/** A confirmed transaction of the opening carries a deposit: any DLMM
 * instruction that is not account setup, read from the bytes that were
 * signed (program ids are never in a lookup table, so nothing is fetched).
 * True on any doubt: bytes that do not parse, an instruction the program's
 * coder does not know. */
export function openingDepositConfirmed(op: Operation) {
  const coder = dlmmProgram(rpc()).coder.instruction as BorshInstructionCoder;
  return op.steps
    .filter((step) => step.status === "confirmed")
    .some((step) => {
      try {
        const { message } = VersionedTransaction.deserialize(
          Buffer.from(step.transaction, "base64"),
        );
        if (!message.compiledInstructions.length) return true;
        return message.compiledInstructions.some((ix) => {
          const program = message.staticAccountKeys[ix.programIdIndex];
          if (!program) return true;
          if (!program.equals(programId)) return false;
          const decoded = coder.decode(Buffer.from(ix.data));
          return !decoded || !OPENING_SETUP_INSTRUCTIONS.has(decoded.name);
        });
      } catch {
        return true;
      }
    });
}
/** The position account of an opening as it is on chain now. Whether it
 * exists, whose it is and whether it holds any liquidity share all come
 * from ONE account read, at or after the opening's confirmed steps (a node
 * behind them is refused by `minContextSlot` and by the slot it answers
 * with). The amounts, for a position that holds liquidity, come from the
 * pool client; an answer that disagrees with the account is a lagging one
 * and throws. */
export async function readOpeningPosition(
  op: Operation,
): Promise<AftermathPosition> {
  const connection = rpc();
  const key = new PublicKey(op.input.position!);
  const floor = contextFloor(op);
  const account = await connection.getAccountInfoAndContext(key, {
    commitment: "confirmed",
    ...(floor ? { minContextSlot: floor } : {}),
  });
  const slot = account.context.slot;
  if (slot < floor)
    throw new RpcContextLag("Estado da posição ainda não sincronizado.");
  if (!account.value) return { exists: false, slot };
  if (!account.value.owner.equals(programId))
    throw new Error("A conta lida não é uma posição Meteora.");
  const wrapped = wrapPosition(dlmmProgram(connection), key, account.value);
  if (
    wrapped.owner().toBase58() !== op.wallet ||
    wrapped.lbPair().toBase58() !== op.input.pool
  )
    throw new Error(
      "A posição lida não pertence à carteira ou à pool da abertura.",
    );
  const empty = wrapped.liquidityShares().every((share) => share.isZero());
  const client = await poolClient(op.input.pool!);
  const info = await poolInfo(op.input.pool!, client);
  const base = {
    exists: true as const,
    slot,
    empty,
    lamports: account.value.lamports,
    minBin: wrapped.lowerBinId().toNumber(),
    maxBin: wrapped.upperBinId().toNumber(),
    symbolX: info.x.symbol,
    symbolY: info.y.symbol,
    solQuoted: info.y.mint === SOL,
  };
  if (empty) return { ...base, amountX: "0", amountY: "0" };
  const { positionData: data } = await client.getPosition(key);
  const amount = (raw: unknown, decimals: number) =>
    new Decimal(String(raw)).div(new Decimal(10).pow(decimals)).toFixed();
  const amountX = amount(data.totalXAmount, info.x.decimals);
  const amountY = amount(data.totalYAmount, info.y.decimals);
  if (
    data.owner.toBase58() !== op.wallet ||
    (new Decimal(amountX).isZero() && new Decimal(amountY).isZero())
  )
    throw new RpcContextLag(
      "A leitura dos valores da posição não acompanha a conta lida.",
    );
  return { ...base, amountX, amountY };
}
/** What becomes of an opening that stopped half way (opening-aftermath.ts)
 * with the engine's real dependencies: it is ended by itself, the owner is
 * told how the position stands, and a position left empty is closed for its
 * rent through the ordinary plan and execution of "Encerrar". */
export function engineOpeningAftermath(
  /** Tests only: the clock and the reads of the outside world. */
  overrides: Partial<OpeningAftermathDependencies> = {},
) {
  return createOpeningAftermath({
    now: Date.now,
    wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
    vault: engineVaultGrant,
    network: () => network,
    paused: automationPaused,
    operations: (wallet, sinceMs) =>
      operationsUpdatedSince(wallet, new Date(sinceMs).toISOString()),
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    active: recoveryJobActive,
    cancel: cancelOperation,
    // The bar of "🧹 Resolver pendência" (position-command's provenIdle):
    // every signature finalized or proven expired.
    proveIdle: async (op) => {
      if (recoveryJobActive(op.id))
        throw new PositionExitResolutionPending(
          "A recuperação desta operação ainda está em execução.",
        );
      if (operationNeverSigned(op)) return;
      await assertPositionExitAttemptsResolved(op);
    },
    pending: (error) =>
      error instanceof PositionExitResolutionPending ||
      error instanceof RpcContextLag,
    deposited: openingDepositConfirmed,
    position: readOpeningPosition,
    automations: endedOpeningAutomations,
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    state: {
      read: (operation, wallet) =>
        get<AftermathState>(AFTERMATH_STATE_KIND, operation, wallet),
      write: (operation, wallet, state) =>
        put(AFTERMATH_STATE_KIND, operation, wallet, state),
      pending: async (wallet) =>
        (
          await get<{ operations: string[] }>(
            AFTERMATH_PENDING_KIND,
            wallet,
            wallet,
          )
        )?.operations ?? [],
      setPending: (wallet, operations) =>
        put(AFTERMATH_PENDING_KIND, wallet, wallet, { operations }),
    },
    notify,
    // What the TP/SL and the follower handed over to be told with this
    // service's own notice (position-exit.ts, range-follow.ts).
    held: {
      list: (wallet) => entries(OPENING_HELD_KIND, wallet),
      // A payload that is not even JSON cannot be matched: dropped by id.
      remove: (row, wallet) =>
        row.value === null
          ? remove(OPENING_HELD_KIND, row.id)
          : removeExact(OPENING_HELD_KIND, row.id, wallet, row.value),
    },
    audit: appendAudit,
    mark: noteMark,
    log: (message) => console.log(message),
    ...overrides,
  });
}
/** The realized-loss breaker's look at closed positions (closed-pnl-observer.ts)
 * with the engine's real dependencies: the history view's enrichment and the
 * safety module's own observation, the panel open or not. */
export function engineClosedPnlObserver(
  /** Tests only: the clock, the wallet, the safety module and the
   * enrichment. */
  overrides: Partial<ClosedPnlObserverDependencies> = {},
) {
  return createClosedPnlObserver({
    now: Date.now,
    wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
    stopping: () => !!runtime.binpilotServicesStopping,
    record: automationSafetyRecord,
    // Local reads only: allOperations would also observe and reconcile the
    // live signatures, which the reconciliation worker already does here.
    recent: operationsUpdatedSince,
    operations: (wallet) => list<Operation>("operation", wallet),
    enrichClosed: enrichClosedOperations,
    enrichCycle: enrichCycleOperations,
    observe: observeClosedOperationsNow,
    background: withRpcBackgroundPriority,
    ...overrides,
  });
}
export type ServerServicesOptions = {
  /** Checked before every cycle: false while this process does not hold the
   * engine's single-instance lease (no automation, no rebroadcast). */
  gate?: () => boolean;
  /** Also run the full reconciliation worker (former `npm run worker`). */
  includeReconciliation?: boolean;
};
/** Background services. Only the engine process calls this (scripts/engine.ts,
 * or the opt-in BINPILOT_EMBEDDED_ENGINE runtime): never a Next.js server. */
export function startServerServices(options: ServerServicesOptions = {}) {
  const allowed = options.gate ?? (() => true);
  if (!runtime.binpilotSignedBatchSupervisor) {
    const batches = createServiceSupervisor(
      async () => {
        if (!allowed()) return;
        await workerTick({ manualBatchesOnly: true });
      },
      serviceErrorReporter("lotes assinados"),
      1000,
    );
    runtime.binpilotSignedBatchSupervisor = batches;
    batches.start();
  }
  if (options.includeReconciliation && !runtime.binpilotReconcileSupervisor) {
    let active = false;
    // Former worker loop: confirmation, ordered sending of approved batches
    // and history hydration. 750 ms while a batch is in flight, else 10 s.
    const reconcile = createServiceSupervisor(
      async () => {
        if (!allowed()) {
          active = false;
          return;
        }
        active = await workerTick();
      },
      serviceErrorReporter("reconciliação"),
      10000,
      () => (active ? 750 : 10000),
    );
    runtime.binpilotReconcileSupervisor = reconcile;
    reconcile.start();
  }
  if (!runtime.binpilotRangeAlertSupervisor) {
    // Range and PnL alerts for every position, read-only, vault optional:
    // discovery (getProgramAccounts) from the portfolio cache, shared with the
    // bot and kept 10 min unless a local operation changed it; each minute
    // only one targeted read of the known positions, with history and prices
    // only while a PnL alert is set, and the pools' volume only while the
    // volume alert is on. Nothing is read while no notification channel is
    // configured.
    const alerts = createRangeAlerts({
      wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
      portfolio: (wallet) => portfolio(wallet, true, { maxAgeMs: 10 * 60_000 }),
      readKnown: (wallet, addresses, { pnl }) =>
        readKnownPositions(wallet, addresses, { includeHistory: pnl, pnl }),
      enabled: () => configuredChannels(notificationSettings()).length > 0,
      marketCaps: (mints) => quickMarketCaps(mints),
      exits: listPositionExits,
      followers: listRangeFollowers,
      // The Auto Grid dual's positions: its own notices, not the plain
      // "saiu da faixa" (nothing is read while its switch is off).
      duals: async (wallet) =>
        autoGridDualEnabled()
          ? (
              await (
                await import("./auto-grid-dual-store")
              ).listDualRules(wallet)
            ).filter((rule) => !rule.endedAt)
          : [],
      ladderPositions: async (wallet) =>
        (await (await import("./split-ladder-store")).listSplitLadders(wallet))
          .filter((rule) => rule.state !== "ended")
          .flatMap((rule) =>
            rule.parts.flatMap((p) => (p.position ? [p.position] : [])),
          ),
      pnlAlertPercent: async () => {
        const owner = await readOwner();
        return owner
          ? (await readPrefs(owner.userId)).pnlAlertPercent
          : undefined;
      },
      // The pool's indexed record (Meteora data API, cached 20 s): the one
      // the snapshot just read refreshes in the background, so this mostly
      // joins that read. No RPC; background lane all the same.
      poolVolumes: (pools) =>
        withRpcBackgroundPriority(() =>
          readPoolVolumes(pools, indexedPoolMetrics),
        ),
      notify,
      notifyDelivered,
      get: (kind, id, wallet) => get(kind, id, wallet),
      put: (kind, id, wallet, value) => put(kind, id, wallet, value),
    });
    const holdAlerts = createHoldAlerts({
      wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
      portfolio: (wallet) => portfolio(wallet, true, { maxAgeMs: 10 * 60_000 }),
      enabled: () => configuredChannels(notificationSettings()).length > 0,
      hours: async () => {
        const owner = await readOwner();
        return owner
          ? (await readPrefs(owner.userId)).holdAlertHours
          : undefined;
      },
      // An Auto Grid and an Auto Grid dual hold their positions on purpose.
      held: async (wallet) => {
        const grids = (await listRangeFollowers(wallet))
          .filter((rule) => !rule.endedAt && rule.grid)
          .map((rule) => rule.position);
        const duals = autoGridDualEnabled()
          ? (
              await (
                await import("./auto-grid-dual-store")
              ).listDualRules(wallet)
            )
              .filter((rule) => !rule.endedAt)
              .map((rule) => rule.position)
          : [];
        return new Set([...grids, ...duals]);
      },
      notify,
      get: (kind, id, wallet) => get(kind, id, wallet),
      put: (kind, id, wallet, value) => put(kind, id, wallet, value),
    });
    const solFuelAlert = createSolFuelAlert({
      wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
      portfolio: (wallet) => portfolio(wallet, true, { maxAgeMs: 10 * 60_000 }),
      operations: (wallet) => list<Operation>("operation", wallet),
      enabled: () => configuredChannels(notificationSettings()).length > 0,
      notify,
      get: (kind, id, wallet) => get(kind, id, wallet),
      put: (kind, id, wallet, value) => put(kind, id, wallet, value),
    });
    const rangeAlerts = createServiceSupervisor(
      async () => {
        if (!allowed()) return;
        // The follower's held "refez a faixa" notices of positions whose
        // hour has ended (also after a restart): one summary each.
        void flushDueRebuildDigests();
        // The one-shot protective notices no channel took yet (an outage
        // past their retries, a restart): sent again until delivered.
        void flushNotificationOutbox();
        await alerts.tick();
        // "⏰ Aberta há mais de X h" (off by default): the same cached read.
        await holdAlerts.tick();
        // "SOL da carteira acabando": the same cached read.
        await solFuelAlert.tick();
      },
      // A failed read only delays the next notice: logged, never alerted.
      async (error) => {
        const detail = describeError(error);
        const seen = (runtime.binpilotServiceErrors ??= new Map());
        const key = `range-alerts:${detail}`;
        if (Date.now() - (seen.get(key) ?? 0) < REPEAT_MS) return;
        seen.set(key, Date.now());
        console.warn("[services] alertas de faixa:", detail);
      },
      60_000,
    );
    runtime.binpilotRangeAlertSupervisor = rangeAlerts;
    rangeAlerts.start();
  }
  runtime.binpilotServicesStopping = false;
  /** A failed look only delays the next one: logged, never alerted. */
  const quiet = (service: string) => async (error: unknown) => {
    const detail = describeError(error);
    const seen = (runtime.binpilotServiceErrors ??= new Map());
    const key = `${service}:${detail}`;
    if (Date.now() - (seen.get(key) ?? 0) < REPEAT_MS) return;
    seen.set(key, Date.now());
    console.warn(`[services] ${service}:`, detail);
  };
  if (!runtime.binpilotSmartWalletSupervisor && network === "mainnet-beta") {
    // Smart wallets: their open positions from Meteora's indexed API, each
    // wallet every 30 s (one read/s at most); only new positions are read
    // on chain. Read-only, vault optional, nothing sent.
    const monitor = engineSmartWalletMonitor();
    const smartWallets = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await monitor.tick();
      },
      quiet("smart wallets"),
      SMART_TICK_MS,
    );
    runtime.binpilotSmartWalletSupervisor = smartWallets;
    smartWallets.start();
  }
  if (!runtime.binpilotZapResumeSupervisor) {
    const resume = engineZapAutoResume();
    const zapResume = createServiceSupervisor(
      async () => {
        if (!allowed()) return;
        await resume.tick();
      },
      quiet("retomada de Zap Out"),
      ZAP_RESUME_INTERVAL_MS,
      // Sooner while a Zap Out a restart interrupted waits to be resumed.
      () => resume.nextDelay(),
    );
    runtime.binpilotZapResumeSupervisor = zapResume;
    zapResume.start();
  }
  if (!runtime.binpilotAutoSweepSupervisor) {
    const sweep = engineAutoSweep();
    const autoSweep = createServiceSupervisor(
      async () => {
        if (!allowed()) return;
        await sweep.tick();
      },
      quiet("varredura automática"),
      AUTO_SWEEP_TICK_MS,
    );
    runtime.binpilotAutoSweepSupervisor = autoSweep;
    autoSweep.start();
  }
  if (!runtime.binpilotDollarSweepSupervisor) {
    // The dollar world's leftovers, into USDC, with the `sell` switch on
    // (dollar-sweep.ts); nothing at all while it is off.
    const sweep = engineDollarSweep();
    const dollarSweep = createServiceSupervisor(
      async () => {
        if (!allowed()) return;
        await sweep.tick();
      },
      quiet("varredura em dólar"),
      AUTO_SWEEP_TICK_MS,
    );
    runtime.binpilotDollarSweepSupervisor = dollarSweep;
    dollarSweep.start();
  }
  if (!runtime.binpilotIsolatedJanitorSupervisor) {
    // Temporary accounts of isolated sales (sale-isolated.ts) left by an
    // operation that stopped, or by an engine that died: emptied back to
    // the wallet's own account and closed. One list of the wallet's
    // operations per look; nothing is read from the network without one.
    const janitor = engineIsolatedJanitor();
    const isolatedJanitor = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await janitor.tick();
      },
      quiet("contas temporárias da venda isolada"),
      ISOLATED_JANITOR_INTERVAL_MS,
    );
    runtime.binpilotIsolatedJanitorSupervisor = isolatedJanitor;
    isolatedJanitor.start();
  }
  if (!runtime.binpilotFeesAboveSupervisor) {
    // "Taxas ao sair por cima" (fees-above.ts): one chain read of the
    // positions that have it on, every 30 s; nothing at all with none.
    const fees = engineFeesAbove({
      observed: (wallet, positions) => {
        const at = new Date().toISOString();
        runtime.feesRead = {
          wallet,
          reads: Object.fromEntries(positions.map((p) => [p.address, at])),
        };
      },
    });
    const feesAbove = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await fees.tick();
      },
      quiet("taxas ao sair por cima"),
      FEES_ABOVE_TICK_MS,
    );
    runtime.binpilotFeesAboveSupervisor = feesAbove;
    feesAbove.start();
  }
  if (!runtime.binpilotRpcCreditsSupervisor) {
    // The main RPC's credits (rpc-credits.ts): the call counters saved once
    // a minute, Helius' own numbers every 30 min when its project ID is
    // saved, and the alert when the credits are about to end or the RPC
    // refuses calls. Runs with the vault locked too: the bot stops when the
    // RPC does.
    const credits = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await rpcCreditsTick();
      },
      quiet("créditos do RPC"),
      60_000,
    );
    runtime.binpilotRpcCreditsSupervisor = credits;
    credits.start();
  }
  if (!runtime.binpilotAutoGridDualSupervisor) {
    // The Auto Grid dual (auto-grid-dual-follower.ts): a strategy of its own,
    // OFF unless the owner turned it on (auto-grid-dual-flag.ts). One look at
    // its rules every 5 s; nothing is read from the chain while it is off or
    // there is no rule.
    let dual:
      | Promise<
          ReturnType<
            typeof import("./auto-grid-dual-engine").engineAutoGridDual
          >
        >
      | undefined;
    const autoGridDual = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        // Switched off: the module is not even loaded. Once it was (the dual
        // was on in this process), a rule left moving is still settled from
        // the operations store alone, so the owner is not locked out of it.
        if (!autoGridDualEnabled()) {
          if (dual) await (await dual).tick();
          return;
        }
        dual ??= import("./auto-grid-dual-engine").then((m) =>
          m.engineAutoGridDual(),
        );
        await (await dual).tick();
      },
      quiet("Auto Grid dual"),
      5_000,
    );
    runtime.binpilotAutoGridDualSupervisor = autoGridDual;
    autoGridDual.start();
  }
  if (!runtime.binpilotSplitLadderSupervisor) {
    // The ladder ("escada", split-ladder-watch.ts): one look at its ladders
    // every 5 s (the next part's notice, the rebuild above). The module is
    // loaded only once a ladder exists.
    let ladder:
      | Promise<
          ReturnType<
            typeof import("./split-ladder-engine").engineSplitLadderWatch
          >
        >
      | undefined;
    const splitLadder = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        if (!ladder) {
          const { listSplitLadders } = await import("./split-ladder-store");
          if (!(await listSplitLadders()).length) return;
          ladder = import("./split-ladder-engine").then(
            (m) => m.engineSplitLadderWatch(),
            (error) => {
              // Tried again at the next look.
              ladder = undefined;
              throw error;
            },
          );
        }
        await (await ladder).tick();
      },
      quiet("escada"),
      5_000,
    );
    runtime.binpilotSplitLadderSupervisor = splitLadder;
    splitLadder.start();
  }
  if (!runtime.binpilotOpeningAftermathSupervisor) {
    // An opening that stopped half way by the price (opening-aftermath.ts):
    // one indexed read of the operations changed lately, nothing else while
    // none is in that state.
    const aftermath = engineOpeningAftermath();
    const openings = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await aftermath.tick();
      },
      quiet("aberturas interrompidas"),
      AFTERMATH_TICK_MS,
    );
    runtime.binpilotOpeningAftermathSupervisor = openings;
    // From now on such an opening ends by itself: nobody is asked to
    // resolve it (execution.ts, operation-recovery.ts, the bot's card).
    setAftermathRunning({
      wallet: () => engineVaultGrant()?.wallet ?? vaultStatus().address,
      network: () => network,
    });
    openings.start();
  }
  if (!runtime.binpilotSandwichCheckSupervisor) {
    // The block of a sale already reported as far below its quote
    // (sandwich-check.ts): one indexed read of the operations changed
    // lately per look, and one block read per flagged sale, in idle time.
    const sandwich = engineSandwichCheck();
    const check = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await sandwich.tick();
      },
      quiet("verificação de sandwich"),
      SANDWICH_TICK_MS,
    );
    runtime.binpilotSandwichCheckSupervisor = check;
    check.start();
  }
  if (!runtime.binpilotClosedPnlSupervisor) {
    // Every close counts toward the realized-loss breaker, the panel open or
    // not (closed-pnl-observer.ts): one indexed local read per look while
    // the breaker is on; Meteora and the chain only for a close that is due.
    const observer = engineClosedPnlObserver();
    // A failed read waits for its next due time: logged once per distinct
    // error, never alerted.
    const logged = new Set<string>();
    const closedPnl = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        await observer.tick();
      },
      async (error) => {
        const detail = describeError(error);
        if (logged.has(detail)) return;
        if (logged.size >= 50) logged.clear();
        logged.add(detail);
        console.log("[services] PnL das posições encerradas:", detail);
      },
      CLOSED_PNL_TICK_MS,
    );
    runtime.binpilotClosedPnlSupervisor = closedPnl;
    closedPnl.start();
  }
  if (!runtime.binpilotTriggerAdviceSupervisor && network === "mainnet-beta") {
    // The trigger advisor (trigger-advice.ts): every 10 min it looks whether
    // its 12-hourly run is due. Read-only (store, Meteora index, the public
    // candles); a failure is logged and waits for the next look, never
    // touching the automations.
    // A run takes minutes (the candles are paced): it is not awaited here,
    // so stopping the engine never waits for it (it stops between positions).
    const advisor = engineTriggerAdvisor();
    const report = quiet("sugestão de gatilho");
    const advice = createServiceSupervisor(
      async () => {
        if (!allowed() || runtime.binpilotServicesStopping) return;
        void advisor.tick().catch(report);
      },
      report,
      TRIGGER_ADVICE_TICK_MS,
    );
    runtime.binpilotTriggerAdviceSupervisor = advice;
    advice.start();
  }
  if (runtime.binpilotServiceSupervisor) return;
  const supervisor = createServiceSupervisor(async () => {
    if (!allowed()) return;
    // Capabilities remain exclusively in this process and expire with the vault.
    for (const { wallet, grant } of backgroundVaultGrants()) {
      // Plans cancelled, expired or lost on a restart give back the TP/SL and
      // follower they paused; completed ones resume them. Before the
      // restores below, which attach what this made active again.
      await settleManualPauses(wallet).catch((error) =>
        console.warn("[services] pausas manuais:", describeError(error)),
      );
      // A follower an earlier version left paused with nothing to give it
      // back: the owner is told, once. Nothing is resumed.
      await tellStuckFollowers(wallet, network).catch((error) =>
        console.warn(
          "[services] acompanhar pausado sem registro:",
          describeError(error),
        ),
      );
      const results = await Promise.allSettled([
        restoreRangeFollowers(wallet, grant),
        restorePositionExits(wallet, grant),
      ]);
      // Closed-position check: one batched finalized read per wallet at
      // most every 5 min (sooner on request). A failure never ends a rule
      // and never stops the automations above.
      try {
        await sweepClosedRules(wallet);
      } catch (error) {
        const detail = describeError(error);
        const seen = (runtime.binpilotServiceErrors ??= new Map());
        const key = `closure:${detail}`;
        if (Date.now() - (seen.get(key) ?? 0) >= REPEAT_MS) {
          seen.set(key, Date.now());
          console.warn(
            "[services] verificação de posições encerradas:",
            detail,
          );
        }
      }
      for (const result of results)
        if (result.status === "rejected") {
          throw result.reason;
        }
    }
  }, serviceErrorReporter("automações"));
  runtime.binpilotServiceSupervisor = supervisor;
  supervisor.start();
}
export function serverServicesStatus() {
  const idle: ServicesSnapshot["server"] = { running: false, busy: false };
  return {
    automations: runtime.binpilotServiceSupervisor?.status() || idle,
    signedBatches: runtime.binpilotSignedBatchSupervisor?.status() || idle,
    reconciliation: runtime.binpilotReconcileSupervisor?.status() || idle,
  };
}

export async function serverServicesSnapshot(
  wallet?: string,
): Promise<ServicesSnapshot> {
  const [followers, exits, feesAbove] = wallet
    ? await Promise.all([
        list<RangeFollowRule>("range-follow", wallet),
        list<PositionExitRule>("position-exit", wallet),
        listFeesAbove(wallet),
      ])
    : [[], [], []];
  const engineVault = engineVaultGrant();
  const feesReason =
    !wallet || engineVault?.wallet !== wallet
      ? "Aguardando o cofre desta carteira"
      : !runtime.binpilotFeesAboveSupervisor?.status().running
        ? "Serviço parado"
        : network !== "mainnet-beta" ||
            !integrationSettingsStatus().jupiterConfigured
          ? "Requer mainnet e Jupiter"
          : feesAbove.length && !(await readOwner().catch(() => null))
            ? "Proprietário do Telegram indisponível"
            : feesAbove.length &&
                (await protectiveExitUnderWay(wallet, {
                  usage: sweepUsage,
                  exits: async () => exits,
                }))
              ? "Saída prioritária em andamento"
              : undefined;
  return {
    server: runtime.binpilotServiceSupervisor?.status() || {
      running: false,
      busy: false,
    },
    manualBatches: runtime.binpilotSignedBatchSupervisor?.status() || {
      running: false,
      busy: false,
    },
    reconciliation: runtime.binpilotReconcileSupervisor?.status() || {
      running: false,
      busy: false,
    },
    network,
    jupiter: jupiterUsage(),
    authenticated: !!wallet,
    vaultUnlocked:
      !!wallet && backgroundVaultGrants().some((g) => g.wallet === wallet),
    // Public like GET /vault's `engine` (no grant id, no wallet).
    engineVault: {
      unlocked: !!engineVault,
      source: engineVault?.source ?? null,
    },
    followers: followers
      .filter((r) => (!r.network || r.network === network) && !r.endedAt)
      .map((rule) => ({ rule, job: rangeFollowerJob(rule.id) })),
    exits: exits
      .filter((r) => r.network === network && !r.endedAt)
      .map((rule) => ({ rule, job: positionExitJob(rule.id) })),
    endedFollowers: followers
      .filter((r) => (!r.network || r.network === network) && !!r.endedAt)
      .map((rule) => ({ rule, job: rangeFollowerJob(rule.id) })),
    endedExits: exits
      .filter((r) => r.network === network && !!r.endedAt)
      .map((rule) => ({ rule, job: positionExitJob(rule.id) })),
    feesAbove,
    feesHealth: {
      reason: feesReason,
      reads:
        runtime.feesRead && runtime.feesRead.wallet === wallet
          ? runtime.feesRead.reads
          : {},
    },
    ...(wallet
      ? {
          automationPause: (
            await automationSafetyStatus(wallet).catch(
              (error) => (
                logSwallowed("server-services:serverServicesSnapshot#1", error),
                undefined
              ),
            )
          )?.killSwitch,
          // The same default the bot gives a new TP/SL (its Ajustes).
          newExitPriorityFeeLamports: tpslExitFee(
            await ownerPrefs().catch(
              (error) => (
                logSwallowed("server-services:serverServicesSnapshot#2", error),
                undefined
              ),
            ),
          ),
        }
      : {}),
  };
}

/** Stop every loop and wait (bounded) for an in-flight cycle to finish,
 * then release every TP/SL and follower job (no rule changes) and wait for
 * their evaluations in flight: the caller locks the vault after this, and a
 * job still ticking would see a locked vault. The restore after the next
 * unlock attaches them again. */
export async function stopServerServices(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  runtime.binpilotServicesStopping = true;
  const pending = [
    runtime.binpilotZapResumeSupervisor,
    runtime.binpilotAutoSweepSupervisor,
    runtime.binpilotDollarSweepSupervisor,
    runtime.binpilotIsolatedJanitorSupervisor,
    runtime.binpilotFeesAboveSupervisor,
    runtime.binpilotRpcCreditsSupervisor,
    runtime.binpilotAutoGridDualSupervisor,
    runtime.binpilotSplitLadderSupervisor,
    runtime.binpilotOpeningAftermathSupervisor,
    runtime.binpilotSandwichCheckSupervisor,
    runtime.binpilotClosedPnlSupervisor,
    runtime.binpilotTriggerAdviceSupervisor,
    runtime.binpilotSmartWalletSupervisor,
    runtime.binpilotServiceSupervisor,
    runtime.binpilotSignedBatchSupervisor,
    runtime.binpilotReconcileSupervisor,
    runtime.binpilotRangeAlertSupervisor,
  ].map((supervisor) => supervisor?.stop());
  runtime.binpilotZapResumeSupervisor = undefined;
  runtime.binpilotAutoSweepSupervisor = undefined;
  runtime.binpilotDollarSweepSupervisor = undefined;
  runtime.binpilotIsolatedJanitorSupervisor = undefined;
  runtime.binpilotFeesAboveSupervisor = undefined;
  runtime.feesRead = undefined;
  runtime.binpilotRpcCreditsSupervisor = undefined;
  runtime.binpilotAutoGridDualSupervisor = undefined;
  runtime.binpilotSplitLadderSupervisor = undefined;
  runtime.binpilotOpeningAftermathSupervisor = undefined;
  runtime.binpilotSandwichCheckSupervisor = undefined;
  runtime.binpilotClosedPnlSupervisor = undefined;
  runtime.binpilotTriggerAdviceSupervisor = undefined;
  runtime.binpilotSmartWalletSupervisor = undefined;
  setAftermathRunning(false);
  runtime.binpilotServiceSupervisor = undefined;
  runtime.binpilotSignedBatchSupervisor = undefined;
  runtime.binpilotReconcileSupervisor = undefined;
  runtime.binpilotRangeAlertSupervisor = undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    Promise.all(pending).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  // After the supervisors: a restore cycle can no longer attach a job.
  const remaining = Math.max(0, deadline - Date.now());
  const jobs = await Promise.all([
    detachAllPositionExits(remaining),
    detachAllRangeFollowers(remaining),
  ]);
  return finished && jobs.every(Boolean);
}
