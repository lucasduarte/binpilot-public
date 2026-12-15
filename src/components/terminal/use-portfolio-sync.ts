"use client";
import {
  useEffect,
  useRef,
  useCallback,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { orderPortfolioPositions } from "../usdc-ui";
import { api } from "@/lib/terminal-api";
import { tabCoordinator } from "@/lib/tab-leader";
import {
  createSyncErrors,
  operationsTopic,
  PORTFOLIO_POLL_MS,
  portfolioTopic,
  type OperationsSnapshot,
  type PortfolioSnapshot,
} from "@/lib/portfolio-sync";
import { useLandedMoveRefresh } from "../use-landed-move-refresh";
import { mergeOperationView } from "@/lib/operation-view";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { Action, Operation, Position, RangeFollowRule } from "@/lib/types";
import type { TerminalTab } from "@/lib/terminal-routes";

/** The monitored wallet's reads: the portfolio and operations polls shared
 * by the browser's tabs, refresh(), the reads after a move the bot landed,
 * and the scanner's auto refresh. */
export function usePortfolioSync({
  account,
  connectedAddress,
  dual,
  followers,
  monitoredAddress,
  poolRefresh,
  poolsLoading,
  portfolioAddress,
  positions,
  scannerAutoRefresh,
  setCurrentOp,
  setError,
  setMonitorClock,
  setOperations,
  setOperationsLoaded,
  setPoolRefresh,
  setPortfolioBusy,
  setPortfolioLoaded,
  setPortfolioUpdated,
  setPositions,
  setSol,
  setUpdated,
  tab,
  wizard,
}: {
  account: { address: string } | null;
  connectedAddress: RefObject<string | null>;
  dual: ReturnType<typeof useAutoGridDual>;
  followers: RangeFollowRule[];
  monitoredAddress: string;
  poolRefresh: number;
  poolsLoading: boolean;
  portfolioAddress: RefObject<string>;
  positions: Position[];
  scannerAutoRefresh: boolean;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setMonitorClock: Dispatch<SetStateAction<number>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setOperationsLoaded: Dispatch<SetStateAction<boolean>>;
  setPoolRefresh: Dispatch<SetStateAction<number>>;
  setPortfolioBusy: Dispatch<SetStateAction<boolean>>;
  setPortfolioLoaded: Dispatch<SetStateAction<boolean>>;
  setPortfolioUpdated: Dispatch<SetStateAction<string>>;
  setPositions: Dispatch<SetStateAction<Position[]>>;
  setSol: Dispatch<SetStateAction<number | undefined>>;
  setUpdated: Dispatch<SetStateAction<string>>;
  tab: TerminalTab;
  wizard: Action | null;
}) {
  // The heavy reads of the monitored wallet (portfolio and operations) are
  // polled by ONE visible tab of this browser and shared with the others
  // (tab-leader.ts); `refresh()` forces a read from this tab and shares it.
  const refreshControl = useRef<{ refresh: () => Promise<void> } | null>(null);
  const refresh = useCallback(
    () => refreshControl.current?.refresh() ?? Promise.resolve(),
    [],
  );
  // A rebalance/move the bot landed shows in its rule (5 s) before the bins
  // (30 s): read the positions now and once more, and hide the new trigger
  // markers of those cards until their bins catch up.
  const binsSettling = useLandedMoveRefresh({
    followers,
    dualRules: dual.rules,
    positions,
    refresh,
  });
  useEffect(() => {
    setPositions([]);
    setOperations([]);
    setSol(undefined);
    setPortfolioLoaded(false);
    setOperationsLoaded(false);
    setPortfolioUpdated("");
    setPortfolioBusy(false);
    setError("");
    refreshControl.current = null;
    if (!monitoredAddress) return;
    const coordinator = tabCoordinator();
    // Still the view this read was asked for (no wallet switch since).
    const current = () =>
      portfolioAddress.current === monitoredAddress &&
      (account
        ? connectedAddress.current === account.address
        : !connectedAddress.current);
    const errors = createSyncErrors(setError);
    const portfolioPoller = coordinator.poller<PortfolioSnapshot>({
      topic: portfolioTopic(!!account, monitoredAddress),
      intervalMs: PORTFOLIO_POLL_MS,
      fetch: (signal) => {
        if (current()) setPortfolioBusy(true);
        return api<PortfolioSnapshot>(
          account ? "portfolio" : `wallet/${monitoredAddress}`,
          undefined,
          signal,
        );
      },
      onResult: (result) => {
        if (!current()) return;
        setPortfolioBusy(false);
        if (!result.ok) return errors.portfolio(result.error);
        const p = result.data;
        setPositions(orderPortfolioPositions(p.positions));
        setSol(p.sol);
        setPortfolioLoaded(true);
        setUpdated(p.updatedAt);
        setPortfolioUpdated(p.updatedAt);
        errors.portfolio("");
      },
    });
    const operationsPoller = account
      ? coordinator.poller<OperationsSnapshot>({
          topic: operationsTopic(monitoredAddress),
          intervalMs: PORTFOLIO_POLL_MS,
          fetch: (signal) =>
            api<OperationsSnapshot>("operations", undefined, signal),
          onResult: (result) => {
            if (!current()) return;
            if (!result.ok) return errors.operations(result.error);
            const listed = result.data.operations;
            errors.operations("");
            setOperationsLoaded(true);
            setOperations((previous) =>
              listed.map((op) =>
                mergeOperationView(
                  op,
                  previous.find((old) => old.id === op.id),
                ),
              ),
            );
            setCurrentOp((prev) =>
              prev?.status === "completed"
                ? mergeOperationView(
                    listed.find((op) => op.id === prev.id) || prev,
                    prev,
                  )
                : prev,
            );
          },
        })
      : undefined;
    const control = {
      refresh: async () => {
        await Promise.all([
          portfolioPoller.refresh(),
          operationsPoller?.refresh(),
        ]);
      },
    };
    refreshControl.current = control;
    // The cards' "now" ticks on its own: a slow or hung read must not freeze
    // it (hidden tabs skip, and catch up when shown again).
    const clock = setInterval(() => {
      if (!document.hidden) setMonitorClock(Date.now());
    }, PORTFOLIO_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) setMonitorClock(Date.now());
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(clock);
      document.removeEventListener("visibilitychange", onVisible);
      portfolioPoller.stop();
      operationsPoller?.stop();
      if (refreshControl.current === control) refreshControl.current = null;
    };
  }, [account, monitoredAddress]);

  useEffect(() => {
    if (tab !== "scanner" || !scannerAutoRefresh || poolsLoading || wizard)
      return;
    const timer = setTimeout(() => {
      if (document.visibilityState === "visible")
        setPoolRefresh((value) => value + 1);
    }, 30000);
    const onVisible = () => {
      if (document.visibilityState === "visible")
        setPoolRefresh((value) => value + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tab, scannerAutoRefresh, poolsLoading, poolRefresh, wizard]);
  return { binsSettling, refresh };
}
