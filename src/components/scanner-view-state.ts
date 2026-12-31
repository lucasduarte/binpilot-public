"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { TokenRisk } from "@/lib/scanner-filters";
import { parseColumnPreset, type ColumnPreset } from "@/lib/scanner-columns";
import type { TokenMarketCap } from "@/lib/token-market";
import type { Pool } from "@/lib/types";
import { readTableSort, saveTableSort } from "@/lib/table-sort";
import {
  SCANNER_SORT_KEYS,
  SEARCH_ORDER,
  type ScannerSort,
} from "./scanner-table";

/** Scanner state owned by the Terminal so it outlives the Scanner tab and
 * the Tabela/Cards switch: expanded rows, the table's column sort and
 * column preset, and the last risk and market-cap reads (kept on screen
 * while a refresh runs). */
export type ScannerViewState = {
  expanded: ReadonlySet<string>;
  setExpanded: Dispatch<SetStateAction<ReadonlySet<string>>>;
  sort: ScannerSort;
  setSort: (sort: ScannerSort) => void;
  /** "Essencial / Completo", remembered by this browser. */
  columns: ColumnPreset;
  setColumns: (preset: ColumnPreset) => void;
  risks: Record<string, TokenRisk>;
  setRisks: Dispatch<SetStateAction<Record<string, TokenRisk>>>;
  marketCaps: Record<string, TokenMarketCap>;
  setMarketCaps: Dispatch<SetStateAction<Record<string, TokenMarketCap>>>;
  /** The pools read whose risks / market caps finished loading: a remount
   * with the same read does not request them again. */
  loaded: MutableRefObject<{ risks?: Pool[]; marketCaps?: Pool[] }>;
  /** The pools being put side by side (scanner-compare.tsx), in the order
   * they were chosen: kept across searches, so two of different tokens can be
   * compared. Absent: not comparing. */
  compare?: Pool[];
  setCompare?: Dispatch<SetStateAction<Pool[] | undefined>>;
};

export function useScannerViewState(): ScannerViewState {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [sort, setSortState] = useState<ScannerSort>(SEARCH_ORDER);
  // Read once the Terminal mounts (the server renders the default), so a
  // return to the Scanner tab draws the chosen columns at once.
  const [columns, setColumnsState] = useState<ColumnPreset>("essential");
  useEffect(() => {
    setColumnsState(readColumnPreset());
    // The column sort is remembered per browser too (table-sort.ts).
    const stored = readTableSort("scanner", SCANNER_SORT_KEYS);
    if (stored) setSortState({ key: stored.key, desc: stored.dir === "desc" });
  }, []);
  const setSort = useCallback((next: ScannerSort) => {
    setSortState(next);
    saveTableSort("scanner", {
      key: next.key,
      dir: next.desc ? "desc" : "asc",
    });
  }, []);
  const setColumns = useCallback((preset: ColumnPreset) => {
    setColumnsState(preset);
    saveColumnPreset(preset);
  }, []);
  const [risks, setRisks] = useState<Record<string, TokenRisk>>({});
  const [marketCaps, setMarketCaps] = useState<Record<string, TokenMarketCap>>(
    {},
  );
  const loaded = useRef<{ risks?: Pool[]; marketCaps?: Pool[] }>({});
  const [compare, setCompare] = useState<Pool[]>();
  return {
    expanded,
    setExpanded,
    sort,
    setSort,
    columns,
    setColumns,
    risks,
    setRisks,
    marketCaps,
    setMarketCaps,
    loaded,
    compare,
    setCompare,
  };
}

/** Reads `mints` in batches of `size` and hands each batch to `apply` as
 * soon as it arrives, so the caller merges it into the previous values
 * (a refresh never empties the table). A failed batch stops the read
 * unless `continueOnError`; an abort stops it silently. */
export async function loadInBatches<T extends { mint: string }>(
  mints: readonly string[],
  size: number,
  read: (batch: string[]) => Promise<T[]>,
  apply: (values: Record<string, T>) => void,
  options: { signal?: AbortSignal; continueOnError?: boolean } = {},
): Promise<{ failed: boolean; aborted: boolean }> {
  let failed = false;
  for (let i = 0; i < mints.length; i += size) {
    try {
      const tokens = await read(mints.slice(i, i + size));
      if (options.signal?.aborted) return { failed, aborted: true };
      apply(Object.fromEntries(tokens.map((token) => [token.mint, token])));
    } catch {
      if (options.signal?.aborted) return { failed, aborted: true };
      failed = true;
      if (!options.continueOnError) break;
    }
  }
  return { failed, aborted: false };
}

/** New values replace old ones per mint; mints not in the batch keep
 * their last value. */
export const mergeByMint = <T>(
  old: Record<string, T>,
  batch: Record<string, T>,
): Record<string, T> => ({ ...old, ...batch });

// Per-viewer convenience: the "Ocultadas pelos filtros" area open or closed.
export const HIDDEN_OPEN_KEY = "binpilot-community.scanner.hidden-open";
export function readHiddenOpen() {
  try {
    return localStorage.getItem(HIDDEN_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}
export function saveHiddenOpen(open: boolean) {
  try {
    localStorage.setItem(HIDDEN_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* the area still toggles for this visit */
  }
}

// Per-viewer convenience: the scanner table's column preset.
export const COLUMN_PRESET_KEY = "binpilot-community.scanner.columns";
export function readColumnPreset(): ColumnPreset {
  try {
    return parseColumnPreset(localStorage.getItem(COLUMN_PRESET_KEY));
  } catch {
    return "essential";
  }
}
export function saveColumnPreset(preset: ColumnPreset) {
  try {
    localStorage.setItem(COLUMN_PRESET_KEY, preset);
  } catch {
    /* the columns still switch for this visit */
  }
}

export const riskLoadingVisible = (
  loading: boolean,
  risks: Record<string, TokenRisk>,
  mints: readonly string[],
) => loading && !mints.some((mint) => risks[mint]);
