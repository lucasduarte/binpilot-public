import { z } from "zod";
import type { SimCandle } from "./trigger-advice-model";

/** The trigger advisor's candles: GeckoTerminal's public OHLCV, 15-minute
 * candles, the price of ONE token of the pool in the other
 * (`currency=token&token=<mint>`), up to 1,000 a request (~10.4 days), newest
 * first, paged with `before_timestamp`. The Meteora data API (the scanner's
 * volatility, pool-volatility.ts) has no 15-minute frame and refuses ranges
 * past a few hours at 5 minutes, so it cannot give weeks.
 *
 * Gentle on a free API (about 30 calls a minute): one request at a time, at
 * least GT_SPACING_MS apart across the whole process, at most GT_MAX_PAGES a
 * pool, and each pool's candles kept GT_CACHE_MS in memory (the advisor runs
 * every 12 h, so a run reads each pool once). The cache holds at most
 * GT_CACHE_MAX pools. No key, nothing signed. */
export const GT_BASE = "https://api.geckoterminal.com/api/v2/networks/solana";
export const GT_CANDLE_MINUTES = 15;
export const GT_PAGE = 1000;
/** Three weeks of candles: two pages of 1,000 (~20.8 days). */
export const GT_MAX_PAGES = 2;
export const GT_SPACING_MS = 2_500;
export const GT_CACHE_MS = 6 * 60 * 60_000;
export const GT_CACHE_MAX = 40;

const responseSchema = z.object({
  data: z.object({
    attributes: z.object({ ohlcv_list: z.array(z.array(z.number())) }),
  }),
});

/** The candles of one response, oldest first; a malformed row is dropped. */
export function parseGtCandles(body: unknown): SimCandle[] {
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success)
    throw new Error(
      "Resposta de velas da GeckoTerminal em formato inesperado.",
    );
  return parsed.data.data.attributes.ohlcv_list
    .filter(
      (row) =>
        row.length >= 5 &&
        Number.isSafeInteger(row[0]) &&
        row.slice(1, 5).every((v) => Number.isFinite(v) && v > 0),
    )
    .map((row) => [row[0], row[1], row[2], row[3], row[4]] as SimCandle)
    .sort((a, b) => a[0] - b[0]);
}

export function gtCandlesUrl(pool: string, tokenMint: string, before: number) {
  const args = new URLSearchParams({
    aggregate: String(GT_CANDLE_MINUTES),
    limit: String(GT_PAGE),
    currency: "token",
    token: tokenMint,
    before_timestamp: String(before),
  });
  return `${GT_BASE}/pools/${pool}/ohlcv/minute?${args}`;
}

export type CandleSourceDeps = {
  read: (url: string) => Promise<unknown>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

export function createCandleSource(deps: CandleSourceDeps) {
  const now = deps.now ?? Date.now;
  const wait =
    deps.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const cache = new Map<string, { at: number; candles: SimCandle[] }>();
  let lastRequest = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();
  /** One request at a time, spaced. */
  function paced(url: string) {
    const run = queue.then(async () => {
      const gap = lastRequest + GT_SPACING_MS - now();
      if (gap > 0) await wait(gap);
      lastRequest = now();
      return deps.read(url);
    });
    queue = run.catch(() => undefined);
    return run;
  }
  return {
    /** Up to GT_MAX_PAGES pages of 15-minute candles of `tokenMint`'s price
     * in the pool's other token, oldest first. */
    async candles(pool: string, tokenMint: string): Promise<SimCandle[]> {
      const key = `${pool}:${tokenMint}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < GT_CACHE_MS) return hit.candles;
      const byTime = new Map<number, SimCandle>();
      let before = Math.floor(now() / 1000);
      for (let page = 0; page < GT_MAX_PAGES; page++) {
        const rows = parseGtCandles(
          await paced(gtCandlesUrl(pool, tokenMint, before)),
        );
        if (!rows.length) break;
        for (const row of rows) byTime.set(row[0], row);
        const oldest = rows[0][0];
        if (oldest >= before || rows.length < GT_PAGE) break;
        before = oldest;
      }
      const candles = [...byTime.values()].sort((a, b) => a[0] - b[0]);
      cache.delete(key);
      cache.set(key, { at: now(), candles });
      while (cache.size > GT_CACHE_MAX)
        cache.delete(cache.keys().next().value!);
      return candles;
    },
    cacheSize: () => cache.size,
  };
}
