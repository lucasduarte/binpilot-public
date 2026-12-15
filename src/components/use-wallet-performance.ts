"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { tabCoordinator } from "@/lib/tab-leader";
import {
  walletPerformanceTopic,
  type PerformanceRead,
} from "@/lib/share-topics";
import { settleWithLimit } from "@/lib/recent-closed";
import type {
  WalletClosedPosition,
  WalletHistoryPage,
  WalletHistoryPool,
} from "@/lib/types";

const WINDOW_DAYS = 90;
const MAX_POOLS = 60;
const MAX_PAGES = 20;
const CONCURRENCY = 3;
const REFRESH_MS = 10 * 60_000;
/** A read this young, made by any tab of the browser, is reused. */
const SHARED_MAX_AGE_MS = REFRESH_MS - 60_000;
/** A manual reload accepts only a result this young. */
const FORCED_MAX_AGE_MS = 8_000;

/** Closed positions of the last 90 days for the performance overview: the
 * public Meteora history (pages of pools, then each recent pool's closes).
 * Bounded to the 60 most recently closed pools; `partial` reports a cap or
 * a failed pool so totals are never shown as complete when they are not. */
export function useWalletPerformance(wallet: string, enabled: boolean) {
  const [positions, setPositions] = useState<WalletClosedPosition[]>([]);
  const [loading, setLoading] = useState(false);
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const forceNext = useRef(false);
  const reloadShared = useCallback(() => setRevision((n) => n + 1), []);
  const reload = useCallback(() => {
    forceNext.current = true;
    setRevision((n) => n + 1);
  }, []);

  useEffect(() => {
    setPositions([]);
    setPartial(false);
    setError("");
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
          const failed = results.filter((r) => r.status === "rejected").length;
          return {
            positions: results.flatMap((r) =>
              r.status === "fulfilled" ? r.value.positions : [],
            ),
            partial: capped || failed > 0,
            failed,
          };
        };
        const result = await tabCoordinator().sharedRead<PerformanceRead>(
          walletPerformanceTopic(wallet),
          read,
          {
            maxAgeMs: force ? FORCED_MAX_AGE_MS : SHARED_MAX_AGE_MS,
            timeoutMs: 300_000,
            // A read with failed pools is not shared as if it were whole.
            cacheable: (read) => read.failed === 0,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        setPositions(
          result.positions.filter(
            (p) => !p.pnl.closedAt || Date.parse(p.pnl.closedAt) >= since,
          ),
        );
        setPartial(result.partial);
        setError("");
      } catch {
        if (!controller.signal.aborted)
          setError("Histórico da Meteora indisponível.");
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
    return () => clearInterval(id);
  }, [wallet, enabled, reloadShared]);

  return { positions, loading, partial, error, reload };
}
