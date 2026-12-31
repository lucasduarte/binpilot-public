"use client";
import { useEffect, useRef, useState } from "react";
import { justCompleted, operationStatuses } from "@/lib/completed-operations";
import type { Operation } from "@/lib/types";

/** The second read, for an RPC that still answered with the old amounts. */
const SECOND_READ_MS = 5000;

/** An operation that ends (coletar, retirar, adicionar, redistribuir) changes
 * a card that the 30 s poll would show as it was: the positions are read as
 * soon as it ends, by a read that starts after it, and once more a few
 * seconds later. Returns the positions still waiting for that read: their
 * cards say so. */
export function useCompletedRefresh({
  operations,
  loaded,
  wallet,
  reread,
}: {
  operations: readonly Operation[];
  /** The wallet's list was read: from here on, what ends is news. */
  loaded: boolean;
  wallet: string;
  /** A read that starts after the call (tab-leader.ts `after`). */
  reread: () => Promise<unknown>;
}): ReadonlySet<string> {
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set());
  const seen = useRef<{ wallet: string; status: Map<string, string> }>(
    undefined,
  );
  const latest = useRef(reread);
  latest.current = reread;
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = timers.current;
    return () => {
      for (const timer of live) clearTimeout(timer);
      live.clear();
    };
  }, []);
  useEffect(() => {
    if (!loaded) {
      seen.current = undefined;
      setWaiting((old) => (old.size ? new Set() : old));
      return;
    }
    const before =
      seen.current?.wallet === wallet ? seen.current.status : undefined;
    const { ids, positions } = justCompleted(before, operations, Date.now());
    seen.current = { wallet, status: operationStatuses(operations) };
    if (!ids.length) return;
    setWaiting((old) => new Set([...old, ...positions]));
    void latest.current().finally(() =>
      setWaiting((old) => {
        const next = new Set(old);
        for (const position of positions) next.delete(position);
        return next.size === old.size ? old : next;
      }),
    );
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      void latest.current();
    }, SECOND_READ_MS);
    timers.current.add(timer);
  }, [operations, loaded, wallet]);
  return waiting;
}
