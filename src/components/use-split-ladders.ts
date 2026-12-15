"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { SplitLadderRule } from "@/lib/split-ladder-model";

/** Dispatched on `window` when a ladder was created elsewhere (the wizard). */
export const SPLIT_LADDERS_CHANGED = "split-ladders-changed";

/** The wallet's ladders still running (split-ladder-panel.ts "list"), read
 * while `enabled` (the vault's session), again every 30 s and whenever
 * `reload` is called. A failed read keeps the last list. */
export function useSplitLadders(enabled: boolean) {
  const [ladders, setLadders] = useState<SplitLadderRule[]>([]);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) {
      setLadders([]);
      return;
    }
    let live = true;
    const read = () =>
      api<{ ladders: SplitLadderRule[] }>("split-ladder", { action: "list" })
        .then((answer) => {
          if (live) setLadders(answer.ladders);
        })
        .catch(() => undefined);
    void read();
    // A hidden tab does not poll (like the vault's status): a tab left open
    // overnight asked the engine every minute with an expired session.
    const poll = () => {
      if (!document.hidden) void read();
    };
    const timer = setInterval(poll, 30_000);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener(SPLIT_LADDERS_CHANGED, read);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener(SPLIT_LADDERS_CHANGED, read);
    };
  }, [enabled, tick]);
  return { ladders, reload };
}
