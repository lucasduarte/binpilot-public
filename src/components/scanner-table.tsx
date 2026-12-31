"use client";
import { uiText } from "@/lib/i18n";
import { WATCHLIST_LIMIT } from "@/lib/scanner-categories";
import { Fragment, useMemo, useState, type MouseEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  CaretRight,
  Info,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  compactNumber,
  compactPercent,
  compactUsd,
  formatNumber,
  shortDuration,
} from "@/lib/display-format";
import { feeTvlPercent, poolFees } from "@/lib/scanner-filters";
import {
  poolVolume,
  volumeChange,
  volumeSort,
  volumeWindowLabel,
  type VolumeChange,
} from "@/lib/pool-volume";
import { poolMarketTokens } from "@/lib/pool-market";
import { buyShare, currentFee } from "@/lib/pool-quality";
import {
  phaseEmoji,
  phaseLabel,
  poolPhase,
  poolScore,
  projectedDailyFeeYield,
  scannerPoolFlags,
  type PoolPhase,
} from "@/lib/pool-score";
import type { Pool, PoolWindow, VolumeWindow } from "@/lib/types";
import {
  groupByToken,
  otherPoolsAria,
  otherPoolsLabel,
  toggleGroup,
} from "@/lib/scanner-groups";
import {
  emptyColumns,
  visibleColumns,
  windowDuplicates,
  type ColumnPreset,
} from "@/lib/scanner-columns";
import { compareSortValues } from "@/lib/table-sort";
import { TokenPair } from "./token-avatar";
import { GmgnLink } from "./gmgn-link";
import {
  SurgeBadge,
  signedPercent as signed,
  tone,
  type ScannerPoolData,
} from "./scanner-pool-sections";
import { ScannerPoolDetail } from "./scanner-pool-detail";
import { WatchStar } from "./scanner-watch-star";
import { CompareBox } from "./scanner-compare-box";
import { FeeTokenSeal } from "./fee-token-seal";
import { marketCloses, Sparkline, VolumeWithFlow } from "./scanner-sparkline";
import { SPARKLINE_HOURS } from "@/lib/pool-sparkline-shared";

export type Row = {
  pool: Pool;
  rank: number;
  score: number;
  /** Undefined when the volume cannot tell ("—"). */
  phase?: PoolPhase;
  flags: ReturnType<typeof scannerPoolFlags>;
  age?: number;
  marketCap?: number;
  fdv?: number;
  holders?: number;
  fees?: number;
  volume?: number;
  feeTvl?: number;
  /** Projected fees/TVL for 24 h (projectedDailyFeeYield). */
  projected?: number;
  change5m?: number;
  change1h?: number;
  change6h?: number;
  change24h?: number;
  buys1h?: number;
  feeNow?: number;
  /** Fixed windows (the "Período" choice doesn't move them). */
  fees30m?: number;
  volume30m?: number;
  volume1h?: number;
  volume4h?: number;
  volume24h?: number;
  /** Each window's volume against the stretch before it (volumeChange),
   * shown under the volume. */
  volumeChanges: Partial<Record<PoolWindow, VolumeChange>>;
  /** Fees/TVL of the window, in percent (not annualized). */
  apr30m?: number;
  apr24h?: number;
  /** Fees/TVL of 24 h × 365. */
  aprYear?: number;
  /** The market token's buy/sell volume (Jupiter, all its pools). */
  flow1h?: { buy?: number; sell?: number };
  flow24h?: { buy?: number; sell?: number };
};
export type ScannerSort = { key: string; desc: boolean };
type Sort = ScannerSort;
/** The API (search) order: no column sort. */
export const SEARCH_ORDER: ScannerSort = { key: "rank", desc: false };
/** Header click: the column's preferred direction (largest first, except
 * age and phase), then the opposite, then back to the search order. */
export function nextSort(current: Sort, key: string): Sort {
  const first = key !== "age" && key !== "phase";
  if (current.key !== key) return { key, desc: first };
  if (current.desc === first) return { key, desc: !first };
  return SEARCH_ORDER;
}
/** The search's sort of a column: the 4 metrics the server sorts by, in the
 * values of "Ordenar por". The other columns only reorder what is loaded. */
