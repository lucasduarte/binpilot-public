import type { Position } from "./types";
import { resultPnl } from "./position-unit";
import {
  sortKeyUsd,
  sortPositionsBySol,
  sortPositionsByUsd,
} from "./position-order";
import { filterWorld, worldOf } from "./portfolio-world";
import {
  positionColumnOf,
  positionSortOf,
  sortPositionsByColumn,
  type PositionColumnSort,
} from "./position-table-sort";

// Each currency has its own historical basis. Never convert the USD result
// at today's SOL price or silently treat an unindexed position as zero.
// World: SOL only (the dollar world has portfolioUsdTotals).
export function portfolioPnl(allPositions: Position[], loaded: boolean) {
  const positions = filterWorld(allPositions, "SOL");
  const total = (currency: "usd" | "sol") => {
    const covered = positions.filter(
      (p) =>
        p.pnl?.status !== "unavailable" && Number.isFinite(p.pnl?.[currency]),
    );
    return {
      value:
        loaded && (!positions.length || covered.length)
          ? covered.reduce((sum, p) => sum + p.pnl![currency]!, 0)
          : undefined,
      covered: covered.length,
      complete: loaded && covered.length === positions.length,
    };
  };
  return { usd: total("usd"), sol: total("sol"), total: positions.length };
}

/** One total over the open positions. `value` sums the positions that have
 * it (undefined when none do); `complete` is false while any is missing. */
export type PortfolioTotal = {
  value: number | undefined;
  covered: number;
  complete: boolean;
};
// A missing value is never counted as zero: the panel and the Telegram bot
// show the same total, marked as partial ("≥") when some position lacks it.
// World: SOL only (the dollar world has portfolioUsdTotals); `total` counts
// the SOL positions.
export function portfolioTotals(allPositions: Position[]) {
  const positions = filterWorld(allPositions, "SOL");
  const total = (pick: (p: Position) => number | undefined): PortfolioTotal => {
    const known = positions
      .map(pick)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return {
      value:
        !positions.length || known.length
          ? known.reduce((sum, v) => sum + v, 0)
          : undefined,
      covered: known.length,
      complete: known.length === positions.length,
    };
  };
  return {
    valueSol: total((p) => p.valueSol),
    valueUsd: total((p) => p.valueUsd),
    feesSol: total((p) => p.feesSol),
    feesUsd: total((p) => p.feesUsd),
    total: positions.length,
  };
}
/** "—" when unknown, "≥ X" when partial (values and fees are never negative,
 * so the known sum is a lower bound), else "X". */
export function totalText(
  total: PortfolioTotal,
  format: (value: number) => string,
) {
  if (total.value === undefined) return "—";
  return `${total.complete ? "" : "≥ "}${format(total.value)}`;
}

export type PositionFilter = "all" | "in-range" | "out-range";
/** The dropdown's presets. */
export type PositionPreset = "sol" | "recent" | "value" | "pnl";
/** The list order: a preset of the dropdown or a column sort set by a header
 * of the table ("range:asc", position-table-sort.ts). One state for both
 * controls, so they never disagree. */
export type PositionSort = PositionPreset | PositionColumnSort;
export const POSITION_SORTS: readonly [PositionPreset, string][] = [
  ["sol", "Maior valor (SOL)"],
  ["value", "Maior valor (USD)"],
  ["recent", "Mais recentes"],
  ["pnl", "Maior PnL em USD"],
];
/** Per-browser choice of the positions list order ("sol" by default). */
export const POSITION_SORT_KEY = "binpilot-community:position-sort";
export function parsePositionSort(value: unknown): PositionSort {
  if (POSITION_SORTS.some(([id]) => id === value)) return value as PositionSort;
  const column =
    typeof value === "string" ? positionColumnOf(value) : undefined;
  return column ? positionSortOf(column) : "sol";
}

/** The stable ordering shared by both keys: largest key first, but positions
 * within `tolerance` of each other keep the previous order (see
 * stableSolOrder). `sorted` is the plain order by the same key. */
