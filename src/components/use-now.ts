"use client";
import { useSyncExternalStore } from "react";
import { localDay } from "@/lib/portfolio-performance";

/** One clock for every age on screen: a tick each 15 s while the page is in
 * view, and one at once when it comes back (what was read before is then old,
 * and has to look so until the new read arrives). */
const STEP_MS = 15_000;
let now = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function tick() {
  if (typeof document !== "undefined" && document.hidden) return;
  now = Date.now();
  for (const listener of listeners) listener();
}

export function subscribeNow(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    now = Date.now();
    timer = setInterval(tick, STEP_MS);
    document.addEventListener("visibilitychange", tick);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}

/** The clock's last tick, for a value derived from it (useAgeKind). */
export const lastTick = () => now;

/** Now, in steps of 15 s. 0 before the page runs: nothing is old there. */
export const useNow = () =>
  useSyncExternalStore(subscribeNow, lastTick, () => 0);

const dayNow = () => localDay(new Date(now || Date.now()).toISOString());
/** The local day (YYYY-MM-DD) of now: draws again only when it turns, so a
 * page left open past midnight does not keep counting in yesterday. */
export const useToday = () =>
  useSyncExternalStore(subscribeNow, dayNow, dayNow);
