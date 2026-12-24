import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { runtimeSettings } from "./runtime-config";
import { JsonReadCache } from "./read-json";
import type { TokenRisk } from "./scanner-filters";
import { logSwallowed } from "./diagnostic-log";
const percent = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100
    ? v
    : undefined;
export function normalizeTokenRisk(
  mint: string,
  data: {
    token?: { mint?: string };
    risk?: {
      top10?: unknown;
      bundlers?: {
        totalInitialPercentage?: unknown;
        totalPercentage?: unknown;
      };
    };
  },
  bundles?: { initialPercentage?: unknown; percentage?: unknown },
): TokenRisk {
  if (data.token?.mint && data.token.mint !== mint)
    throw new Error("Token diferente do solicitado.");
  return {
    mint,
    source: "Solana Tracker",
    updatedAt: new Date().toISOString(),
    top10: percent(data.risk?.top10),
    bundles:
      percent(data.risk?.bundlers?.totalInitialPercentage) ??
      percent(bundles?.initialPercentage),
    bundlesCurrent:
      percent(data.risk?.bundlers?.totalPercentage) ??
      percent(bundles?.percentage),
  };
}
let active = 0;
const waiting: (() => void)[] = [];
async function bounded<T>(read: () => Promise<T>) {
  if (active >= 3) {
    if (waiting.length >= 40)
      throw new Error("Consultas de risco ocupadas. Tente novamente.");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else active++;
  try {
    return await read();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
export async function readTokenRisk(
  mint: string,
  key: string,
  fetcher: typeof fetch = fetch,
): Promise<TokenRisk> {
  if (!key)
    return {
      mint,
      source: "Solana Tracker",
      updatedAt: new Date().toISOString(),
      message: "Configure a chave Solana Tracker em Sistema → Configurações.",
    };
  async function read(suffix = "") {
    return bounded(async () => {
      try {
        const res = await fetcher(
          `https://data.solanatracker.io/tokens/${mint}${suffix}`,
          {
            headers: { "x-api-key": key },
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          },
        );
        if (!res.ok) throw new Error(`status ${res.status}`);
        return await res.json();
      } catch {
        throw new Error(
          "Solana Tracker indisponível. Confira a chave, a cota e tente novamente.",
        );
      }
    });
  }
  const data = await read();
  let bundles;
  if (percent(data.risk?.bundlers?.totalInitialPercentage) === undefined) {
    try {
      bundles = await read("/bundlers");
    } catch (error) {
      logSwallowed("token-risk:readTokenRisk", error);
      /* Missing is never zero. */
    }
  }
  return normalizeTokenRisk(mint, data, bundles);
}
const cache = new JsonReadCache(async <T>(cacheKey: string) => {
  const mint = cacheKey.split(":")[1];
  try {
    return (await readTokenRisk(mint, runtimeSettings().trackerApiKey)) as T;
  } catch {
    return {
      mint,
      source: "Solana Tracker",
      updatedAt: new Date().toISOString(),
      message:
        "Dados indisponíveis; confira a chave e a cota do Solana Tracker.",
    } as T;
  }
});
export async function tokenRisks(mints: string[]) {
  if (!mints.length || mints.length > 10)
    throw new Error("Informe até 10 tokens.");
  const keyId = createHash("sha256")
    .update(runtimeSettings().trackerApiKey)
    .digest("hex");
  return Promise.all(
    [...new Set(mints)].map((mint) => {
      new PublicKey(mint);
      return cache.get<TokenRisk>(`${keyId}:${mint}`, 120000);
    }),
  );
}
