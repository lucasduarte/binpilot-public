/** Column sort of the positions table. It shares ONE state with the "Ordenar"
 * dropdown (PositionSort, dashboard.ts): a header click stores a column sort
 * ("faixa:asc"), and the two presets that ARE a column ("Mais recentes" =
 * Idade ↑, "Maior PnL em USD" = PnL ↓) stay those presets, so the dropdown
 * and the header arrow always say the same thing. The value presets
 * ("Maior valor (SOL/USD)") keep their 2% hysteresis (stableSolOrder) and
 * are no column. World: both (sort keys only, never totals). */
import { resultPnl } from "./position-unit";
import { positionCapital } from "./position-capital";
import type { ColumnPreset } from "./scanner-columns";
import { tokenIsInverted } from "./token-side";
import type { Position } from "./types";
import {
  sortRows,
  type SortColumns,
  type SortDir,
  type TableSort,
} from "./table-sort";

export const POSITION_COLUMNS = [
  "pool",
  "age",
  "range",
  "composition",
  "fees",
  "capital",
  "pnl",
  "aprTotal",
  "yield",
  "apr",
  "farmed",
  "state",
] as const;
export type PositionColumn = (typeof POSITION_COLUMNS)[number];
/** A column sort as stored in the dropdown's state ("range:asc"). */
export type PositionColumnSort = `${PositionColumn}:${SortDir}`;

const finite = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) ? value : undefined;

/** "Faixa": the distance from the current price to the NEAREST edge of the
 * range, in % of price (from the bins and the bin step); negative when the
 * price is outside (how far it went). Ascending puts the positions about to
 * leave (or already out) first. The width of the range is in the cell and
 * its hover, not in this key. */
export function rangeEdgeDistance(
  p: Pick<Position, "minBin" | "maxBin" | "activeId"> & {
    pool: Pick<Position["pool"], "binStep">;
  },
): number | undefined {
  const { minBin, maxBin, activeId } = p;
  const step = p.pool.binStep;
  if (
    ![minBin, maxBin, activeId].every(Number.isSafeInteger) ||
    maxBin < minBin ||
    !(step > 0)
  )
    return undefined;
  const bins =
    activeId < minBin
      ? activeId - minBin
      : activeId > maxBin
        ? maxBin - activeId
        : Math.min(activeId - minBin, maxBin - activeId);
  const percent = (Math.pow(1 + step / 10_000, Math.abs(bins)) - 1) * 100;
  return bins < 0 ? -percent : percent;
}

export function tokenSharePercent(
  p: Pick<Position, "amountX" | "amountY"> & {
    pool: Pick<Position["pool"], "price" | "x" | "y">;
  },
): number | undefined {
  const x = Number(p.amountX) * p.pool.price;
  const y = Number(p.amountY);
  const total = x + y;
  if (!(x >= 0) || !(y >= 0) || !(total > 0) || !Number.isFinite(total))
    return undefined;
  return ((tokenIsInverted(p.pool) ? y : x) / total) * 100;
}

const openedAtMs = (p: Position) => {
  const at = p.openedAt ? Date.parse(p.openedAt) : NaN;
  return Number.isFinite(at) ? at : undefined;
};

/** Each column's key and the direction of its first click. */
export const positionColumns: SortColumns<Position, PositionColumn> = {
  pool: { value: (p) => p.pool.name, first: "asc" },
  // The position's age: youngest first = latest opening first.
  age: {
    value: (p) => {
      const at = openedAtMs(p);
      return at === undefined ? undefined : -at;
    },
    first: "asc",
  },
  range: { value: rangeEdgeDistance, first: "asc" },
  composition: { value: tokenSharePercent, first: "desc" },
  fees: { value: (p) => finite(p.feesUsd), first: "desc" },
  capital: { value: (p) => positionCapital(p, "usd")?.total, first: "desc" },
  pnl: { value: (p) => finite(resultPnl(p)?.usd), first: "desc" },
  // The position's own basis: SOL, or US$ in the dollar world.
  aprTotal: {
    value: (p) =>
      finite(p.performance?.totalApr?.usd ?? p.performance?.totalApr?.sol),
    first: "desc",
  },
  yield: {
    value: (p) =>
      finite(
        p.quote === "USDC"
          ? p.performance?.totalEarned24h?.usd
          : p.performance?.totalEarned24h?.sol,
      ),
    first: "desc",
  },
  apr: { value: (p) => finite(p.performance?.feeApr?.usd), first: "desc" },
  farmed: {
    value: (p) => finite(p.performance?.feeEarned24h?.usd),
    first: "desc",
  },
  // Out of range (needs attention) first.
  state: { value: (p) => (p.inRange ? 1 : 0), first: "asc" },
};

