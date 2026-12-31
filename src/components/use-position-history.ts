"use client";
import { useEffect, useState } from "react";
import type { PositionHistoryRead } from "@/lib/position-story";
import { api } from "@/lib/terminal-api";

const READ_MS = 60_000;

/** What the bot recorded of one position (position-history-read.ts), read
 * while `enabled`; of an open one (`live`), again every minute the page is
 * looked at. A failed read keeps what was drawn. */
export function usePositionHistory(
  position: string | undefined,
  enabled: boolean,
  live: boolean,
): { read?: PositionHistoryRead; failed: boolean } {
  const [state, setState] = useState<{
    position: string;
    read?: PositionHistoryRead;
    failed: boolean;
  }>();
  useEffect(() => {
    if (!enabled || !position) return;
    const abort = new AbortController();
    const load = () =>
      api<PositionHistoryRead>(
        `position-history/${encodeURIComponent(position)}`,
        undefined,
        abort.signal,
      ).then(
        (read) => {
          if (!abort.signal.aborted)
            setState({ position, read, failed: false });
        },
        () => {
          if (abort.signal.aborted) return;
          setState((old) =>
            old?.position === position
              ? { ...old, failed: true }
              : { position, failed: true },
          );
        },
      );
    void load();
    const timer = live
      ? setInterval(() => {
          if (!document.hidden) void load();
        }, READ_MS)
      : undefined;
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [position, enabled, live]);
  return state?.position === position && state ? state : { failed: false };
}
