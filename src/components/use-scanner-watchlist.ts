"use client";
import { useCallback, useEffect, useState } from "react";
import { WATCHLIST_LIMIT } from "@/lib/scanner-categories";

const key = "binpilot-community.scanner.watchlist.v1";
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A stored watchlist, or none: only well-formed mints, no repeats, at most
 * WATCHLIST_LIMIT (a hand-edited or old value never breaks the scanner). */
export function parseWatchlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw.filter((m): m is string => typeof m === "string" && MINT.test(m)),
    ),
  ].slice(0, WATCHLIST_LIMIT);
}

/** `mint` added (at the top) or removed. Full lists refuse another. */
export function toggleWatch(list: readonly string[], mint: string) {
  if (list.includes(mint)) return list.filter((m) => m !== mint);
  if (list.length >= WATCHLIST_LIMIT) return [...list];
  return [mint, ...list];
}

/** The scanner's starred tokens (by mint), kept in this browser like the
 * other scanner choices. A blocked storage keeps them for this visit. */
export function useScannerWatchlist() {
  const [mints, setMints] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      setMints(parseWatchlist(JSON.parse(localStorage.getItem(key) || "[]")));
    } catch {
      /* nothing stored, or the browser refuses: start empty */
    } finally {
      setReady(true);
    }
  }, []);
  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(key, JSON.stringify(mints));
    } catch {
      /* kept for this visit */
    }
  }, [mints, ready]);
  // Another window of the panel starred or unstarred: follow it, so the two
  // never overwrite each other's list.
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      if (event.key !== key) return;
      try {
        setMints(parseWatchlist(JSON.parse(event.newValue || "[]")));
      } catch {
        /* a malformed value from elsewhere: keep ours */
      }
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, []);
  const toggle = useCallback(
    (mint: string) => setMints((old) => toggleWatch(old, mint)),
    [],
  );
  return { mints, toggle, ready };
}
