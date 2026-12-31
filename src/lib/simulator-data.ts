import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { indexed } from "./meteora";
import { readPublicPool } from "./public-pool-rpc";
import { readJson, JsonReadCache } from "./read-json";
import { serverEnv } from "./runtime-config";
import { verifiedSolUsd } from "./range-follow-fees";
import { SOL } from "./tokens";
import { tokenIsInverted } from "./token-side";
import {
  SIM_DAYS,
  SIM_TX_SOL,
  type SimCandle,
  type SimDays,
  type SimDepth,
  type SimInput,
} from "./simulator";

/** What the Simulador reads (simulator.ts runs it in the page): the pool
 * from the Meteora data API, its 5-minute candles with volume
 *   GET {METEORA_DATA_URL}/pools/{address}/ohlcv?timeframe=5m&start_time&end_time
 * in 6-hour pages (the longest span 5m answers), and its liquidity per bin
 * now from the chain. Read only, nothing signed, no key. Pages already
 * closed are kept 30 min, the current one 60 s; at most 3 requests at a
 * time; the bins 5 min per pool. */

const PAGE_SECONDS = 6 * 3600;
const CANDLE_SECONDS = 300;
/** Fewer candles than this (a new or idle pool) is no simulation. */
export const SIM_MIN_CANDLES = 12;

export const simulatorDays = (raw: unknown): SimDays =>
  SIM_DAYS.find((d) => d === Number(raw)) ?? 3;

/** The 6-hour pages covering the last `days`, aligned so a page already
 * closed is the same request (and cache entry) on the next run. */
export function simulatorPages(days: SimDays, nowSec: number) {
  const from = nowSec - days * 86_400;
  const pages: { start: number; end: number; closed: boolean }[] = [];
  for (
    let start = Math.floor(from / PAGE_SECONDS) * PAGE_SECONDS;
    start < nowSec;
    start += PAGE_SECONDS
  ) {
    const end = start + PAGE_SECONDS - 1;
    pages.push({
      start,
      end: Math.min(end, nowSec),
      closed: end < nowSec - CANDLE_SECONDS,
    });
  }
  return pages;
}

const candleSchema = z.object({
  timestamp: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().catch(0),
});
const pageSchema = z.object({ data: z.array(z.unknown()) });

/** The usable candles of the pages from `fromSec` on, oldest first, one per
 * timestamp: prices finite and positive, high and low around open and
 * close; a missing or bad volume counts as none. A malformed page throws. */
