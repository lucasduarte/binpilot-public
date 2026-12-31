"use client";
import { uiText } from "@/lib/i18n";
import { DisclosureSummary } from "./disclosure-summary";
import { Skeleton } from "./skeleton";
import { WarnNote } from "./warn-note";
import { agedAttr, DataAge, useAgeKind } from "./data-age";
import type { ReadState } from "@/lib/data-age";

import { terminalFetch } from "@/lib/browser-key";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { ScannerFilterFields } from "./scanner-settings";
import {
  scannerFiltersSchema,
  defaultScannerFilters,
  activeFilterCount,
  activeFilterChips,
  matchesMarket,
  matchesScannerPool,
  matchesRisk,
  feeTvlPercent,
  poolFees,
  type TokenRisk,
} from "@/lib/scanner-filters";
import type { TokenSentiment } from "@/lib/token-sentiment";
import { SENTIMENT_SOURCE_ENDED } from "@/lib/sentiment-source";
import {
  Columns,
  ArrowClockwise,
  ArrowSquareOut,
  ChartLineUp,
  Funnel,
  Info,
  MagnifyingGlass,
  SlidersHorizontal,
  Star,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import {
  currentFee,
  poolMomentum,
  withTokenExtensions,
} from "@/lib/pool-quality";
import { MAJOR_MINTS } from "@/lib/tokens";
import {
  SCANNER_TABS,
  WATCHLIST_LIMIT,
  type ScannerTab,
} from "@/lib/scanner-categories";
import { WatchStar } from "./scanner-watch-star";
import { useNarrowScreen } from "./use-narrow-screen";
import { SPARKLINE_BATCH } from "@/lib/pool-sparkline-shared";
import type { Pool, TokenExtensions, VolumeWindow } from "@/lib/types";
import {
  volumeWindows,
  volumeWindowLabel,
  volumeSort,
  poolVolume,
  volumeChange,
} from "@/lib/pool-volume";
import { VolumeChangeText } from "./scanner-sparkline";
import { TokenPair } from "./token-avatar";
import { PoolTokenActions } from "./pool-token-actions";
import { BinStepIndicator } from "./bin-step-indicator";
import { poolMarketTokens } from "@/lib/pool-market";
import {
  groupByToken,
  otherPoolsAria,
  otherPoolsLabel,
  toggleGroup,
} from "@/lib/scanner-groups";
import { compactUsd } from "@/lib/display-format";
import { COMPARE_MIN, freshChosen, withCompared } from "@/lib/scanner-compare";
import { CompareBox } from "./scanner-compare-box";
import { CompareBar, ScannerCompare } from "./scanner-compare";
import { FeeTokenSeal } from "./fee-token-seal";
import type { TokenMarketCap } from "@/lib/token-market";
import { projectedDailyFeeYield, scannerPoolFlags } from "@/lib/pool-score";
import {
  PROJECTED_TITLE,
  ScannerTable,
  SEARCH_ORDER,
  columnLabel,
  keepExpanded,
  scannerEmptyColumns,
  scannerRows,
  sortChipText,
  toggleExpanded,
} from "./scanner-table";
import {
  COLUMN_PRESETS,
  JUPITER_COLUMNS,
  missingColumns,
} from "@/lib/scanner-columns";
import {
  loadInBatches,
  mergeByMint,
  readHiddenOpen,
  riskLoadingVisible,
  saveHiddenOpen,
  useScannerViewState,
  type ScannerViewState,
} from "./scanner-view-state";
import {
  HiddenMatches,
  ScannerHiddenPools,
  hiddenCountText,
  orderHiddenPools,
} from "./scanner-hidden-pools";
import {
  CopyButton,
  PoolActions,
  PoolDepthPanel,
  PoolEdgePanel,
  QualityFlagList,
  SentimentControl,
  SurgeBadge,
  TokenFlow,
  TokenRiskFigures,
  TokenRiskStatus,
  decimal,
  feeTvlText,
  momentumLabel,
  type ScannerPoolData,
} from "./scanner-pool-sections";

// Per-viewer convenience: the last chosen scanner view.
const VIEW_KEY = "binpilot-community.scanner.view";
function readView(): "table" | "cards" {
  try {
    return localStorage.getItem(VIEW_KEY) === "cards" ? "cards" : "table";
  } catch {
    return "table";
  }
}

const money = compactUsd;
const NO_POOLS: Pool[] = [];
const NO_MINTS: readonly string[] = [];
const NO_HIDDEN: never[] = [];
const scannerFlags = scannerPoolFlags;

export function ScannerPoolCard({
  pool,
  binStepScale,
  data,
  group,
  sibling = false,
  compare,
  onCompare,
}: {
  pool: Pool;
  binStepScale: number;
  data: ScannerPoolData;
  /** The lead of a token with more pools in this list: its "+N pools". */
  group?: { others: number; open: boolean; onToggle: () => void };
  /** Another pool of the token led by the card before it. */
  sibling?: boolean;
  /** Pools being put side by side: the card gets its box. */
  compare?: readonly Pool[];
  onCompare?: (pool: Pool) => void;
}) {
  const { network, volumeWindow, marketCaps, risks, riskLoading } = data;
  const feeRatio = feeTvlPercent(pool, volumeWindow);
  const volumeChanged = volumeChange(pool, volumeWindow);
  const projected = projectedDailyFeeYield(pool);
  const quality = scannerFlags(pool, marketCaps);
  const momentum = poolMomentum(pool);
  const feeNow = currentFee(pool);
  const suspect = quality.filter((f) => f.level === "suspect");
  const [qualityOpen, setQualityOpen] = useState(false);
  const lead = suspect[0] || quality[0];
  const market = poolMarketTokens(pool);
  const capTitle = (token: Pool["x"]) =>
    marketCaps[token.mint]?.source
      ? `MCap de ${token.symbol} · ${marketCaps[token.mint].source}`
      : `MCap de ${token.symbol} indisponível`;
  return (
    <article
      className={sibling ? "scan-card sibling" : "scan-card"}
      aria-label={uiText(`Pool ${pool.name}`)}
    >
      <header className="scan-card-header">
        {compare && onCompare && (
          <CompareBox pool={pool} chosen={compare} onChange={onCompare} />
        )}
        <WatchStar
          mint={poolMarketTokens(pool)[0].mint}
          symbol={poolMarketTokens(pool)[0].symbol}
          watched={!!data.watchlist?.has(poolMarketTokens(pool)[0].mint)}
          onToggle={data.onWatch}
          full={(data.watchlist?.size ?? 0) >= WATCHLIST_LIMIT}
        />
        <TokenPair pool={pool} />
        <div className="scan-card-identity">
          <h2 title={pool.name}>{pool.name}</h2>
          <div className="scan-parameters">
            {group && group.others > 0 && (
              <button
                type="button"
                className="badge scan-pools-chip"
                aria-expanded={group.open}
                aria-label={uiText(
                  otherPoolsAria(
                    group.open,
                    group.others,
                    poolMarketTokens(pool)[0].symbol,
                  ),
                )}
                title={uiText(
                  "Outras pools do mesmo token (mint) carregadas nesta busca",
                )}
                onClick={group.onToggle}
              >
                {uiText(otherPoolsLabel(group.others))}
              </button>
            )}
            {lead && (
              <button
                type="button"
                className={`badge scan-quality-chip ${suspect.length ? "warn" : ""}`}
                aria-expanded={qualityOpen}
                aria-controls={`quality-${pool.address}`}
                title={uiText(quality.map((f) => f.detail).join("\n"))}
                onClick={() => setQualityOpen(!qualityOpen)}
              >
                {suspect.length ? (
                  <WarningCircle size={13} weight="bold" />
                ) : (
                  <Info size={13} weight="bold" />
                )}
                {uiText(lead.label)}
                {quality.length > 1 && (
                  <span className="scan-quality-more">
                    +{uiText(quality.length - 1)}
                  </span>
                )}
              </button>
            )}
            {!lead && <span className="badge">{uiText("Nenhum risco")}</span>}
          </div>
        </div>
        <span className="scan-protocol">{uiText("DLMM")}</span>
      </header>
      {lead && qualityOpen && (
        <QualityFlagList flags={quality} id={`quality-${pool.address}`} />
      )}
      <dl className="scan-metrics">
        <div className="scan-metric" title={uiText(capTitle(market[0]))}>
          <dt>{uiText("MCap")}</dt>
          <dd>{money(marketCaps[market[0].mint]?.marketCap)}</dd>
        </div>
        <div className="scan-metric liquidity">
          <dt>{uiText("Liquidez")}</dt>
          <dd>{money(pool.tvl)}</dd>
        </div>
        <div className="scan-metric">
          <dt>
            {uiText("Volume ·")} {uiText(volumeWindowLabel(volumeWindow))}
          </dt>
          <dd>
            {money(poolVolume(pool, volumeWindow))}
            {volumeChanged && <VolumeChangeText change={volumeChanged} />}
          </dd>
        </div>
        <div className="scan-metric">
          <dt>
            {uiText("Taxas/TVL ·")} {uiText(volumeWindowLabel(volumeWindow))}
          </dt>
          <dd>{uiText(feeTvlText(feeRatio))}</dd>
          {projected !== undefined && (
            <small className="scan-metric-sub" title={uiText(PROJECTED_TITLE)}>
              {uiText("Prevista 24h")} {uiText(feeTvlText(projected))}
            </small>
          )}
        </div>
      </dl>
      {/* The rest waits behind "Mais" (a phone shows a card per screen
          otherwise): the address, the fees, the second token, the panels
          that read only when asked, the holders and the links. */}
      <details className="scan-card-more">
        <DisclosureSummary>
          {uiText("Mais")}
          <span className="sr-only"> {uiText(`sobre ${pool.name}`)}</span>
        </DisclosureSummary>
        <CopyButton
          className="scan-address"
          value={pool.address}
          label={`Copiar endereço da pool ${pool.name}`}
        >
          {pool.address.slice(0, 5)}…{pool.address.slice(-5)}
        </CopyButton>
        <div className="scan-parameters">
          <span>
            <BinStepIndicator value={pool.binStep} scale={binStepScale} />
          </span>
          <span>
            {uiText("Taxa base")} <b>{decimal(pool.fee, 4)}%</b>
          </span>
          {feeNow !== undefined && (
            <span
              title={uiText(
                "Taxa base + taxa dinâmica cobrada agora. Sobe com a volatilidade e é a que remunera o LP neste momento.",
              )}
            >
              {uiText("Taxa agora")}{" "}
              <b className="scan-fee-now">{decimal(feeNow, 3)}%</b>
            </span>
          )}
          <SurgeBadge pool={pool} />
          <FeeTokenSeal pool={pool} />
          {momentum && momentum.trend !== "steady" && (
            <span
              className={`scan-momentum ${momentum.trend}`}
              title={uiText(
                `Volume da última hora no ritmo de ${decimal(momentum.pace, 1)}× a média horária de 24 h.`,
              )}
            >
              {momentum.trend === "up" ? "▲" : "▼"}{" "}
              {uiText(momentumLabel[momentum.trend])}{" "}
              <b>{decimal(momentum.pace, 1)}×</b>
            </span>
          )}
        </div>
        <dl className="scan-market-caps">
          <div>
            <dt>
              {uiText("Taxas ·")} {uiText(volumeWindowLabel(volumeWindow))}
            </dt>
            <dd>{money(poolFees(pool, volumeWindow))}</dd>
          </div>
          {market.slice(1).map((token) => (
            <div key={token.mint} title={uiText(capTitle(token))}>
              <dt>
                {uiText("MCap ·")} {token.symbol}
              </dt>
              <dd>{money(marketCaps[token.mint]?.marketCap)}</dd>
            </div>
          ))}
        </dl>
        <PoolDepthPanel pool={pool} capitalSol={data.depthCapitalSol} />
        <PoolEdgePanel pool={pool} widthPercent={data.edgeWidthPercent} />
        {poolMarketTokens(pool).map((token) => (
          <div className="scan-token-risk" key={token.mint}>
            <TokenRiskStatus
              token={token}
              risk={risks[token.mint]}
              loading={riskLoading}
            />
            <TokenRiskFigures risk={risks[token.mint]} />
            <TokenFlow
              token={token}
              insight={marketCaps[token.mint]?.insight}
            />
            {risks[token.mint]?.message && (
              <small>{uiText(risks[token.mint].message)}</small>
            )}
            {!SENTIMENT_SOURCE_ENDED && (
              <SentimentControl
                token={token}
                network={network}
                report={data.sentiments[token.mint]}
                onSentiment={data.onSentiment}
              />
            )}
          </div>
        ))}
        <div className="scan-card-links">
          <PoolTokenActions pool={pool} network={network} />
          {network !== "devnet" && (
            <a
              className="scan-meteora-link"
              href={`https://app.meteora.ag/dlmm/${encodeURIComponent(pool.address)}`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={uiText(`Ver pool ${pool.name} na Meteora`)}
            >
              {uiText("Meteora")} <ArrowSquareOut size={14} />
            </a>
          )}
        </div>
      </details>
      <div className="scan-card-footer">
        <PoolActions pool={pool} onOpen={data.onOpen} onZapIn={data.onZapIn} />
      </div>
    </article>
  );
}

export function searchSortOptions(
  window: VolumeWindow,
  current: string,
): [string, string][] {
  const named = (w: VolumeWindow): [string, string][] => [
    [volumeSort(w), `Volume · ${volumeWindowLabel(w)}`],
    ["tvl:desc", "Liquidez"],
    [`fee_${w}:desc`, `Taxas · ${volumeWindowLabel(w)}`],
    [`fee_tvl_ratio_${w}:desc`, `Taxas/TVL · ${volumeWindowLabel(w)}`],
  ];
  const options = named(window);
  if (options.some(([value]) => value === current)) return options;
  const other = volumeWindows
    .flatMap(named)
    .find(([value]) => value === current);
  return other ? [...options, other] : options;
}

/** Older than this, the list is shown faded with its age. */
const SCANNER_STALE_MS = 2 * 60_000;
const NOT_READ: ReadState = {};

export function PoolScanner({
  pools,
  loading,
  error,
  read = NOT_READ,
  moreError = "",
  query,
  sort,
  network,
  autoRefresh,
  onQuery,
  onSort,
  onRefresh,
  onAutoRefresh,
  onOpen,
  onZapIn,
  onFiltersChange,
  nextPage,
  onLoadMore,
  filtersJson,
  onSentiment,
  state,
  hidden = NO_POOLS,
  hiddenOmitted = 0,
  storageError = false,
  tab = "degen",
  onTab,
  watchlist = NO_MINTS,
  onWatch,
}: {
  /** The scanner tab (Degen: the filters apply; the others: a token list). */
  tab?: ScannerTab;
  onTab?: (tab: ScannerTab) => void;
  /** Starred mints, in star order, and the ★ toggle. */
  watchlist?: readonly string[];
  onWatch?: (mint: string) => void;
  /** The browser refused to keep the filters: they last this session only. */
  storageError?: boolean;
  /** Owned by the Terminal so it survives tab switches (own state if absent). */
  state?: ScannerViewState;
  /** Pools of this search the server-side filters hid. */
  hidden?: Pool[];
  hiddenOmitted?: number;
  filtersJson: string;
  onSentiment: (report: TokenSentiment) => void;
  onFiltersChange: (filters: string) => void;
  nextPage?: number | null;
  onLoadMore?: () => void;
  pools: Pool[];
  loading: boolean;
  error: string;
  /** The list as a read (lib/data-age.ts): its time is beside the count. */
  read?: ReadState;
  /** "Carregar mais resultados" failed. */
  moreError?: string;
  query: string;
  sort: string;
  network: string;
  autoRefresh: boolean;
  onQuery: (query: string) => void;
  onSort: (sort: string) => void;
  onRefresh: () => void;
  onAutoRefresh: (enabled: boolean) => void;
  onOpen: (pool: Pool) => void;
  onZapIn: (pool: Pool) => void;
}) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [chosenView, setView] = useState<"table" | "cards">("table");
  useEffect(() => setView(readView()), []);
  // A phone gets the cards (the table only scrolled sideways there); the
  // choice kept for a wider screen is left as it is.
  const phone = useNarrowScreen();
  const view = phone ? "cards" : chosenView;
  function chooseView(next: "table" | "cards") {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* the view still switches for this visit */
    }
  }
  const [hiddenOpen, setHiddenOpen] = useState(false);
  useEffect(() => setHiddenOpen(readHiddenOpen()), []);
  function toggleHidden(open: boolean) {
    setHiddenOpen(open);
    saveHiddenOpen(open);
  }
  const own = useScannerViewState();
  const shared = state ?? own;
  const { marketCaps, setMarketCaps, risks, setRisks, loaded } = shared;
  /** The market caps' read: a filter on them hides what was not read.
   * "again": a list after the first, said only when nothing is left on
   * screen (a line that came and went would move the list each refresh). */
  const [marketRead, setMarketRead] = useState<
    "ready" | "reading" | "again" | "failed"
  >("ready");
  useEffect(() => {
    if (network === "devnet") {
      setMarketCaps((old) => (Object.keys(old).length ? {} : old));
      return;
    }
    // Same read as before the tab switch: the values are already here.
    if (loaded.current.marketCaps === pools) return;
    const controller = new AbortController();
    setMarketRead((old) =>
      old === "failed" ? old : loaded.current.marketCaps ? "again" : "reading",
    );
    const mints = [
      ...new Set(
        pools.flatMap((pool) =>
          poolMarketTokens(pool).map((token) => token.mint),
        ),
      ),
    ].sort();
    void loadInBatches<TokenMarketCap>(
      mints,
      30,
      async (batch) => {
        const response = await terminalFetch(
          `/api/terminal/token-market?mints=${batch.join(",")}`,
          { signal: controller.signal, cache: "no-store" },
        );
        if (!response.ok) throw new Error("token-market");
        return ((await response.json()) as { tokens: TokenMarketCap[] }).tokens;
      },
      (values) => setMarketCaps((old) => mergeByMint(old, values)),
      { signal: controller.signal, continueOnError: true },
    ).then(({ aborted, failed }) => {
      if (aborted) return;
      loaded.current.marketCaps = pools;
      setMarketRead(failed ? "failed" : "ready");
    });
    return () => controller.abort();
  }, [pools, network, setMarketCaps, loaded]);
  const saved = useMemo(
    () => scannerFiltersSchema.parse(JSON.parse(filtersJson)),
    [filtersJson],
  );
  // A category or the watchlist lists its tokens whatever the Degen filters
  // say: only the window and the depth/edge settings carry over.
  const listTab = tab !== "degen";
  const filters = useMemo(
    () =>
      listTab
        ? {
            ...defaultScannerFilters(),
            volumeWindow: saved.volumeWindow,
            depthCapitalSol: saved.depthCapitalSol,
            edgeWidthPercent: saved.edgeWidthPercent,
          }
        : saved,
    [listTab, saved],
  );
  /** A filter that needs the tokens' market data on (matchesMarket). */
  const marketFilter =
    network !== "devnet" &&
    !!(filters.minMcap || filters.maxMcap || filters.minOrganic);
  const watched = useMemo(() => new Set(watchlist), [watchlist]);
  const volumeWindow = filters.volumeWindow;
  const [riskLoading, setRiskLoading] = useState(false),
    [riskError, setRiskError] = useState("");
  const mints = useMemo(
    () => [
      ...new Set(pools.flatMap((p) => poolMarketTokens(p).map((t) => t.mint))),
    ],
    [pools],
  );
  useEffect(() => {
    if (network === "devnet" || loaded.current.risks === pools) return;
    const abort = new AbortController();
    setRiskLoading(true);
    // Each batch merges into the previous values: with a Top 10/Bundles
    // filter the table never shrinks to the first batch on a refresh. The
    // status lines only change when the read ends (no blinking).
    void loadInBatches<TokenRisk>(
      mints,
      10,
      async (batch) =>
        (
          await api<{ tokens: TokenRisk[] }>(
            `token-risk?mints=${batch.join(",")}`,
            undefined,
            abort.signal,
          )
        ).tokens,
      (values) => setRisks((old) => mergeByMint(old, values)),
      { signal: abort.signal },
    ).then(({ failed, aborted }) => {
      if (aborted) return;
      setRiskError(
        failed
          ? "Holders/bundles indisponíveis. Conecte uma carteira e configure o Solana Tracker em Sistema → Configurações."
          : "",
      );
      if (!failed) loaded.current.risks = pools;
      setRiskLoading(false);
    });
    return () => {
      abort.abort();
      setRiskLoading(false);
    };
  }, [pools, mints, network, setRisks, loaded]);
  function chooseVolumeWindow(window: VolumeWindow) {
    onFiltersChange(JSON.stringify({ ...saved, volumeWindow: window }));
  }
  const filterCount = activeFilterCount(filters);
  // One chip per cut that is on: its × turns only that one off.
  const filterChips = activeFilterChips(filters);
  // Token-2022 risk extensions of the tokens of this read (mint accounts;
  // the server caches them 10 min). Only mints not read yet are asked: a
  // refresh with the same tokens makes no request.
  const [extensions, setExtensions] = useState<Record<string, TokenExtensions>>(
    {},
  );
  const extensionsAsked = useRef(new Set<string>());
  useEffect(() => {
    if (network === "devnet") return;
    const wanted = mints.filter(
      (mint) =>
        !MAJOR_MINTS.includes(mint) && !extensionsAsked.current.has(mint),
    );
    if (!wanted.length) return;
    for (const mint of wanted) extensionsAsked.current.add(mint);
    const abort = new AbortController();
    void loadInBatches<{ mint: string; extensions: TokenExtensions }>(
      wanted,
      100,
      async (batch) =>
        (
          await api<{
            tokens: { mint: string; extensions: TokenExtensions }[];
          }>(
            `token-extensions?mints=${batch.join(",")}`,
            undefined,
            abort.signal,
          )
        ).tokens,
      (values) =>
        setExtensions((old) => ({
          ...old,
          ...Object.fromEntries(
            Object.values(values).map((v) => [v.mint, v.extensions]),
          ),
        })),
      { signal: abort.signal, continueOnError: true },
    ).then(({ failed, aborted }) => {
      // Asked again on the next read when this one did not answer.
      if (failed || aborted)
        for (const mint of wanted) extensionsAsked.current.delete(mint);
    });
    return () => abort.abort();
  }, [mints, network]);
  // The Trend column: recent closes of the pools on screen, 50 per request.
  // Read when the set of pools changes and once a minute (the server caches
  // each pool 60 s), not on every 30 s refresh of the list. A pool whose
  // read failed or came back short drops its old line ("—"), never kept as
  // if fresh; pools no longer listed are forgotten.
  const [sparklines, setSparklines] = useState<Record<string, number[]>>({});
  // Pools whose closes were asked for and answered (with data or without).
  const [sparklinesRead, setSparklinesRead] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const sparklineKey = pools.map((p) => p.address).join(",");
  const [sparklineTick, setSparklineTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSparklineTick((t) => t + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (network === "devnet" || !sparklineKey) return;
    const abort = new AbortController();
    const addresses = sparklineKey.split(",");
    const listed = new Set(addresses);
    setSparklines((old) => {
      const kept = Object.entries(old).filter(([a]) => listed.has(a));
      return kept.length === Object.keys(old).length
        ? old
        : Object.fromEntries(kept);
    });
    void (async () => {
      for (let i = 0; i < addresses.length; i += SPARKLINE_BATCH) {
        const batch = addresses.slice(i, i + SPARKLINE_BATCH);
        let read: { address: string; closes: number[] }[] | undefined;
        try {
          read = (
            await api<{
              sparklines: { address: string; closes: number[] }[];
            }>(
              `pool-sparklines?addresses=${batch.join(",")}`,
              undefined,
              abort.signal,
            )
          ).sparklines;
        } catch {
          // Optional data: a failed batch shows its cells as "—".
        }
        if (abort.signal.aborted) return;
        setSparklinesRead((old) => new Set([...old, ...batch]));
        const fresh = Object.fromEntries(
          (read ?? []).map((v) => [v.address, v.closes]),
        );
        setSparklines((old) => {
          const next = { ...old };
          for (const address of batch)
            if (fresh[address]) next[address] = fresh[address];
            else delete next[address];
          return next;
        });
      }
    })();
    return () => abort.abort();
  }, [sparklineKey, sparklineTick, network]);
  const enriched = useMemo(
    () => pools.map((pool) => withTokenExtensions(pool, extensions)),
    [pools, extensions],
  );
  // Memoized so expanding a row does not re-derive every table row.
  const visible = useMemo(
    () =>
      enriched.filter(
        (p) =>
          matchesScannerPool(p, filters) &&
          matchesMarket(p, marketCaps, filters) &&
          poolMarketTokens(p).every((t) =>
            matchesRisk(risks[t.mint], filters),
          ) &&
          // Jupiter safety flags (mint/freeze authority) also count as suspect.
          !(
            filters.hideSuspicious &&
            scannerFlags(p, marketCaps).some((f) => f.level === "suspect")
          ),
      ),
    [enriched, filters, risks, marketCaps],
  );
  // Everything this search read that the filters hid: the results' own
  // pools that failed a client-side cut, then those the server dropped.
  const columnSort = view === "table" ? shared.sort : SEARCH_ORDER;
  const hiddenPools = useMemo(() => {
    const shown = new Set(visible);
    const read = new Set(pools.map((p) => p.address));
    return orderHiddenPools(
      [
        ...enriched
          .filter((pool) => !shown.has(pool))
          .map((pool) => ({ pool, risksRead: true })),
        ...hidden
          .filter((pool) => !read.has(pool.address))
          .map((pool) => ({ pool, risksRead: false })),
      ],
      filters,
      {
        risks,
        marketCaps,
        sort: columnSort,
        searchSort: sort,
        now: Date.now(),
      },
    );
  }, [
    pools,
    enriched,
    visible,
    hidden,
    filters,
    risks,
    marketCaps,
    columnSort,
    sort,
  ]);
  // Expanded table rows, by pool address: kept across refreshes, sorting,
  // filtering, view and tab switches; dropped once the pool leaves the
  // results.
  const { setExpanded } = shared;
  const expanded = keepExpanded(shared.expanded, pools);
  useEffect(() => {
    setExpanded((old) => keepExpanded(old, pools));
  }, [pools, setExpanded]);
  const sortChip = sortChipText(shared.sort, volumeWindowLabel(volumeWindow));
  // Table columns with no data in this search: hidden there, named here.
  const missing = useMemo(
    () =>
      view === "table"
        ? missingColumns(
            scannerEmptyColumns(
              scannerRows(visible, marketCaps, volumeWindow, Date.now()),
              network,
              marketCaps,
            ),
            shared.columns,
          )
        : [],
    [view, visible, marketCaps, volumeWindow, network, shared.columns],
  );
  // One card per token: its other pools in this list under the lead.
  const cardGroups = useMemo(
    () => groupByToken(visible, (p) => poolMarketTokens(p)[0].mint),
    [visible],
  );
  const [openCardGroups, setOpenCardGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [sentiments, setSentiments] = useState<Record<string, TokenSentiment>>(
    {},
  );
  const data: ScannerPoolData = {
    network,
    volumeWindow,
    marketCaps,
    risks,
    riskLoading,
    sentiments,
    onSentiment: (report) => {
      setSentiments((old) => ({ ...old, [report.mint]: report }));
      onSentiment(report);
    },
    depthCapitalSol: filters.depthCapitalSol,
    edgeWidthPercent: filters.edgeWidthPercent,
    onOpen,
    onZapIn,
    watchlist: watched,
    onWatch,
    sparklines,
    sparklinesPending: new Set(
      network === "devnet"
        ? []
        : pools.map((p) => p.address).filter((a) => !sparklinesRead.has(a)),
    ),
  };
  // Side by side: the choice is of the pools as the list reads them now.
  const { setCompare } = shared;
  const compare = useMemo(
    () => shared.compare && freshChosen(shared.compare, enriched),
    [shared.compare, enriched],
  );
  const [comparing, setComparing] = useState(false);
  const onCompare =
    setCompare &&
    ((pool: Pool) => setCompare((old) => withCompared(old ?? [], pool)));
  const binStepScale = Math.max(100, ...pools.map((p) => p.binStep));
  function clearFilters() {
    onFiltersChange(
      JSON.stringify({ ...defaultScannerFilters(), volumeWindow }),
    );
  }
  const emptyWatchlist = tab === "watchlist" && !watchlist.length;
  const aged = agedAttr(useAgeKind(read, SCANNER_STALE_MS));
  return (
    <section
      className="pool-scanner"
      data-aged={aged}
      aria-label={uiText("Scanner de pools Meteora")}
    >
      <div className="scan-topline">
        {onTab && (
          <div
            className="scan-tabs"
            role="tablist"
            aria-label={uiText("Categorias")}
          >
            {SCANNER_TABS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={tab === id ? `active ${id}` : id}
                onClick={() => onTab(id)}
              >
                {id === "watchlist" && (
                  <Star size={13} weight={tab === id ? "fill" : "regular"} />
                )}
                {uiText(label)}
                {id === "watchlist" && watchlist.length > 0 && (
                  <span className="scan-count">{uiText(watchlist.length)}</span>
                )}
              </button>
            ))}
          </div>
        )}
        <div className="scan-live-controls">
          {/* A switch shows the state itself (a pause icon while it ran
              read as the opposite). */}
          <label className={`scan-live ${autoRefresh ? "enabled" : ""}`}>
            <input
              type="checkbox"
              role="switch"
              checked={autoRefresh}
              onChange={(e) => onAutoRefresh(e.target.checked)}
            />
            <span className="scan-live-track" aria-hidden="true" />
            {uiText("Atualizar a cada 30 s")}
          </label>
          <button
            className="button secondary small"
            aria-label={uiText("Atualizar pools")}
            disabled={loading}
            onClick={onRefresh}
          >
            <ArrowClockwise
              size={17}
              className={loading ? "scan-spinning" : ""}
            />{" "}
            {uiText("Atualizar")}
          </button>
        </div>
      </div>
      <div className="scan-controls">
        <label className="search-field scan-search">
          <MagnifyingGlass size={20} />
          <input
            aria-label={uiText("Buscar pool ou mint")}
            placeholder={uiText("Buscar token, CA ou endereço da pool…")}
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
          {query && (
            <button
              aria-label={uiText("Limpar busca")}
              onClick={() => onQuery("")}
            >
              <X size={17} />
            </button>
          )}
        </label>
        {/* Both views: the table's headers also sort, the column sort
            giving way to the search order chosen here. */}
        <label className="scan-sort">
          <span>
            <SlidersHorizontal size={16} /> {uiText("Ordenar por")}
          </span>
          <select
            aria-label={uiText("Ordenar pools")}
            value={sort}
            onChange={(e) => {
              shared.setSort(SEARCH_ORDER);
              onSort(e.target.value);
            }}
          >
            {searchSortOptions(volumeWindow, sort).map(([value, label]) => (
              <option key={value} value={value}>
                {uiText(label)}
              </option>
            ))}
          </select>
        </label>
        <div
          className="scan-volume-window"
          role="group"
          aria-label={uiText("Período das métricas")}
        >
          <span>
            <ChartLineUp size={16} /> {uiText("Período")}
          </span>
          {volumeWindows.map((window) => (
            <button
              key={window}
              type="button"
              aria-pressed={window === volumeWindow}
              onClick={() => chooseVolumeWindow(window)}
            >
              {uiText(volumeWindowLabel(window))}
            </button>
          ))}
        </div>
        {!listTab && (
          <button
            className={`button scan-filter-button ${filtersOpen ? "selected" : ""}`}
            aria-expanded={filtersOpen}
            aria-controls="scanner-filters"
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            <Funnel size={18} /> {uiText("Filtros")}{" "}
            {filterCount > 0 && (
              <span className="scan-count">{uiText(filterCount)}</span>
            )}
          </button>
        )}
        {!phone && (
          <div
            className="segmented"
            role="group"
            aria-label={uiText("Visualização")}
          >
            {(
              [
                ["table", "Tabela"],
                ["cards", "Cards"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                className={view === value ? "active" : ""}
                aria-pressed={view === value}
                onClick={() => chooseView(value)}
              >
                {uiText(label)}
              </button>
            ))}
          </div>
        )}
      </div>
      {filtersOpen && !listTab && (
        <div id="scanner-filters">
          {storageError && (
            <p role="alert">
              {uiText(
                "O navegador bloqueou a gravação; filtros só nesta sessão.",
              )}
            </p>
          )}
          <ScannerFilterFields
            value={saved}
            onChange={(value) => onFiltersChange(JSON.stringify(value))}
          />
        </div>
      )}
      {marketFilter &&
        (marketRead === "reading" || marketRead === "failed") && (
          <p className="muted appears-late" role="status">
            {marketRead === "reading"
              ? uiText("Lendo o MCap dos tokens para os filtros…")
              : uiText(
                  "MCap não lido agora: o filtro pode estar escondendo pools.",
                )}
          </p>
        )}
      {riskLoadingVisible(riskLoading, risks, mints) && (
        <p className="muted" role="status">
          {uiText("Carregando riscos…")}
        </p>
      )}
      {riskError && (
        <p className="muted" role="status">
          {uiText(riskError)}
        </p>
      )}
      <div className="scan-results-bar">
        {/* The count stays while the list is read again: only the sign beside
            the time turns. */}
        <DataAge
          read={read}
          staleMs={SCANNER_STALE_MS}
          label="lidas"
          prefix={
            read.at === undefined && !pools.length
              ? undefined
              : `${visible.length} pools${filterCount ? ` de ${pools.length} nesta busca` : " nesta busca"}${cardGroups.length < visible.length ? ` · ${cardGroups.length} tokens` : ""}`
          }
        />
        {view === "table" && sortChip && (
          <button
            type="button"
            className="scan-clear scan-sort-chip"
            aria-label={uiText(
              `Ordenado por ${sortChip}. Voltar à ordem da busca`,
            )}
            onClick={() => shared.setSort(SEARCH_ORDER)}
          >
            {uiText(sortChip)} <X size={13} />
          </button>
        )}
        {filterChips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            className="scan-clear scan-filter-chip"
            aria-label={uiText(`Filtro ${chip.label}. Tirar só este`)}
            title={uiText("Tirar só este filtro")}
            onClick={() =>
              onFiltersChange(JSON.stringify({ ...saved, ...chip.clear }))
            }
          >
            {uiText(chip.label)} <X size={13} aria-hidden="true" />
          </button>
        ))}
        {filterCount > 1 && (
          <button className="scan-clear" onClick={clearFilters}>
            <X size={14} /> {uiText("Limpar filtros (")}
            {uiText(filterCount)})
          </button>
        )}
        {setCompare && !compare && visible.length > 1 && (
          <button
            type="button"
            className="scan-clear scan-compare-start"
            title={uiText("Escolha de 2 a 4 pools e veja lado a lado")}
            onClick={() => setCompare([])}
          >
            <Columns size={14} aria-hidden="true" /> {uiText("Comparar pools")}
          </button>
        )}
        {view === "table" && visible.length > 0 && (
          <div className="scan-columns">
            {missing.length > 0 && (
              <span
                className="scan-columns-missing"
                title={uiText(
                  `Colunas ocultas: nenhuma pool desta busca tem esse dado.${missing.some((key) => JUPITER_COLUMNS.includes(key)) ? " A variação de preço (5m a 24h) e Compras 1h vêm da Jupiter: precisam da chave Jupiter." : ""}`,
                )}
              >
                {uiText(
                  `Colunas ocultas, sem dado: ${missing
                    .map((key) =>
                      columnLabel(key, volumeWindowLabel(volumeWindow)),
                    )
                    .join(", ")}`,
                )}
              </span>
            )}
            <div
              className="segmented"
              role="group"
              aria-label={uiText("Colunas da tabela")}
            >
              {COLUMN_PRESETS.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  className={shared.columns === id ? "active" : ""}
                  aria-pressed={shared.columns === id}
                  onClick={() => shared.setColumns(id)}
                >
                  {uiText(label)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {compare && setCompare && onCompare && (
        <CompareBar
          chosen={compare}
          onRemove={onCompare}
          onOpen={() => setComparing(true)}
          onCancel={() => setCompare(undefined)}
        />
      )}
      {comparing && compare && onCompare && compare.length >= COMPARE_MIN && (
        <ScannerCompare
          pools={compare}
          data={data}
          onRemove={onCompare}
          onClose={() => setComparing(false)}
        />
      )}
      {error && (
        <div className="error-banner" role="alert">
          {uiText(error)}
          <button
            className="button secondary small"
            disabled={loading}
            onClick={onRefresh}
          >
            {uiText("Tentar novamente")}
          </button>
        </div>
      )}
      {view === "table" && visible.length > 0 && (
        <ScannerTable
          pools={visible}
          data={data}
          expanded={expanded}
          onToggle={(address) =>
            setExpanded((old) => toggleExpanded(old, address))
          }
          sort={shared.sort}
          onSortChange={shared.setSort}
          searchSort={sort}
          onSearchSort={onSort}
          columns={shared.columns}
          compare={compare}
          onCompare={onCompare}
        />
      )}
      <div
        className="scan-grid"
        aria-busy={loading}
        // The grid display rule would override the hidden attribute.
        style={view === "table" ? { display: "none" } : undefined}
      >
        {view === "cards" &&
          cardGroups.flatMap((g) => {
            const open = openCardGroups.has(g.mint);
            return [
              <ScannerPoolCard
                key={g.lead.address}
                pool={g.lead}
                binStepScale={binStepScale}
                data={data}
                compare={compare}
                onCompare={onCompare}
                group={{
                  others: g.others.length,
                  open,
                  onToggle: () =>
                    setOpenCardGroups((old) => toggleGroup(old, g.mint)),
                }}
              />,
              ...(open
                ? g.others.map((pool) => (
                    <ScannerPoolCard
                      key={pool.address}
                      pool={pool}
                      binStepScale={binStepScale}
                      data={data}
                      compare={compare}
                      onCompare={onCompare}
                      sibling
                    />
                  ))
                : []),
            ];
          })}
      </div>
      {emptyWatchlist && !visible.length && (
        <div className="scan-empty">
          <Star size={32} />
          <h3>{uiText("Sua watchlist está vazia")}</h3>
          <p className="muted">
            {uiText(
              "Clique na ★ de um token nas outras abas: os tokens marcados aparecem aqui, com todas as pools deles.",
            )}
          </p>
        </div>
      )}
      {!emptyWatchlist && !visible.length && loading && (
        <Skeleton
          label="Buscando pools…"
          shape={view === "table" ? "row" : "tile"}
          count={view === "table" ? 8 : 6}
        />
      )}
      {!emptyWatchlist && !visible.length && !loading && (
        <div className="scan-empty">
          <MagnifyingGlass size={32} />
          <h3>
            {error
              ? uiText("Não foi possível carregar as pools")
              : !hiddenPools.length
                ? uiText("Nenhuma pool encontrada")
                : marketFilter &&
                    (marketRead === "reading" || marketRead === "again")
                  ? uiText("Lendo o MCap dos tokens…")
                  : !query
                    ? uiText("Nenhuma pool passa nos filtros")
                    : hiddenPools.length === 1 && !hiddenOmitted
                      ? uiText("Pool oculta pelos filtros")
                      : uiText(
                          `${hiddenCountText(hiddenPools.length, hiddenOmitted)} pools ocultas pelos filtros`,
                        )}
          </h3>
          {!error && query && hiddenPools.length > 0 && (
            <HiddenMatches entries={hiddenPools.slice(0, 3)} />
          )}
          {filterCount > 0 && (
            <button className="button secondary" onClick={clearFilters}>
              {uiText("Limpar filtros")}
            </button>
          )}
        </div>
      )}
      {nextPage && (
        <button className="button full" disabled={loading} onClick={onLoadMore}>
          {loading ? uiText("Buscando…") : uiText("Carregar mais resultados")}
        </button>
      )}
      {nextPage && moreError && (
        <WarnNote role="alert">{uiText(moreError)}</WarnNote>
      )}
      <ScannerHiddenPools
        entries={listTab ? NO_HIDDEN : hiddenPools}
        omitted={hiddenOmitted}
        volumeWindow={volumeWindow}
        open={hiddenOpen}
        onOpenChange={toggleHidden}
      />
    </section>
  );
}
