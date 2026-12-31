"use client";
import { useCallback, useSyncExternalStore } from "react";
import { tabCoordinator } from "@/lib/tab-leader";
import { tokenMarketTopic } from "@/lib/share-topics";
import type { TokenMarketCap } from "@/lib/token-market";
import { lastTick, subscribeNow } from "./use-now";

/** Market caps (USD) of the tokens on screen, shared by every card: one
 * request per 30 mints, again every 30 s while a card shows them and the tab
 * is visible (the server caches the provider read for 20 s). A read that
 * fails, or answers without a value, keeps the last one for a while: said to
 * be old after 2 min, gone after 10. Unknown is undefined, never 0. */
const REFRESH_MS = 30_000;
const STALE_MS = 2 * 60_000;
const GONE_MS = 10 * 60_000;
type Field = "marketCap" | "usdPrice";
/** Each value with when it was read (ms); "usdPrice" is the same read's price
 * in US$ (the card's "US$" scale). */
type Read = { value: number; at: number };
const reads: Record<Field, Map<string, Read>> = {
  marketCap: new Map(),
  usdPrice: new Map(),
};
const FIELDS = Object.keys(reads) as Field[];
const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** What one answer changes: a value replaces the old one, a mint without one
 * keeps it until it is too old to say anything. `tokens` undefined: the read
 * failed. */
export function keepMarketRead(
  field: Field,
  store: Map<string, Read>,
  mints: readonly string[],
  tokens: readonly TokenMarketCap[] | undefined,
  now: number,
) {
  for (const mint of mints) {
    const value = tokens?.find((t) => t.mint === mint)?.[field];
    if (valid(value)) store.set(mint, { value, at: now });
    else {
      const last = store.get(mint);
      if (last && now - last.at > GONE_MS) store.delete(mint);
    }
  }
}
const subscribers = new Map<string, Set<() => void>>();
let timer: ReturnType<typeof setTimeout> | undefined;
let loading = false;

const onVisible = () => {
  if (!document.hidden) schedule(0);
};
function schedule(ms: number) {
  if (timer !== undefined) clearTimeout(timer);
  timer = subscribers.size ? setTimeout(() => void load(), ms) : undefined;
}
async function load() {
  timer = undefined;
  // Hidden: the visibility listener restarts the loop. Loading: its end
  // reads the mints that subscribed meanwhile.
  if (loading || !subscribers.size || document.hidden) return;
  loading = true;
  const mints = [...subscribers.keys()];
  const batches: string[][] = [];
  for (let i = 0; i < mints.length; i += 30)
    batches.push(mints.slice(i, i + 30));
  await Promise.all(
    batches.map(async (batch) => {
      let answer: TokenMarketCap[] | undefined;
      try {
        // Tabs of this browser share one read per batch (the Jupiter and
        // DexScreener calls are the server's, and the owner's quota).
        answer = await tabCoordinator().sharedRead<TokenMarketCap[]>(
          tokenMarketTopic(batch),
          async () => {
            const response = await fetch(
              `/api/terminal/token-market?mints=${batch.join(",")}`,
            );
            if (!response.ok) throw new Error("token-market");
            return ((await response.json()) as { tokens: TokenMarketCap[] })
              .tokens;
          },
          { maxAgeMs: REFRESH_MS - 5_000 },
        );
      } catch {
        /* offline or provider down: the last value stays, with its age */
      }
      for (const field of FIELDS)
        keepMarketRead(field, reads[field], batch, answer, Date.now());
    }),
  );
  loading = false;
  for (const mint of mints) subscribers.get(mint)?.forEach((l) => l());
  schedule(
    [...subscribers.keys()].some((mint) => !mints.includes(mint))
      ? 0
      : REFRESH_MS,
  );
}
function subscribe(mint: string, listener: () => void) {
  if (!subscribers.size)
    document.addEventListener("visibilitychange", onVisible);
  let listeners = subscribers.get(mint);
  if (!listeners) subscribers.set(mint, (listeners = new Set()));
  listeners.add(listener);
  // Cards mounting together share one request; a cap still young only resumes
  // the refresh loop, one from an earlier visit is read at once.
  const last = reads.marketCap.get(mint) ?? reads.usdPrice.get(mint);
  if (!loading && (!last || timer === undefined))
    schedule(
      last ? Math.max(0, REFRESH_MS - Math.max(0, Date.now() - last.at)) : 0,
    );
  return () => {
    listeners.delete(listener);
    if (!listeners.size) subscribers.delete(mint);
    if (subscribers.size) return;
    document.removeEventListener("visibilitychange", onVisible);
    clearTimeout(timer);
    timer = undefined;
  };
}
/** The token's market cap (USD), or its price in US$ (`field` "usdPrice");
 * undefined while unknown or without a mint. */
export function useTokenMarketCap(
  mint: string | undefined,
  field: Field = "marketCap",
) {
  const listen = useCallback(
    (listener: () => void) =>
      mint ? subscribe(mint, listener) : () => undefined,
    [mint],
  );
  return useSyncExternalStore(
    listen,
    () => (mint ? reads[field].get(mint)?.value : undefined),
    () => undefined,
  );
}

/** When that value was read, once it is too old to pass for now (2 min);
 * undefined while it is young. */
export function useAgedMarketCap(
  mint: string | undefined,
  field: Field = "marketCap",
) {
  const listen = useCallback(
    (listener: () => void) => {
      const stops = [subscribeNow(listener), mint && subscribe(mint, listener)];
      return () => stops.forEach((stop) => stop && stop());
    },
    [mint],
  );
  return useSyncExternalStore(
    listen,
    () => {
      const at = mint ? reads[field].get(mint)?.at : undefined;
      return at !== undefined && lastTick() - at > STALE_MS ? at : undefined;
    },
    () => undefined,
  );
}
