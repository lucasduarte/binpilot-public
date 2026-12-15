"use client";

import { uiText } from "@/lib/i18n";
import { Fragment, useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import {
  compactPercent,
  compactUsd,
  formatNumber,
  shortDuration,
} from "@/lib/display-format";
import {
  feeTvlPercent,
  poolFees,
  scannerFilterIds,
  scannerFilterLabel,
  scannerFilterReasons,
  type ScannerFilterId,
  type ScannerFilterReason,
  type ScannerFilters,
  type TokenRisk,
} from "@/lib/scanner-filters";
import { poolVolume, volumeWindowLabel } from "@/lib/pool-volume";
import type { TokenMarketCap } from "@/lib/token-market";
import type { Pool, VolumeWindow } from "@/lib/types";
import { TokenPair } from "./token-avatar";
import {
  PROJECTED_TITLE,
  SEARCH_ORDER,
  columnLabel,
  compareRows,
  scannerRows,
  type Row,
  type ScannerSort,
} from "./scanner-table";

/** A pool the filters hid, with the filters it failed. */
export type HiddenPool = {
  pool: Pool;
  reasons: ScannerFilterReason[];
  row: Row;
};
/** Rows listed at a time ("Mostrar mais" adds as many). */
export const HIDDEN_PAGE = 40;

/** The value the search (API) sort orders by, largest first. */
export function searchSortValue(sort: string, pool: Pool) {
  if (sort === "tvl:desc")
    return Number.isFinite(pool.tvl) ? pool.tvl : undefined;
  const [, kind, window] =
    /^(volume|fee_tvl_ratio|fee)_(30m|1h|2h|4h|24h):desc$/.exec(sort) ?? [];
  if (!window) return undefined;
  const period = window as VolumeWindow;
  return kind === "volume"
    ? poolVolume(pool, period)
    : kind === "fee"
      ? poolFees(pool, period)
      : feeTvlPercent(pool, period);
}
function compareSearch(sort: string, a: Pool, b: Pool) {
  const x = searchSortValue(sort, a),
    y = searchSortValue(sort, b);
  if (x === undefined && y === undefined) return 0;
  if (x === undefined) return 1;
  if (y === undefined) return -1;
  return y - x;
}

/** Hidden pools with the filters each one failed (a pool that passes now is
 * left out): the closest to passing first, then in the scanner's order (the
 * table's column sort, else the search sort). `risksRead` is false for the
 * pools the search hid (their risks were never requested). */
export function orderHiddenPools(
  candidates: { pool: Pool; risksRead: boolean }[],
  filters: ScannerFilters,
  context: {
    risks: Record<string, TokenRisk>;
    marketCaps: Record<string, TokenMarketCap>;
    sort: ScannerSort;
    searchSort: string;
    now: number;
  },
): HiddenPool[] {
  const { risks, marketCaps, sort, searchSort } = context;
  const failed = candidates.flatMap(({ pool, risksRead }) => {
    const reasons = scannerFilterReasons(pool, filters, {
      risks,
      marketCaps,
      risksRead,
      now: context.now,
    });
    return reasons.length ? [{ pool, reasons }] : [];
  });
  const rows = scannerRows(
    failed.map((entry) => entry.pool),
    marketCaps,
    filters.volumeWindow,
    context.now,
  );
  return failed
    .map((entry, index) => ({ ...entry, row: rows[index] }))
    .sort(
      (a, b) =>
        a.reasons.length - b.reasons.length ||
        (sort.key === SEARCH_ORDER.key
          ? compareSearch(searchSort, a.pool, b.pool)
          : compareRows(sort, a.row, b.row)) ||
        a.row.rank - b.row.rank,
    );
}

/** Hidden pools per failed filter, the largest count first. */
export function hiddenSummary(entries: HiddenPool[]) {
  return scannerFilterIds
    .map((filter) => ({
      filter,
      count: entries.filter((e) => e.reasons.some((r) => r.filter === filter))
        .length,
    }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);
}
/** A summary count click: filter by that reason, or clear it. */
export const toggleReason = (
  current: ScannerFilterId | null,
  filter: ScannerFilterId,
) => (current === filter ? null : filter);
export const hiddenCountText = (count: number, omitted: number) =>
  `${count}${omitted > 0 ? "+" : ""}`;

function ReasonChips({
  reasons,
  active,
}: {
  reasons: ScannerFilterReason[];
  active?: ScannerFilterId | null;
}) {
  return (
    <span className="scan-hidden-reasons">
      {reasons.map((reason) => (
        <span
          key={reason.filter}
          className={reason.filter === active ? "match" : undefined}
        >
          {uiText(reason.text)}
        </span>
      ))}
    </span>
  );
}

/** Search hit hidden by the filters (the empty results say so). */
export function HiddenMatches({ entries }: { entries: HiddenPool[] }) {
  return (
    <ul className="scan-hidden-matches">
      {entries.map(({ pool, reasons }) => (
        <li key={pool.address}>
          <strong title={uiText(`${pool.name} · ${pool.address}`)}>
            {pool.name}
          </strong>
          <ReasonChips reasons={reasons} />
        </li>
      ))}
    </ul>
  );
}

/** "Ocultadas pelos filtros (N)": collapsed under the results; open, the
 * hidden pools with their metrics and failed filters. The summary counts
 * filter the list by reason. */
export function ScannerHiddenPools({
  entries,
  omitted = 0,
  volumeWindow,
  open,
  onOpenChange,
  reason: controlledReason,
  onReasonChange,
}: {
  entries: HiddenPool[];
  /** Hidden pools the server left out (beyond its cap). */
  omitted?: number;
  volumeWindow: VolumeWindow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reason?: ScannerFilterId | null;
  onReasonChange?: (reason: ScannerFilterId | null) => void;
}) {
  const [ownReason, setOwnReason] = useState<ScannerFilterId | null>(null);
  const [limit, setLimit] = useState(HIDDEN_PAGE);
  if (!entries.length) return null;
  const summary = hiddenSummary(entries);
  const chosen = controlledReason !== undefined ? controlledReason : ownReason;
  // A reason no hidden pool has any more (a refresh) clears itself.
  const reason = summary.some((s) => s.filter === chosen) ? chosen : null;
  const chooseReason = (next: ScannerFilterId | null) => {
    (onReasonChange ?? setOwnReason)(next);
    setLimit(HIDDEN_PAGE);
  };
  const list = reason
    ? entries.filter((e) => e.reasons.some((r) => r.filter === reason))
    : entries;
  const rest = list.length - Math.min(limit, list.length);
  const period = volumeWindowLabel(volumeWindow);
  return (
    <section
      className="scan-hidden"
      aria-label={uiText("Pools ocultadas pelos filtros")}
    >
      <button
        type="button"
        className="scan-hidden-toggle"
        aria-expanded={open}
        aria-controls={open ? "scan-hidden-list" : undefined}
        onClick={() => onOpenChange(!open)}
      >
        <CaretRight size={14} weight="bold" />
        {uiText(
          `Ocultadas pelos filtros (${hiddenCountText(entries.length, omitted)})`,
        )}
      </button>
      {open && (
        <div className="scan-hidden-body" id="scan-hidden-list">
          <div
            className="scan-hidden-summary"
            role="group"
            aria-label={uiText("Ocultadas por filtro")}
          >
            {summary.map(({ filter, count }, index) => (
              <Fragment key={filter}>
                {index > 0 && <span aria-hidden="true">·</span>}
                <button
                  type="button"
                  aria-pressed={reason === filter}
                  onClick={() => chooseReason(toggleReason(reason, filter))}
                >
                  {uiText(`${scannerFilterLabel[filter]}: ${count}`)}
                </button>
              </Fragment>
            ))}
          </div>
          <div className="table-scroll scan-table scan-hidden-table">
            <table>
              <thead>
                <tr>
                  {[
                    "pool",
                    "age",
                    "tvl",
                    "volume",
                    "fees",
                    "feeTvl",
                    "projected",
                  ].map((key) => (
                    <th
                      key={key}
                      scope="col"
                      title={
                        key === "projected"
                          ? uiText(PROJECTED_TITLE)
                          : undefined
                      }
                    >
                      {uiText(columnLabel(key, period))}
                    </th>
                  ))}
                  <th scope="col">{uiText("Filtros")}</th>
                </tr>
              </thead>
              <tbody>
                {list.slice(0, limit).map(({ pool, reasons, row }) => (
                  <tr key={pool.address} className="scan-hidden-row">
                    <td>
                      <div className="scan-row-pool">
                        <TokenPair pool={pool} />
                        <div>
                          <strong
                            title={uiText(`${pool.name} · ${pool.address}`)}
                          >
                            {pool.name}
                          </strong>
                          <span className="scan-row-chips">
                            <span>{uiText(`bs ${pool.binStep}`)}</span>
                            <span>
                              {uiText(
                                `${formatNumber(pool.fee, { maximumFractionDigits: 3 })}%`,
                              )}
                            </span>
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>{uiText(shortDuration(row.age))}</td>
                    <td>{uiText(compactUsd(pool.tvl))}</td>
                    <td>{uiText(compactUsd(row.volume))}</td>
                    <td>{uiText(compactUsd(row.fees))}</td>
                    <td>{uiText(compactPercent(row.feeTvl))}</td>
                    <td>{uiText(compactPercent(row.projected))}</td>
                    <td>
                      <ReasonChips reasons={reasons} active={reason} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rest > 0 && (
            <button
              type="button"
              className="button secondary small"
              onClick={() => setLimit(limit + HIDDEN_PAGE)}
            >
              {uiText("Mostrar mais (")}
              {uiText(rest)})
            </button>
          )}
        </div>
      )}
    </section>
  );
}
