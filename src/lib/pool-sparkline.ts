import { PublicKey } from "@solana/web3.js";
import { readJson, JsonReadCache } from "./read-json";
import { serverEnv } from "./runtime-config";
import { parseOhlcv } from "./pool-volatility";
import { logSwallowed } from "./diagnostic-log";
import { SPARKLINE_BATCH, SPARKLINE_HOURS } from "./pool-sparkline-shared";

/** The scanner's Trend column: each pool's closing prices over the last
 * SPARKLINE_HOURS, from the Meteora data API's 5-minute candles (its
 * smallest timeframe; Fabriq draws 30 min, which would be 6 points here).
 * Read per pool, at most 4 at a time, 5 s timeout, a 60 s cache: an
 * auto-refresh every 30 s reads each pool at most once a minute. */
export { SPARKLINE_BATCH, SPARKLINE_HOURS };
export type PoolSparkline = { address: string; closes: number[] };

export function sparklineUrl(base: string, address: string, now: number) {
  const end = Math.floor(now / 1000);
  const args = new URLSearchParams({
    timeframe: "5m",
    start_time: String(end - SPARKLINE_HOURS * 3600),
    end_time: String(end),
  });
  return `${base}/pools/${address}/ohlcv?${args}`;
}

/** Closing prices, oldest first; only finite, positive ones. With `endSec`
 * (the window's end, seconds), resampled onto a regular 5-minute grid over
 * the last SPARKLINE_HOURS: a quiet pool trades rarely, and its few candles
 * must not be drawn as if they spanned the whole window. Each point is the
 * close of the last candle started before it (a pool with no trade kept
 * its price); points before the first candle take that candle's open. */
export function sparklineCloses(body: unknown, endSec?: number): number[] {
  const candles = parseOhlcv(body)
    .filter(
      (candle) =>
        Number.isFinite(candle.close) &&
        candle.close > 0 &&
        Number.isFinite(candle.timestamp),
    )
    .sort((a, b) => a.timestamp - b.timestamp);
  if (endSec === undefined || !candles.length)
    return candles.map((candle) => candle.close);
  const first = candles[0];
  const opening =
    Number.isFinite(first.open) && first.open > 0 ? first.open : first.close;
  const start = endSec - SPARKLINE_HOURS * 3600;
  const points: number[] = [];
  let next = 0;
  let price = opening;
  for (let t = start; t <= endSec; t += STEP_SECONDS) {
    while (next < candles.length && candles[next].timestamp < t)
      price = candles[next++].close;
    points.push(price);
  }
  // The candle under way (started at the window's end) is the last word.
  if (next < candles.length) points[points.length - 1] = candles.at(-1)!.close;
  return points;
}
const STEP_SECONDS = 300;

const MAX_CONCURRENT = 4;
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>) {
  // A freed slot passes straight to the next waiter: never one over.
  if (running >= MAX_CONCURRENT)
    await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
/** One entry per pool on screen: sized for a long scanner list, so a
 * refresh of more than 100 pools does not evict what the last one read. */
const cache = new JsonReadCache(
  async <T>(address: string) => {
    const now = Date.now();
    return sparklineCloses(
      await limited(() =>
        readJson(sparklineUrl(serverEnv().METEORA_DATA_URL, address, now), {
          timeoutMs: 5000,
        }),
      ),
      Math.floor(now / 1000),
    ) as T;
  },
  Date.now,
  1000,
);

/** The addresses from "a,b,c": valid, no repeats, at most SPARKLINE_BATCH. */
export function sparklineAddresses(raw: string) {
  if (raw.length > SPARKLINE_BATCH * 46)
    throw new Error("Pools demais para o gráfico.");
  const addresses = [
    ...new Set(
      raw
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean),
    ),
  ];
  if (addresses.length > SPARKLINE_BATCH)
    throw new Error("Pools demais para o gráfico.");
  return addresses.map((a) => new PublicKey(a).toBase58());
}

/** The sparklines of `addresses`; a pool whose read fails is left out
 * (its cell shows "—"), never drawn flat. None off mainnet. */
export async function poolSparklines(
  addresses: string[],
  read: (address: string) => Promise<number[]> = (address) =>
    cache.get<number[]>(address, 60_000),
): Promise<PoolSparkline[]> {
  if (serverEnv().SOLANA_NETWORK === "devnet") return [];
  const results = await Promise.all(
    addresses.map(async (address) => {
      try {
        return { address, closes: await read(address) };
      } catch (error) {
        logSwallowed("pool-sparkline:poolSparklines", error);
        return undefined;
      }
    }),
  );
  return results.filter((r): r is PoolSparkline => !!r && r.closes.length >= 2);
}
