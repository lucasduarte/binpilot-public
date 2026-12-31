import { PublicKey } from "@solana/web3.js";
import { readJson, JsonReadCache } from "./read-json";
import { serverEnv } from "./runtime-config";
import {
  CANDLE_FRAMES,
  type CandleFrame,
  type PoolFees,
} from "./price-chart-model";

/** The price chart's "Taxas": what a pool paid its LPs in each candle, from
 * the Meteora data API,
 *   GET {METEORA_DATA_URL}/pools/{address}/volume/history?timeframe&start_time&end_time
 * in US$. Its `fees` already leave the protocol's part out (in a sample of
 * 300 pools: fees ÷ volume is under the base fee in most, and with
 * `protocol_fees` added never is). It takes the candles' timeframes and
 * spans, and its buckets start where theirs do. Read only while "Taxas" is
 * chosen, 5 s timeout, a 60 s cache per pool and timeframe. */
export function poolFeesUrl(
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
  return `${base}/pools/${address}/volume/history?${args}`;
}

/** Usable figures, oldest first, one per timestamp. A body of another shape
 * throws: the chart says so instead of drawing no fees. */
export function poolFeesOf(body: unknown): PoolFees[] {
  const items = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(items)) throw new Error("Taxas da pool indisponíveis.");
  const byTime = new Map<number, number>();
  for (const item of items as { timestamp?: unknown; fees?: unknown }[]) {
    const { timestamp, fees } = item ?? {};
    if (
      typeof timestamp === "number" &&
      Number.isSafeInteger(timestamp) &&
      typeof fees === "number" &&
      Number.isFinite(fees) &&
      fees >= 0 &&
      !byTime.has(timestamp)
    )
      byTime.set(timestamp, fees);
  }
  return [...byTime].map(([t, usd]) => ({ t, usd })).sort((a, b) => a.t - b.t);
}

const cache = new JsonReadCache(
  async <T>(key: string) => {
    const [address, frame] = key.split(":") as [string, CandleFrame];
    return poolFeesOf(
      await readJson(
        poolFeesUrl(serverEnv().METEORA_DATA_URL, address, frame, Date.now()),
        { timeoutMs: 5000 },
      ),
    ) as T;
  },
  Date.now,
  200,
);

/** What one pool paid its LPs per candle of `frame`; none off mainnet. */
export async function poolFees(
  rawAddress: string,
  frame: CandleFrame,
): Promise<PoolFees[]> {
  const address = new PublicKey(rawAddress.trim()).toBase58();
  if (serverEnv().SOLANA_NETWORK === "devnet") return [];
  return cache.get<PoolFees[]>(`${address}:${frame}`, 60_000);
}
