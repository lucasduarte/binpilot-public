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
import { useCompletedRefresh } from "../use-completed-refresh";
import type { RefreshOutcome } from "@/lib/tab-leader";
import { markPoolsSeen } from "@/lib/opening-pool";
import type { ReadState } from "@/lib/data-age";
import { mergeOperationView } from "@/lib/operation-view";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { Action, Operation, Position, RangeFollowRule } from "@/lib/types";
import type { TerminalTab } from "@/lib/terminal-routes";

const SCANNER_REFRESH_MS = 30_000;

/** The monitored wallet's reads: the portfolio and operations polls shared
 * by the browser's tabs, refresh(), the reads after a move the bot landed,
 * and the scanner's auto refresh. */
export function usePortfolioSync({
  account,
  connectedAddress,
  dual,
  followers,
  monitoredAddress,
  operations,
  operationsLoaded,
  poolRefresh,
  poolsLoading,
  poolsTriedAt,
  portfolioAddress,
  positions,
  scannerAutoRefresh,
  setCurrentOp,
  setError,
  setMonitorClock,
  setOperations,
  setOperationsLoaded,
  setOperationsFailed,
  setPoolRefresh,
  setPortfolioLoaded,
  setPortfolioRead,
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
  operations: Operation[];
  operationsLoaded: boolean;
  poolRefresh: number;
  poolsLoading: boolean;
  /** When the Scanner last tried to read, failed or not (ms). */
  poolsTriedAt: number | undefined;
  portfolioAddress: RefObject<string>;
  positions: Position[];
  scannerAutoRefresh: boolean;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setMonitorClock: Dispatch<SetStateAction<number>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setOperationsLoaded: Dispatch<SetStateAction<boolean>>;
  setOperationsFailed: Dispatch<SetStateAction<string>>;
  setPoolRefresh: Dispatch<SetStateAction<number>>;
  setPortfolioRead: Dispatch<SetStateAction<ReadState>>;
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
  const refreshControl = useRef<{
    refresh: (options?: { after?: boolean }) => Promise<RefreshOutcome>;
  } | null>(null);
  /** The positions' and the operations' reads, and how they ended;
   * undefined with no wallet to read. */
  const refreshNow = useCallback(
    async (options?: {
      after?: boolean;
    }): Promise<RefreshOutcome | undefined> =>
      refreshControl.current?.refresh(options),
    [],
  );
  const refresh = useCallback(async () => {
    await refreshNow();
  }, [refreshNow]);
  const reread = useCallback(() => refreshNow({ after: true }), [refreshNow]);
  // An operation that ended: its card is read again at once.
  const operationSettling = useCompletedRefresh({
    operations,
    loaded: operationsLoaded,
    wallet: account?.address ?? "",
    reread,
  });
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
    setOperationsFailed("");
    setPortfolioUpdated("");
    setPortfolioRead({});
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
    const operationsError = createSyncErrors(setError);
    const portfolioPoller = coordinator.poller<PortfolioSnapshot>({
      topic: portfolioTopic(!!account, monitoredAddress),
      intervalMs: PORTFOLIO_POLL_MS,
      fetch: (signal) => {
        if (current()) setPortfolioRead((read) => ({ ...read, busy: true }));
        return api<PortfolioSnapshot>(
          account ? "portfolio" : `wallet/${monitoredAddress}`,
          undefined,
          signal,
        );
      },
      onResult: (result) => {
        if (!current()) return;
        // A failed read never raises the banner: the numbers on screen say
        // their age once it matters (lib/data-age.ts), and with none on
        // screen the page says it could not read.
        if (!result.ok)
          return setPortfolioRead(({ at }) => ({ at, failed: result.error }));
        const p = result.data;
        setPortfolioRead({ at: result.at });
        markPoolsSeen(
          p.positions.map((position) => position.pool),
          result.at,
        );
        setPositions(orderPortfolioPositions(p.positions));
        setSol(p.sol);
        setPortfolioLoaded(true);
        setUpdated(p.updatedAt);
        setPortfolioUpdated(p.updatedAt);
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
            setOperationsFailed(result.ok ? "" : result.error);
            if (!result.ok) return operationsError(result.error);
            const listed = result.data.operations;
            operationsError("");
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
      refresh: async (options?: { after?: boolean }) => {
        const [outcome, listed] = await Promise.all([
          portfolioPoller.refresh(options),
          operationsPoller?.refresh(),
        ]);
        return outcome.ok && listed && !listed.ok ? listed : outcome;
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
    // Back to the Scanner after a cycle or more: read at once, not one cycle
    // later. Counted from the last try, so a failure waits its turn too.
    const age = poolsTriedAt === undefined ? 0 : Date.now() - poolsTriedAt;
    const timer = setTimeout(
      () => {
        if (document.visibilityState === "visible")
          setPoolRefresh((value) => value + 1);
      },
      Math.max(0, SCANNER_REFRESH_MS - Math.max(0, age)),
    );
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
  return { binsSettling, operationSettling, refresh, refreshNow };
}
