"use client";
import { useCallback, useEffect, useState } from "react";
import {
  defaultScannerFilters,
  scannerFiltersSchema,
} from "@/lib/scanner-filters";
import { isPoolSort } from "@/lib/pool-volume";
import { isScannerTab, type ScannerTab } from "@/lib/scanner-categories";
const key = "binpilot-community.scanner.v1";
export function useScannerPreferences() {
  const [filters, setFilters] = useState(
    JSON.stringify(defaultScannerFilters()),
  );
  const [sort, setSort] = useState("volume_24h:desc");
  const [tab, setTab] = useState<ScannerTab>("degen");
  const [ready, setReady] = useState(false),
    [storageError, setStorageError] = useState(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || "null");
      if (saved) {
        const f = scannerFiltersSchema.safeParse(saved.filters);
        if (f.success) setFilters(JSON.stringify(f.data));
        if (isPoolSort(saved.sort)) setSort(saved.sort);
        if (isScannerTab(saved.tab)) setTab(saved.tab);
      }
    } catch {
      setStorageError(true);
    } finally {
      setReady(true);
    }
  }, []);
  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ filters: JSON.parse(filters), sort, tab }),
      );
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [filters, sort, tab, ready]);
  const changeFilters = useCallback((json: string) => {
    const parsed = scannerFiltersSchema.parse(JSON.parse(json));
    setFilters(JSON.stringify(parsed));
    setSort((old) =>
      old.replace(/_(30m|1h|2h|4h|24h):desc$/, `_${parsed.volumeWindow}:desc`),
    );
  }, []);
  return {
    filters,
    setFilters: changeFilters,
    sort,
    setSort,
    tab,
    setTab,
    storageError,
  };
}
