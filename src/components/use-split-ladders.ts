"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { ReadState } from "@/lib/data-age";
import type { SplitLadderRule } from "@/lib/split-ladder-model";

/** Dispatched on `window` when a ladder was created elsewhere (the wizard). */
export const SPLIT_LADDERS_CHANGED = "split-ladders-changed";

/** A list older than this, with its reads failing, says since when. */
export const LADDERS_STALE_MS = 90_000;
const READ_MS = 30_000;
/** While one of them opens, closes or is rebuilt. */
const BUSY_READ_MS = 5_000;

/** A ladder doing something now: its next state is looked for sooner. */
export const ladderBusy = (
  rule: Pick<SplitLadderRule, "pendingOperation" | "ending" | "rebuilding">,
) => !!(rule.pendingOperation || rule.ending || rule.rebuilding);

/** The wallet's ladders still running (split-ladder-panel.ts "list"), read
 * while `enabled` (the vault's session), again every 30 s (5 s while one of
 * them moves) and whenever `reload` is called. A failed read keeps the last
 * list; `read` says when that was, and whether there never was one. */
export function useSplitLadders(enabled: boolean) {
  const [ladders, setLadders] = useState<SplitLadderRule[]>([]);
  const [read, setRead] = useState<ReadState>({});
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) {
      setLadders([]);
      setRead({});
      return;
    }
    let live = true;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api<{ ladders: SplitLadderRule[] }>("split-ladder", { action: "list" })
        .then((answer) => {
          if (!live) return;
          busy = answer.ladders.some(ladderBusy);
          setLadders(answer.ladders);
          setRead({ at: Date.now() });
        })
        .catch((error: unknown) => {
          if (live)
            setRead((old) => ({
              ...old,
              failed:
                error instanceof Error ? error.message : "Falha na consulta.",
            }));
        })
        .finally(schedule);
    // A hidden tab does not poll (like the vault's status): a tab left open
    // overnight asked the engine every minute with an expired session.
    const poll = () => {
      if (!document.hidden) void load();
      else schedule();
    };
    function schedule() {
      clearTimeout(timer);
      if (live) timer = setTimeout(poll, busy ? BUSY_READ_MS : READ_MS);
    }
    void load();
    document.addEventListener("visibilitychange", poll);
    window.addEventListener(SPLIT_LADDERS_CHANGED, load);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener(SPLIT_LADDERS_CHANGED, load);
    };
  }, [enabled, tick]);
  return { ladders, reload, read };
}
