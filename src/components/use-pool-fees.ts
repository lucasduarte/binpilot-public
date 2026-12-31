"use client";
import { useEffect, useState } from "react";
import type { CandleFrame, PoolFees } from "@/lib/price-chart-model";
import { api } from "@/lib/terminal-api";

const READ_MS = 60_000;

/** What the pool paid its LPs per candle (pool-fee-history.ts), read while
 * `enabled` and again every minute the page is looked at. `fees` is absent
 * until the first answer; `failed` says the last read did not come, and the
 * figures already drawn stay. */
export function usePoolFees(
  pool: string,
  frame: CandleFrame,
  enabled: boolean,
): { fees?: PoolFees[]; failed: boolean } {
  const [read, setRead] = useState<{
    key: string;
    fees?: PoolFees[];
    failed: boolean;
  }>();
  const key = `${pool}:${frame}`;
  useEffect(() => {
    if (!enabled || !pool) return;
    const abort = new AbortController();
    const load = () =>
      api<{ fees: PoolFees[] }>(
        `pool-fees?address=${encodeURIComponent(pool)}&frame=${frame}`,
        undefined,
        abort.signal,
      ).then(
        (result) => {
          if (!abort.signal.aborted)
            setRead({ key, fees: result.fees, failed: false });
        },
        () => {
          if (abort.signal.aborted) return;
          setRead((old) =>
            old?.key === key ? { ...old, failed: true } : { key, failed: true },
          );
        },
      );
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, READ_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [enabled, key, pool, frame]);
  return read?.key === key ? read : { failed: false };
}
