import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { runtimeSettings, serverEnv } from "./runtime-config";
import {
  JupiterDeferredError,
  jupiterFetch,
  jupiterOriginDeferrable,
} from "./jupiter-budget";
import { SAME_MOMENT_SLOTS, slotsIn } from "./slot-time";
import type { JupiterOrigin, PnlPriceEvidence } from "./types";

export type MarketPrices = Record<
  string,
  { usd: number; decimals: number; blockId: number }
>;
export interface PriceResult {
  prices: MarketPrices;
  updatedAt: string;
  message?: string;
}
const cache = new Map<string, { until: number; result: PriceResult }>();
const pending = new Map<string, Promise<PriceResult>>();
/** Answers of a lookup the budget deferred (an optional class while a
 * protective exit sells): they say nothing about the prices, so they are
 * neither kept nor handed to a caller that is not deferred (the TP/SL
 * monitor may ask for the same mints). */
const deferred = new WeakSet<PriceResult>();
// Oldest price a value is shown with (about 5 min), independent of the
// request's age in wall time and the tighter exit trigger checks.
export const MAX_PRICE_AGE_SLOTS = slotsIn(5 * 60_000);

// Jupiter blockId is a Solana slot. Compare it with the portfolio's actual RPC
// snapshot, never with the request's wall-clock timestamp or an estimated slot.
// The small forward allowance permits the quote to land after the balance read.
export function verifiedMarketPrices(
  prices: MarketPrices,
  referenceSlot?: number,
) {
  const accepted: MarketPrices = {};
  const evidence: PnlPriceEvidence[] = [];
  for (const [mint, price] of Object.entries(prices)) {
    const verified = Number.isSafeInteger(referenceSlot) && referenceSlot! >= 0;
    const age = verified ? referenceSlot! - price.blockId : undefined;
    const status =
      age === undefined
        ? ("unverified" as const)
        : age > MAX_PRICE_AGE_SLOTS || age < -SAME_MOMENT_SLOTS
          ? ("stale" as const)
          : ("fresh" as const);
    if (status === "fresh") accepted[mint] = price;
    evidence.push({
      mint,
      usd: price.usd,
      blockId: price.blockId,
      referenceSlot,
      ageSlots: age,
      status,
    });
  }
  return { prices: accepted, evidence };
}

/** Prices already in hand: answers of earlier lookups still inside their
 * cache window (20 s), never a request. A mint asked in several lookups
 * takes its most recent block. */
export function cachedJupiterPrices(mints: string[]): MarketPrices {
  const key = runtimeSettings().jupiterApiKey;
  if (!key) return {};
  const source = createHash("sha256")
    .update(serverEnv().JUPITER_API_URL + key)
    .digest("hex");
  const wanted = new Set(mints);
  const found: MarketPrices = {};
  const now = Date.now();
  for (const [cacheKey, saved] of cache) {
    if (saved.until <= now || !cacheKey.startsWith(`${source}:`)) continue;
    for (const mint of wanted) {
      const price = saved.result.prices[mint];
      const prior = found[mint];
      if (price && (!prior || price.blockId > prior.blockId))
        found[mint] = price;
    }
  }
  return found;
}

// API credentials and provider responses stay on the server. Missing prices
// are deliberately omitted here: only a position, with its own account
// snapshot, may fall back to the price of its pool (pool-price.ts).
// `origin`: the budget class a request (not a cached answer) is counted in.
export async function jupiterPrices(
  mints: string[],
  options: { origin?: JupiterOrigin } = {},
): Promise<PriceResult> {
  const ids = [
    ...new Set(mints.map((m) => new PublicKey(m).toBase58())),
  ].sort();
  const key = runtimeSettings().jupiterApiKey;
  if (!key)
    return {
      prices: {},
      updatedAt: new Date().toISOString(),
      message:
        "Configure a chave Jupiter para consultar os preços em USD e SOL.",
    };
  const base = serverEnv().JUPITER_API_URL;
  const source = createHash("sha256")
    .update(base + key)
    .digest("hex");
  const origin = options.origin ?? "prices";
  const parts: PriceResult[] = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50),
      cacheKey = `${source}:${batch.join(",")}`,
      pendingKey = jupiterOriginDeferrable(origin)
        ? `${cacheKey}:deferrable`
        : cacheKey;
    const saved = cache.get(cacheKey);
    if (saved && saved.until > Date.now()) {
      parts.push(saved.result);
      continue;
    }
    let request = pending.get(pendingKey);
    if (!request) {
      request = (async (): Promise<PriceResult> => {
        const updatedAt = new Date().toISOString();
        try {
          const response = await jupiterFetch(
            `${base}/price/v3?${new URLSearchParams({ ids: batch.join(",") })}`,
            {
              headers: { "x-api-key": key },
              signal: AbortSignal.timeout(10000),
              cache: "no-store",
            },
            { origin },
          );
          if (!response.ok)
            return {
              prices: {},
              updatedAt,
              message:
                response.status === 401 || response.status === 403
                  ? "A Jupiter recusou a chave de API. Confira as configurações."
                  : response.status === 429
                    ? "Limite de consultas da Jupiter atingido. Aguarde a próxima atualização."
                    : "Preços da Jupiter indisponíveis nesta atualização.",
            };
          const body = await response.json(),
            prices: MarketPrices = {};
          for (const mint of batch) {
            const row = body?.[mint];
            if (
              typeof row?.usdPrice === "number" &&
              Number.isFinite(row.usdPrice) &&
              row.usdPrice > 0 &&
              Number.isInteger(row.decimals) &&
              row.decimals >= 0 &&
              row.decimals <= 255 &&
              Number.isSafeInteger(row.blockId) &&
              row.blockId >= 0
            )
              prices[mint] = {
                usd: row.usdPrice,
                decimals: row.decimals,
                blockId: row.blockId,
              };
          }
          return { prices, updatedAt };
        } catch (error) {
          const failed: PriceResult = {
            prices: {},
            updatedAt,
            message:
              "Não foi possível consultar os preços da Jupiter. Tentaremos na próxima atualização.",
          };
          if (error instanceof JupiterDeferredError) deferred.add(failed);
          return failed;
        }
      })();
      pending.set(pendingKey, request);
    }
    try {
      const result = await request;
      parts.push(result);
      if (!deferred.has(result)) {
        cache.set(cacheKey, {
          // A slow lookup must not extend the lifetime of the observation.
          until: Date.parse(result.updatedAt) + (result.message ? 5000 : 20000),
          result,
        });
        if (cache.size > 200) cache.delete(cache.keys().next().value!);
      }
    } finally {
      if (pending.get(pendingKey) === request) pending.delete(pendingKey);
    }
  }
  return {
    prices: Object.assign({}, ...parts.map((p) => p.prices)),
    // The first page can be a fresh fetch while a later page came from
    // cache. Never present the whole snapshot as newer than its oldest page.
    updatedAt: parts.length
      ? new Date(
          Math.min(...parts.map((p) => Date.parse(p.updatedAt))),
        ).toISOString()
      : new Date().toISOString(),
    message: parts.find((p) => p.message)?.message,
  };
}
