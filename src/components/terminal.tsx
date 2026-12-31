"use client";
import type { OpeningRangeMode } from "@/lib/headroom";
import { usePanelLanguage } from "./language-switch";
import { usePathname, useRouter } from "next/navigation";
import {
  terminalGroupOf,
  terminalRoutes,
  terminalTabForPath,
  type TerminalTab,
} from "@/lib/terminal-routes";
import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "@/lib/operation-defaults";
import { RECOMMENDED_SLIPPAGE_BPS } from "@/lib/opening-tolerance";
import { useTableSort } from "./sort-header";
import { useOutOfRangeTitle } from "./use-out-of-range-title";
import { useScannerPreferences } from "./use-scanner-preferences";
import { AlertsPage } from "./alerts-page";
import type { TokenSentiment } from "@/lib/token-sentiment";
import type { SearchHit } from "@/lib/panel-search";
import { readWalletPreference, type WalletMode } from "@/lib/wallet-preference";
import type { TerminalWallet, Account } from "@/lib/wallet-connection";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { solanaAddress } from "@/lib/solana-address";
import {
  FAST_RESHAPE_STORAGE_KEY,
  parseFastReshapePreset,
  type FastReshapePreset,
} from "@/lib/fast-reshape";
import { usePoolSearch } from "./use-pool-search";
import { useScannerViewState } from "./scanner-view-state";
import { createSmartWalletsPoll, useSmartUnread } from "./smart-wallets";
import {
  autoGridOpeningDefaults,
  autoGridPresetFromUrl,
  LINK_NOT_RECOMMENDED,
  linkOpeningNotice,
  OPENING_LINK_KEYS,
} from "./auto-grid-opening";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import { useAutoGridDual } from "./auto-grid-dual-poll";
import { usePositionOpenings } from "./use-position-openings";
import { openingMarkFor, openingMarkOfRule } from "@/lib/position-opening";
import { rebalancesByPosition } from "@/lib/price-chart-marks";
import {
  DUAL_LINK_KEYS,
  dualLinkOpenedNotice,
  dualLinkRefusal,
  dualLinkStart,
  DUAL_LINK_VAULT_WAIT_MS,
  type DualLinkPreset,
} from "@/lib/auto-grid-dual-link";
import {
  autoGridFit,
  autoGridFitNote,
  type AutoGridSettings,
} from "@/lib/auto-grid-policy";
import {
  gridRangeMode,
  toggleAutoGrid,
  type GridToggle,
} from "./auto-grid-toggle";
import type { SwapReturn } from "./swap-return";
import type { MovePlan } from "./move-reopen";
import { createExitTriggerDraft } from "./position-exit-control";
import type { LastOpening } from "./last-opening";
import {
  openingLinkCheck,
  USDC_WORLD_OFF,
  type UsdcWorldLite,
} from "./usdc-ui";
import { quoteStrictOfPool, type Quote } from "@/lib/quote";
import {
  type DollarOpeningMark,
  readWorldTab,
  saveWorldTab,
} from "@/lib/world-panel";
import {
  readPositionKind,
  savePositionKind,
  type PanelKind,
} from "@/lib/position-kind";
import type { UsdcWorldView } from "@/lib/usdc-world-constants";
import { deliveryDraftFrom, type DeliveryDraft } from "./delivery-settings";
import { drawerEdits } from "./position-drawer";
import { defaultFollowLimits } from "@/lib/range-follow-budget";
import type { TransactionNotice } from "./transaction-dock";
import type { ExecutionActivity } from "@/lib/execution-feedback";
import { reviewClockRunning } from "./review-clock";
import { unsentClaimReview } from "@/lib/claim-sale";
import {
  AUTO_REQUOTE_MAX,
  shouldAutoRequote,
  type RequoteMark,
} from "./exit-requote";
import { canRequoteExit } from "@/lib/exit-requote-policy";
import { api, setReauthHandler } from "@/lib/terminal-api";
import { useEngineStatus } from "./engine-status";
import { vaultNotice } from "@/lib/vault-ui";
import { restoreTransactionNotices } from "@/lib/transaction-notices";
import { createServicesPoll, servicesRules } from "./services-snapshot";
import { usePollRules, usePollSelect } from "./shared-poll";
import { cardRules } from "@/lib/rules-read";
import { fuelText, moveFuel } from "@/lib/move-fuel";
import { refreshedText, type ReadState } from "@/lib/data-age";
import { solPriceUsd } from "@/lib/portfolio-pnl-totals";
import {
  parsePositionSort,
  POSITION_SORT_KEY,
  type PositionFilter,
  type PositionSort,
} from "@/lib/dashboard";
import {
  POSITION_VIEW_KEY,
  defaultPositionView,
  parsePositionView,
  type PositionView,
} from "./positions-list";
import { useWalletClosedPositions } from "./use-wallet-closed";
import { useWalletPerformance } from "./use-wallet-performance";
import type { RpcNodesView } from "./rpc-node-fields";
import {
  ZAP_IN_STORAGE_KEY,
  parseZapInPreset,
  type ZapInPreset,
} from "@/lib/zap-in";
import { latestTerminalClose } from "@/lib/recent-closed";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import { SOL, USDC } from "@/lib/tokens";
import { strategyLabels } from "@/lib/strategies";
import { lockPageScroll } from "@/lib/scroll-lock";
import type {
  Pool,
  Position,
  Operation,
  OperationInput,
  Strategy,
  AlertRule,
  IntegrationSettings,
  ServerVaultStatus,
  FollowLimits,
} from "@/lib/types";
import {
  alertTime,
  dateTime,
  LEDGER_COLUMNS,
  revealElement,
  revealPosition,
  type DepositFields,
} from "./terminal/terminal-helpers";
import { TerminalTopbar } from "./terminal/terminal-topbar";
import { BoardPage } from "./terminal/board-page";
import { SystemPages, type SettingsTabId } from "./terminal/system-pages";
import { WalletPages } from "./terminal/wallet-pages";
import { PageHead } from "./terminal/page-head";
import { PerformancePage } from "./terminal/performance-page";
import { ScannerPage } from "./terminal/scanner-page";
import { SimulatorPage } from "./simulator-page";
import { useScannerWatchlist } from "./use-scanner-watchlist";
import { LedgerPage } from "./terminal/ledger-page";
import { useHiddenValues } from "./hidden-values";
import { AppFooter } from "./terminal/app-footer";
import { ShareDialogs } from "./terminal/share-dialogs";
import { WalletDialog } from "./terminal/wallet-dialog";
import { ActionDialogs } from "./terminal/action-dialogs";
import { TerminalDocks } from "./terminal/terminal-docks";
import { WizardDialog } from "./terminal/wizard-dialog";
import { useVaultSession } from "./terminal/use-vault-session";
import { usePortfolioSync } from "./terminal/use-portfolio-sync";
import { useOperationPolling } from "./terminal/use-operation-polling";
import { useWizardChecks } from "./terminal/use-wizard-checks";
import { useOpeningWizard } from "./terminal/use-opening-wizard";
import { useOperationExecution } from "./terminal/use-operation-execution";
import { useOperationBuild } from "./terminal/use-operation-build";
import { useAutomationCommands } from "./terminal/use-automation-commands";
import { usePositionEntry } from "./terminal/use-position-entry";
import {
  positionUnitChange,
  useUnitChoices,
} from "./terminal/use-position-unit";
import { resultPnl } from "@/lib/position-unit";
import { useConnections } from "./terminal/use-connections";
import { usePanelAlerts } from "./terminal/use-panel-alerts";
import { usePanelViews } from "./terminal/use-panel-views";
import { useOutsideWallets } from "./use-outside-wallets";
export default function Terminal() {
  const language = usePanelLanguage();
  const router = useRouter();
  const pathname = usePathname();
  const tab = terminalTabForPath(pathname);
  const group = terminalGroupOf(tab);
  const setTab = useCallback(
    (next: TerminalTab) => {
      router.push(terminalRoutes[next]);
    },
    [router],
  );
  const [hidden, setHidden] = useHiddenValues();
  const [readPositions, setPositions] = useState<Position[]>([]);
  const { positions, setChoices } = useUnitChoices(readPositions);
  // The Simulador offers the open positions' pools, one each.
  const simulatorPools = useMemo(
    () =>
      [...new Map(positions.map((p) => [p.pool.address, p.pool.name]))].map(
        ([address, name]) => ({ address, name }),
      ),
    [positions],
  );
  useOutOfRangeTitle(positions);
  const {
    filters: scannerFilters,
    setFilters: setScannerFilters,
    sort,
    setSort,
    tab: scannerTab,
    setTab: setScannerTab,
    storageError: scannerStorageError,
  } = useScannerPreferences();
  const scannerWatchlist = useScannerWatchlist();
  const [sentimentReports, setSentimentReports] = useState<TokenSentiment[]>(
    [],
  );
  const [operations, setOperations] = useState<Operation[]>([]);
  const [transactionNotices, setTransactionNotices] = useState<
    TransactionNotice[]
  >([]);
  function updateTransactionNotice(
    key: string,
    update: Partial<TransactionNotice>,
  ) {
    setTransactionNotices((items) =>
      items.map((item) => (item.key === key ? { ...item, ...update } : item)),
    );
  }
  const [walletSol, setSol] = useState<number>();
  const [portfolioLoaded, setPortfolioLoaded] = useState(false);
  /** The operations read answered for this wallet (its alerts are listed). */
  const [operationsLoaded, setOperationsLoaded] = useState(false);
  /** Why the last read of the operations failed ("": it worked). */
  const [operationsFailed, setOperationsFailed] = useState("");
  const [watchedWallet, setWatchedWallet] = useState("");
  const [walletInput, setWalletInput] = useState("");
  /** The positions' read: when, whether one runs now, why the last failed. */
  const [portfolioRead, setPortfolioRead] = useState<ReadState>({});
  const portfolioBusy = !!portfolioRead.busy;
  const [portfolioUpdated, setPortfolioUpdated] = useState("");
  const [monitorClock, setMonitorClock] = useState(Date.now());
  // Cards or Tabela: the choice is remembered per browser.
  const [chosenView, setPositionView] = useState<PositionView>();
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    setNarrow(window.matchMedia("(max-width: 900px)").matches);
    try {
      const stored = localStorage.getItem(POSITION_VIEW_KEY);
      if (stored !== null) setPositionView(parsePositionView(stored));
    } catch {
      /* Browser storage unavailable: the default view stays. */
    }
  }, []);
  // Nothing chosen yet: the overview first. Three positions or more read
  // better as a table (each row opens its card); fewer, as cards.
  const positionView: PositionView =
    chosenView ?? defaultPositionView(positions.length, narrow);
  function choosePositionView(next: PositionView) {
    setPositionView(next);
    try {
      localStorage.setItem(POSITION_VIEW_KEY, next);
    } catch {
      /* The view still changes for this visit. */
    }
  }
  const [openPositionRow, setOpenPositionRow] = useState<string>();
  // The open drawer's controls with an edit in progress (position-drawer).
  const [openDrawerEdits] = useState(drawerEdits);
  const [positionQuery, setPositionQuery] = useState("");
  const [positionFilter, setPositionFilter] = useState<PositionFilter>("all");
  // Histórico table: latest first until a header is clicked (remembered).
  const ledgerSort = useTableSort("ledger", LEDGER_COLUMNS, {
    key: "time",
    dir: "desc",
  });
  // Largest SOL value first by default (as the Telegram bot); the choice is
  // remembered per browser. The table's headers set this same state.
  const [positionSort, setPositionSort] = useState<PositionSort>("sol");
  useEffect(() => {
    try {
      setPositionSort(
        parsePositionSort(localStorage.getItem(POSITION_SORT_KEY)),
      );
    } catch {
      /* Browser storage unavailable: the default order stays. */
    }
  }, []);
  function choosePositionSort(next: PositionSort) {
    setPositionSort(next);
    try {
      localStorage.setItem(POSITION_SORT_KEY, next);
    } catch {
      /* The order still changes for this visit. */
    }
  }
  // Last order shown in each panel: neighbours only swap past a 2% difference.
  const solOrder = useRef<readonly string[]>([]);
  const dollarOrder = useRef<readonly string[]>([]);
  const manualOrder = useRef<readonly string[]>([]);
  const allOrder = useRef<readonly string[]>([]);
  // Left when the owner sends a dollar opening; read by the next positions
  // reading to open the dollar panel (world-panel.ts dollarSwitchAfterRead).
  const dollarOpening = useRef<DollarOpeningMark | undefined>(undefined);
  // The open panel (SOL or dollar): what the owner chose, remembered per
  // browser; without a choice the rule in lib/world-panel.ts decides.
  const [worldChoice, setWorldChoice] = useState<Quote | undefined>();
  // The open type tab (Todas, Auto Grid, Auto Grid dual, Manuais), remembered the
  // same way; without a choice lib/world-panel.ts activeKind decides.
  // `kindStored`: the choice only came from the browser (no pick in this
  // visit), so it gives way when its tab has no position.
  const [kindChoice, setKindChoice] = useState<PanelKind | undefined>();
  const [kindStored, setKindStored] = useState(false);
  useEffect(() => {
    setWorldChoice(readWorldTab());
    const stored = readPositionKind();
    setKindChoice(stored);
    setKindStored(!!stored);
  }, []);

  const [poolRefresh, setPoolRefresh] = useState(0);
  const [scannerAutoRefresh, setScannerAutoRefresh] = useState(true);
  const [updated, setUpdated] = useState("");
  const [query, setQuery] = useState("");
  // The header search's wallet: Carteiras selects it (or offers to save it).
  const [walletFocus, setWalletFocus] = useState<{
    address: string;
    at: number;
  }>();

  const walletFocused = useCallback(() => setWalletFocus(undefined), []);

  const [busy, setBusy] = useState(false);
  const [executionActivity, setExecutionActivity] =
    useState<ExecutionActivity | null>(null);
  const [executionUpdatedAt, setExecutionUpdatedAt] = useState(0);
  const [executionConnectionError, setExecutionConnectionError] =
    useState(false);
  const poolRead = useRef<AbortController | null>(null);
  function closeWizard() {
    if (busy && !poolRead.current && !executionActivity) return;
    if (poolRead.current) {
      poolRead.current.abort();
      poolRead.current = null;
      setBusy(false);
    }
    discardClaimReview();
    setWizard(null);
  }
  // Closing an unsent "Coletar + vender" review (or one still being planned)
  // discards it: the TP/SL and follower it paused come back now, not at its
  // expiry.
  function discardClaimReview() {
    if (claimReviewBuild.current) claimReviewBuild.current.discarded = true;
    const op = currentOpRef.current;
    if (!executingOperation.current && unsentClaimReview(op))
      void cancelPending(op);
  }
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  const {
    pools: poolList,
    hidden: scannerHidden,
    hiddenOmitted: scannerHiddenOmitted,
    loading: poolsLoading,
    error: searchError,
    nextPage: scannerNextPage,
    more: loadMorePools,
    moreError: poolsMoreError,
    readAt: poolsReadAt,
    triedAt: poolsTriedAt,
    answered: poolsAnswered,
  } = usePoolSearch(
    query,
    sort,
    poolRefresh,
    scannerFilters,
    scannerTab,
    scannerTab === "watchlist" ? scannerWatchlist.mints.join(",") : "",
  );
  const scannerView = useScannerViewState();
  const [walletDialog, setWalletDialog] = useState(false);
  const [smartPoll] = useState(createSmartWalletsPoll);
  const smartUnread = useSmartUnread(smartPoll, tab === "smart");
  const [walletTab, setWalletTab] = useState<"vault" | "external">("external");
  const [walletOptions, setWalletOptions] = useState<TerminalWallet[]>([]);
  const [signingMode, setSigningMode] = useState<"vault" | "external">("vault");
  const signingModeRef = useRef<"vault" | "external">("vault");
  const externalSigner = useRef<{
    wallet: TerminalWallet;
    account: Account;
  } | null>(null);
  const [walletRevision, setWalletRevision] = useState(0);
  const [vaultAddress, setVaultAddress] = useState("");
  const [vaultStatus, setVaultStatus] = useState<ServerVaultStatus | null>(
    null,
  );
  /** The vault was asked for once, answered or not. */
  const [vaultAsked, setVaultAsked] = useState(false);
  const [replaceVault, setReplaceVault] = useState(false);
  const [sourcePath, setSourcePath] = useState("");
  const [vaultPassword, setVaultPassword] = useState("");
  const [vaultPasswordConfirm, setVaultPasswordConfirm] = useState("");
  const [account, setAccount] = useState<{ address: string } | null>(null);
  const [config, setConfig] = useState({
    network: "mainnet-beta",
    maxInitialBins: 1400,
    jupiterConfigured: false,
    rpcConfigured: false,
    storage: "SQLite",
  });
  const [configRead, setConfigRead] = useState(false);
  // "Configurações" is a page of Sistema: the tab shown.
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("operation");
  const engine = useEngineStatus();
  const [reauth, setReauth] = useState<{
    message: string;
    resolve: (ok: boolean) => void;
  } | null>(null);
  useEffect(() => {
    // Sensitive actions answer "reauth-required": ask for the password once,
    // then api() retries the original request.
    setReauthHandler(
      (message) =>
        new Promise<boolean>((resolve) => setReauth({ message, resolve })),
    );
    return () => setReauthHandler(undefined);
  }, []);
  const [integrationSettings, setIntegrationSettings] =
    useState<IntegrationSettings | null>(null);
  const [rpcUrlInput, setRpcUrlInput] = useState("");
  const [jupiterKeyInput, setJupiterKeyInput] = useState("");
  const [transactionTransport, setTransactionTransport] = useState<
    "rpc" | "jito" | "jupiter" | "sender"
  >("rpc");
  const [jitoTip, setJitoTip] = useState(10000);
  const [deliveryDraft, setDeliveryDraft] = useState<DeliveryDraft>(() =>
    deliveryDraftFrom(null),
  );
  const [jitoRegion, setJitoRegion] = useState<
    "mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo"
  >("mainnet");
  const [bundleRpcInput, setBundleRpcInput] = useState("");
  // Saved URLs carry provider keys: masked (read-only) until the password,
  // then in full so they can be edited and tested in place; the public
  // default is never prefilled.
  const [rpcNodes, setRpcNodes] = useState<RpcNodesView | null>(null);
  const [removeBundleRpc, setRemoveBundleRpc] = useState(false);
  const [defaultRpc, setDefaultRpc] = useState(false);
  const [removeJupiterKey, setRemoveJupiterKey] = useState(false);
  const [savingConnections, setSavingConnections] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  // The form as the last read left it: only an edit of it is sent, so a save
  // of the group never writes these fields back (a revealed URL carries its
  // provider's key). Kept only while the page is open.
  const connectionsKey = JSON.stringify([
    transactionTransport,
    jitoTip,
    jitoRegion,
    deliveryDraft,
    rpcUrlInput,
    bundleRpcInput,
    defaultRpc,
    removeBundleRpc,
    removeJupiterKey,
    jupiterKeyInput,
  ]);
  const [connectionsBase, setConnectionsBase] = useState("");
  const [connectionsRead, setConnectionsRead] = useState(0);
  useEffect(() => {
    if (connectionsRead) setConnectionsBase(connectionsKey);
    // Only when a read landed: an edit is what this is measured against.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionsRead]);
  const [rules, setRules] = useState<AlertRule>({
    edgePercent: 10,
    minLiquidityUsd: 10000,
    enabled: true,
  });
  /** The wallet's alert rules were read (or their read failed: the saved
   * ones stand): the positions' alerts are computed with them. */
  const [rulesLoaded, setRulesLoaded] = useState(false);
  const [wizard, setWizard] = useState<OperationInput["action"] | null>(null);
  // Nova posição lists the pools of the scanner as it always was ("Degen",
  // with the owner's filters; a search also offers what they hide), whatever
  // tab the Scanner shows: a category tab chosen there left only its pools
  // in the wizard. Its own read only while the wizard is open
  // on another tab; on "Degen" both lists are the same read.
  const wizardOwnSearch = wizard === "open" && scannerTab !== "degen";
  const wizardSearch = usePoolSearch(
    query,
    sort,
    poolRefresh,
    scannerFilters,
    "degen",
    "",
    wizardOwnSearch,
  );
  const wizardPools = wizardOwnSearch
    ? wizardSearch
    : {
        pools: poolList,
        hidden: scannerHidden,
        loading: poolsLoading,
        error: searchError,
        answered: poolsAnswered,
      };
  const [step, setStep] = useState(0);
  const [selected, setSelected] = useState<Pool | null>(null);
  const [selectedPosition, setSelectedPosition] = useState<Position | null>(
    null,
  );
  const [strategy, setStrategy] = useState<Strategy>("spot");
  const [reshapeMode, setReshapeMode] = useState<"full" | "blocks">("full");
  const [fastReshapePreset, setFastReshapePreset] =
    useState<FastReshapePreset | null>(null);
  const [fastReshapeSettings, setFastReshapeSettings] = useState(false);
  const [zapInPreset, setZapInPreset] = useState<ZapInPreset | null>(null);
  const [zapInPool, setZapInPool] = useState<Pool | null>(null);
  // The review the owner acknowledged a transfer-hook warning for (hookKey).
  const [hookAck, setHookAck] = useState<string | null>(null);
  const [hookDialog, setHookDialog] = useState(false);
  const fastReshapeLabel = fastReshapePreset
    ? `${strategyLabels[fastReshapePreset.strategy]} · ${fastReshapePreset.mode === "full" ? "Faixa inteira" : "Por blocos"}`
    : "Configurar preset padrão";
  function configureFastReshape() {
    setWizard(null);
    setFastReshapeSettings(true);
  }
  // On by default: a SOL-only opening below the price follows it unless
  // the owner unticks it.
  const [followRange, setFollowRange] = useState(true);
  /** The opening's Auto Grid (null: a plain opening). */
  const [autoGrid, setAutoGridState] = useState<AutoGridSettings | null>(null);
  /** The Auto Grid, the fields it saved and the fields it sets, as of the
   * last render or of the last change made since (applyGrid, openWizard):
   * what every Auto Grid transition starts from, never the closure of an
   * older render (the `?autogrid=` link runs in an effect of the render in
   * which the vault session appeared). */
  const gridState = useRef<GridToggle<
    ReturnType<typeof createExitTriggerDraft>
  > | null>(null);
  /** Why the Auto Grid was turned off for the owner (steps 1–3). */
  const [gridNotice, setGridNotice] = useState("");
  /** What a link's request was changed to fit the pool's bin step (the width
   * cut to what fits one transaction, the trigger to the width): persistent
   * in the Capital step while the grid is on (cleared with it). */
  const [gridFitNotice, setGridFitNotice] = useState("");
  const [followLimits, setFollowLimits] =
    useState<FollowLimits>(defaultFollowLimits);
  const [parallelOpening, setParallelOpening] = useState(false);
  const [usdcWorld, setUsdcWorld] = useState<UsdcWorldLite>(USDC_WORLD_OFF);
  /** The wallet's USDC in US$ for the dollar opening (undefined: not read
   * yet; null: unreadable). */
  const [usdcBalance, setUsdcBalance] = useState<number | null | undefined>();
  useEffect(() => {
    if (!account) return;
    let live = true;
    api<UsdcWorldView>("usdc-world")
      .then((view) => live && setUsdcWorld(view))
      .catch(() => live && setUsdcWorld(USDC_WORLD_OFF));
    return () => {
      live = false;
    };
  }, [account]);
  const selectedIsDollarPool =
    !!selected && quoteStrictOfPool(selected) === "USDC";
  useEffect(() => {
    if (
      !account ||
      (wizard !== "open" && wizard !== "add") ||
      !selectedIsDollarPool
    )
      return;
    let live = true;
    setUsdcBalance(undefined);
    api<UsdcWorldView & { walletUsdc: number | null }>("usdc-world?balance=1")
      .then((view) => {
        if (!live) return;
        setUsdcWorld(view);
        setUsdcBalance(view.walletUsdc);
      })
      .catch(() => live && setUsdcBalance(null));
    return () => {
      live = false;
    };
  }, [account, wizard, selectedIsDollarPool, selected?.address]);
  // The wallet's balances of the selected pool's tokens other than SOL
  // (SOL is walletSol): "Saldo" and "Máx" under each amount of the opening
  // and the add. Read when the pool or the wizard changes; undefined while
  // reading, null for a mint that could not be read.
  const [tokenBalances, setTokenBalances] = useState<
    Record<string, number | null> | undefined
  >();
  const balanceMints = selected
    ? [selected.x.mint, selected.y.mint].filter((m) => m !== SOL).join(",")
    : "";
  useEffect(() => {
    setTokenBalances(undefined);
    if (!account || (wizard !== "open" && wizard !== "add") || !balanceMints)
      return;
    let live = true;
    api<{ balances: Record<string, number | null> }>(
      `token-balances?mints=${encodeURIComponent(balanceMints)}`,
    )
      .then((view) => live && setTokenBalances(view.balances))
      .catch(
        () =>
          live &&
          setTokenBalances(
            Object.fromEntries(balanceMints.split(",").map((m) => [m, null])),
          ),
      );
    return () => {
      live = false;
    };
  }, [account, wizard, balanceMints]);
  // One services snapshot (5 s, paused while the tab is hidden) feeds the
  // TP/SL dock, the Serviços tab and the rules of each position.
  const [servicesPoll] = useState(() => createServicesPoll());
  useEffect(
    () => servicesPoll.setKey(account?.address ?? ""),
    [servicesPoll, account?.address],
  );
  const {
    followers,
    exits: exitRules,
    newExitFeeLamports,
  } = usePollSelect(servicesPoll, servicesRules);
  // The Auto Grid dual: nothing of it exists on the panel while it is off.
  const dual = useAutoGridDual(
    signingMode === "vault" ? account?.address : undefined,
  );
  const servicesRead = usePollRules(servicesPoll);
  /** What the cards can say of their automations (rules-read.ts). */
  const rulesRead = cardRules(servicesRead, dual.read);
  const operationStart = (id: string | undefined) => {
    const op = id ? operations.find((o) => o.id === id) : undefined;
    return op && Date.parse(op.createdAt);
  };
  const dualRuleOf = (position: string) =>
    dual.rules.find((r) => r.position === position && !r.endedAt);
  // Where each position was opened: the dual rule's own fixed mark, else the
  // one the bot saved with the opening operation (none: no marker).
  const savedOpenings = usePositionOpenings(
    account?.address,
    positions.map((p) => p.address),
  );
  const openingOf = (position: string) => {
    const rule = dualRuleOf(position);
    return openingMarkFor(
      rule ? openingMarkOfRule(rule) : undefined,
      savedOpenings[position],
    );
  };
  // How far the wallet's SOL goes in automatic moves (its button, its dialog).
  const fuel = useMemo(
    () => moveFuel(walletSol, operations, Date.now()),
    [walletSol, operations],
  );
  // The rebalances the bot made of each position, for the price charts.
  const rebalances = useMemo(
    () => rebalancesByPosition(operations),
    [operations],
  );
  const [dualMode, setDualMode] = useState(false);
  const [dualLink, setDualLink] = useState<DualLinkPreset | null>(null);
  // How the Auto Grid dual opening ended (the wizard's Execução step shows
  // it), and the form of a refused one to go back to.
  const [dualResult, setDualResult] = useState<DualOpeningResult | null>(null);
  const [dualRestore, setDualRestore] = useState<DualForm>();
  const [followBusy, setFollowBusy] = useState<string | null>(null);
  const [exitDraft, setExitDraft] = useState(createExitTriggerDraft);
  useEffect(() => {
    if (account?.address)
      setTransactionNotices((items) =>
        restoreTransactionNotices(items, operations, account.address),
      );
  }, [operations, account?.address]);

  const [exitBusy, setExitBusy] = useState<string | null>(null);
  const exitWalletRef = useRef(account?.address);
  exitWalletRef.current = account?.address;
  useEffect(() => {
    setExitBusy(null);
    setFollowBusy(null);
  }, [account?.address]);
  // "Coletar taxas na faixa" (fees-in-range.ts): read from the rules of
  // taxas ao sair por cima in the same snapshot.
  const feesAboveRules = usePollSelect(
    servicesPoll,
    (data) => data?.feesAbove ?? [],
  );
  const [feesInRangeBusy, setFeesInRangeBusy] = useState<string | null>(null);
  const [lower, setLower] = useState(5);
  const [upper, setUpper] = useState(5);
  /** What "Repetir última abertura" fills (last-opening.ts). */
  const [lastOpening, setLastOpening] = useState<LastOpening>();
  /** The range line of the opening starts open: the owner came for it. */
  /** The tab of the opening's options the owner opened; none: the first. */
  const [openingTab, setOpeningTab] = useState<string>();
  /** Why the range shown is not the last one used. */
  const [rangeNotice, setRangeNotice] = useState("");
  const [amountX, setAmountX] = useState("");
  const [amountY, setAmountY] = useState("");
  const [tokenX, setTokenX] = useState(SOL);
  const [tokenY, setTokenY] = useState(USDC);
  const [removePct, setRemovePct] = useState(100);
  const [removePart, setRemovePart] = useState<"all" | "above" | "below">(
    "all",
  );
  const [zapOut, setZapOut] = useState(false);
  // Typed text: empty impact = engine default (3%), empty minimum = quote.
  const [zapMaxImpact, setZapMaxImpact] = useState("");
  const [zapMinSol, setZapMinSol] = useState("");
  const [slippage, setSlippage] = useState(RECOMMENDED_SLIPPAGE_BPS);
  // A deposit (opening, adding) gets at least the default bins of tolerance
  // whatever the slippage gives in that pool (opening-tolerance.ts).
  const [depositMinBins, setDepositMinBins] = useState(true);
  const [priority, setPriority] = useState(DEFAULT_PRIORITY_FEE_LAMPORTS);
  const [currentOp, setCurrentOp] = useState<Operation | null>(null);
  const [shareOp, setShareOp] = useState<Operation | null>(null);
  const [sharePosition, setSharePosition] = useState<{
    position: Position;
    observedAt: string;
  } | null>(null);
  const [closedPnlLoading, setClosedPnlLoading] = useState(false);
  const [closedPnlError, setClosedPnlError] = useState("");
  const [shareModel, setShareModel] = useState<PnlShareModel | null>(null);
  // The "PnL fechadas" box open (SOL or dollar card), else null.
  const [closedListWorld, setClosedListWorld] = useState<"SOL" | "USDC" | null>(
    null,
  );
  const closeShare = useCallback(() => {
    setShareOp(null);
    setSharePosition(null);
    setShareModel(null);
  }, []);
  function openShare(op: Operation) {
    setWizard(null);
    setSharePosition(null);
    setShareModel(null);
    setShareOp(op);
  }
  function openModelShare(model: PnlShareModel) {
    setWizard(null);
    setSharePosition(null);
    setShareOp(null);
    setShareModel(model);
  }
  function openPositionShare(
    position: Position,
    observedAt = portfolioUpdated,
  ) {
    setWizard(null);
    setShareOp(null);
    setShareModel(null);
    setSharePosition({
      position: structuredClone({ ...position, pnl: resultPnl(position) }),
      observedAt,
    });
  }
  const [afterAction, setAfterAction] = useState<"reposition" | "sell" | null>(
    null,
  );
  /** "Trocar tokens antes do depósito": the deposit wizard to come back to
   * once that swap is done (swap-return.ts). */
  const [swapReturn, setSwapReturn] =
    useState<SwapReturn<DepositFields> | null>(null);
  // "Mover faixa" of a range too wide for one atomic rebalance: close the
  // position, then open a new one with the same width right below the price,
  // the same preset, the SOL it held and its TP/SL and follower
  // (move-reopen.ts). Each step keeps its own review.
  const [movePlan, setMovePlan] = useState<MovePlan | null>(null);
  const [ledgerWindow, setLedgerWindow] = useState("30d");
  const [ledgerSearch, setLedgerSearch] = useState("");
  const connectedAddress = useRef<string | null>(null);
  const connectionEpoch = useRef(0);
  const connectionMounted = useRef(true);
  const portfolioAddress = useRef("");
  const monitoredAddress = account?.address || watchedWallet;
  portfolioAddress.current = monitoredAddress;
  // The saved wallets he asked to see here too, read apart from his own
  // (outside-wallet.ts): nothing but the Painel's list and the search ever
  // gets them.
  const outside = useOutsideWallets({
    session: !!account,
    active: tab === "board",
    network: config.network,
    own: [monitoredAddress, vaultAddress],
  });
  // Positions closed outside the terminal (e.g. on meteora.ag) come from the
  // wallet's public Meteora history; terminal closes stay authoritative.
  const walletClosed = useWalletClosedPositions({
    wallet: monitoredAddress || "",
    enabled: config.network === "mainnet-beta",
    closeSignal: portfolioLoaded
      ? latestTerminalClose(operations) || ""
      : undefined,
  });
  const performance = useWalletPerformance(
    monitoredAddress || "",
    config.network === "mainnet-beta",
  );
  const [reviewClock, setReviewClock] = useState(0);
  /** Renewals in a row of the Zap Out review on screen (P6). */
  const autoRequotes = useRef(0);
  /** What the last renewal that changed the expected SOL did, for the
   * review it produced (`opId`): shown under "A cotação se atualiza
   * sozinha". */
  const [requoteChange, setRequoteChange] = useState<RequoteMark | null>(null);
  const [rangeMode, setRangeMode] = useState<OpeningRangeMode>("both");
  gridState.current = {
    grid: autoGrid,
    // Kept only here, never in a render's state.
    saved: (autoGrid && gridState.current?.saved) || null,
    ...(autoGrid && gridState.current?.linked ? { linked: true as const } : {}),
    ...(autoGrid && gridState.current?.gridMode
      ? { gridMode: gridState.current.gridMode }
      : {}),
    fields: {
      rangeMode,
      lower,
      strategy,
      followRange,
      exitDraft,
      parallelOpening,
      amountX,
      upper,
      amountY,
    },
  };
  // A range that is no longer SOL only below the price is no Auto Grid: the
  // fields it replaced come back, with the range kind now chosen. (Every
  // control of the wizard goes through editOpeningFields already; this
  // catches any other way.)
  useEffect(() => {
    const state = gridState.current;
    // The grid's own kind: "ask" in a SOL-TOKEN pool (grid-mirror.ts).
    if (!state?.grid || rangeMode === gridRangeMode(state)) return;
    const off = toggleAutoGrid(state, null, createExitTriggerDraft());
    applyGrid({ ...off, fields: { ...off.fields, rangeMode } });
    // Only when the range kind changes; applyGrid reads the ref above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeMode]);
  const reviewClockOn = reviewClockRunning(!!wizard, currentOp);
  useEffect(() => {
    if (!reviewClockOn) return;
    setReviewClock(Date.now());
    const id = setInterval(() => setReviewClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, [reviewClockOn, currentOp?.id]);
  // Restore the preferred mode before either wallet starts restoring its session.
  useEffect(() => {
    let mode: WalletMode = "vault";
    try {
      mode = readWalletPreference(window.localStorage);
    } catch {
      /* Browser storage unavailable. */
    }
    signingModeRef.current = mode;
    setSigningMode(mode);
    setWalletTab(mode);
  }, []);
  // Slippage and priority stay in this browser, as ever; the bot keeps its
  // own. Two groups write this record: each its part, the rest as it was.
  const [savedPreferences, setSavedPreferences] = useState({
    slippage: RECOMMENDED_SLIPPAGE_BPS,
    priority: DEFAULT_PRIORITY_FEE_LAMPORTS,
    depositMinBins: true,
  });
  const [savedRules, setSavedRules] = useState(rules);
  function storePreferences(part: Record<string, unknown>) {
    let saved: Record<string, unknown> = {};
    try {
      saved = JSON.parse(
        localStorage.getItem("binpilot-community:preferences") || "{}",
      );
    } catch {
      /* A broken record is replaced by this one. */
    }
    localStorage.setItem(
      "binpilot-community:preferences",
      JSON.stringify({ ...saved, ...part }),
    );
  }
  useEffect(() => {
    const saved = localStorage.getItem("binpilot-community:preferences");
    if (saved)
      try {
        const p = JSON.parse(saved);
        setSlippage(p.slippage ?? RECOMMENDED_SLIPPAGE_BPS);
        setDepositMinBins(p.depositMinBins ?? true);
        setPriority(p.priority ?? DEFAULT_PRIORITY_FEE_LAMPORTS);
        setRules(p.rules ?? rules);
        setSavedPreferences({
          slippage: p.slippage ?? RECOMMENDED_SLIPPAGE_BPS,
          priority: p.priority ?? DEFAULT_PRIORITY_FEE_LAMPORTS,
          depositMinBins: p.depositMinBins ?? true,
        });
        setSavedRules(p.rules ?? rules);
      } catch {
        /* Defaults remain available. */
      }
  }, []);
  useEffect(() => {
    try {
      setFastReshapePreset(
        parseFastReshapePreset(localStorage.getItem(FAST_RESHAPE_STORAGE_KEY)),
      );
    } catch {
      /* Settings remain unconfigured when storage is unavailable. */
    }
    try {
      setZapInPreset(
        parseZapInPreset(localStorage.getItem(ZAP_IN_STORAGE_KEY)),
      );
    } catch {
      /* Zap In asks for a preset when storage is unavailable. */
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === FAST_RESHAPE_STORAGE_KEY)
        setFastReshapePreset(parseFastReshapePreset(event.newValue));
      if (event.key === ZAP_IN_STORAGE_KEY)
        setZapInPreset(parseZapInPreset(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    setRulesLoaded(false);
    if (account)
      api<AlertRule>("rules")
        .then(setRules)
        .catch((e) => setError(e.message))
        .finally(() => setRulesLoaded(true));
  }, [account]);
  const veil = (value: string) => (hidden ? "••••••" : value);
  const notify = useCallback((text: string) => setToast(text), []);
  const copyAddress = useCallback(
    (address: string) => {
      void navigator.clipboard
        .writeText(address)
        .then(() => notify("Endereço copiado."))
        .catch(() => notify("Não foi possível copiar o endereço."));
    },
    [notify],
  );
  const vaultOpenHere = !!account && signingMode === "vault";
  // No session here: the engine may still hold the vault open (auto-unlock).
  const signedOut = vaultNotice({
    engine: vaultStatus?.engine,
    session: false,
  });
  const { applyVaultStatus } = useVaultSession({
    connectedAddress,
    connectionEpoch,
    connectionMounted,
    externalSigner,
    setAccount,
    setCurrentOp,
    setError,
    setOperations,
    setOperationsLoaded,
    setPortfolioLoaded,
    setPositions,
    setReplaceVault,
    setShareOp,
    setSharePosition,
    setSigningMode,
    setSol,
    setSourcePath,
    setVaultAddress,
    setVaultPassword,
    setVaultPasswordConfirm,
    setVaultAsked,
    setVaultStatus,
    setWalletOptions,
    setWalletRevision,
    setWatchedWallet,
    setWizard,
    signingModeRef,
    walletDialog,
    walletRevision,
  });
  const settingsPage = tab === "settings";
  useEffect(() => {
    let stopped = false;
    if (!settingsPage) {
      setRpcUrlInput("");
      setJupiterKeyInput("");
      setDefaultRpc(false);
      setRemoveJupiterKey(false);
      setConnectionError("");
      setConnectionsBase("");
      return;
    }
    if (!account) {
      setIntegrationSettings(null);
      return;
    }
    // A fresh read each time the page opens: until it answers (or if it
    // fails) "Salvar conexões" stays off, never saving over the values of
    // an earlier read.
    setIntegrationSettings(null);
    api<IntegrationSettings>("settings")
      .then((value) => {
        if (!stopped) {
          setIntegrationSettings(value);
          setTransactionTransport(value.transactionTransport ?? "rpc");
          setJitoTip(value.jitoTipLamports ?? 10000);
          setJitoRegion(value.jitoRegion ?? "mainnet");
          setDeliveryDraft(deliveryDraftFrom(value));
          void loadRpcNodes(value.rpcSource, () => stopped);
        }
      })
      .catch((e) => {
        if (!stopped) setConnectionError(e.message);
      });
    return () => {
      stopped = true;
    };
  }, [settingsPage, account?.address]);
  useEffect(() => {
    let stopped = false;
    setSentimentReports([]);
    if (account?.address)
      api<{ reports: TokenSentiment[] }>("sentiments")
        .then((v) => {
          if (!stopped) setSentimentReports(v.reports);
        })
        .catch(() => {});
    return () => {
      stopped = true;
    };
  }, [account?.address]);
  // Read again when the engine answers: a panel opened while it restarted
  // kept "RPC público" and "sem Jupiter" until the page was reloaded.
  const engineOnline = engine.view.state === "online";
  useEffect(() => {
    if (configRead) return;
    let stopped = false;
    api<typeof config>("config")
      .then((value) => {
        if (stopped) return;
        setConfig(value);
        setConfigRead(true);
      })
      .catch((e) => {
        if (!stopped) setError(e.message);
      });
    return () => {
      stopped = true;
    };
  }, [configRead, engineOnline]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(id);
  }, [toast]);
  const { binsSettling, operationSettling, refresh, refreshNow } =
    usePortfolioSync({
      account,
      connectedAddress,
      dual,
      followers,
      monitoredAddress,
      operations,
      operationsLoaded,
      poolRefresh,
      poolsLoading,
      poolsTriedAt,
      portfolioAddress,
      positions,
      scannerAutoRefresh,
      setCurrentOp,
      setError,
      setMonitorClock,
      setOperations,
      setOperationsLoaded,
      setOperationsFailed,
      setPoolRefresh,
      setPortfolioLoaded,
      setPortfolioRead,
      setPortfolioUpdated,
      setPositions,
      setSol,
      setUpdated,
      tab,
      wizard,
    });
  /** The Scanner's list as a read (lib/data-age.ts). */
  const poolsRead = useMemo<ReadState>(
    () => ({
      ...(poolsReadAt === undefined ? {} : { at: poolsReadAt }),
      ...(poolsLoading ? { busy: true } : {}),
      ...(searchError ? { failed: searchError } : {}),
    }),
    [poolsReadAt, poolsLoading, searchError],
  );
  // A refresh the owner asked for says how it went; the automatic ones only
  // show in the age beside the data.
  const poolsAsked = useRef(false);
  const refreshPools = useCallback(() => {
    poolsAsked.current = true;
    setPoolRefresh((value) => value + 1);
  }, []);
  useEffect(() => {
    if (poolsTriedAt === undefined || !poolsAsked.current) return;
    poolsAsked.current = false;
    notify(refreshedText(searchError || undefined, poolsTriedAt));
    // The list's try is what ends the wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolsTriedAt]);
  /** "Atualizar dados" of the top bar: the open page's reads. */
  async function refreshPage() {
    if (tab === "scanner") {
      refreshPools();
      void refresh();
      return;
    }
    setPoolRefresh((value) => value + 1);
    if (tab === "performance") {
      // Its own reads (the 90-day history, the closed positions) take longer
      // and say their time beside the figures.
      performance.reload();
      walletClosed.reload();
    }
    if (tab === "services") {
      void engine.reload();
      await Promise.all([servicesPoll.refresh(), refreshNow()]);
      const { error, at = Date.now() } = servicesPoll.getState();
      notify(refreshedText(error, at));
      return;
    }
    void outside.refresh();
    const outcome = await refreshNow();
    // No wallet: nothing was read, so nothing was updated.
    if (outcome && tab !== "performance")
      notify(refreshedText(outcome.ok ? undefined : outcome.error, Date.now()));
  }

  const busyRef = useRef(busy);
  busyRef.current = busy;
  const discardClaimReviewRef = useRef(discardClaimReview);
  discardClaimReviewRef.current = discardClaimReview;
  const dialogKind = fastReshapeSettings
    ? "fast-reshape-dialog"
    : walletDialog
      ? "wallet-dialog"
      : wizard
        ? "wizard"
        : null;
  useEffect(() => {
    if (!dialogKind || shareOp || sharePosition) return;
    const dialog = document.querySelector<HTMLElement>(`.${dialogKind}`);
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const background = [
      document.querySelector("main"),
      document.querySelector("header"),
    ];
    const unlockScroll = lockPageScroll();
    background.forEach((element) => element?.setAttribute("inert", ""));
    const focusable = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary, [tabindex="0"]',
        ),
      ).filter((element) => element.getClientRects().length > 0);
    dialog.tabIndex = -1;
    (focusable()[0] || dialog).focus();
    const trap = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        (!busyRef.current || poolRead.current || executingOperation.current)
      ) {
        if (poolRead.current) {
          poolRead.current.abort();
          poolRead.current = null;
          setBusy(false);
        }
        if (dialogKind === "fast-reshape-dialog") setFastReshapeSettings(false);
        else if (dialogKind === "wallet-dialog") setWalletDialog(false);
        else {
          discardClaimReviewRef.current();
          setWizard(null);
          setCurrentOp(null);
        }
      }
      if (event.key !== "Tab") return;
      const nodes = focusable();
      const first = nodes[0],
        last = nodes.at(-1);
      if (!first) {
        event.preventDefault();
        dialog.focus();
      } else if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === dialog)
      ) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      document.removeEventListener("keydown", trap);
      unlockScroll();
      background.forEach((element) => element?.removeAttribute("inert"));
      if (previous?.isConnected) previous.focus();
    };
  }, [dialogKind, shareOp, sharePosition]);
  const silentOperations = useOperationPolling({
    account,
    connectedAddress,
    currentOp,
    executionActivity,
    operations,
    refresh,
    setClosedPnlError,
    setClosedPnlLoading,
    setCurrentOp,
    setExecutionConnectionError,
    setExecutionUpdatedAt,
    setOperations,
    setShareOp,
    shareOp,
    transactionNotices,
    wizard,
  });
  const {
    connectExternal,
    disconnect,
    loadRpcNodes,
    rememberWalletMode,
    saveConnections,
    unlockLocalWallet,
    vaultLocked,
    watchWallet,
  } = useConnections({
    account,
    applyVaultStatus,
    bundleRpcInput,
    connectedAddress,
    connectionEpoch,
    connectionMounted,
    defaultRpc,
    deliveryDraft,
    engine,
    externalSigner,
    integrationSettings,
    jitoRegion,
    jitoTip,
    jupiterKeyInput,
    notify,
    refresh,
    removeBundleRpc,
    removeJupiterKey,
    replaceVault,
    rpcUrlInput,
    setAccount,
    setBundleRpcInput,
    setBusy,
    setConfig,
    setConnectionError,
    setConnectionsRead,
    setCurrentOp,
    setDefaultRpc,
    setDeliveryDraft,
    setError,
    setExitDraft,
    setFollowRange,
    setIntegrationSettings,
    setJupiterKeyInput,
    setRpcNodes,
    setOperations,
    setOperationsLoaded,
    setPortfolioLoaded,
    setPositions,
    setRemoveBundleRpc,
    setRemoveJupiterKey,
    setRpcUrlInput,
    setSavingConnections,
    setSigningMode,
    setSol,
    setSourcePath,
    setVaultPassword,
    setVaultPasswordConfirm,
    setWalletDialog,
    setWalletRevision,
    setWalletTab,
    setWatchedWallet,
    setWizard,
    signingModeRef,
    sourcePath,
    transactionTransport,
    vaultAddress,
    vaultPassword,
    vaultPasswordConfirm,
    vaultStatus,
    walletInput,
    watchedWallet,
  });
  useEffect(() => {
    try {
      const saved = localStorage.getItem("binpilot-community:watched-wallet");
      if (!saved) return;
      const address = solanaAddress(saved);
      if (!address) {
        localStorage.removeItem("binpilot-community:watched-wallet");
        return;
      }
      setWalletInput(address);
      setWatchedWallet(address);
    } catch {
      /* Browser storage unavailable. */
    }
  }, []);
  const autoGridLink = useRef(false);
  useEffect(() => {
    if (autoGridLink.current || !account || signingMode !== "vault") return;
    const search = window.location.search;
    const preset = autoGridPresetFromUrl(search);
    if (!preset) return;
    autoGridLink.current = true;
    // A dollar link (quote=usdc) lands on the dollar panel.
    if (preset.quote === "USDC") {
      setWorldChoice("USDC");
      saveWorldTab("USDC");
      setKindChoice("auto-grid");
      setKindStored(false);
      savePositionKind("auto-grid");
    }
    const name = "Auto Grid";
    const url = new URL(window.location.href);
    for (const key of OPENING_LINK_KEYS) url.searchParams.delete(key);
    window.history.replaceState(null, "", url.toString());
    void (async () => {
      const pool = await smartPoolWizard(preset.pool);
      if (!pool) return;
      const dollarLink =
        preset.quote === "USDC" || quoteStrictOfPool(pool) === "USDC";
      const world = dollarLink
        ? await api<UsdcWorldView>("usdc-world").catch(() => USDC_WORLD_OFF)
        : USDC_WORLD_OFF;
      if (dollarLink) setUsdcWorld(world);
      const check = openingLinkCheck(
        name,
        pool,
        { quote: preset.quote },
        world,
      );
      if (!check.ok) {
        notify(check.message);
        return;
      }
      const dollar = check.quote === "USDC";
      // The width and the trigger fitted to the pool's step: a request that
      // does not fit opens at the widest range that does (and the trigger
      // that goes with it), said so persistently inside the wizard. Only
      // when not even the narrowest accepted range fits is it refused.
      const fit = autoGridFit(pool.binStep, preset.settings);
      if (!fit.ok) {
        setGridNotice(`${name}: ${fit.problem} Abri o assistente comum.`);
        return;
      }
      const settings = autoGridOpeningDefaults(pool.binStep, preset.settings);
      if (!settings) return;
      // From gridState, which openWizard has just set: never this effect's
      // closure (the fields of the render before the wizard opened).
      // A dollar opening has no range step to go back to: not "linked".
      setAutoGrid(settings, { linked: !dollar });
      const amount = preset.amount;
      if (amount) setAmountY(amount);
      setStep(3);
      setGridFitNotice(
        [
          preset.notRecommended ? LINK_NOT_RECOMMENDED : "",
          autoGridFitNote(pool.binStep, fit) ?? "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      notify(
        linkOpeningNotice({
          name,
          poolName: pool.name,
          settings,
          amount,
          dollar,
          notRecommended: preset.notRecommended,
          legacyAcumula: !!preset.legacyAcumula,
        }),
      );
    })();
    // Once, when the vault session is there (smartPoolWizard reads both).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, signingMode]);
  const linkSearchAtLoad = useRef(
    typeof window === "undefined" ? "" : window.location.search,
  );
  const dualLinkRead = useRef(false);
  const [dualLinkWaited, setDualLinkWaited] = useState(false);
  useEffect(() => {
    if (dualLinkStart(linkSearchAtLoad.current, undefined).kind === "none")
      return;
    const timer = setTimeout(
      () => setDualLinkWaited(true),
      DUAL_LINK_VAULT_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (dualLinkRead.current) return;
    const start = dualLinkStart(
      linkSearchAtLoad.current,
      signingMode === "external"
        ? "external"
        : account
          ? "unlocked"
          : vaultStatus && !vaultStatus.unlocked
            ? "locked"
            : undefined,
      dualLinkWaited,
    );
    if (start.kind === "wait") return;
    dualLinkRead.current = true;
    if (start.kind === "none") return;
    const url = new URL(window.location.href);
    for (const key of DUAL_LINK_KEYS) url.searchParams.delete(key);
    window.history.replaceState(null, "", url.toString());
    if (start.kind === "refuse") {
      notify(start.message);
      return;
    }
    const parsed = { preset: start.preset };
    void (async () => {
      let enabled: boolean;
      try {
        enabled = (await api<{ enabled: boolean }>("auto-grid-dual-world"))
          .enabled;
      } catch {
        notify(
          "Não consegui ler se o Auto Grid dual está ligado. Nada foi aberto.",
        );
        return;
      }
      const off = dualLinkRefusal({ vault: "unlocked", enabled });
      if (off) {
        notify(off);
        return;
      }
      let pool: Pool;
      try {
        pool = (await api<{ pool: Pool }>(`pool/${parsed.preset.pool}`)).pool;
      } catch (e) {
        notify(
          e instanceof Error
            ? `${e.message} Nada foi aberto.`
            : "Não foi possível ler a pool do link. Nada foi aberto.",
        );
        return;
      }
      const wrong = dualLinkRefusal({ vault: "unlocked", enabled, pool });
      if (wrong) {
        notify(wrong);
        return;
      }
      setDualLink(parsed.preset);
      if (!openWizard("open", pool)) {
        setDualLink(null);
        notify(
          "Há uma operação em andamento: abra o link do Auto Grid dual de novo quando ela terminar. Nada foi aberto.",
        );
        return;
      }
      // The box shows once the dual's poll has answered: ask it now.
      dual.refresh();
      notify(dualLinkOpenedNotice(pool.name, parsed.preset));
    })();
    // Once, when the vault status is there (it reads both).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, signingMode, vaultStatus, dualLinkWaited]);
  const {
    addJudged,
    claimSale,
    defaultRangePercent,
    depositProblem,
    depositTolerance,
    dollarAddFlow,
    dollarFlow,
    dollarPlain,
    dollarProblem,
    dollarRefusal,
    dualActive,
    dualOffer,
    dualShown,
    exitDraftWarnings,
    followWarnings,
    gridProblem,
    hookAcknowledged,
    hookKey,
    hookPending,
    hookReview,
    hookSymbols,
    maxToleranceBins,
    opening,
    openingRangeProblem,
    range,
    wizardHidden,
    zapLimitError,
  } = useWizardChecks({
    afterAction,
    amountX,
    amountY,
    autoGrid,
    config,
    currentOp,
    depositMinBins,
    dual,
    dualLink,
    dualMode,
    dualResult,
    exitDraft,
    followLimits,
    hookAck,
    lower,
    newExitFeeLamports,
    poolList: wizardPools.pools,
    query,
    rangeMode,
    scannerFilters,
    scannerHidden: wizardPools.hidden,
    selected,
    selectedPosition,
    setDualLink,
    setDualMode,
    setDualRestore,
    setDualResult,
    setHookAck,
    setHookDialog,
    setStep,
    signingMode,
    slippage,
    step,
    upper,
    usdcWorld,
    wizard,
    zapMaxImpact,
    zapMinSol,
    zapOut,
  });
  const buildingOperation = useRef(false);
  const executingOperation = useRef(false);
  /** The "Coletar + vender" review being planned; `discarded` once the
   * wizard closes before it arrives. */
  const claimReviewBuild = useRef<{ discarded: boolean } | null>(null);
  const currentOpRef = useRef(currentOp);
  currentOpRef.current = currentOp;
  const {
    applyGrid,
    choosePool,
    applyStrategy,
    copySmart,
    openWithStrategy,
    editOpeningFields,
    openSmartPool,
    openWizard,
    priceReading,
    readPriceNow,
    repeatLastOpening,
    returnToDeposit,
    setAutoGrid,
    smartPoolWizard,
  } = useOpeningWizard({
    signingMode,
    account,
    afterAction,
    buildingOperation,
    config,
    executingOperation,
    gridState,
    lastOpening,
    notify,
    poolRead,
    positions,
    selected,
    setAfterAction,
    setAmountX,
    setAmountY,
    setAutoGridState,
    setBusy,
    setCurrentOp,
    setDualRestore,
    setDualResult,
    setError,
    setExecutionConnectionError,
    setExecutionUpdatedAt,
    setExitDraft,
    setFollowLimits,
    setFollowRange,
    setGridFitNotice,
    setGridNotice,
    setLastOpening,
    setLower,
    setMovePlan,
    setOpeningTab,
    setParallelOpening,
    setRangeMode,
    setRangeNotice,
    setRemovePct,
    setRemovePart,
    setReshapeMode,
    setSelected,
    setSelectedPosition,
    setStep,
    setStrategy,
    setSwapReturn,
    setTokenX,
    setTokenY,
    setUpper,
    setWalletDialog,
    setWizard,
    setZapMaxImpact,
    setZapMinSol,
    setZapOut,
    upper,
    usdcWorld,
  });
  const {
    cancelPending,
    execute,
    prepare,
    recalculatePendingReshape,
    recalculateReshape,
    requoteExit,
    resume,
    retrySlippage,
  } = useOperationExecution({
    account,
    autoRequotes,
    buildingOperation,
    busy,
    connectedAddress,
    currentOp,
    currentOpRef,
    dollarOpening,
    executingOperation,
    externalSigner,
    notify,
    openWizard,
    poolList,
    positions,
    selected,
    selectedPosition,
    setAfterAction,
    setBusy,
    setCancellingId,
    setCurrentOp,
    setDualRestore,
    setDualResult,
    setError,
    setExecutionActivity,
    setExecutionConnectionError,
    setExecutionUpdatedAt,
    setMovePlan,
    setOperations,
    setPriority,
    setRequoteChange,
    setReshapeMode,
    setReviewClock,
    setSelected,
    setSelectedPosition,
    setSlippage,
    setStep,
    setStrategy,
    setSwapReturn,
    setTransactionNotices,
    setWizard,
    setZapMaxImpact,
    setZapMinSol,
    signingModeRef,
    updateTransactionNotice,
  });
  const { buildPlan, fastReshape, retryReshapeBuild, zapIn } =
    useOperationBuild({
      account,
      afterAction,
      amountX,
      amountY,
      autoGrid,
      buildingOperation,
      busy,
      cancelPending,
      claimReviewBuild,
      claimSale,
      config,
      configureFastReshape,
      connectedAddress,
      depositProblem,
      depositTolerance,
      execute,
      executingOperation,
      exitDraft,
      exitRules,
      exitWalletRef,
      fastReshapeLabel,
      fastReshapePreset,
      followLimits,
      followRange,
      followers,
      hookPending,
      hookSymbols,
      lower,
      movePlan,
      newExitFeeLamports,
      notify,
      operations,
      parallelOpening,
      priority,
      range,
      rangeMode,
      removePct,
      removePart,
      reshapeMode,
      resume,
      selected,
      selectedPosition,
      setAfterAction,
      setBusy,
      setCurrentOp,
      setError,
      setExecutionActivity,
      setExecutionConnectionError,
      setExecutionUpdatedAt,
      setMovePlan,
      setOperations,
      setStep,
      setSwapReturn,
      setTransactionNotices,
      setWalletDialog,
      setWizard,
      setZapInPool,
      signingModeRef,
      slippage,
      strategy,
      tokenX,
      tokenY,
      updateTransactionNotice,
      upper,
      usdcWorld,
      wizard,
      zapInPreset,
      zapLimitError,
      zapMaxImpact,
      zapMinSol,
      zapOut,
    });
  const {
    autoGridActivationFor,
    changeAutoGrid,
    changeFollower,
    changePositionExit,
    exitAutoGridAndSell,
    feesInRangeControl,
    feesInRangeMinSol,
    feesInRangeRule,
    openExitOperation,
    previewAutoGridExit,
    previewAutoGridRebalance,
  } = useAutomationCommands({
    account,
    dualRuleOf,
    exitRules,
    exitWalletRef,
    feesAboveRules,
    feesInRangeBusy,
    followBusy,
    followers,
    notify,
    priority,
    resume,
    servicesPoll,
    setError,
    setExitBusy,
    setFeesInRangeBusy,
    setFollowBusy,
    setWalletDialog,
    signingMode,
    usdcWorld,
  });
  const { entryControl } = usePositionEntry({
    account,
    hidden,
    notify,
    refresh,
    setError,
  });
  // P6: a Zap Out review on screen renews its expired quote by itself
  // (never while hidden, busy or sending; a closed wizard starts over).
  const autoRequoteOn =
    !!wizard &&
    !!currentOp &&
    currentOp.status === "review" &&
    canRequoteExit(currentOp) &&
    autoRequotes.current < AUTO_REQUOTE_MAX;
  useEffect(() => {
    if (!wizard) autoRequotes.current = 0;
  }, [wizard]);
  useEffect(() => {
    if (
      !shouldAutoRequote({
        op: currentOp,
        now: reviewClock || Date.now(),
        wizardOpen: !!wizard,
        busy: busy || buildingOperation.current || executingOperation.current,
        visible: document.visibilityState === "visible",
        renewed: autoRequotes.current,
      })
    )
      return;
    void requoteExit(true);
    // requoteExit reads the state of this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewClock, currentOp, wizard, busy]);
  // The panel reads SOL; the dollar figures are SOL times this price (a
  // price, not a total: read from every SOL position, whatever the tab).
  const solUsdPrice = solPriceUsd(positions);
  const { alertPool, alertPosition, alertsInbox, boardEmpty, viewAlertPool } =
    usePanelAlerts({
      account,
      hidden,
      monitoredAddress,
      openWizard,
      operations,
      operationsLoaded,
      poolList,
      portfolioLoaded,
      positions,
      rules,
      rulesLoaded,
      unread:
        (!portfolioLoaded && portfolioRead.failed) ||
        (!operationsLoaded && operationsFailed) ||
        undefined,
      updated,
    });
  const {
    activeTab,
    bothPanels,
    chooseWorld,
    closedLoaded,
    closedPnlCard,
    closedSolRows,
    closedUsdRows,
    displayedPositions,
    dollarSolUsd,
    dollarStrip,
    feesCard,
    inRangeSol,
    kindOf,
    ledgerIncomplete,
    ledgerPending,
    ledgerPeriod,
    nextStep,
    overall,
    panelKind,
    performanceMetrics,
    placedNow,
    placedPnlPercent,
    pnlSummary,
    pnlUsd,
    recentClosed,
    showPosition,
    sortedLedger,
    strips,
    summaryDollar,
    summaryPerformance,
    summarySol,
    world,
    worldPositions,
    worldTabList,
  } = usePanelViews({
    currentOp,
    dollarOpening,
    dollarOrder,
    dual,
    followers,
    kindChoice,
    kindStored,
    ledgerSearch,
    ledgerSort,
    ledgerWindow,
    manualOrder,
    allOrder,
    monitoredAddress,
    openDrawerEdits,
    openPositionRow,
    operations,
    outside,
    portfolioLoaded,
    positionFilter,
    positionQuery,
    positionSort,
    positions,
    setKindChoice,
    setKindStored,
    setOpenPositionRow,
    setWorldChoice,
    solOrder,
    solUsdPrice,
    usdcWorld,
    walletClosed,
    worldChoice,
  });
  const changeUnit = positionUnitChange({
    account,
    kindOf,
    notify,
    openDrawerEdits,
    panelKind,
    setChoices,
    setError,
  });
  /** "Ver posição" of an alert: the Painel on a tab that lists the position,
   * its card shown (the Tabela opens its row; a search or filter that hides
   * it is cleared) and scrolled to the middle of the screen. False: nothing
   * shown (the owner kept an unsaved edit, or the position closed). */
  function viewAlertPosition(address: string): boolean {
    if (!showPosition(address)) return false;
    if (positionQuery || positionFilter !== "all") {
      setPositionQuery("");
      setPositionFilter("all");
    }
    if (tab !== "board") setTab("board");
    revealPosition(address);
    return true;
  }
  /** A hit of the header search: the owner's position on the Painel, a
   * token or a pool on the Scanner (its main tab, where a search reaches
   * every pool), a wallet in Carteiras. */
  function pickSearchHit(hit: SearchHit) {
    if (hit.kind === "position") {
      if (!viewAlertPosition(hit.address))
        notify("A posição não está mais aberta no painel.");
      return;
    }
    if (hit.kind === "scanner") {
      setScannerTab("degen");
      setQuery(hit.query);
      setTab("scanner");
      return;
    }
    setWalletFocus({ address: hit.address, at: Date.now() });
    setTab("wallets");
  }
  const executionQueue = operations.filter(
    (op) =>
      op.status !== "completed" &&
      (!op.cancelledAt ||
        op.steps.some((s) => ["submitted", "unknown"].includes(s.status))) &&
      (op.recovery ||
        op.status !== "review" ||
        op.steps.some((s) => !!s.submittedAt)),
  );
  // The last step is "Revisão" until something was sent ("Executar
  // operação" pressed, or the Auto Grid dual opening's answer shown), then
  // "Execução".
  const sendStarted =
    !!dualShown ||
    (!!currentOp &&
      (currentOp.status !== "review" ||
        currentOp.steps.some((s) => !!s.submittedAt || !!s.signature)));
  const lastStep = sendStarted ? "Execução" : "Revisão";
  const steps =
    wizard === "open"
      ? ["Pool", "Depósito", lastStep]
      : wizard === "swap"
        ? ["Swap", lastStep]
        : wizard === "reshape"
          ? ["Distribuição", lastStep]
          : ["Configuração", lastStep];
  // The review of an operation of the dollar world says USDC where the SOL
  // one says SOL (the network costs stay SOL in both).
  const reviewDollar =
    currentOp?.quote === "USDC" || currentOp?.input.quote === "USDC";
  // What the selected position's token is sold into by a Zap Out / claim sale.
  const saleName = selectedPosition?.quote === "USDC" ? "USDC" : "SOL";
  // An opening is two screens, then the review: Pool, Depósito, Revisão,
  // at steps 0, 3 and 4. Distribution and range are lines of the second one.
  const stepLabels = steps;
  const stepAt = (index: number) =>
    wizard === "open" ? [0, 3, 4][index] : index;
  return (
    <div className="terminal" lang={language}>
      <TerminalTopbar
        account={account}
        alertsInbox={alertsInbox}
        busy={busy}
        config={config}
        configRead={configRead}
        engine={engine}
        group={group}
        hidden={hidden}
        portfolioRead={portfolioRead}
        pageBusy={
          (tab === "performance" &&
            (performance.loading || walletClosed.loading)) ||
          (tab === "scanner" && poolsLoading)
        }
        onRefresh={() => void refreshPage()}
        setHidden={setHidden}
        setTab={setTab}
        setWalletDialog={setWalletDialog}
        smartUnread={smartUnread}
        vaultAddress={vaultAddress}
        vaultEngineOpen={!!vaultStatus?.engine?.unlocked}
        fuel={fuel}
        walletSol={walletSol}
        searchPositions={
          outside.positions.length
            ? [...positions, ...outside.positions]
            : positions
        }
        onSearchPick={pickSearchHit}
        alertPosition={alertPosition}
        viewAlertPool={viewAlertPool}
        viewAlertPosition={viewAlertPosition}
      />
      <main className={tab === "board" ? "dashboard-main" : undefined}>
        <PageHead
          account={account}
          error={error}
          group={group}
          openWizard={openWizard}
          read={portfolioRead}
          setError={setError}
          setTab={setTab}
          setWalletDialog={setWalletDialog}
          signedOut={signedOut}
          smartUnread={smartUnread}
          tab={tab}
          vaultAddress={vaultAddress}
          vaultAsked={vaultAsked}
          watchedWallet={watchedWallet}
          wizard={wizard}
        />

        <SystemPages
          account={account}
          applyVaultStatus={applyVaultStatus}
          bundleRpcInput={bundleRpcInput}
          config={config}
          configRead={configRead}
          configureFastReshape={configureFastReshape}
          connectionError={connectionError}
          connectionsBase={connectionsBase}
          connectionsKey={connectionsKey}
          defaultRpc={defaultRpc}
          deliveryDraft={deliveryDraft}
          depositMinBins={depositMinBins}
          engine={engine}
          fastReshapeLabel={fastReshapeLabel}
          hidden={hidden}
          integrationSettings={integrationSettings}
          jitoRegion={jitoRegion}
          jitoTip={jitoTip}
          jupiterKeyInput={jupiterKeyInput}
          loadRpcNodes={loadRpcNodes}
          rpcNodes={rpcNodes}
          openExitOperation={openExitOperation}
          settingsTab={settingsTab}
          setSettingsTab={setSettingsTab}
          operations={operations}
          performanceMetrics={performanceMetrics}
          poolList={poolList}
          positions={positions}
          priority={priority}
          removeBundleRpc={removeBundleRpc}
          removeJupiterKey={removeJupiterKey}
          rpcUrlInput={rpcUrlInput}
          rules={rules}
          saveConnections={saveConnections}
          savedPreferences={savedPreferences}
          savedRules={savedRules}
          savingConnections={savingConnections}
          servicesPoll={servicesPoll}
          setBundleRpcInput={setBundleRpcInput}
          setDefaultRpc={setDefaultRpc}
          setDeliveryDraft={setDeliveryDraft}
          setDepositMinBins={setDepositMinBins}
          setError={setError}
          setIntegrationSettings={setIntegrationSettings}
          setJitoRegion={setJitoRegion}
          setJitoTip={setJitoTip}
          setJupiterKeyInput={setJupiterKeyInput}
          setPriority={setPriority}
          setRemoveBundleRpc={setRemoveBundleRpc}
          setRemoveJupiterKey={setRemoveJupiterKey}
          setRpcUrlInput={setRpcUrlInput}
          setRules={setRules}
          setSavedPreferences={setSavedPreferences}
          setSavedRules={setSavedRules}
          setSlippage={setSlippage}
          setTab={setTab}
          setTransactionTransport={setTransactionTransport}
          setUsdcWorld={setUsdcWorld}
          setWalletDialog={setWalletDialog}
          signingMode={signingMode}
          slippage={slippage}
          storePreferences={storePreferences}
          tab={tab}
          transactionTransport={transactionTransport}
          vaultAddress={vaultAddress}
          vaultLocked={vaultLocked}
          vaultOpenHere={vaultOpenHere}
          vaultStatus={vaultStatus}
        />
        <WalletPages
          account={account}
          config={config}
          copySmart={copySmart}
          hidden={hidden}
          monitoredAddress={monitoredAddress}
          notify={notify}
          onShareOperation={openShare}
          openSmartPool={openSmartPool}
          operations={operations}
          portfolioBusy={portfolioBusy}
          setWalletInput={setWalletInput}
          setWatchedWallet={setWatchedWallet}
          smartPoll={smartPoll}
          solUsd={solUsdPrice}
          tab={tab}
          vaultAddress={vaultAddress}
          walletInput={walletInput}
          watchWallet={watchWallet}
          walletFocus={walletFocus}
          onWalletFocused={walletFocused}
          onSavedWallets={outside.saved}
          onShownOnBoard={() => {
            // "Todas" lists his and the one just switched on.
            setKindChoice("all");
            setKindStored(false);
            savePositionKind("all");
          }}
          watchedWallet={watchedWallet}
        />
        <BoardPage
          account={account}
          activeTab={activeTab}
          autoGridActivationFor={autoGridActivationFor}
          binsSettling={binsSettling}
          boardEmpty={boardEmpty}
          bothPanels={bothPanels}
          busy={busy}
          changeAutoGrid={changeAutoGrid}
          changeFollower={changeFollower}
          changePositionExit={changePositionExit}
          choosePositionSort={choosePositionSort}
          choosePositionView={choosePositionView}
          chooseWorld={chooseWorld}
          closedLoaded={closedLoaded}
          closedPnlCard={closedPnlCard}
          closedSolRows={closedSolRows}
          closedUsdRows={closedUsdRows}
          config={config}
          configureFastReshape={configureFastReshape}
          displayedPositions={displayedPositions}
          dollarStrip={dollarStrip}
          dual={dual}
          dualRuleOf={dualRuleOf}
          exitAutoGridAndSell={exitAutoGridAndSell}
          exitBusy={exitBusy}
          exitRules={exitRules}
          fastReshape={fastReshape}
          fastReshapeLabel={fastReshapeLabel}
          feesCard={feesCard}
          feesInRangeControl={feesInRangeControl}
          feesInRangeMinSol={feesInRangeMinSol}
          feesRuleOf={feesInRangeRule}
          changeUnit={changeUnit}
          entryControl={entryControl}
          followBusy={followBusy}
          followers={followers}
          hidden={hidden}
          inRangeSol={inRangeSol}
          monitorClock={monitorClock}
          monitoredAddress={monitoredAddress}
          newExitFeeLamports={newExitFeeLamports}
          notify={notify}
          openDrawerEdits={openDrawerEdits}
          openExitOperation={openExitOperation}
          openPositionRow={openPositionRow}
          openPositionShare={openPositionShare}
          openWizard={openWizard}
          openingOf={openingOf}
          outside={outside}
          onOutsideWallet={(address) =>
            pickSearchHit({ kind: "wallet", address, label: "", detail: "" })
          }
          rebalancesOf={(position) => rebalances.get(position)}
          overall={overall}
          panelKind={panelKind}
          placedNow={placedNow}
          placedPnlPercent={placedPnlPercent}
          pnlSummary={pnlSummary}
          pnlUsd={pnlUsd}
          operationSettling={operationSettling}
          operationStart={operationStart}
          rulesRead={rulesRead}
          portfolioLoaded={portfolioLoaded}
          portfolioRead={portfolioRead}
          portfolioUpdated={portfolioUpdated}
          positionFilter={positionFilter}
          positionQuery={positionQuery}
          positionSort={positionSort}
          positionView={positionView}
          positions={positions}
          previewAutoGridExit={previewAutoGridExit}
          previewAutoGridRebalance={previewAutoGridRebalance}
          refresh={refresh}
          setClosedListWorld={setClosedListWorld}
          setOpenPositionRow={setOpenPositionRow}
          setPositionFilter={setPositionFilter}
          setPositionQuery={setPositionQuery}
          setWalletDialog={setWalletDialog}
          setZapOut={setZapOut}
          signingMode={signingMode}
          solUsdPrice={solUsdPrice}
          strips={strips}
          summaryDollar={summaryDollar}
          summaryPerformance={summaryPerformance}
          summarySol={summarySol}
          tab={tab}
          usdcWorld={usdcWorld}
          veil={veil}
          walletClosed={walletClosed}
          world={world}
          worldPositions={worldPositions}
          worldTabList={worldTabList}
        />

        <PerformancePage
          config={config}
          copyAddress={copyAddress}
          hidden={hidden}
          monitoredAddress={monitoredAddress}
          openModelShare={openModelShare}
          openShare={openShare}
          operations={operations}
          performance={performance}
          recentClosed={recentClosed}
          resume={resume}
          tab={tab}
          walletClosed={walletClosed}
        />
        <SimulatorPage
          hidden={tab !== "simulator"}
          pools={simulatorPools}
          onOpen={(address, chosen) => openWithStrategy(address, chosen)}
        />
        <ScannerPage
          account={account}
          choosePool={choosePool}
          config={config}
          loadMorePools={loadMorePools}
          openWizard={openWizard}
          poolList={poolList}
          poolsLoading={poolsLoading}
          poolsRead={poolsRead}
          poolsMoreError={poolsMoreError}
          query={query}
          scannerAutoRefresh={scannerAutoRefresh}
          scannerFilters={scannerFilters}
          scannerHidden={scannerHidden}
          scannerHiddenOmitted={scannerHiddenOmitted}
          scannerNextPage={scannerNextPage}
          scannerStorageError={scannerStorageError}
          scannerView={scannerView}
          scannerTab={scannerTab}
          setScannerTab={setScannerTab}
          scannerWatchlist={scannerWatchlist.mints}
          toggleScannerWatch={scannerWatchlist.toggle}
          searchError={searchError}
          sentimentReports={sentimentReports}
          refreshPools={refreshPools}
          setQuery={setQuery}
          setScannerAutoRefresh={setScannerAutoRefresh}
          setScannerFilters={setScannerFilters}
          setSentimentReports={setSentimentReports}
          setSort={setSort}
          setWalletDialog={setWalletDialog}
          setZapInPool={setZapInPool}
          sort={sort}
          tab={tab}
        />

        {tab === "alerts" && (
          <AlertsPage
            inbox={alertsInbox}
            account={!!account}
            alertPool={alertPool}
            alertPosition={alertPosition}
            onViewPool={viewAlertPool}
            onViewPosition={viewAlertPosition}
            onRules={() => {
              setSettingsTab("security");
              setTab("settings");
              // The rules are the second card of the tab: land on them.
              revealElement("alertas-operacionais");
            }}
            onUnlock={() => setWalletDialog(true)}
            vault={
              !vaultAddress
                ? "none"
                : vaultStatus?.engine?.unlocked
                  ? "engine-open"
                  : "locked"
            }
            timeText={alertTime}
            dateTimeText={dateTime}
          />
        )}

        <LedgerPage
          account={account}
          cancelPending={cancelPending}
          cancellingId={cancellingId}
          executionQueue={executionQueue}
          ledgerIncomplete={ledgerIncomplete}
          ledgerPending={ledgerPending}
          ledgerPeriod={ledgerPeriod}
          ledgerSearch={ledgerSearch}
          ledgerSort={ledgerSort}
          ledgerWindow={ledgerWindow}
          notify={notify}
          operations={operations}
          poolList={poolList}
          operationsRead={{
            ...(operationsLoaded ? { at: 1 } : {}),
            ...(operationsFailed ? { failed: operationsFailed } : {}),
          }}
          positions={positions}
          hidden={hidden}
          resume={resume}
          setLedgerSearch={setLedgerSearch}
          setLedgerWindow={setLedgerWindow}
          sortedLedger={sortedLedger}
          tab={tab}
          veil={veil}
        />
        <AppFooter />
      </main>

      <ShareDialogs
        closeShare={closeShare}
        closedListWorld={closedListWorld}
        closedPnlError={closedPnlError}
        closedPnlLoading={closedPnlLoading}
        closedSolRows={closedSolRows}
        closedUsdRows={closedUsdRows}
        hidden={hidden}
        operations={operations}
        setClosedListWorld={setClosedListWorld}
        shareModel={shareModel}
        shareOp={shareOp}
        sharePosition={sharePosition}
      />
      <WalletDialog
        account={account}
        busy={busy}
        connectExternal={connectExternal}
        disconnect={disconnect}
        error={error}
        externalSigner={externalSigner}
        fuelLine={hidden ? undefined : fuelText(fuel)}
        fuelLow={!!fuel?.low}
        rememberWalletMode={rememberWalletMode}
        replaceVault={replaceVault}
        setError={setError}
        setReplaceVault={setReplaceVault}
        setSourcePath={setSourcePath}
        setVaultPassword={setVaultPassword}
        setVaultPasswordConfirm={setVaultPasswordConfirm}
        setWalletDialog={setWalletDialog}
        signingMode={signingMode}
        sourcePath={sourcePath}
        unlockLocalWallet={unlockLocalWallet}
        vaultAddress={vaultAddress}
        vaultOpenHere={vaultOpenHere}
        vaultPassword={vaultPassword}
        vaultPasswordConfirm={vaultPasswordConfirm}
        vaultStatus={vaultStatus}
        walletDialog={walletDialog}
        walletOptions={walletOptions}
        walletTab={walletTab}
      />

      <ActionDialogs
        applyVaultStatus={applyVaultStatus}
        busy={busy}
        fastReshapePreset={fastReshapePreset}
        fastReshapeSettings={fastReshapeSettings}
        hookDialog={hookDialog}
        hookKey={hookKey}
        hookReview={hookReview}
        hookSymbols={hookSymbols}
        notify={notify}
        reauth={reauth}
        setFastReshapePreset={setFastReshapePreset}
        setFastReshapeSettings={setFastReshapeSettings}
        setHookAck={setHookAck}
        setHookDialog={setHookDialog}
        setReauth={setReauth}
        setZapInPool={setZapInPool}
        setZapInPreset={setZapInPreset}
        signingMode={signingMode}
        zapIn={zapIn}
        zapInPool={zapInPool}
        zapInPreset={zapInPreset}
      />
      <WizardDialog
        account={account}
        addJudged={addJudged}
        afterAction={afterAction}
        amountX={amountX}
        amountY={amountY}
        autoGrid={autoGrid}
        autoRequoteOn={autoRequoteOn}
        buildPlan={buildPlan}
        busy={busy}
        cancelPending={cancelPending}
        cancellingId={cancellingId}
        changePositionExit={changePositionExit}
        choosePool={choosePool}
        claimSale={claimSale}
        closeWizard={closeWizard}
        closedPnlError={closedPnlError}
        config={config}
        currentOp={currentOp}
        defaultRangePercent={defaultRangePercent}
        depositProblem={depositProblem}
        depositTolerance={depositTolerance}
        dollarAddFlow={dollarAddFlow}
        dollarFlow={dollarFlow}
        dollarPlain={dollarPlain}
        dollarProblem={dollarProblem}
        dollarRefusal={dollarRefusal}
        dollarSolUsd={dollarSolUsd}
        dual={dual}
        dualActive={dualActive}
        dualLink={dualLink}
        dualMode={dualMode}
        dualOffer={dualOffer}
        dualRestore={dualRestore}
        dualShown={dualShown}
        applyStrategy={applyStrategy}
        editOpeningFields={editOpeningFields}
        error={error}
        execute={execute}
        executionActivity={executionActivity}
        executionConnectionError={executionConnectionError}
        executionUpdatedAt={executionUpdatedAt}
        exitBusy={exitBusy}
        exitDraft={exitDraft}
        exitDraftWarnings={exitDraftWarnings}
        exitRules={exitRules}
        exitWalletRef={exitWalletRef}
        followLimits={followLimits}
        followRange={followRange}
        followWarnings={followWarnings}
        gridFitNotice={gridFitNotice}
        gridNotice={gridNotice}
        gridProblem={gridProblem}
        gridState={gridState}
        hidden={hidden}
        hookAcknowledged={hookAcknowledged}
        hookPending={hookPending}
        hookSymbols={hookSymbols}
        lastOpening={lastOpening}
        lower={lower}
        maxToleranceBins={maxToleranceBins}
        movePlan={movePlan}
        newExitFeeLamports={newExitFeeLamports}
        nextStep={nextStep}
        openShare={openShare}
        openWizard={openWizard}
        opening={opening}
        openingRangeProblem={openingRangeProblem}
        openingTab={openingTab}
        operations={operations}
        parallelOpening={parallelOpening}
        poolList={wizardPools.pools}
        poolRead={poolRead}
        poolsLoading={wizardPools.loading}
        poolsAnswered={wizardPools.answered}
        prepare={prepare}
        priority={priority}
        query={query}
        range={range}
        rangeMode={rangeMode}
        rangeNotice={rangeNotice}
        recalculatePendingReshape={recalculatePendingReshape}
        recalculateReshape={recalculateReshape}
        refresh={refresh}
        removePct={removePct}
        removePart={removePart}
        priceReading={priceReading}
        readPriceNow={readPriceNow}
        repeatLastOpening={repeatLastOpening}
        requoteChange={requoteChange}
        requoteExit={requoteExit}
        reshapeMode={reshapeMode}
        returnToDeposit={returnToDeposit}
        reviewClock={reviewClock}
        reviewDollar={reviewDollar}
        saleName={saleName}
        searchError={wizardPools.error}
        selected={selected}
        selectedPosition={selectedPosition}
        positionNow={
          positions.find((p) => p.address === selectedPosition?.address) ??
          selectedPosition
        }
        portfolioRead={portfolioRead}
        setAfterAction={setAfterAction}
        setAmountX={setAmountX}
        setAmountY={setAmountY}
        setAutoGrid={setAutoGrid}
        setBusy={setBusy}
        setCurrentOp={setCurrentOp}
        setDualMode={setDualMode}
        setDualRestore={setDualRestore}
        setDualResult={setDualResult}
        setError={setError}
        setExitDraft={setExitDraft}
        setFollowLimits={setFollowLimits}
        setFollowRange={setFollowRange}
        setHookDialog={setHookDialog}
        setMovePlan={setMovePlan}
        setOpeningTab={setOpeningTab}
        setOperations={setOperations}
        setParallelOpening={setParallelOpening}
        setQuery={setQuery}
        setRemovePct={setRemovePct}
        setRemovePart={setRemovePart}
        setReshapeMode={setReshapeMode}
        setStep={setStep}
        setStrategy={setStrategy}
        setSwapReturn={setSwapReturn}
        setTab={setTab}
        setTokenX={setTokenX}
        setTokenY={setTokenY}
        setWalletDialog={setWalletDialog}
        setWizard={setWizard}
        setZapMaxImpact={setZapMaxImpact}
        setZapMinSol={setZapMinSol}
        setZapOut={setZapOut}
        signingMode={signingMode}
        slippage={slippage}
        step={step}
        stepAt={stepAt}
        stepLabels={stepLabels}
        strategy={strategy}
        swapReturn={swapReturn}
        tokenX={tokenX}
        tokenY={tokenY}
        upper={upper}
        tokenBalances={tokenBalances}
        usdcBalance={usdcBalance}
        usdcWorld={usdcWorld}
        veil={veil}
        walletDialog={walletDialog}
        walletSol={walletSol}
        wizard={wizard}
        wizardHidden={wizardHidden}
        zapLimitError={zapLimitError}
        zapMaxImpact={zapMaxImpact}
        zapMinSol={zapMinSol}
        zapOut={zapOut}
      />
      <TerminalDocks
        account={account}
        busy={busy}
        copySmart={copySmart}
        currentOp={currentOp}
        executionActivity={executionActivity}
        executionConnectionError={executionConnectionError}
        hidden={hidden}
        operations={operations}
        poolList={poolList}
        positions={positions}
        resume={resume}
        retryReshapeBuild={retryReshapeBuild}
        retrySlippage={retrySlippage}
        servicesPoll={servicesPoll}
        setTab={setTab}
        setToast={setToast}
        silentOperations={silentOperations}
        setTransactionNotices={setTransactionNotices}
        smartPoll={smartPoll}
        toast={toast}
        transactionNotices={transactionNotices}
        vaultAddress={vaultAddress}
      />
    </div>
  );
}
