import { PublicKey } from "@solana/web3.js";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { budgetedFetch, JupiterQuotaError } from "./jupiter-budget";
import { logSwallowed } from "./diagnostic-log";

export interface TokenMetadata {
  mint: string;
  symbol?: string;
  name?: string;
  image?: string;
  /** Every usable image URL, best first; the browser falls back in order. */
  images?: string[];
}

const canonical: Record<string, TokenMetadata> = Object.fromEntries(
  [
    ["So11111111111111111111111111111111111111112", "SOL", "Solana"],
    ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC", "USD Coin"],
  ].map(([mint, symbol, name]) => [
    mint,
    {
      mint,
      symbol,
      name,
      image: `https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/${mint}/logo.png`,
    },
  ]),
);
/** `paid`: resolved with the Jupiter key. A free resolution never replaces
 * or serves a paid read, so the owner's metadata keeps its quality. */
const cache = new Map<
  string,
  { value: TokenMetadata; expires: number; paid: boolean }
>();
/** By tier and mint: "p:<mint>" (Jupiter key) or "f:<mint>". */
const pending = new Map<string, Promise<TokenMetadata>>();

function imageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password)
      return url.href;
  } catch {}
}

async function readJson(url: string, headers?: HeadersInit): Promise<unknown> {
  const response = await budgetedFetch("images")(url, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error("Metadados indisponíveis.");
  return response.json();
}

interface DexPair {
  chainId: string;
  baseToken: { address: string; symbol?: string; name?: string };
  info?: { imageUrl?: string };
}
interface JupiterToken {
  id: string;
  symbol?: string;
  name?: string;
  icon?: string;
}
interface RaydiumToken {
  address: string;
  symbol?: string;
  name?: string;
  logoURI?: string;
}

function merge(
  result: Record<string, TokenMetadata>,
  value: TokenMetadata,
): void {
  const current = result[value.mint];
  const images = [...(current?.images ?? [])];
  if (value.image && !images.includes(value.image)) images.push(value.image);
  result[value.mint] = {
    mint: value.mint,
    symbol: current?.symbol || value.symbol,
    name: current?.name || value.name,
    image: images[0],
    ...(images.length ? { images } : {}),
  };
}

async function resolveBatch(
  mints: string[],
  key: string,
): Promise<Record<string, TokenMetadata>> {
  const result: Record<string, TokenMetadata> = {};
  const requested = new Set(mints);
  if (key) {
    try {
      const tokens = (await readJson(
        `https://api.jup.ag/tokens/v2/search?query=${mints.join(",")}`,
        { "x-api-key": key },
      )) as JupiterToken[];
      if (Array.isArray(tokens))
        for (const token of tokens) {
          if (requested.has(token.id))
            merge(result, {
              mint: token.id,
              symbol: token.symbol,
              name: token.name,
              image: imageUrl(token.icon),
            });
        }
    } catch (error) {
      // A deferral keeps the free quota for protective sales: expected, not an error.
      if (!(error instanceof JupiterQuotaError))
        logSwallowed("token-images:resolveBatch#1", error);
      /* Images never block pool data or transaction preparation. */
    }
  }
  // Query every mint: a provider's icon can still fail to load in the browser
  // (slow IPFS gateways), so a second source is kept as a fallback image.
  const missing = mints;
  if (missing.length) {
    try {
      const pairs = (await readJson(
        `https://api.dexscreener.com/tokens/v1/solana/${missing.join(",")}`,
      )) as DexPair[];
      if (Array.isArray(pairs))
        for (const pair of pairs) {
          const mint = pair.baseToken?.address;
          // A pair's image belongs to its base token, never its quote token.
          if (pair.chainId !== "solana" || !requested.has(mint)) continue;
          merge(result, {
            mint,
            symbol: pair.baseToken.symbol,
            name: pair.baseToken.name,
            image: imageUrl(pair.info?.imageUrl),
          });
        }
    } catch (error) {
      logSwallowed("token-images:resolveBatch#2", error);
      /* Missing providers use the token initials in the interface. */
    }
  }
  const remaining = mints.filter((mint) => !result[mint]?.image);
  if (remaining.length) {
    try {
      const response = (await readJson(
        `https://api-v3.raydium.io/mint/ids?mints=${remaining.join(",")}`,
      )) as { data?: (RaydiumToken | null)[] };
      if (Array.isArray(response.data))
        for (const token of response.data) {
          if (
            !token ||
            !requested.has(token.address) ||
            result[token.address]?.image
          )
            continue;
          merge(result, {
            mint: token.address,
            symbol: token.symbol,
            name: token.name,
            image: imageUrl(token.logoURI),
          });
        }
    } catch (error) {
      logSwallowed("token-images:resolveBatch#3", error);
      /* Some mints have no indexed image in any provider. */
    }
  }
  return result;
}

export function cachedTokenMetadata(mint: string): TokenMetadata | undefined {
  return canonical[mint] || cache.get(mint)?.value;
}

/** `paid: false` (requests outside the vault's sessions) never spends the
 * owner's Jupiter key: DexScreener and Raydium only. */
export async function tokenMetadata(
  mints: string[],
  options: { paid?: boolean } = {},
): Promise<TokenMetadata[]> {
  const unique = [...new Set(mints)];
  if (!unique.length || unique.length > 30)
    throw new Error("Informe de 1 a 30 mints.");
  for (const mint of unique) new PublicKey(mint);
  const key = options.paid === false ? "" : runtimeSettings().jupiterApiKey;
  const paid = !!key;
  const tier = paid ? "p" : "f";
  const inFlight = (mint: string) =>
    pending.get(`p:${mint}`) ?? (paid ? undefined : pending.get(`f:${mint}`));
  const usable = (mint: string) => {
    const entry = cache.get(mint);
    return entry && entry.expires > Date.now() && (entry.paid || !paid)
      ? entry
      : undefined;
  };
  const unresolved = unique.filter(
    (mint) => !canonical[mint] && !usable(mint) && !inFlight(mint),
  );
  if (unresolved.length) {
    const batch =
      serverEnv().SOLANA_NETWORK === "devnet"
        ? Promise.resolve({} as Record<string, TokenMetadata>)
        : resolveBatch(unresolved, key);
    for (const mint of unresolved) {
      pending.set(
        `${tier}:${mint}`,
        batch.then((result) => {
          const value = result[mint] || { mint };
          const current = cache.get(mint);
          if (paid || !current?.paid || current.expires <= Date.now()) {
            if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
            cache.set(mint, {
              value,
              expires: Date.now() + (value.image ? 6 * 3600000 : 60000),
              paid,
            });
          }
          pending.delete(`${tier}:${mint}`);
          return value;
        }),
      );
    }
  }
  return Promise.all(
    unique.map(
      (mint) =>
        canonical[mint] ||
        inFlight(mint) ||
        usable(mint)?.value ||
        cache.get(mint)?.value || { mint },
    ),
  );
}
