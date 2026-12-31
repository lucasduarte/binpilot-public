"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { tabCoordinator } from "@/lib/tab-leader";
import {
  walletPerformanceTopic,
  type PerformanceRead,
} from "@/lib/share-topics";
import { settleWithLimit } from "@/lib/recent-closed";
import { mergeClosedReads } from "@/lib/performance-merge";
import type { ReadState } from "@/lib/data-age";
import type {
  WalletClosedPosition,
  WalletHistoryPage,
  WalletHistoryPool,
} from "@/lib/types";

export const WINDOW_DAYS = 90;
export const MAX_POOLS = 60;
const MAX_PAGES = 20;
const CONCURRENCY = 3;
const REFRESH_MS = 10 * 60_000;
/** A read this young, made by any tab of the browser, is reused. */
const SHARED_MAX_AGE_MS = REFRESH_MS - 60_000;
/** A manual reload accepts only a result this young. */
const FORCED_MAX_AGE_MS = 8_000;

/** What the last readings left. */
type Kept = {
  positions: WalletClosedPosition[];
  /** When the history was read (ms); undefined: never. */
  at?: number;
  /** More pools than the limit: the older ones are not in the total. */
  capped: boolean;
  /** Pools that did not answer now: with the numbers of an earlier read, and
   * with none. */
  keptPools: number;
  missingPools: number;
};
const NOTHING_READ: Kept = {
  positions: [],
  capped: false,
  keptPools: 0,
  missingPools: 0,
};

/** Closed positions of the last 90 days for the performance overview: the
 * public Meteora history (pages of pools, then each recent pool's closes).
 * Bounded to the 60 most recently closed pools; the cap and the pools that
 * failed are reported, so totals are never shown as complete when they are
 * not. */
export function useWalletPerformance(wallet: string, enabled: boolean) {
  const [kept, setKept] = useState<Kept>(NOTHING_READ);
  const latest = useRef(kept);
  latest.current = kept;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  /** A read the owner asked for that failed, until one works. */
  const [reloadFailed, setReloadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const forceNext = useRef(false);
  const reloadShared = useCallback(() => setRevision((n) => n + 1), []);
  const reload = useCallback(() => {
    forceNext.current = true;
    setRevision((n) => n + 1);
  }, []);

  useEffect(() => {
    setKept(NOTHING_READ);
    latest.current = NOTHING_READ;
    setError("");
    setReloadFailed(false);
  }, [wallet]);

  useEffect(() => {
    if (!wallet || !enabled) return;
    const controller = new AbortController();
    const since = Date.now() - WINDOW_DAYS * 86_400_000;
    setLoading(true);
    const force = forceNext.current;
    forceNext.current = false;
    void (async () => {
      try {
        const read = async (signal?: AbortSignal) => {
          const pools: WalletHistoryPool[] = [];
          let capped = false;
          for (let page = 1; page <= MAX_PAGES; page++) {
            const data = await api<WalletHistoryPage>(
              `wallet/${wallet}/history?page=${page}`,
              undefined,
              signal,
            );
            pools.push(...data.pools);
            if (!data.hasNext || !data.pools.length) break;
            if (page === MAX_PAGES) capped = true;
          }
          const recent = [...new Map(pools.map((p) => [p.address, p])).values()]
            .filter(
              (p) => p.lastClosedAt && Date.parse(p.lastClosedAt) >= since,
            )
            .sort(
              (a, b) =>
                Date.parse(b.lastClosedAt!) - Date.parse(a.lastClosedAt!),
            );
          if (recent.length > MAX_POOLS) capped = true;
          const results = await settleWithLimit(
            recent.slice(0, MAX_POOLS),
            CONCURRENCY,
            (pool) =>
              api<{ positions: WalletClosedPosition[] }>(
                `wallet/${wallet}/history/${pool.address}`,
                undefined,
                signal,
              ),
          );
          const failedPools = recent
            .slice(0, MAX_POOLS)
            .filter((_, i) => results[i].status === "rejected")
            .map((pool) => pool.address);
          return {
            positions: results.flatMap((r) =>
              r.status === "fulfilled" ? r.value.positions : [],
            ),
            partial: capped,
            failed: failedPools.length,
            failedPools,
            readAt: Date.now(),
          };
        };
        const result = await tabCoordinator().sharedRead<
          PerformanceRead & { failedPools?: string[] }
        >(walletPerformanceTopic(wallet), read, {
          maxAgeMs: force ? FORCED_MAX_AGE_MS : SHARED_MAX_AGE_MS,
          timeoutMs: 300_000,
          // A read with failed pools is not shared as if it were whole.
          cacheable: (read) => read.failed === 0,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const merged = mergeClosedReads(latest.current.positions, {
          positions: result.positions,
          failedPools: result.failedPools ?? [],
        });
        setKept({
          at: result.readAt,
          capped: result.partial,
          keptPools: merged.kept,
          missingPools: merged.missing,
          positions: merged.positions.filter(
            (p) => !p.pnl.closedAt || Date.parse(p.pnl.closedAt) >= since,
          ),
        });
        setError("");
        setReloadFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setError("Histórico da Meteora indisponível.");
        if (force) setReloadFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [wallet, enabled, revision]);

  useEffect(() => {
    if (!wallet || !enabled) return;
    const id = setInterval(() => {
      if (!document.hidden) reloadShared();
    }, REFRESH_MS);
    // Back after an afternoon in the background: read now, not at the next
    // turn of a timer that only skips hidden tabs.
    const onVisible = () => {
      const { at } = latest.current;
      if (!document.hidden && at !== undefined && Date.now() - at > REFRESH_MS)
        reloadShared();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wallet, enabled, reloadShared]);

  const read = useMemo<ReadState>(
    () => ({
      ...(kept.at === undefined ? {} : { at: kept.at }),
      ...(loading ? { busy: true } : {}),
      ...(error ? { failed: error } : {}),
    }),
    [kept.at, loading, error],
  );
  return {
    positions: kept.positions,
    loading,
    read,
    capped: kept.capped,
    keptPools: kept.keptPools,
    missingPools: kept.missingPools,
    reloadFailed,
    reload,
  };
}
