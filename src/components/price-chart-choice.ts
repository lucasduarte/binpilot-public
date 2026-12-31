"use client";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  CANDLE_FRAMES,
  DEFAULT_CANDLE_FRAME,
  type CandleFrame,
  type PriceChartBars,
  type PriceChartFit,
} from "@/lib/price-chart-model";

/** What this browser remembers of the price charts: the timeframe, one for
 * every chart (the cards' and the Nova posição's), whether the cards' show
 * the whole range (they do until zoomed in), and which positions had theirs
 * closed (it is open unless closed by hand). */
const FRAME_KEY = "binpilot-community:price-chart-frame:v1";
const FIT_KEY = "binpilot-community:price-chart-fit:v1";
const BARS_KEY = "binpilot-community:price-chart-bars:v1";
const CLOSED_KEY = "binpilot-community:price-chart-closed:v1";
/** Closed charts kept, the newest: a position that ended is forgotten. */
const MAX_CLOSED = 60;
const changed = "binpilot-price-chart-change";
/** Without storage (blocked, full) the choice lasts until the reload. */
const fallback = new Map<string, string>();

function read(key: string) {
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null) return value;
  } catch {}
  return fallback.get(key) ?? "";
}
function write(key: string, value: string) {
  fallback.set(key, value);
  try {
    window.localStorage.setItem(key, value);
  } catch {}
  window.dispatchEvent(new Event(changed));
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === FRAME_KEY ||
      event.key === FIT_KEY ||
      event.key === BARS_KEY ||
      event.key === CLOSED_KEY
    )
      callback();
  };
  window.addEventListener(changed, callback);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, callback);
    window.removeEventListener("storage", storage);
  };
}
const useStored = (key: string) =>
  useSyncExternalStore(
    subscribe,
    () => read(key),
    () => "",
  );

/** The remembered timeframe; anything else stored reads as the default. */
export const storedFrame = (value: string): CandleFrame =>
  Object.hasOwn(CANDLE_FRAMES, value)
    ? (value as CandleFrame)
    : DEFAULT_CANDLE_FRAME;

export function usePriceChartFrame() {
  const frame = storedFrame(useStored(FRAME_KEY));
  return [frame, (next: CandleFrame) => write(FRAME_KEY, next)] as const;
}

/** The remembered fit; anything else stored is the whole range. */
export const storedFit = (value: string): PriceChartFit =>
  value === "candles" ? "candles" : "range";

export function usePriceChartFit() {
  const fit = storedFit(useStored(FIT_KEY));
  return [fit, (next: PriceChartFit) => write(FIT_KEY, next)] as const;
}

/** The remembered strip under the candles; the volume unless "Taxas". */
export const storedBars = (value: string): PriceChartBars =>
  value === "fees" ? "fees" : "volume";

export function usePriceChartBars() {
  const bars = storedBars(useStored(BARS_KEY));
  return [bars, (next: PriceChartBars) => write(BARS_KEY, next)] as const;
}

/** The positions whose chart was closed by hand, oldest first. */
export function storedClosed(value: string): string[] {
  try {
    const list: unknown = JSON.parse(value || "[]");
    return Array.isArray(list)
      ? list.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}
/** The list with `address` closed (at the end) or open again (gone). */
export const closedWith = (list: string[], address: string, open: boolean) =>
  [
    ...list.filter((item) => item !== address),
    ...(open ? [] : [address]),
  ].slice(-MAX_CLOSED);

export function usePriceChartOpen(address: string) {
  const open = !storedClosed(useStored(CLOSED_KEY)).includes(address);
  const setOpen = (next: boolean) => {
    const list = storedClosed(read(CLOSED_KEY));
    // `toggle` also fires when the chart first appears: nothing to store.
    if (next !== list.includes(address)) return;
    write(CLOSED_KEY, JSON.stringify(closedWith(list, address, next)));
  };
  return [open, setOpen] as const;
}

/** Whether the element is on the screen or a little outside it, so a chart
 * far down the page asks for nothing. True where it cannot be told. */
export function useNearScreen(element: RefObject<HTMLElement | null>) {
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!element.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => setNear(entries[entries.length - 1].isIntersecting),
      { rootMargin: "300px" },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [element]);
  return near;
}
