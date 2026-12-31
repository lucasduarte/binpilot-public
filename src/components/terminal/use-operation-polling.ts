"use client";
import {
  useRef,
  useEffect,
  useState,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { api } from "@/lib/terminal-api";
import {
  mergeOperationView,
  hasMissingLedgerEvents,
} from "@/lib/operation-view";
import type { Operation, Action } from "@/lib/types";
import type { ExecutionActivity } from "@/lib/execution-feedback";
import type { TransactionNotice } from "@/lib/transaction-notices";

/** Progress of the operations in flight: the one being executed, every
 * active one, and the closed ones whose result is still being filled. */
export function useOperationPolling({
  account,
  connectedAddress,
  currentOp,
  executionActivity,
  operations,
  refresh,
  setClosedPnlError,
  setClosedPnlLoading,
  setCurrentOp,
  setExecutionConnectionError,
  setExecutionUpdatedAt,
  setOperations,
  setShareOp,
  shareOp,
  transactionNotices,
  wizard,
}: {
  account: { address: string } | null;
  connectedAddress: RefObject<string | null>;
  currentOp: Operation | null;
  executionActivity: ExecutionActivity | null;
  operations: Operation[];
  refresh: () => Promise<void>;
  setClosedPnlError: Dispatch<SetStateAction<string>>;
  setClosedPnlLoading: Dispatch<SetStateAction<boolean>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setExecutionConnectionError: Dispatch<SetStateAction<boolean>>;
  setExecutionUpdatedAt: Dispatch<SetStateAction<number>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setShareOp: Dispatch<SetStateAction<Operation | null>>;
  shareOp: Operation | null;
  transactionNotices: TransactionNotice[];
  wizard: Action | null;
}): ReadonlyMap<string, number> {
  /** The operations nobody answers about, and when they were last heard of:
   * the tray says it of each, not only of the one open. */
  const [silent, setSilent] = useState<ReadonlyMap<string, number>>(new Map());
  useEffect(() => {
    const id = executionActivity?.operationId;
    const wallet = executionActivity?.wallet;
    if (!id || !wallet || account?.address !== wallet) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const op = await api<Operation>(
          `operation/${id}/progress`,
          undefined,
          controller.signal,
        );
        if (stopped || connectedAddress.current !== wallet) return;
        setCurrentOp((prev) =>
          prev?.id === op.id ? mergeOperationView(op, prev) : prev,
        );
        setOperations((prev) =>
          prev.map((item) =>
            item.id === op.id ? mergeOperationView(op, item) : item,
          ),
        );
        setExecutionUpdatedAt(Date.now());
        setExecutionConnectionError(false);
      } catch {
        if (!stopped) setExecutionConnectionError(true);
      } finally {
        if (!stopped) timer = setTimeout(() => void poll(), 1000);
      }
    };
    timer = setTimeout(() => void poll(), 500);
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [
    executionActivity?.operationId,
    executionActivity?.wallet,
    account?.address,
  ]);
  const activeOperationIds = operations
    .filter((op) => {
      if (executionActivity?.operationId === op.id) return false;
      const next = op.steps.find((s) => s.status !== "confirmed");
      return (
        (((wizard && currentOp?.id === op.id) ||
          transactionNotices.some((notice) => notice.operationId === op.id)) &&
          !op.cancelledAt &&
          op.status === "completed" &&
          !op.verified) ||
        (!op.cancelledAt &&
          op.input.zapOut &&
          op.zapOut?.state !== "completed" &&
          op.recovery?.state === "running") ||
        (next &&
          (op.recovery?.state === "running" ||
            next.status === "submitted" ||
            next.status === "unknown" ||
            (!op.cancelledAt &&
              next.status === "signed" &&
              op.openingApproval === "signed")))
      );
    })
    .map((op) => op.id)
    .sort()
    .join(",");
  // From the third read in a row that fails (about 5 s): since when nothing
  // is known of the operation. It outlives the effect: opening an operation
  // starts the reads again, not the silence.
  const last = useRef(new Map<string, { at: number; misses: number }>());
  useEffect(() => {
    const active = new Set(activeOperationIds.split(","));
    for (const id of last.current.keys())
      if (!active.has(id)) last.current.delete(id);
    if (!activeOperationIds || !account) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const address = account.address;
    let running = false;
    const started = Date.now();
    const heard = (id: string) => {
      last.current.set(id, { at: Date.now(), misses: 0 });
      setSilent((old) => {
        if (!old.has(id)) return old;
        const next = new Map(old);
        next.delete(id);
        return next;
      });
    };
    const missed = (id: string) => {
      const { at, misses } = last.current.get(id) ?? { at: started, misses: 0 };
      last.current.set(id, { at, misses: misses + 1 });
      if (misses + 1 >= 3)
        setSilent((old) =>
          old.get(id) === at ? old : new Map(old).set(id, at),
        );
    };
    async function poll() {
      running = true;
      // The server owns execution. Hidden tabs need no progress refresh, and
      // bounded observers avoid a request burst across many open operations.
      const ids = activeOperationIds.split(",");
      for (
        let offset = 0;
        offset < ids.length && !cancelled && !document.hidden;
        offset += 3
      ) {
        await Promise.allSettled(
          ids.slice(offset, offset + 3).map(async (id) => {
            try {
              const op = await api<Operation>(
                `operation/${id}`,
                undefined,
                controller.signal,
              );
              if (cancelled || connectedAddress.current !== address) return;
              heard(id);
              if (id === currentOp?.id) {
                setExecutionUpdatedAt(Date.now());
                setExecutionConnectionError(false);
              }
              setCurrentOp((prev) =>
                prev?.id === op.id ? mergeOperationView(op, prev) : prev,
              );
              setOperations((prev) => [
                mergeOperationView(
                  op,
                  prev.find((o) => o.id === op.id),
                ),
                ...prev.filter((o) => o.id !== op.id),
              ]);
              if (op.status === "completed") void refresh();
            } catch {
              if (!cancelled) missed(id);
              if (!cancelled && id === currentOp?.id)
                setExecutionConnectionError(true);
            }
          }),
        );
      }
      running = false;
      if (!cancelled)
        timer = setTimeout(() => void poll(), document.hidden ? 5000 : 1500);
    }
    timer = setTimeout(() => void poll(), 1000);
    // Hidden tabs skip requests (see poll); catch up immediately on return.
    const onVisible = () => {
      if (document.hidden || cancelled || running) return;
      clearTimeout(timer);
      timer = setTimeout(() => void poll(), 0);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [activeOperationIds, account?.address, currentOp?.id, refresh]);
  // Fetch the selected result independently of the list's enrichment window.
  // Completed wide batches keep filling ledger events while their review is open.
  const selectedClosedOperationIds = [
    ...new Set(
      [wizard && currentOp, shareOp]
        .filter(
          (op): op is Operation =>
            !!op &&
            op.status === "completed" &&
            (op.input.action === "close" || hasMissingLedgerEvents(op)),
        )
        .map((op) => op.id),
    ),
  ]
    .sort()
    .join(",");
  useEffect(() => {
    if (!selectedClosedOperationIds || !account) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const address = account.address;
    let running = false;
    async function poll() {
      // Closed-cycle PnL proofs read chain history; never poll a hidden tab.
      if (document.hidden) {
        timer = setTimeout(() => void poll(), 15000);
        return;
      }
      running = true;
      setClosedPnlLoading(true);
      try {
        const results = await Promise.all(
          selectedClosedOperationIds
            .split(",")
            .map((id) => api<Operation>(`operation/${id}`)),
        );
        if (cancelled || connectedAddress.current !== address) return;
        setClosedPnlError("");
        for (const op of results) {
          if (op.wallet !== address) continue;
          setCurrentOp((prev) =>
            prev?.id === op.id ? mergeOperationView(op, prev) : prev,
          );
          setShareOp((prev) =>
            prev?.id === op.id ? mergeOperationView(op, prev) : prev,
          );
          setOperations((prev) =>
            prev.map((old) =>
              old.id === op.id ? mergeOperationView(op, old) : old,
            ),
          );
        }
      } catch (e) {
        if (!cancelled && connectedAddress.current === address)
          setClosedPnlError(
            e instanceof Error
              ? e.message
              : "Não foi possível atualizar o PnL.",
          );
      } finally {
        running = false;
        if (!cancelled) {
          setClosedPnlLoading(false);
          timer = setTimeout(() => void poll(), 15000);
        }
      }
    }
    setClosedPnlError("");
    void poll();
    const onVisible = () => {
      if (document.hidden || cancelled || running) return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selectedClosedOperationIds, account?.address]);
  return silent;
}
