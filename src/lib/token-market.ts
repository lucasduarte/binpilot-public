import { PublicKey } from "@solana/web3.js";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { budgetedFetch, JupiterQuotaError } from "./jupiter-budget";
import { JsonReadCache } from "./read-json";
import { logSwallowed } from "./diagnostic-log";
import { MAJOR_MINTS } from "./tokens";

export interface TokenMarketCap {
  mint: string;
  marketCap?: number;
  source?: "Jupiter" | "DexScreener";
  /** Safety and flow fields of the same Jupiter token read (only with the
   * Jupiter key). Every field is optional: absent means unknown, never 0. */
  insight?: TokenInsight;
  /** Fully diluted value in USD, from the same read as the cap. */
  fdv?: number;
  /** The token's price in USD, from the same read as the cap (the cards'
   * "US$" scale: market-cap-scale.ts). */
  usdPrice?: number;
}
export interface TokenInsight {
  mintAuthorityDisabled?: boolean;
  freezeAuthorityDisabled?: boolean;
  /** Share of supply held by the top holders, in percent. */
  topHoldersPercent?: number;
  holders?: number;
  verified?: boolean;
  organicScore?: number;
  organicScoreLabel?: "high" | "medium" | "low";
  /** Price change in percent. */
  priceChange5m?: number;
  priceChange1h?: number;
  priceChange6h?: number;
  priceChange24h?: number;
  buyVolume1h?: number;
  sellVolume1h?: number;
  buyVolume24h?: number;
  sellVolume24h?: number;
}

const num = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const nonNegative = (value: unknown) => {
  const n = num(value);
  return n !== undefined && n >= 0 ? n : undefined;
};
const bool = (value: unknown) =>
  typeof value === "boolean" ? value : undefined;
/** Jupiter tokens v2 fields, validated one by one (untrusted JSON). */
export function jupiterTokenInsight(token: {
  [key: string]: unknown;
}): TokenInsight | undefined {
  const audit = (token.audit ?? {}) as Record<string, unknown>;
  const m5 = (token.stats5m ?? {}) as Record<string, unknown>;
  const h1 = (token.stats1h ?? {}) as Record<string, unknown>;
  const h6 = (token.stats6h ?? {}) as Record<string, unknown>;
  const h24 = (token.stats24h ?? {}) as Record<string, unknown>;
  const label = token.organicScoreLabel;
  const percent = nonNegative(audit.topHoldersPercentage);
  const insight: TokenInsight = {
    mintAuthorityDisabled: bool(audit.mintAuthorityDisabled),
    freezeAuthorityDisabled: bool(audit.freezeAuthorityDisabled),
    topHoldersPercent:
      percent !== undefined && percent <= 100 ? percent : undefined,
    holders: nonNegative(token.holderCount),
    verified: bool(token.isVerified),
    organicScore: nonNegative(token.organicScore),
    organicScoreLabel:
      label === "high" || label === "medium" || label === "low"
        ? label
        : undefined,
    priceChange5m: num(m5.priceChange),
    priceChange1h: num(h1.priceChange),
    priceChange6h: num(h6.priceChange),
    priceChange24h: num(h24.priceChange),
    buyVolume1h: nonNegative(h1.buyVolume),
    sellVolume1h: nonNegative(h1.sellVolume),
    buyVolume24h: nonNegative(h24.buyVolume),
    sellVolume24h: nonNegative(h24.sellVolume),
  };
  return Object.values(insight).some((v) => v !== undefined)
    ? insight
    : undefined;
}

const validCap = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export const JUPITER_SUPPLY_TTL_MS = 24 * 60 * 60_000;
const jupiterSupplies = new Map<string, { supply: number; at: number }>();
function rememberSupply(
  mint: string,
  mcap: number,
  usdPrice: number,
  at: number,
) {
  const supply = mcap / usdPrice;
  if (!validCap(supply)) return;
  jupiterSupplies.delete(mint);
  jupiterSupplies.set(mint, { supply, at });
  while (jupiterSupplies.size > 2000)
    jupiterSupplies.delete(jupiterSupplies.keys().next().value!);
}
function jupiterSupply(mint: string, now: number) {
  const seen = jupiterSupplies.get(mint);
  return seen && now - seen.at <= JUPITER_SUPPLY_TTL_MS
    ? seen.supply
    : undefined;
}
export function resetJupiterSuppliesForTests() {
  jupiterSupplies.clear();
}

