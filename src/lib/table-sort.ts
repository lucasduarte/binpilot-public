/** Click-to-sort for the panel's tables: one comparison (numbers, pt-BR
 * text, dates; unknown values always last, whatever the direction), one
 * stable sort, the header toggle and the per-browser memory of the choice.
 * Pure except readTableSort / saveTableSort (browser storage, guarded). */

export type SortDir = "asc" | "desc";
export type TableSort<K extends string = string> = { key: K; dir: SortDir };
/** A cell's sort value. `undefined`, `null`, NaN, ±Infinity, an invalid Date
 * and "" are unknown: they sink to the bottom in both directions. */
export type SortValue = number | string | Date | boolean | null | undefined;

const collator = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});

/** The comparable form of a value, or undefined when it is unknown. */
function comparable(value: SortValue): number | string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) {
    const at = value.getTime();
    return Number.isFinite(at) ? at : undefined;
  }
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  const text = value.trim();
  return text ? text : undefined;
}

/** Order of two cell values in `dir`. Unknown values come after every known
 * one in BOTH directions; numbers before text when a column mixes them. */
export function compareSortValues(
  a: SortValue,
  b: SortValue,
  dir: SortDir = "asc",
): number {
  const x = comparable(a),
    y = comparable(b);
  if (x === undefined || y === undefined)
    return x === undefined ? (y === undefined ? 0 : 1) : -1;
  let order: number;
  if (typeof x === "number" && typeof y === "number")
    order = x < y ? -1 : x > y ? 1 : 0;
  else if (typeof x === "string" && typeof y === "string")
    order = collator.compare(x, y);
  else order = typeof x === "number" ? -1 : 1;
  return dir === "desc" ? -order : order;
}

/** A copy of `rows` sorted by `value` in `dir`. Stable: rows with equal (or
 * both unknown) values keep the order they came in. */
export function sortRows<T>(
  rows: readonly T[],
  value: (row: T) => SortValue,
  dir: SortDir,
): T[] {
  return rows
    .map((row, index) => ({ row, index, value: value(row) }))
    .sort(
      (a, b) => compareSortValues(a.value, b.value, dir) || a.index - b.index,
    )
    .map((entry) => entry.row);
}

/** Columns of a table: each sortable key's value and the direction its
 * first click takes (largest first for amounts, A→Z for names). */
export type SortColumns<T, K extends string = string> = Record<
  K,
  { value: (row: T) => SortValue; first?: SortDir }
>;

/** `rows` in the table's sort; unchanged (same order) without one or for a
 * key the table does not know. */
export function sortTable<T, K extends string>(
  rows: readonly T[],
  columns: SortColumns<T, K>,
  sort: TableSort<K> | undefined,
): T[] {
  const column = sort && columns[sort.key];
  return column ? sortRows(rows, column.value, sort.dir) : [...rows];
}

/** Header click: a new column starts in its preferred direction (`first`),
 * the same column flips. */
export function nextTableSort<K extends string>(
  current: TableSort<K> | undefined,
  key: K,
  first: SortDir = "desc",
): TableSort<K> {
  if (current?.key !== key) return { key, dir: first };
  return { key, dir: current.dir === "asc" ? "desc" : "asc" };
}

/** `aria-sort` of a header. */
export const ariaSort = (
  sort: TableSort | undefined,
  key: string,
): "ascending" | "descending" | undefined =>
  sort?.key === key
    ? sort.dir === "asc"
      ? "ascending"
      : "descending"
    : undefined;

/** "key:dir" as stored per browser. */
export const tableSortText = (sort: TableSort) => `${sort.key}:${sort.dir}`;

/** A stored "key:dir" back, only for a key of `keys`; else undefined. */
export function parseTableSort<K extends string>(
  value: unknown,
  keys: readonly K[],
): TableSort<K> | undefined {
  if (typeof value !== "string") return undefined;
  const at = value.lastIndexOf(":");
  if (at <= 0) return undefined;
  const key = value.slice(0, at),
    dir = value.slice(at + 1);
  if (dir !== "asc" && dir !== "desc") return undefined;
  return (keys as readonly string[]).includes(key)
    ? { key: key as K, dir }
    : undefined;
}

/** Browser storage key of a table's sort. */
export const tableSortKey = (table: string) =>
  `binpilot-community:table-sort:${table}`;

/** The sort this browser remembers for `table` (undefined when none, when
 * storage is unavailable or the value is stale). */
export function readTableSort<K extends string>(
  table: string,
  keys: readonly K[],
): TableSort<K> | undefined {
  try {
    return parseTableSort(localStorage.getItem(tableSortKey(table)), keys);
  } catch {
    return undefined;
  }
}

/** Remembers `sort` for `table` in this browser (a failure only loses it). */
export function saveTableSort(table: string, sort: TableSort) {
  try {
    localStorage.setItem(tableSortKey(table), tableSortText(sort));
  } catch {
    /* The order still applies for this visit. */
  }
}