function stableOrder<T extends Pick<Position, "address">>(
  sorted: T[],
  key: (p: T) => number | undefined,
  previous: readonly string[],
  tolerance: number,
) {
  const rank = new Map(previous.map((address, index) => [address, index]));
  if (!sorted.some((p) => rank.has(p.address))) return sorted;
  const at = (p: T) => rank.get(p.address) ?? Infinity;
  const value = (p: T) => key(p);
  const valued = sorted.filter((p) => value(p) !== undefined);
  const order: T[] = [];
  while (valued.length) {
    // `valued` stays largest first: the candidates for the next place are
    // the prefix within 2% of the largest left; the earliest one before.
    const largest = value(valued[0])!;
    let pick = 0;
    for (let i = 1; i < valued.length; i++) {
      const v = value(valued[i])!;
      if (!(v >= largest || largest <= v * (1 + tolerance))) break;
      if (at(valued[i]) < at(valued[pick])) pick = i;
    }
    order.push(...valued.splice(pick, 1));
  }
  const unvalued = sorted.filter((p) => value(p) === undefined);
  // Stable sort: unknown ranks keep the address order of `sorted`.
  unvalued.sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1));
  return [...order, ...unvalued];
}

/** Largest SOL value first, but stable between reads: positions within
 * `tolerance` (2%) of each other keep the previous order (new ones after
 * the known ones), and no position is ever listed below one it exceeds by
 * more than 2% (not even through a chain of close neighbours). Unvalued
 * positions sink. Without a previous order this is sortPositionsBySol.
 * World: SOL only (dollar-world positions are not in the result). */
export function stableSolOrder<
  T extends Pick<Position, "address" | "valueSol"> &
    Partial<Pick<Position, "quote">>,
>(positions: readonly T[], previous: readonly string[] = [], tolerance = 0.02) {
  return stableOrder(
    sortPositionsBySol(positions),
    (p) =>
      typeof p.valueSol === "number" && Number.isFinite(p.valueSol)
        ? p.valueSol
        : undefined,
    previous,
    tolerance,
  );
}

/** The same stable ordering by the dollar value, over positions of ANY world:
 * the order of the one positions table when it holds dollar-world rows (the
 * dollar value is only a sort key here). World: both (sort key only). */
export function stableUsdOrder<
  T extends Pick<Position, "address" | "valueUsd">,
>(positions: readonly T[], previous: readonly string[] = [], tolerance = 0.02) {
  return stableOrder(
    sortPositionsByUsd(positions),
    sortKeyUsd,
    previous,
    tolerance,
  );
}

/** Positions shown in the panel list, plus the full order to keep for the
 * next read (`previous` unchanged for the other sorts). The "sol" sort is by
 * SOL value while the list has only SOL-world positions (unchanged); with a
 * dollar-world position in it the one table is ordered by the dollar value
 * (stableUsdOrder), a sort key only. World: both. */
export function positionList(
  positions: Position[],
  query: string,
  filter: PositionFilter,
  sort: PositionSort,
  previous: readonly string[] = [],
) {
  if (sort !== "sol")
    return {
      visible: visiblePositions(positions, query, filter, sort),
      order: previous,
    };
  const ordered = positions.some((p) => worldOf(p) === "USDC")
    ? stableUsdOrder(positions, previous)
    : stableSolOrder(positions, previous);
  return {
    visible: matching(ordered, query, filter),
    order: ordered.map((p) => p.address),
  };
}

function matching(
  positions: Position[],
  query: string,
  filter: PositionFilter,
) {
  const q = query.trim().toLowerCase();
  return positions.filter(
    (p) =>
      (filter === "all" || p.inRange === (filter === "in-range")) &&
      [
        p.pool.name,
        p.address,
        p.pool.address,
        p.pool.x.mint,
        p.pool.y.mint,
      ].some((value) => value.toLowerCase().includes(q)),
  );
}

/** The filtered list in the chosen order. World: both (one table; "sol" is
 * by SOL value for SOL-only lists and by dollar value once a dollar-world
 * position is in it). */
export function visiblePositions(
  positions: Position[],
  query: string,
  filter: PositionFilter,
  sort: PositionSort,
) {
  const shown = matching(positions, query, filter);
  // A header's column sort (the presets keep their own orders below).
  const column = sort.includes(":") ? positionColumnOf(sort) : undefined;
  if (column) return sortPositionsByColumn(shown, column);
  if (sort === "sol")
    return shown.some((p) => worldOf(p) === "USDC")
      ? sortPositionsByUsd(shown)
      : sortPositionsBySol(shown);
  return shown.sort((a, b) => {
    const value = (p: Position) =>
      sort === "value"
        ? p.valueUsd
        : sort === "pnl"
          ? resultPnl(p)?.usd
          : p.openedAt
            ? Date.parse(p.openedAt)
            : undefined;
    const av = value(a),
      bv = value(b);
    return (
      (Number.isFinite(bv) ? bv! : -Infinity) -
        (Number.isFinite(av) ? av! : -Infinity) ||
      a.address.localeCompare(b.address)
    );
  });
}
