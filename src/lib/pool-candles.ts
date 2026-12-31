import { PublicKey } from "@solana/web3.js";
import { readJson, JsonReadCache } from "./read-json";
import { serverEnv } from "./runtime-config";
import { parseOhlcv } from "./pool-volatility";
import { lifeWindow, type LifeFrame } from "./position-story";
import {
  CANDLE_FRAMES,
  candleFrame,
  type CandleFrame,
  type PoolCandle,
} from "./price-chart-model";

export { CANDLE_FRAMES, candleFrame };

export function poolCandlesUrl(
  base: string,
  address: string,
  frame: CandleFrame,
  now: number,
) {
  const end = Math.floor(now / 1000);
  const args = new URLSearchParams({
    timeframe: frame,
    start_time: String(end - CANDLE_FRAMES[frame].hours * 3600),
    end_time: String(end),
  });
  return `${base}/pools/${address}/ohlcv?${args}`;
}

/** The candles of one stretch of the past (seconds), within what one request
 * of `frame` may cover (position-story.ts lifeWindow). */
export function poolCandlesSpanUrl(
  base: string,
  address: string,
  frame: LifeFrame,
  part: { start: number; end: number },
) {
  const args = new URLSearchParams({
    timeframe: frame,
    start_time: String(part.start),
    end_time: String(part.end),
  });
  return `${base}/pools/${address}/ohlcv?${args}`;
}

/** Usable candles, oldest first, one per timestamp: every price finite and
 * positive, the high and low around the open and the close. */
export function poolCandlesOf(body: unknown): PoolCandle[] {
  const seen = new Set<number>();
  const volumes = candleVolumes(body);
  return parseOhlcv(body)
    .map((candle) => ({
      t: candle.timestamp,
      o: candle.open,
      h: candle.high,
      l: candle.low,
      c: candle.close,
      ...(volumes.get(candle.timestamp) !== undefined
        ? { v: volumes.get(candle.timestamp) }
        : {}),
    }))
    .filter(
      (c) =>
        Number.isSafeInteger(c.t) &&
        [c.o, c.h, c.l, c.c].every((v) => Number.isFinite(v) && v > 0) &&
        c.h >= Math.max(c.o, c.c, c.l) &&
        c.l <= Math.min(c.o, c.c),
    )
    .sort((a, b) => a.t - b.t)
    .filter((c) => !seen.has(c.t) && !!seen.add(c.t));
}

/** US$ traded per candle, by its time (checked on USDC and SOL
 * pools: 24 hourly ones add up to the pool's 24 h volume). A candle without
 * a usable figure has none; the chart then draws no bar for it. */
function candleVolumes(body: unknown) {
  const items = (body as { data?: unknown })?.data;
  const volumes = new Map<number, number>();
  if (Array.isArray(items))
    for (const item of items as { timestamp?: unknown; volume?: unknown }[]) {
      const { timestamp, volume } = item ?? {};
      if (
        typeof timestamp === "number" &&
        typeof volume === "number" &&
        Number.isFinite(volume) &&
        volume >= 0 &&
        !volumes.has(timestamp)
      )
        volumes.set(timestamp, volume);
    }
  return volumes;
}

const MAX_CONCURRENT = 3;
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>) {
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
const cache = new JsonReadCache(
  async <T>(key: string) => {
    const [address, frame] = key.split(":") as [string, CandleFrame];
    return poolCandlesOf(
      await limited(() =>
        readJson(
          poolCandlesUrl(
            serverEnv().METEORA_DATA_URL,
            address,
            frame,
            Date.now(),
          ),
          { timeoutMs: 5000 },
        ),
      ),
    ) as T;
  },
  Date.now,
  200,
);

/** The candles of one pool in `frame`; none off mainnet. A failed read
 * throws (the chart says so), never an empty chart drawn as flat. */
export async function poolCandles(
  rawAddress: string,
  frame: CandleFrame,
): Promise<PoolCandle[]> {
  const address = new PublicKey(rawAddress.trim()).toBase58();
  if (serverEnv().SOLANA_NETWORK === "devnet") return [];
  return cache.get<PoolCandle[]>(`${address}:${frame}`, 60_000);
}

const DAY_MS = 86_400_000;
const lifeCache = new JsonReadCache(
  async <T>(url: string) =>
    poolCandlesOf(await limited(() => readJson(url, { timeoutMs: 8000 }))) as T,
  Date.now,
  120,
);

/** The candles of a position's life, a little before the opening to a little
 * after the closing (seconds), in the finest frame that shows it whole. A
 * stretch already past does not change: it is kept a day. A page that fails
 * fails the read, never a chart with a hole nobody explains. */
export async function poolLifeCandles(
  rawAddress: string,
  opened: number,
  closed: number,
  nowMs = Date.now(),
): Promise<{ frame: LifeFrame; candles: PoolCandle[] }> {
  const address = new PublicKey(rawAddress.trim()).toBase58();
  const now = Math.floor(nowMs / 1000);
  // Solana's first DLMM pools are of 2023; a little clock drift is fine.
  if (
    !Number.isSafeInteger(opened) ||
    !Number.isSafeInteger(closed) ||
    opened < 1_670_000_000 ||
    closed < opened ||
    closed > now + 300
  )
    throw new Error("Período inválido.");
  const { frame, seconds, parts } = lifeWindow(
    opened,
    Math.min(closed, now),
    now,
  );
  if (serverEnv().SOLANA_NETWORK === "devnet") return { frame, candles: [] };
  const base = serverEnv().METEORA_DATA_URL;
  const pages = await Promise.all(
    parts.map((part) =>
      lifeCache.get<PoolCandle[]>(
        poolCandlesSpanUrl(base, address, frame, part),
        part.end + seconds < now ? DAY_MS : 60_000,
      ),
    ),
  );
  // Two pages share the candle at their border.
  const seen = new Set<number>();
  return {
    frame,
    candles: pages.flat().filter((c) => !seen.has(c.t) && !!seen.add(c.t)),
  };
}
