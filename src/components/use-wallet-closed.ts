"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { tabCoordinator } from "@/lib/tab-leader";
import { walletClosedTopic, type ClosedRead } from "@/lib/share-topics";
import { recentHistoryPools, settleWithLimit } from "@/lib/recent-closed";
import { BLUE_CHIP_CLOSED_SINCE } from "@/lib/blue-chip-closed-pnl";
import type { WalletClosedPosition, WalletHistoryPage } from "@/lib/types";

const POLL_MS = 180000;
/** A read this young, made by any tab of the browser, is reused (the others
 * would only repeat the same Meteora calls). */
const SHARED_MAX_AGE_MS = 150000;
/** A forced reload accepts only a result this young: tabs reacting to the
 * same close within seconds share one read. */
const FORCED_MAX_AGE_MS = 8000;
const AFTER_CLOSE_MS = 60000;
const MAX_POOLS = 4;
const CONCURRENCY = 3;

/**
 * Closed positions of `wallet` from the public Meteora history (off-chain
 * data API; no Solana RPC). Covers positions closed outside the terminal.
 * Refreshes on load, on `reload()`, every 3 min while the tab is visible and
 * when `closeSignal` (latest terminal close) changes. `answered`: the first
 * read for this wallet has finished (whatever its outcome), or there is no
 * history to read; until then the closes made outside the terminal may be
 * missing. `loading` flips on every refresh and cannot tell that.
 */
export function useWalletClosedPositions({
  wallet,
  enabled,
  closeSignal,
}: {
  wallet: string;
  enabled: boolean;
  closeSignal?: string;
}) {
  const [positions, setPositions] = useState<WalletClosedPosition[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [revision, setRevision] = useState(0);
  const lastLoad = useRef(0);
  // `reload` (a user action or a new close) reads again even if another tab
  // just did; the timed refresh may reuse a young result of any tab.
  const forceNext = useRef(false);
  const reloadShared = useCallback(() => setRevision((n) => n + 1), []);
  const reload = useCallback(() => {
    forceNext.current = true;
    setRevision((n) => n + 1);
  }, []);

  useEffect(() => {
    setPositions([]);
    setError("");
    setAnswered(false);
    lastLoad.current = 0;
  }, [wallet, enabled]);

  useEffect(() => {
    if (!wallet || !enabled) return;
    const controller = new AbortController();
    const target = wallet;
    setLoading(true);
    const force = forceNext.current;
    forceNext.current = false;
    void (async () => {
      try {
        const read = async (signal?: AbortSignal) => {
          const page = await api<WalletHistoryPage>(
            `wallet/${target}/history?page=1`,
            undefined,
            signal,
          );
          const pools = recentHistoryPools(
            page.pools,
            MAX_POOLS,
            BLUE_CHIP_CLOSED_SINCE,
          );
          const results = await settleWithLimit(pools, CONCURRENCY, (pool) =>
            api<{ positions: WalletClosedPosition[] }>(
              `wallet/${target}/history/${pool.address}`,
              undefined,
              signal,
            ),
          );
          return {
            positions: results.flatMap((r) =>
              r.status === "fulfilled" ? r.value.positions : [],
            ),
            failed: results.filter((r) => r.status === "rejected").length,
          };
        };
        const { positions: rows, failed } =
          await tabCoordinator().sharedRead<ClosedRead>(
            walletClosedTopic(target),
            read,
            {
              maxAgeMs: force ? FORCED_MAX_AGE_MS : SHARED_MAX_AGE_MS,
              // A read with failed pools is not shared as if it were whole.
              cacheable: (read) => read.failed === 0,
              signal: controller.signal,
            },
          );
        if (controller.signal.aborted) return;
        setPositions(rows);
        setError(
          failed
            ? "Parte do histórico da Meteora não respondeu; alguns fechamentos externos podem faltar."
            : "",
        );
        lastLoad.current = Date.now();
      } catch {
        if (controller.signal.aborted) return;
        // Keep the last good list; terminal closes are always shown.
        setError(
          "Histórico da Meteora indisponível agora. Fechamentos feitos fora do terminal podem não aparecer.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setAnswered(true);
        }
      }
    })();
    return () => controller.abort();
  }, [wallet, enabled, revision]);

  // Poll while visible; a tab returning after a long pause refreshes at once.
  useEffect(() => {
    if (!wallet || !enabled) return;
    const id = setInterval(() => {
      if (!document.hidden) reloadShared();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden && Date.now() - lastLoad.current > POLL_MS)
        reloadShared();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wallet, enabled, reloadShared]);

  // A new terminal close: refresh now and once more after the indexer caught up.
  const seenSignal = useRef<{ wallet: string; signal?: string } | null>(null);
  useEffect(() => {
    if (!wallet || !enabled || closeSignal === undefined) return;
    const seen = seenSignal.current;
    seenSignal.current = { wallet, signal: closeSignal };
    if (!seen || seen.wallet !== wallet || seen.signal === closeSignal) return;
    reload();
    const timer = setTimeout(reload, AFTER_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [wallet, enabled, closeSignal, reload]);

  return {
    positions,
    error,
    loading,
    answered: answered || !wallet || !enabled,
    reload,
  };
}
