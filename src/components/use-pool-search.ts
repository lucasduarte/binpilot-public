"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import { markPoolsSeen } from "@/lib/opening-pool";
import type { Pool } from "@/lib/types";

type Page = {
  pools: Pool[];
  nextPage: number | null;
  scanned: number;
  /** Pools of the same read the filters hid (capped server-side). */
  hidden?: Pool[];
  hiddenOmitted?: number;
};

const unique = (pools: Pool[]) => [
  ...new Map(pools.map((p) => [p.address, p])).values(),
];

/** Reads `chunks` consecutive result pages from the first one, following
 * the API's continuation cursor: a refresh keeps every page loaded with
 * "Carregar mais" and replaces the list once, with no partial state.
 * Undefined when `stale()` turns true (a newer search started). */
export async function readChunks(
  read: (page: number) => Promise<Page>,
  chunks: number,
  stale: () => boolean = () => false,
) {
  const pools: Pool[] = [];
  const hidden: Pool[] = [];
  let page: number | null = 1;
  let loaded = 0,
    hiddenOmitted = 0;
  while (page !== null && loaded < Math.max(1, chunks)) {
    const result: Page = await read(page);
    if (stale()) return undefined;
    pools.push(...result.pools);
    hidden.push(...(result.hidden ?? []));
    hiddenOmitted += result.hiddenOmitted ?? 0;
    page = result.nextPage;
    loaded++;
  }
  return {
    pools: unique(pools),
    hidden: unique(hidden),
    hiddenOmitted,
    nextPage: page,
    chunks: loaded,
  };
}

export function usePoolSearch(
  query: string,
  sort: string,
  refresh: number,
  filters: string,
  /** The scanner tab and, for the watchlist, its mints (comma list). */
  tab = "degen",
  mints = "",
  /** False: read nothing (the list kept is the last one read). */
  enabled = true,
) {
  const [pools, setPools] = useState<Pool[]>([]);
  const [hidden, setHidden] = useState<Pool[]>([]);
  const [hiddenOmitted, setHiddenOmitted] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  /** "Carregar mais" that failed: said beside its button. */
  const [moreError, setMoreError] = useState("");
  /** When the list on screen was read, and which search it answers. */
  const [readAt, setReadAt] = useState<number>();
  const [answered, setAnswered] = useState<string>();
  /** The last try, failed or not: what the next automatic one counts from. */
  const [triedAt, setTriedAt] = useState<number>();
  const [nextPage, setNextPage] = useState<number | null>(null);
  const generation = useRef(0),
    loadingRef = useRef(false);
  const controller = useRef<AbortController | null>(null);
  // Pages shown for the current search (1 + "Carregar mais" clicks).
  const chunks = useRef(1);
  const searchKey = useRef("");
  const shownTab = useRef(tab);
  const read = useCallback(
    (page: number, signal: AbortSignal): Promise<Page> =>
      // An empty watchlist has nothing to ask.
      tab === "watchlist" && !mints
        ? Promise.resolve({ pools: [], nextPage: null, scanned: 0 })
        : api<Page>(
            "scanner?" +
              new URLSearchParams({
                query,
                sort,
                page: String(page),
                ...(tab === "degen"
                  ? { filters }
                  : { tab, ...(tab === "watchlist" ? { mints } : {}) }),
              }),
            undefined,
            signal,
          ),
    [query, sort, filters, tab, mints],
  );
  const finish = (version: number) => {
    if (version === generation.current) {
      loadingRef.current = false;
      setTriedAt(Date.now());
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!enabled) return;
    const version = ++generation.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const key = JSON.stringify([query, sort, filters, tab, mints]);
    if (searchKey.current !== key) {
      // A new search starts again from its first page.
      searchKey.current = key;
      chunks.current = 1;
      setNextPage(null);
      // Another search: the failure of the one before says nothing of it. A
      // try again of the same one keeps it until it works, so the banner
      // does not leave and come back at each try.
      setError("");
    }
    // Another tab: the old tab's rows never stand under the new one while
    // it loads (or if its read fails).
    if (shownTab.current !== tab) {
      shownTab.current = tab;
      setPools([]);
      setHidden([]);
      setHiddenOmitted(0);
      setReadAt(undefined);
    }
    setLoading(true);
    loadingRef.current = true;
    const stale = () => version !== generation.current || abort.signal.aborted;
    const timer = setTimeout(async () => {
      try {
        const result = await readChunks(
          (page) => read(page, abort.signal),
          chunks.current,
          stale,
        );
        if (!result) return;
        markPoolsSeen(result.pools, Date.now());
        setPools(result.pools);
        setHidden(result.hidden);
        setHiddenOmitted(result.hiddenOmitted);
        setNextPage(result.nextPage);
        chunks.current = result.chunks;
        setReadAt(Date.now());
        setAnswered(query);
        setError("");
        setMoreError("");
      } catch (e) {
        if (!stale())
          setError(
            e instanceof Error ? e.message : "Falha ao consultar pools.",
          );
      } finally {
        finish(version);
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // query/sort/filters reach the effect through `read`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read, refresh, enabled]);
  async function more() {
    const signal = controller.current?.signal;
    if (!nextPage || loadingRef.current || !signal) return;
    const version = generation.current;
    loadingRef.current = true;
    setLoading(true);
    setMoreError("");
    try {
      const result = await read(nextPage, signal);
      if (version !== generation.current || signal.aborted) return;
      markPoolsSeen(result.pools, Date.now());
      setPools((old) => unique([...old, ...result.pools]));
      setHidden((old) => unique([...old, ...(result.hidden ?? [])]));
      setHiddenOmitted((old) => old + (result.hiddenOmitted ?? 0));
      setNextPage(result.nextPage);
      chunks.current++;
    } catch (e) {
      if (version === generation.current && !signal.aborted)
        setMoreError(
          e instanceof Error ? e.message : "Falha ao consultar pools.",
        );
    } finally {
      finish(version);
    }
  }
  return {
    pools,
    hidden,
    hiddenOmitted,
    loading,
    error,
    moreError,
    nextPage,
    more,
    readAt,
    triedAt,
    answered,
  };
}
