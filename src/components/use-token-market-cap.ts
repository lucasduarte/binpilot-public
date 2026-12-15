"use client";
import { useCallback, useSyncExternalStore } from "react";
import { tabCoordinator } from "@/lib/tab-leader";
import { tokenMarketTopic } from "@/lib/share-topics";
import type { TokenMarketCap } from "@/lib/token-market";

/** Market caps (USD) of the tokens on screen, shared by every card: one
 * request per 30 mints, again every 30 s while a card shows them and the tab
 * is visible (the server caches the provider read for 20 s). A failed read
 * keeps the last value; unknown is undefined, never 0. */
const REFRESH_MS = 30_000;
const caps = new Map<string, number>();
/** The same read's prices in US$ (the card's "US$" scale). */
const prices = new Map<string, number>();
const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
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
      try {
        // Tabs of this browser share one read per batch (the Jupiter and
        // DexScreener calls are the server's, and the owner's quota).
        const tokens = await tabCoordinator().sharedRead<TokenMarketCap[]>(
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
        for (const mint of batch) {
          const token = tokens.find((t) => t.mint === mint);
          if (valid(token?.marketCap)) caps.set(mint, token.marketCap);
          else caps.delete(mint);
          if (valid(token?.usdPrice)) prices.set(mint, token.usdPrice);
          else prices.delete(mint);
        }
      } catch {
        /* offline or provider down: keep the last value */
      }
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
  // Cards mounting together share one request; a known cap only resumes
  // the refresh loop.
  if (!loading && (!caps.has(mint) || timer === undefined))
    schedule(caps.has(mint) ? REFRESH_MS : 0);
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
  field: "marketCap" | "usdPrice" = "marketCap",
) {
  const listen = useCallback(
    (listener: () => void) =>
      mint ? subscribe(mint, listener) : () => undefined,
    [mint],
  );
  return useSyncExternalStore(
    listen,
    () => (mint ? (field === "usdPrice" ? prices : caps).get(mint) : undefined),
    () => undefined,
  );
}