export function searchSortOf(key: string, volumeWindow: VolumeWindow) {
  if (key === "volume") return volumeSort(volumeWindow);
  if (key === "tvl") return "tvl:desc";
  if (key === "fees") return `fee_${volumeWindow}:desc`;
  if (key === "feeTvl") return `fee_tvl_ratio_${volumeWindow}:desc`;
  if (key === "volume30m") return volumeSort("30m");
  if (key === "volume24h") return volumeSort("24h");
  if (key === "fees30m") return "fee_30m:desc";
  if (key === "apr30m") return "fee_tvl_ratio_30m:desc";
  if (key === "apr24h") return "fee_tvl_ratio_24h:desc";
  return undefined;
}
/** Header click, with the sort of the search at hand (`search`: what to ask
 * the search for, as "Ordenar por" does). A metric the server sorts by is read
 * again by it, largest first, and no column sort stays on top of that; a
 * second click flips it over the rows already loaded (the server has no
 * ascending sort), and the next goes back. */
export function headerSort(
  current: Sort,
  key: string,
  searchSort: string,
  volumeWindow: VolumeWindow,
): { sort: Sort; search?: string } {
  const search = searchSortOf(key, volumeWindow);
  if (!search) return { sort: nextSort(current, key) };
  if (search !== searchSort) return { sort: SEARCH_ORDER, search };
  return {
    sort:
      current.key === SEARCH_ORDER.key ? { key, desc: false } : SEARCH_ORDER,
  };
}
/** Header text of a column (`period` is the metrics window label). */
export function columnLabel(key: string, period: string) {
  const labels: Record<string, string> = {
    pool: "Pool",
    score: "Score",
    trend: "Tendência",
    phase: "Fase",
    age: "Idade",
    mcap: "MCap",
    fdv: "FDV",
    tvl: "Liquidez",
    holders: "Holders",
    fees: `Taxas ${period}`,
    volume: `Volume ${period}`,
    feeTvl: `Taxas/TVL ${period}`,
    projected: "Prevista 24h",
    change5m: "5m %",
    change1h: "1h %",
    change6h: "6h %",
    change24h: "24h %",
    buys1h: "Compras 1h",
    fees30m: "Taxas 30m",
    volume30m: "Volume 30m",
    volume1h: "Volume 1h",
    volume4h: "Volume 4h",
    volume24h: "Volume 24h",
    apr30m: "Taxas/TVL 30m",
    apr24h: "Taxas/TVL 24h",
    aprYear: "APR anual",
  };
  return labels[key] ?? "";
}
/** Results-bar chip of an active column sort ("MCap ↓"); none in the
 * search order. */
export function sortChipText(sort: ScannerSort, period: string) {
  if (sort.key === SEARCH_ORDER.key || !sortValue[sort.key]) return undefined;
  return `${columnLabel(sort.key, period)} ${sort.desc ? "↓" : "↑"}`;
}
/** Header tooltip of the projected yield column. */
export const PROJECTED_TITLE =
  "Taxas/TVL de cada janela (30m a 24h) projetadas para 24h, em média. Rendimento médio da pool, não da sua faixa.";
type Column = {
  key: string;
  label: string;
  render: (row: Row) => React.ReactNode;
  className?: string;
  title?: string;
};

const percent = (value?: number, digits = 1) =>
  value === undefined
    ? "—"
    : `${formatNumber(value, { maximumFractionDigits: digits })}%`;
/** A window's fees/TVL: two decimals while small (0,04%), compact after. */
const aprText = (value?: number) =>
  value !== undefined && value < 10 ? percent(value, 2) : compactPercent(value);
const scoreTier = (score: number) =>
  score >= 60 ? "high" : score >= 30 ? "mid" : "low";
const phaseOrder: Record<PoolPhase, number> = {
  new: 0,
  heating: 1,
  steady: 2,
  cooling: 3,
};
/** Columns that are text or a drawing; every other one is a number and is
 * set right, so magnitudes compare at a glance. */
const TEXT_COLUMNS = new Set(["rank", "pool", "trend", "phase"]);
const columnClass = (c: { key: string; className?: string }) =>
  c.className ?? (TEXT_COLUMNS.has(c.key) ? undefined : "num");