// Never substitute FDV for circulating market cap, or use a quote token's cap.
export async function resolveTokenMarketCaps(
  mints: string[],
  apiKey: string | undefined,
  fetcher: typeof fetch = budgetedFetch("scanner"),
  now = Date.now(),
): Promise<TokenMarketCap[]> {
  const caps = new Map<string, TokenMarketCap>();
  const insights = new Map<string, TokenInsight>();
  const fdvs = new Map<string, number>();
  const prices = new Map<string, number>();
  const requested = new Set(mints);
  async function read(url: string, headers?: HeadersInit) {
    const response = await fetcher(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Market cap indisponível.");
    return response.json();
  }
  if (apiKey) {
    try {
      const tokens = await read(
        `https://api.jup.ag/tokens/v2/search?query=${mints.join(",")}`,
        { "x-api-key": apiKey },
      );
      if (Array.isArray(tokens))
        for (const token of tokens) {
          if (!token || !requested.has(token.id)) continue;
          const insight = jupiterTokenInsight(token);
          if (insight) insights.set(token.id, insight);
          if (validCap(token.fdv)) fdvs.set(token.id, token.fdv);
          if (validCap(token.usdPrice)) prices.set(token.id, token.usdPrice);
          if (validCap(token.mcap) && validCap(token.usdPrice))
            rememberSupply(token.id, token.mcap, token.usdPrice, now);
          if (validCap(token.mcap))
            caps.set(token.id, {
              mint: token.id,
              marketCap: token.mcap,
              source: "Jupiter",
            });
        }
    } catch (error) {
      // A deferral keeps the free quota for protective sales: expected, not an error.
      if (!(error instanceof JupiterQuotaError))
        logSwallowed("token-market:resolveTokenMarketCaps#1", error);
      /* Optional data never blocks the scanner. */
    }
  }
  const missing = mints.filter((mint) => !caps.has(mint));
  for (let i = 0; i < missing.length; i += 30) {
    try {
      const batch = missing.slice(i, i + 30);
      const pairs = await read(
        `https://api.dexscreener.com/tokens/v1/solana/${batch.join(",")}`,
      );
      if (!Array.isArray(pairs)) continue;
      // Prefer the deepest market when the provider returns several pools.
      pairs.sort(
        (a, b) =>
          (Number(b?.liquidity?.usd) || 0) - (Number(a?.liquidity?.usd) || 0),
      );
      for (const pair of pairs) {
        const mint = pair?.baseToken?.address;
        if (pair?.chainId !== "solana" || !batch.includes(mint)) continue;
        const quote = pair.quoteToken?.address;
        if (quote !== undefined && !MAJOR_MINTS.includes(quote)) continue;
        if (!fdvs.has(mint) && validCap(pair.fdv)) fdvs.set(mint, pair.fdv);
        if (caps.has(mint)) continue;
        // The price of the same pair as the cap (the deepest one first).
        const priceUsd = Number(pair.priceUsd);
        const supply = jupiterSupply(mint, now);
        const marketCap =
          supply !== undefined && validCap(priceUsd)
            ? supply * priceUsd
            : pair.marketCap;
        if (!validCap(marketCap)) continue;
        if (validCap(priceUsd)) prices.set(mint, priceUsd);
        caps.set(mint, { mint, marketCap, source: "DexScreener" });
        // The FDV of the same pair as the cap: another provider's can count
        // another supply (a bridged token), and read below the market cap.
        // A cap from Jupiter's supply can exceed this pair's own FDV: no FDV then.
        if (validCap(pair.fdv) && pair.fdv >= marketCap)
          fdvs.set(mint, pair.fdv);
        else if ((fdvs.get(mint) ?? Infinity) < marketCap) fdvs.delete(mint);
      }
    } catch (error) {
      logSwallowed("token-market:resolveTokenMarketCaps#2", error);
      /* Unavailable market cap remains absent, never zero. */
    }
  }
  return mints.map((mint) => {
    const insight = insights.get(mint);
    const fdv = fdvs.get(mint);
    const usdPrice = prices.get(mint);
    return {
      ...(caps.get(mint) || { mint }),
      ...(insight ? { insight } : {}),
      ...(fdv !== undefined ? { fdv } : {}),
      ...(usdPrice !== undefined ? { usdPrice } : {}),
    };
  });
}

export const MARKET_CAP_TTL_MS = 20_000;
// Keyed "<tier>:<mints>": a free read never serves or replaces a paid one.
const cache = new JsonReadCache(async <T>(key: string) => {
  const [tier, mints] = key.split(":");
  const caps = await resolveTokenMarketCaps(
    mints.split(","),
    tier === "paid" ? runtimeSettings().jupiterApiKey : undefined,
  );
  return caps as T;
});

/** `paid: false` (requests outside the vault's sessions) never spends the
 * owner's Jupiter key: DexScreener caps only, no Jupiter insight. */
export async function tokenMarketCaps(
  mints: string[],
  options: { paid?: boolean } = {},
): Promise<TokenMarketCap[]> {
  const unique = [...new Set(mints)].sort();
  if (!unique.length || unique.length > 30)
    throw new Error("Informe de 1 a 30 mints.");
  for (const mint of unique) new PublicKey(mint);
  if (serverEnv().SOLANA_NETWORK === "devnet")
    return unique.map((mint) => ({ mint }));
  const tier = options.paid === false ? "free" : "paid";
  return cache.get<TokenMarketCap[]>(
    `${tier}:${unique.join(",")}`,
    MARKET_CAP_TTL_MS,
  );
}
