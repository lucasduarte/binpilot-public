import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { readJson, JsonReadCache } from "./read-json";
import { serverEnv } from "./runtime-config";
import {
  CANDLE_SECONDS,
  realizedVolatility,
  type Candle,
  type VolatilityEstimate,
} from "./pool-edge";

/** Realized volatility of a pool, read on demand (the scanner's "Calcular")
 * from the Meteora data API's 5-minute OHLCV candles:
 * GET {METEORA_DATA_URL}/pools/{address}/ohlcv?timeframe=5m&start_time&end_time
 * (seconds, inclusive) → { data: [{ timestamp, open, high, low, close,
 * volume }] }. One request per pool, at most 3 at a time, 5 s timeout and a
 * 60 s cache. */
export type PoolVolatility = VolatilityEstimate & {
  address: string;
  /** Span of candles asked, in hours. */
  hours: number;
  readAt: string;
};
/** 4 h of 5-minute candles: 48, far more than the EWMA (λ = 0.9, memory
 * of about 10 periods) needs, and one page. */
export const VOLATILITY_HOURS = 4;
const candleSchema = z.object({
  timestamp: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
});
const responseSchema = z.object({ data: z.array(z.unknown()) });

/** The candles of an OHLCV response; a malformed item is dropped (never a
 * zero), a malformed body throws. */
export function parseOhlcv(body: unknown): Candle[] {
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success)
    throw new Error("Resposta de candles da Meteora em formato inesperado.");
  return parsed.data.data.flatMap((item) => {
    const candle = candleSchema.safeParse(item);
    return candle.success ? [candle.data] : [];
  });
}
export function ohlcvUrl(base: string, address: string, now: number) {
  const end = Math.floor(now / 1000);
  const args = new URLSearchParams({
    timeframe: "5m",
    start_time: String(end - VOLATILITY_HOURS * 3600 - CANDLE_SECONDS),
    end_time: String(end),
  });
  return `${base}/pools/${address}/ohlcv?${args}`;
}

export async function readPoolVolatility(
  address: string,
  read: (url: string) => Promise<unknown> = (url) =>
    readJson(url, { timeoutMs: 5000 }),
  now = Date.now(),
): Promise<PoolVolatility> {
  const candles = parseOhlcv(
    await read(ohlcvUrl(serverEnv().METEORA_DATA_URL, address, now)),
  );
  return {
    address,
    hours: VOLATILITY_HOURS,
    ...realizedVolatility(candles),
    readAt: new Date(now).toISOString(),
  };
}

const MAX_CONCURRENT = 3;
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>) {
  if (running >= MAX_CONCURRENT)
    await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}
const cache = new JsonReadCache(
  async <T>(address: string) =>
    (await limited(() => readPoolVolatility(address))) as T,
);

export async function poolVolatility(address: string) {
  new PublicKey(address);
  if (serverEnv().SOLANA_NETWORK === "devnet")
    throw new Error("Volatilidade indisponível na devnet.");
  return cache.get<PoolVolatility>(address, 60_000);
}