/** How long a new pool can read a TVL of $0 in Meteora's index. */
const TVL_INDEX_LAG_MS = 60 * 60_000;
/** Sortable columns and their numeric value. */
const sortValue: Record<string, (row: Row) => number | undefined> = {
  rank: (r) => r.rank,
  score: (r) => r.score,
  phase: (r) => (r.phase === undefined ? undefined : phaseOrder[r.phase]),
  age: (r) => r.age,
  mcap: (r) => r.marketCap,
  fdv: (r) => r.fdv,
  tvl: (r) => r.pool.tvl,
  holders: (r) => r.holders,
  fees: (r) => r.fees,
  volume: (r) => r.volume,
  feeTvl: (r) => r.feeTvl,
  projected: (r) => r.projected,
  change5m: (r) => r.change5m,
  change1h: (r) => r.change1h,
  change6h: (r) => r.change6h,
  change24h: (r) => r.change24h,
  buys1h: (r) => r.buys1h,
  fees30m: (r) => r.fees30m,
  volume30m: (r) => r.volume30m,
  volume1h: (r) => r.volume1h,
  volume4h: (r) => r.volume4h,
  volume24h: (r) => r.volume24h,
  apr30m: (r) => r.apr30m,
  apr24h: (r) => r.apr24h,
  aprYear: (r) => r.aprYear,
};
export function scannerRows(
  pools: Pool[],
  marketCaps: ScannerPoolData["marketCaps"],
  volumeWindow: ScannerPoolData["volumeWindow"],
  at: number,
): Row[] {
  return pools.map((pool, index) => {
    const flags = scannerPoolFlags(pool, marketCaps);
    const token = poolMarketTokens(pool)[0];
    const market = marketCaps[token.mint];
    const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
    const apr24h = feeTvlPercent(pool, "24h");
    return {
      pool,
      rank: index + 1,
      score: poolScore(pool, flags, at),
      phase: poolPhase(pool, flags, at),
      flags,
      age: Number.isFinite(created) ? Math.max(0, at - created) : undefined,
      marketCap: market?.marketCap,
      fdv: market?.fdv,
      holders: market?.insight?.holders ?? token.holders,
      fees: poolFees(pool, volumeWindow),
      volume: poolVolume(pool, volumeWindow),
      feeTvl: feeTvlPercent(pool, volumeWindow),
      projected: projectedDailyFeeYield(pool, at),
      change5m: market?.insight?.priceChange5m,
      change1h: market?.insight?.priceChange1h,
      change6h: market?.insight?.priceChange6h,
      change24h: market?.insight?.priceChange24h,
      buys1h: buyShare(market?.insight, "1h"),
      feeNow: currentFee(pool),
      fees30m: poolFees(pool, "30m"),
      volume30m: poolVolume(pool, "30m"),
      volume1h: poolVolume(pool, "1h"),
      volume4h: poolVolume(pool, "4h"),
      volume24h: poolVolume(pool, "24h"),
      volumeChanges: Object.fromEntries(
        (["30m", "1h", "4h", "24h", volumeWindow] as const).map((window) => [
          window,
          volumeChange(pool, window),
        ]),
      ),
      apr30m: feeTvlPercent(pool, "30m"),
      apr24h,
      aprYear: apr24h === undefined ? undefined : apr24h * 365,
      flow1h: market?.insight && {
        buy: market.insight.buyVolume1h,
        sell: market.insight.sellVolume1h,
      },
      flow24h: market?.insight && {
        buy: market.insight.buyVolume24h,
        sell: market.insight.sellVolume24h,
      },
    };
  });
}
/** Column sort of two rows; 0 for an unknown column or equal values
 * (callers keep their own order then). */
export function compareRows(sort: Sort, a: Row, b: Row) {
  const value = sortValue[sort.key];
  if (!value) return 0;
  // Unknown values always sink to the bottom (the panel's shared rule).
  return compareSortValues(value(a), value(b), sort.desc ? "desc" : "asc");
}
/** Keys the table sorts by (what a remembered sort may name). */
export const SCANNER_SORT_KEYS = Object.keys(sortValue);
/** Data columns no row has a value for (hidden whatever the preset). The
 * market columns count once some row's token market read has landed (on
 * devnet there is none to wait for). */
export function scannerEmptyColumns(
  rows: Row[],
  network: string,
  marketCaps: ScannerPoolData["marketCaps"],
) {
  return emptyColumns(rows, sortValue, {
    marketRead:
      network === "devnet" || rows.some((row) => !!marketCaps[rowMint(row)]),
  });
}
export const detailId = (address: string) => `scan-detail-${address}`;

/** Expanded addresses still present in `pools` (same set when unchanged, so
 * callers can skip the state update). */
