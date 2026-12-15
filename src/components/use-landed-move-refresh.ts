"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  landedMovePositions,
  landedMoveSignatures,
  positionBinsSignature,
} from "@/lib/landed-move";
import type { AutoGridDualRule } from "@/lib/auto-grid-dual-policy";
import type { Position, RangeFollowRule } from "@/lib/types";

/** The second read, for an RPC that still answered with the old bins. */
const SECOND_READ_MS = 5000;
/** Two landings this close share the immediate read. */
const MIN_GAP_MS = 2000;
/** The markers never stay hidden longer than this. */
const SETTLE_CAP_MS = 15000;

export function useLandedMoveRefresh({
  followers,
  dualRules,
  positions,
  refresh,
}: {
  followers: readonly RangeFollowRule[];
  dualRules: readonly AutoGridDualRule[];
  positions: readonly Position[];
  refresh: () => Promise<void>;
}): ReadonlySet<string> {
  const signatures = useMemo(
    () => landedMoveSignatures(followers, dualRules),
    [followers, dualRules],
  );
  const key = JSON.stringify(signatures);
  const previous = useRef<Record<string, string> | undefined>(undefined);
  const latest = useRef({ positions, refresh, signatures });
  latest.current = { positions, refresh, signatures };
  // Position → its bins signature when the landing was seen.
  const [settling, setSettling] = useState<Map<string, string>>(new Map());
  const lastImmediate = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const live = timers.current;
    return () => {
      for (const t of live) clearTimeout(t);
      live.clear();
    };
  }, []);

  useEffect(() => {
    const next = latest.current.signatures;
    const landed = landedMovePositions(previous.current, next).filter((p) =>
      latest.current.positions.some((q) => q.address === p),
    );
    previous.current = next;
    if (landed.length === 0) return;
    const later = (ms: number, run: () => void) => {
      const t = setTimeout(() => {
        timers.current.delete(t);
        run();
      }, ms);
      timers.current.add(t);
    };
    const release = () =>
      setSettling((m) => {
        if (!landed.some((p) => m.has(p))) return m;
        const copy = new Map(m);
        for (const p of landed) copy.delete(p);
        return copy;
      });
    setSettling((m) => {
      const copy = new Map(m);
      for (const p of landed)
        copy.set(
          p,
          positionBinsSignature(
            latest.current.positions.find((q) => q.address === p),
          ),
        );
      return copy;
    });
    const now = Date.now();
    if (now - lastImmediate.current >= MIN_GAP_MS) {
      lastImmediate.current = now;
      void latest.current.refresh().catch(() => undefined);
    }
    later(SECOND_READ_MS, () => {
      void latest.current
        .refresh()
        .catch(() => undefined)
        .finally(release);
    });
    later(SETTLE_CAP_MS, release);
  }, [key]);

  // The read that shows the new bins ends the wait.
  useEffect(() => {
    setSettling((m) => {
      if (m.size === 0) return m;
      let copy: Map<string, string> | undefined;
      for (const [address, before] of m) {
        const p = positions.find((q) => q.address === address);
        if (!p || positionBinsSignature(p) !== before) {
          copy ??= new Map(m);
          copy.delete(address);
        }
      }
      return copy ?? m;
    });
  }, [positions]);

  return useMemo(() => new Set(settling.keys()), [settling]);
}