/** Presets of the dropdown that are a column sort. */
const PRESET_COLUMN = {
  recent: { key: "age", dir: "asc" },
  pnl: { key: "pnl", dir: "desc" },
} as const satisfies Record<string, TableSort<PositionColumn>>;
type SortPreset = keyof typeof PRESET_COLUMN;

/** The column (and direction) a sort state shows its arrow on; undefined
 * for the value presets. */
export function positionColumnOf(
  sort: string,
): TableSort<PositionColumn> | undefined {
  if (Object.hasOwn(PRESET_COLUMN, sort))
    return PRESET_COLUMN[sort as SortPreset];
  const [key, dir] = sort.split(":");
  return (POSITION_COLUMNS as readonly string[]).includes(key) &&
    (dir === "asc" || dir === "desc")
    ? { key: key as PositionColumn, dir }
    : undefined;
}

/** The state a column sort is stored as: a preset when one means exactly
 * that ("age:asc" → "recent"), else "column:dir". */
export function positionSortOf(
  sort: TableSort<PositionColumn>,
): SortPreset | PositionColumnSort {
  for (const [preset, column] of Object.entries(PRESET_COLUMN))
    if (column.key === sort.key && column.dir === sort.dir)
      return preset as SortPreset;
  return `${sort.key}:${sort.dir}`;
}

/** "Essencial": what says how a position is doing, and fits a laptop's
 * screen without scrolling sideways. "Completo" adds the rest. */
export const ESSENTIAL_POSITION_COLUMNS: readonly PositionColumn[] = [
  "pool",
  "range",
  "fees",
  "capital",
  "pnl",
  "aprTotal",
  "state",
];
/** The table's columns in their order. A column the table is sorted by
 * stays even when the preset leaves it out: an order is never invisible
 * (scanner-columns.ts, the same rule). */
export function visiblePositionColumns(
  preset: ColumnPreset,
  sort: string,
): PositionColumn[] {
  const sorted = positionColumnOf(sort)?.key;
  return POSITION_COLUMNS.filter(
    (column) =>
      preset === "full" ||
      column === sorted ||
      ESSENTIAL_POSITION_COLUMNS.includes(column),
  );
}

/** Header click on `column` from the state `current`: the same column flips,
 * another starts in its preferred direction. */
export function nextPositionSort(
  current: string,
  column: PositionColumn,
): SortPreset | PositionColumnSort {
  const shown = positionColumnOf(current);
  const dir: SortDir =
    shown?.key === column
      ? shown.dir === "asc"
        ? "desc"
        : "asc"
      : (positionColumns[column].first ?? "desc");
  return positionSortOf({ key: column, dir });
}

/** `positions` in a column sort (stable; unknown values last). */
export function sortPositionsByColumn(
  positions: readonly Position[],
  sort: TableSort<PositionColumn>,
) {
  return sortRows(positions, positionColumns[sort.key].value, sort.dir);
}

/** Dropdown label of a column sort ("Faixa ↑"). */
export const POSITION_COLUMN_LABELS: Record<PositionColumn, string> = {
  pool: "Pool",
  age: "Idade",
  range: "Faixa (distância da borda)",
  composition: "Composição (% do token)",
  fees: "Taxas a coletar",
  capital: "Valor agora",
  pnl: "PnL USD",
  aprTotal: "APR total",
  yield: "Rendeu 24h",
  apr: "APR de taxas",
  farmed: "Farmou 24h",
  state: "Estado",
};