export function keepExpanded(
  expanded: ReadonlySet<string>,
  pools: Pick<Pool, "address">[],
): ReadonlySet<string> {
  if (!expanded.size) return expanded;
  const present = new Set(pools.map((p) => p.address));
  const kept = [...expanded].filter((address) => present.has(address));
  return kept.length === expanded.size ? expanded : new Set(kept);
}
export function toggleExpanded(
  expanded: ReadonlySet<string>,
  address: string,
): ReadonlySet<string> {
  const next = new Set(expanded);
  if (!next.delete(address)) next.add(address);
  return next;
}

/** The market token's mint of a row: what its group is keyed by. */
const rowMint = (row: Row) => poolMarketTokens(row.pool)[0].mint;
/** Dense scanner view (one row per token, sortable columns). A header sorts:
 * the metrics of the server by asking the search (`onSearchSort`), the other
 * columns over the pools already loaded; the API order is the default. A token
 * with more pools in the list leads with its best one by the current sort
 * and a "+N pools" chip that lists the others under it. A row expands into
 * the full pool detail; the expanded set is owned by the caller and keyed
 * by address. The columns: those of the preset that some row has data for. */
export function ScannerTable({
  pools,
  data,
  expanded,
  onToggle,
  now,
  sort: controlledSort,
  onSortChange,
  searchSort,
  onSearchSort,
  columns: preset = "full",
  compare,
  onCompare,
}: {
  pools: Pool[];
  data: ScannerPoolData;
  expanded: ReadonlySet<string>;
  onToggle: (address: string) => void;
  now?: number;
  /** Column sort owned by the caller (kept across tabs and views). */
  sort?: ScannerSort;
  onSortChange?: (sort: ScannerSort) => void;
  /** The sort of the search, the state of "Ordenar por". Without it every
   * header only reorders the loaded rows. */
  searchSort?: string;
  onSearchSort?: (sort: string) => void;
  /** "Essencial / Completo" (the caller keeps the browser's choice). */
  columns?: ColumnPreset;
  /** Pools being put side by side: a box takes the arrow's place in every
   * row, and a click on the row marks it. */
  compare?: readonly Pool[];
  onCompare?: (pool: Pool) => void;
}) {
  const { marketCaps, volumeWindow, network } = data;
  const [ownSort, setOwnSort] = useState<Sort>(SEARCH_ORDER);
  const sort = controlledSort ?? ownSort;
  const setSort = onSortChange ?? setOwnSort;
  const period = volumeWindowLabel(volumeWindow);
  const { rows, at } = useMemo(() => {
    const at = now ?? Date.now();
    return { rows: scannerRows(pools, marketCaps, volumeWindow, at), at };
  }, [pools, marketCaps, volumeWindow, now]);
  const sorted = useMemo(
    () =>
      sortValue[sort.key]
        ? [...rows].sort((a, b) => compareRows(sort, a, b) || a.rank - b.rank)
        : rows,
    [rows, sort],
  );
  const groups = useMemo(() => groupByToken(sorted, rowMint), [sorted]);
  // Tokens whose other pools are listed, by mint.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const others = new Map(groups.map((g) => [g.lead.pool.address, g]));
  const empty = useMemo(
    () => scannerEmptyColumns(rows, network, marketCaps),
    [rows, network, marketCaps],
  );
  const allColumns: Column[] = [
    {
      // Only the expand chevron: the search order needs no visible number
      // (it cost a column of width and a horizontal scrollbar).
      key: "expand",
      label: "",
      render: (r) => {
        const open = expanded.has(r.pool.address);
        if (compare && onCompare)
          return (
            <CompareBox pool={r.pool} chosen={compare} onChange={onCompare} />
          );
        return (
          <span className="scan-rank">
            <button
              type="button"
              className="scan-expand-toggle"
              aria-expanded={open}
              aria-controls={open ? detailId(r.pool.address) : undefined}
              aria-label={uiText(`Detalhes de ${r.pool.name}`)}
              onClick={() => onToggle(r.pool.address)}
            >
              <CaretRight size={14} weight="bold" />
            </button>
          </span>
        );
      },
      className: "expand",
    },
    {
      key: "pool",
      label: columnLabel("pool", period),
      render: (r) => {
        const suspect = r.flags.some((f) => f.level === "suspect");
        // Only info and unknown flags (facts to weigh, checks not made):
        // nothing to warn of, a muted chip.
        const quiet = r.flags.every(
          (f) => f.level === "info" || f.level === "unknown",
        );
        const open = expanded.has(r.pool.address);
        const group = others.get(r.pool.address);
        const more = group && otherPoolsLabel(group.others.length);
        const listed = !!group && openGroups.has(group.mint);
        return (
          <div className="scan-row-pool">
            <WatchStar
              mint={rowMint(r)}
              symbol={poolMarketTokens(r.pool)[0].symbol}
              watched={!!data.watchlist?.has(rowMint(r))}
              onToggle={data.onWatch}
              full={(data.watchlist?.size ?? 0) >= WATCHLIST_LIMIT}
            />
            <TokenPair pool={r.pool} />
            <div>
              <strong title={uiText(`${r.pool.name} · ${r.pool.address}`)}>
                {r.pool.name}
              </strong>
              <span className="scan-row-chips">
                <GmgnLink
                  token={poolMarketTokens(r.pool)[0]}
                  network={network}
                />
                <span title={uiText("Bin step")}>
                  <span className="sr-only">{uiText("Bin step")} </span>
                  {uiText("bs")} {r.pool.binStep}
                </span>
                <span title={uiText("Taxa base")}>
                  <span className="sr-only">{uiText("Taxa base")} </span>
                  {percent(r.pool.fee, 3)}
                </span>
                {r.feeNow !== undefined && (
                  <span
                    className="now"
                    title={uiText("Taxa agora (base + dinâmica)")}
                  >
                    <span className="sr-only">{uiText("Taxa agora")} </span>
                    {percent(r.feeNow, 2)}
                  </span>
                )}
                <SurgeBadge pool={r.pool} />
                <FeeTokenSeal pool={r.pool} />
                {r.flags.length > 0 && (
                  <button
                    type="button"
                    className={
                      suspect ? "flag suspect" : quiet ? "flag quiet" : "flag"
                    }
                    aria-expanded={open}
                    aria-controls={open ? detailId(r.pool.address) : undefined}
                    aria-label={uiText(
                      `${r.flags.length} ${r.flags.length === 1 ? "risco" : "riscos"} de ${r.pool.name}`,
                    )}
                    title={uiText(
                      r.flags.map((f) => `${f.label}: ${f.detail}`).join("\n"),
                    )}
                    onClick={() => onToggle(r.pool.address)}
                  >
                    {quiet ? (
                      <Info size={12} weight="bold" />
                    ) : (
                      <WarningCircle size={12} weight="bold" />
                    )}
                    {uiText(r.flags.length)}
                  </button>
                )}
                {group && more && (
                  <button
                    type="button"
                    className="pools"
                    aria-expanded={listed}
                    aria-label={uiText(
                      otherPoolsAria(
                        listed,
                        group.others.length,
                        poolMarketTokens(r.pool)[0].symbol,
                      ),
                    )}
                    title={uiText(
                      "Outras pools do mesmo token (mint) carregadas nesta busca",
                    )}
                    onClick={() =>
                      setOpenGroups((old) => toggleGroup(old, group.mint))
                    }
                  >
                    {uiText(more)}
                  </button>
                )}
              </span>
            </div>
          </div>
        );
      },
    },
    {
      key: "score",
      label: columnLabel("score", period),
      render: (r) => (
        <span className={`scan-score ${scoreTier(r.score)}`}>
          {uiText(r.score)}
        </span>
      ),
    },
    {
      key: "trend",
      label: columnLabel("trend", period),
      title: `Preço da pool nas últimas ${SPARKLINE_HOURS}h (candles de 5 min da Meteora).`,
      render: (r) => (
        <Sparkline
          closes={marketCloses(r.pool, data.sparklines?.[r.pool.address])}
          pending={data.sparklinesPending?.has(r.pool.address)}
          hours={SPARKLINE_HOURS}
        />
      ),
    },
    {
      key: "age",
      label: columnLabel("age", period),
      render: (r) => (r.age === undefined ? "—" : shortDuration(r.age)),
    },
    {
      key: "fdv",
      label: columnLabel("fdv", period),
      render: (r) => compactUsd(r.fdv),
    },
    {
      key: "tvl",
      label: columnLabel("tvl", period),
      // A pool created minutes ago reads $0 until Meteora indexes its
      // reserves (about half an hour): said as "new", never as empty.
      render: (r) =>
        r.pool.tvl === 0 && r.age !== undefined && r.age < TVL_INDEX_LAG_MS ? (
          <span
            className="scan-tvl-new"
            title={uiText(
              "Pool criada há menos de 1 h: a Meteora ainda não calculou a liquidez. O valor aparece em alguns minutos.",
            )}
          >
            {uiText("nova")}
          </span>
        ) : (
          compactUsd(r.pool.tvl)
        ),
    },
    {
      key: "holders",
      label: columnLabel("holders", period),
      render: (r) => (r.holders === undefined ? "—" : compactNumber(r.holders)),
    },
    {
      key: "fees30m",
      label: columnLabel("fees30m", period),
      render: (r) => compactUsd(r.fees30m),
    },
    ...(["change5m", "change1h", "change6h", "change24h"] as const).map(
      (key): Column => ({
        key,
        label: columnLabel(key, period),
        render: (r) => (
          <span className={tone(r[key])}>{uiText(signed(r[key]))}</span>
        ),
      }),
    ),
    {
      key: "volume30m",
      label: columnLabel("volume30m", period),
      title:
        "Volume da pool em 30 min. A barra: compras × vendas do token em 1h, somando todas as pools dele (Jupiter não tem 30 min).",
      render: (r) => (
        <VolumeWithFlow
          text={compactUsd(r.volume30m)}
          buy={r.flow1h?.buy}
          sell={r.flow1h?.sell}
          window="1h"
          change={r.volumeChanges["30m"]}
        />
      ),
    },
    ...(["1h", "4h"] as const).map(
      (window): Column => ({
        key: `volume${window}`,
        label: columnLabel(`volume${window}`, period),
        title: `Volume da pool em ${window}. Embaixo: a variação contra o período anterior.`,
        render: (r) => (
          <VolumeWithFlow
            text={compactUsd(r[`volume${window}`])}
            window={window}
            change={r.volumeChanges[window]}
          />
        ),
      }),
    ),
    {
      key: "volume24h",
      label: columnLabel("volume24h", period),
      title:
        "Volume da pool em 24h. A barra: compras × vendas do token em 24h, somando todas as pools dele (Jupiter).",
      render: (r) => (
        <VolumeWithFlow
          text={compactUsd(r.volume24h)}
          buy={r.flow24h?.buy}
          sell={r.flow24h?.sell}
          window="24h"
          change={r.volumeChanges["24h"]}
        />
      ),
    },
    {
      key: "apr30m",
      label: columnLabel("apr30m", period),
      title: "Taxas de 30 min ÷ liquidez da pool (sem anualizar).",
      render: (r) => aprText(r.apr30m),
    },
    {
      key: "apr24h",
      label: columnLabel("apr24h", period),
      title: "Taxas de 24h ÷ liquidez da pool (sem anualizar).",
      render: (r) => aprText(r.apr24h),
    },
    {
      key: "aprYear",
      label: columnLabel("aprYear", period),
      title: "Taxas/TVL 24h × 365. Rendimento médio da pool, não da sua faixa.",
      render: (r) => compactPercent(r.aprYear),
    },
    // "Completo" only: the window of "Período" and the older reads.
    {
      key: "phase",
      label: columnLabel("phase", period),
      render: (r) =>
        r.phase === undefined ? (
          "—"
        ) : (
          <span className={`scan-phase ${r.phase}`}>
            <span aria-hidden="true">{uiText(phaseEmoji[r.phase])}</span>{" "}
            {uiText(phaseLabel[r.phase])}
          </span>
        ),
    },
    {
      key: "mcap",
      label: columnLabel("mcap", period),
      render: (r) => compactUsd(r.marketCap),
    },
    {
      key: "fees",
      label: columnLabel("fees", period),
      render: (r) => compactUsd(r.fees),
    },
    {
      key: "volume",
      label: columnLabel("volume", period),
      title: `Volume da pool em ${period}. Embaixo: a variação contra o período anterior.`,
      render: (r) => (
        <VolumeWithFlow
          text={compactUsd(r.volume)}
          window={period}
          change={r.volumeChanges[volumeWindow]}
        />
      ),
    },
    {
      key: "feeTvl",
      label: columnLabel("feeTvl", period),
      title: `Taxas de ${period} ÷ liquidez da pool (sem anualizar).`,
      render: (r) => compactPercent(r.feeTvl),
    },
    {
      key: "projected",
      label: columnLabel("projected", period),
      title: PROJECTED_TITLE,
      render: (r) => compactPercent(r.projected),
    },
    {
      key: "buys1h",
      label: columnLabel("buys1h", period),
      render: (r) => (
        <span
          className={
            r.buys1h === undefined ? "" : r.buys1h >= 50 ? "up" : "down"
          }
        >
          {percent(r.buys1h, 0)}
        </span>
      ),
    },
  ];
  const shown = visibleColumns(
    allColumns.map((c) => c.key),
    {
      preset,
      empty: [...empty, ...windowDuplicates(volumeWindow, preset)],
      sortKey: sort.key,
    },
  );
  // In the preset's order (Essencial has its own, not the table's).
  const columns = shown.flatMap((key) =>
    allColumns.filter((c) => c.key === key),
  );
  // The column of the search's sort, while no column sort is on top of it.
  const searchColumn =
    searchSort !== undefined && sort.key === SEARCH_ORDER.key
      ? columns.find((c) => searchSortOf(c.key, volumeWindow) === searchSort)
          ?.key
      : undefined;
  function clickHeader(key: string) {
    if (searchSort === undefined || !onSearchSort)
      return setSort(nextSort(sort, key));
    const next = headerSort(sort, key, searchSort, volumeWindow);
    setSort(next.sort);
    if (next.search) onSearchSort(next.search);
  }
  // Mouse convenience: a click anywhere on the row (outside its links,
  // buttons and selected text) toggles it; the chevron is the keyboard path.
  function rowClick(event: MouseEvent<HTMLTableRowElement>, pool: Pool) {
    if ((event.target as Element).closest("a, button, input, select, label"))
      return;
    if (globalThis.getSelection?.()?.toString()) return;
    if (compare && onCompare) onCompare(pool);
    else onToggle(pool.address);
  }
  return (
    <div className="table-scroll scan-table">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={columnClass(c)}
                title={uiText(c.title)}
                aria-label={c.label ? undefined : uiText("Detalhes")}
                aria-sort={
                  sort.key === c.key
                    ? sort.desc
                      ? "descending"
                      : "ascending"
                    : searchColumn === c.key
                      ? "descending"
                      : undefined
                }
              >
                {sortValue[c.key] ? (
                  <button type="button" onClick={() => clickHeader(c.key)}>
                    {uiText(c.label)}
                    {sort.key === c.key ? (
                      sort.desc ? (
                        <ArrowDown size={11} />
                      ) : (
                        <ArrowUp size={11} />
                      )
                    ) : (
                      searchColumn === c.key && <ArrowDown size={11} />
                    )}
                  </button>
                ) : (
                  uiText(c.label)
                )}
              </th>
            ))}
            <th
              scope="col"
              className="scan-row-actions"
              aria-label={uiText("Ações")}
            />
          </tr>
        </thead>
        <tbody>
          {groups
            .flatMap((g) =>
              openGroups.has(g.mint)
                ? [
                    { row: g.lead, sibling: false },
                    ...g.others.map((row) => ({ row, sibling: true })),
                  ]
                : [{ row: g.lead, sibling: false }],
            )
            .map(({ row: r, sibling }) => {
              const address = r.pool.address;
              const open = expanded.has(address);
              return (
                <Fragment key={address}>
                  <tr
                    className={`scan-row${open ? " expanded" : ""}${sibling ? " sibling" : ""}`}
                    onClick={(e) => rowClick(e, r.pool)}
                  >
                    {columns.map((c) => (
                      <td key={c.key} className={columnClass(c)}>
                        {uiText(c.render(r))}
                      </td>
                    ))}
                    <td className="scan-row-actions">
                      <button
                        type="button"
                        className="button small scan-row-open"
                        aria-label={uiText(`Abrir posição em ${r.pool.name}`)}
                        onClick={() => data.onOpen(r.pool)}
                      >
                        {uiText("Abrir posição")}
                      </button>
                    </td>
                  </tr>
                  {open && (
                    <tr className="scan-detail-row">
                      <td colSpan={columns.length + 1}>
                        <ScannerPoolDetail
                          id={detailId(address)}
                          pool={r.pool}
                          flags={r.flags}
                          now={at}
                          data={data}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
        </tbody>
      </table>
    </div>
  );
}
