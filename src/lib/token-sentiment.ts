import { PublicKey } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { JsonReadCache } from "./read-json";
export interface SentimentPost {
  id: string;
  text: string;
  author: string;
  url: string;
  at: string;
  tone: "positive" | "negative" | "neutral";
  exactMint: boolean;
}
export interface TokenSentiment {
  mint: string;
  symbol: string;
  at: string;
  query: string;
  sample: number;
  exactMatches: number;
  positive: number;
  negative: number;
  neutral: number;
  label: string;
  posts: SentimentPost[];
}
export function classifySentiment(text: string): SentimentPost["tone"] {
  const words =
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .match(/[a-z]+/g) || [];
  const positive = new Set([
    "bullish",
    "moon",
    "pump",
    "buy",
    "buying",
    "gem",
    "undervalued",
    "strong",
    "alta",
    "comprar",
    "compra",
    "promissor",
    "lucro",
  ]);
  const negative = new Set([
    "bearish",
    "rug",
    "rugpull",
    "scam",
    "dump",
    "sell",
    "selling",
    "fraud",
    "golpe",
    "queda",
    "vender",
    "prejuizo",
    "dead",
  ]);
  let score = 0;
  words.forEach((word, i) => {
    let value = positive.has(word) ? 1 : negative.has(word) ? -1 : 0;
    if (
      words
        .slice(Math.max(0, i - 2), i)
        .some((w) => ["not", "no", "never", "nao", "sem"].includes(w))
    )
      value *= -1;
    score += value;
  });
  return score > 0 ? "positive" : score < 0 ? "negative" : "neutral";
}
export function analyzeTweets(
  mint: string,
  symbol: string,
  tweets: unknown[],
  query: string,
  now = Date.now(),
): TokenSentiment {
  const seen = new Set<string>(),
    posts: SentimentPost[] = [];
  for (const raw of tweets.slice(0, 100)) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, any>;
    if (
      !/^\d{1,30}$/.test(t.id) ||
      typeof t.text !== "string" ||
      t.retweeted_tweet
    )
      continue;
    const at = Date.parse(t.createdAt);
    if (!Number.isFinite(at) || at < now - 86400000 || at > now + 60000)
      continue;
    const text = t.text.slice(0, 3000),
      fingerprint = text
        .toLowerCase()
        .replace(/https?:\/\/\S+/g, "")
        .replace(/\s+/g, " ")
        .trim();
    const exactMint = text.includes(mint);
    // Ticker-only results remain explicitly separated from CA matches.
    if (
      !exactMint &&
      !(
        new RegExp("\\$" + symbol + "(?![A-Za-z0-9_])", "i").test(text) &&
        /\bsolana\b/i.test(text)
      )
    )
      continue;
    if (seen.has(t.id) || seen.has(fingerprint)) continue;
    seen.add(t.id);
    seen.add(fingerprint);
    posts.push({
      id: t.id,
      text,
      author: String(t.author?.userName || "").slice(0, 40),
      url: `https://x.com/i/status/${t.id}`,
      at: new Date(at).toISOString(),
      tone: classifySentiment(
        text
          .replaceAll(mint, "")
          .replace(/https?:\/\/\S+|[$@][A-Za-z0-9_]+/g, ""),
      ),
      exactMint,
    });
  }
  const positive = posts.filter((p) => p.tone === "positive").length,
    negative = posts.filter((p) => p.tone === "negative").length;
  const directional = positive + negative;
  return {
    mint,
    symbol,
    query,
    at: new Date(now).toISOString(),
    sample: posts.length,
    exactMatches: posts.filter((p) => p.exactMint).length,
    positive,
    negative,
    neutral: posts.length - directional,
    label:
      posts.length < 5 || directional < 3
        ? "Amostra insuficiente"
        : positive > negative * 1.5
          ? "Viés positivo"
          : negative > positive * 1.5
            ? "Viés negativo"
            : "Misto / neutro",
    posts,
  };
}
function sentimentReader() {
  const blipbirdKey = serverEnv().BLIPBIRD_API_KEY;
  return blipbirdKey ? { blipbirdKey } : runtimeSettings().twitterApiKey;
}

export async function readSentiment(
  mint: string,
  symbol: string,
  reader: string | { blipbirdKey: string },
  fetcher: typeof fetch = fetch,
) {
  const legacy = typeof reader === "string";
  const key = legacy ? reader : reader.blipbirdKey;
  if (!key) throw new Error("Configure BLIPBIRD_API_KEY no servidor.");
  const query = `("${mint}" OR ($${symbol} solana)) since_time:${Math.floor(Date.now() / 1000) - 86400} -filter:retweets`;
  const url = new URL(
    "/twitter/tweet/advanced_search",
    legacy ? "https://api.twitterapi.io" : "https://api.blipbird.com",
  );
  url.searchParams.set("query", query);
  url.searchParams.set("queryType", "Latest");
  let response;
  try {
    response = await fetcher(url, {
      headers: { "X-API-Key": key },
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      redirect: "error",
    });
  } catch {
    throw new Error("Não foi possível consultar o Twitter. Tente novamente.");
  }
  if (legacy && response.status === 410)
    throw new Error("TwitterAPI.io foi encerrado. Configure BLIPBIRD_API_KEY no servidor.");
  if (!response.ok)
    throw new Error(
      response.status === 429
        ? "Limite do Twitter atingido. Aguarde antes de tentar novamente."
        : "Twitter indisponível. Confira a chave e os créditos da conta.",
    );
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Resposta do Twitter inválida.");
  }
  if (data?.error || data?.status === "error" || data?.status === "failed")
    throw new Error("Falha na busca de sentimento. Confira a chave e os créditos.");
  if (!data || !Array.isArray(data.tweets))
    throw new Error("Resposta do Twitter inválida.");
  return analyzeTweets(mint, symbol, data.tweets, query);
}
let active = 0;
const cache = new JsonReadCache(async <T>(id: string) => {
  if (active >= 2)
    throw new Error("Já existem buscas de sentimento em andamento.");
  active++;
  try {
    const [, mint, symbol] = id.split(":");
    return (await readSentiment(
      mint,
      symbol,
      sentimentReader(),
    )) as T;
  } finally {
    active--;
  }
});
export async function tokenSentiment(mint: string, symbol: string) {
  new PublicKey(mint);
  if (!/^[A-Za-z0-9_]{1,24}$/.test(symbol))
    throw new Error("Ticker inválido para busca. Use letras e números.");
  const id = createHash("sha256")
    .update(JSON.stringify(sentimentReader()))
    .digest("hex");
  return cache.get<TokenSentiment>(`${id}:${mint}:${symbol}`, 300000);
}