export function simulatorCandlesOf(
  pages: unknown[],
  fromSec: number,
): SimCandle[] {
  const byTime = new Map<number, SimCandle>();
  for (const body of pages) {
    const page = pageSchema.safeParse(body);
    if (!page.success)
      throw new Error("Resposta de candles da Meteora em formato inesperado.");
    for (const item of page.data.data) {
      const parsed = candleSchema.safeParse(item);
      if (!parsed.success) continue;
      const c = parsed.data;
      const candle: SimCandle = {
        t: c.timestamp,
        o: c.open,
        h: c.high,
        l: c.low,
        c: c.close,
        v: Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0,
      };
      if (
        Number.isSafeInteger(candle.t) &&
        candle.t >= fromSec &&
        [candle.o, candle.h, candle.l, candle.c].every(
          (v) => Number.isFinite(v) && v > 0,
        ) &&
        candle.h >= Math.max(candle.o, candle.c, candle.l) &&
        candle.l <= Math.min(candle.o, candle.c)
      )
        byTime.set(candle.t, candle);
    }
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

type RawToken = {
  address: string;
  symbol: string;
  decimals: number;
  price?: number;
};
export type SimulatorRawPool = {
  address: string;
  name: string;
  token_x: RawToken;
  token_y: RawToken;
  pool_config: {
    bin_step: number;
    base_fee_pct: number;
    protocol_fee_pct?: number;
  };
  current_price: number;
  volume?: Record<string, number>;
  fees?: Record<string, number>;
  protocol_fees?: Record<string, number>;
};

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** The pool's fee rates from its last 24 h: what reached the LPs (the data
 * API's `fees`, already without the protocol's part: pool-fee-history.ts)
 * and what a swap paid (both parts), over the volume; with no volume, the
 * base fee and the protocol share. */
export function simulatorFeeRates(raw: SimulatorRawPool) {
  const volume = raw.volume?.["24h"];
  const fees = raw.fees?.["24h"];
  const protocol = raw.protocol_fees?.["24h"] ?? 0;
  const clamp = (v: number) => Math.min(0.2, Math.max(0, v));
  if (finite(volume) && volume > 0 && finite(fees) && fees >= 0) {
    const kept = finite(protocol) && protocol > 0 ? protocol : 0;
    return {
      swapFeeRate: clamp((fees + kept) / volume),
      lpFeeRate: clamp(fees / volume),
    };
  }
  const base = clamp(raw.pool_config.base_fee_pct / 100);
  const protocolShare = finite(raw.pool_config.protocol_fee_pct)
    ? raw.pool_config.protocol_fee_pct / 100
    : 0;
  return {
    swapFeeRate: base,
    lpFeeRate: clamp(base * (1 - protocolShare)),
  };
}

/** Bins read on each side of the price for the depth: enough for the price
 * to move to a third or triple, at most 700 (10 bin arrays). */
export function simulatorDepthSpan(binStep: number) {
  return Math.min(700, Math.ceil(Math.log(3) / Math.log1p(binStep / 10_000)));
}

/** The bins read, as the pool's liquidity per bin in the quote token
 * (simulator.ts SimDepth). */
export function simulatorDepthOf(
  bins: {
    binId: number;
    xAmount: string;
    yAmount: string;
    pricePerToken: string;
  }[],
  activeId: number,
  args: {
    binStep: number;
    decimals: { x: number; y: number };
    inverted: boolean;
  },
): SimDepth {
  const active = bins.find((b) => b.binId === activeId);
  const activePrice = Number(active?.pricePerToken);
  if (!(Number.isFinite(activePrice) && activePrice > 0))
    throw new Error("Bin ativo indisponível para ler a liquidez da pool.");
  const growth = 1 + args.binStep / 10_000;
  const quoteOf = (b: (typeof bins)[number]) => {
    const listed = Number(b.pricePerToken);
    const price =
      Number.isFinite(listed) && listed > 0
        ? listed
        : activePrice * growth ** (b.binId - activeId);
    const y =
      Number(b.yAmount) / 10 ** args.decimals.y +
      (Number(b.xAmount) / 10 ** args.decimals.x) * price;
    const quote = args.inverted ? y / price : y;
    return Number.isFinite(quote) && quote > 0 ? quote : 0;
  };
  const byId = new Map(bins.map((b) => [b.binId, quoteOf(b)]));
  const side = (direction: -1 | 1) => {
    const out: number[] = [];
    for (let k = 1; byId.has(activeId + direction * k); k++)
      out.push(byId.get(activeId + direction * k)!);
    return out;
  };
  return {
    active: byId.get(activeId) ?? 0,
    below: side(-1),
    above: side(1),
    activeId,
  };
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
const pageCache = new JsonReadCache(
  <T>(url: string) => limited(() => readJson<T>(url, { timeoutMs: 8000 })),
  Date.now,
  400,
);
const depthCache = new JsonReadCache(
  async <T>(address: string) =>
    readPublicPool(address, async (client) => {
      const inverted = tokenIsInverted({
        x: { mint: client.lbPair.tokenXMint.toBase58() },
        y: { mint: client.lbPair.tokenYMint.toBase58() },
      });
      const binStep = client.lbPair.binStep;
      const span = simulatorDepthSpan(binStep);
      const { activeBin, bins } = await client.getBinsAroundActiveBin(
        span,
        span,
      );
      const depth = simulatorDepthOf(
        bins.map((b) => ({
          binId: b.binId,
          xAmount: b.xAmount.toString(),
          yAmount: b.yAmount.toString(),
          pricePerToken: b.pricePerToken,
        })),
        activeBin,
        {
          binStep,
          decimals: {
            x: client.tokenX.mint.decimals,
            y: client.tokenY.mint.decimals,
          },
          inverted,
        },
      );
      return { depth, binStep, inverted } as T;
    }),
  Date.now,
  50,
);

const poolBins = (address: string) =>
  depthCache.get<{ depth: SimDepth; binStep: number; inverted: boolean }>(
    address,
    5 * 60_000,
  );

/** The pool's liquidity per bin around the price, in its quote token (the
 * same read the Simulador uses, cached 5 min): the Nova posição draws it
 * beside the price chart. */
export async function simulatorPoolBins(
  rawAddress: string,
): Promise<SimDepth & { binStep: number; inverted: boolean }> {
  const address = new PublicKey(rawAddress.trim()).toBase58();
  const { depth, binStep, inverted } = await poolBins(address);
  return { ...depth, binStep, inverted };
}

/** Everything a run needs for one pool and period. Throws, in Portuguese,
 * when the pool or its candles cannot be read. */
export async function simulatorInput(
  rawAddress: string,
  rawDays: unknown,
  now = Date.now(),
): Promise<SimInput> {
  const address = new PublicKey(rawAddress.trim()).toBase58();
  const days = simulatorDays(rawDays);
  if (serverEnv().SOLANA_NETWORK === "devnet")
    throw new Error("O simulador usa os dados da mainnet.");
  const raw = await indexed<SimulatorRawPool>(`/pools/${address}`);
  if (raw?.address !== address)
    throw new Error("Pool não encontrada na Meteora.");
  const sides = {
    x: { mint: raw.token_x.address },
    y: { mint: raw.token_y.address },
  };
  const inverted = tokenIsInverted(sides);
  const quote = inverted ? raw.token_x : raw.token_y;
  const quoteUsd = quote.price;
  if (!(finite(quoteUsd) && quoteUsd > 0))
    throw new Error(`Preço em USD do ${quote.symbol} indisponível agora.`);
  const solUsd =
    raw.token_x.address === SOL
      ? raw.token_x.price
      : raw.token_y.address === SOL
        ? raw.token_y.price
        : await verifiedSolUsd();
  if (!finite(solUsd) || solUsd <= 0)
    throw new Error(
      "Sem cotação SOL/USD para calcular os custos. Tente novamente.",
    );
  const txCost =
    quote.address === SOL ? SIM_TX_SOL : (SIM_TX_SOL * solUsd) / quoteUsd;
  const nowSec = Math.floor(now / 1000);
  const base = serverEnv().METEORA_DATA_URL;
  const pages = simulatorPages(days, nowSec);
  const [bodies, bins] = await Promise.all([
    Promise.all(
      pages.map((page) => {
        const args = new URLSearchParams({
          timeframe: "5m",
          start_time: String(page.start),
          end_time: String(page.end),
        });
        return pageCache.get<unknown>(
          `${base}/pools/${address}/ohlcv?${args}`,
          page.closed ? 30 * 60_000 : 60_000,
        );
      }),
    ),
    poolBins(address),
  ]);
  if (bins.inverted !== inverted || bins.binStep !== raw.pool_config.bin_step)
    throw new Error("Os dados dos bins divergem da pool do simulador.");
  const candles = simulatorCandlesOf(bodies, nowSec - days * 86_400);
  if (candles.length < SIM_MIN_CANDLES)
    throw new Error(
      "Poucas velas nesta pool para simular (pool nova ou sem negociação).",
    );
  return {
    pool: {
      address,
      name: raw.name,
      binStep: raw.pool_config.bin_step,
      x: {
        mint: raw.token_x.address,
        symbol: raw.token_x.symbol,
        decimals: raw.token_x.decimals,
      },
      y: {
        mint: raw.token_y.address,
        symbol: raw.token_y.symbol,
        decimals: raw.token_y.decimals,
      },
      price: raw.current_price,
      inverted,
      ...simulatorFeeRates(raw),
      quoteUsd,
      txCost,
    },
    candles,
    depth: bins.depth,
    days,
    readAt: new Date(now).toISOString(),
  };
}
