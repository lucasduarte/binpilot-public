"use client";
import { useEffect, useState } from "react";
import type { SimDepth } from "@/lib/simulator";
import { api } from "@/lib/terminal-api";

const BINS_RETRY_MS = 30_000;
/** The server keeps a pool's reading for 5 min (simulator-data.ts): asking
 * sooner brings the same one. */
const BINS_REFRESH_MS = 5 * 60_000;

/** The pool's liquidity per bin (pool-bins), read while `enabled` and again
 * every `refreshMs` (5 min) with the page in view. A first read that fails is tried again
 * after 30 s; the chart is drawn without it meanwhile and says so. A later
 * failure keeps the reading already drawn. */
export function usePoolBins(
  address: string,
  enabled: boolean,
  refreshMs = BINS_REFRESH_MS,
) {
  const [read, setRead] = useState<{ address: string; depth?: SimDepth }>();
  useEffect(() => {
    if (!enabled || !address) return;
    const abort = new AbortController();
    let next: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      if (document.hidden) {
        next = setTimeout(load, BINS_RETRY_MS);
        return;
      }
      void api<SimDepth>(
        `pool-bins?address=${encodeURIComponent(address)}`,
        undefined,
        abort.signal,
      ).then(
        (depth) => {
          if (abort.signal.aborted) return;
          setRead({ address, depth });
          next = setTimeout(load, refreshMs);
        },
        () => {
          if (abort.signal.aborted) return;
          setRead((old) =>
            old?.address === address && old.depth ? old : { address },
          );
          next = setTimeout(load, BINS_RETRY_MS);
        },
      );
    };
    load();
    return () => {
      abort.abort();
      clearTimeout(next);
    };
  }, [address, enabled, refreshMs]);
  return read?.address === address
    ? { depth: read.depth, failed: !read.depth }
    : { failed: false };
}
