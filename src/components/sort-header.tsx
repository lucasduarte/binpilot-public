"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "@phosphor-icons/react";
import {
  ariaSort,
  nextTableSort,
  readTableSort,
  saveTableSort,
  sortTable,
  type SortColumns,
  type TableSort,
} from "@/lib/table-sort";

/** The sort of one table, remembered per browser under `table`. Starts at
 * `initial` (what the server renders; undefined = the rows' own order) and
 * reads the stored choice once mounted. `toggle` is the header click (a new
 * column in its `first` direction, the same one flips); `apply` orders rows. */
export function useTableSort<T, K extends string>(
  table: string,
  columns: SortColumns<T, K>,
  initial?: NoInfer<TableSort<K>>,
) {
  const [sort, setSort] = useState<TableSort<K> | undefined>(initial);
  useEffect(() => {
    const stored = readTableSort(table, Object.keys(columns) as K[]);
    if (stored) setSort(stored);
    // Read once per table: the columns are a fixed list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table]);
  function toggle(key: K) {
    const next = nextTableSort(sort, key, columns[key].first);
    setSort(next);
    saveTableSort(table, next);
  }
  const apply = (rows: readonly T[]) => sortTable(rows, columns, sort);
  return { sort, toggle, apply };
}

/** A sortable column header: a button with the label and the arrow of the
 * current direction, `aria-sort` on the cell. */
export function SortHeader<K extends string>({
  column,
  sort,
  onSort,
  children,
  title,
  className,
  after,
}: {
  column: K;
  sort: TableSort | undefined;
  onSort: (key: K) => void;
  children: ReactNode;
  title?: string;
  className?: string;
  /** Beside the sort button, inside the cell (e.g. a "?" for the column). */
  after?: ReactNode;
}) {
  const active = sort?.key === column;
  return (
    <th
      scope="col"
      className={className ? `sort-th ${className}` : "sort-th"}
      title={uiText(title)}
      aria-sort={ariaSort(sort, column)}
    >
      <button type="button" onClick={() => onSort(column)}>
        {children}
        {active &&
          (sort.dir === "desc" ? (
            <ArrowDown size={11} aria-hidden="true" />
          ) : (
            <ArrowUp size={11} aria-hidden="true" />
          ))}
      </button>
      {uiText(after)}
    </th>
  );
}
