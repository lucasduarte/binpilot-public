import { JupiterDeferredError, protectiveExitsSelling } from "./jupiter-budget";
import type { ScannerCategory } from "./scanner-categories";

type JupToken = {
  id: string;
  symbol: string;
  name: string;
  usdPrice?: number;
  liquidity?: number;
};

type Source = "verified" | "lst";
type Groups = Record<string, string[]>;
type Entry = { until: number; pending?: Promise<Groups>; groups?: Groups };

const cache = new Map<Source, Entry>();
let nextRequestAt = 0;

// Token tags are public. Do not spend a wallet's authenticated quota or let
// anonymous rate-limit headers replace the quota used for protected sales.
async function load(source: Source): Promise<Groups> {
  if (protectiveExitsSelling()) throw new JupiterDeferredError();
  const now = Date.now();
  const wait = Math.max(0, nextRequestAt - now);
  nextRequestAt = now + wait + 2100;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  if (protectiveExitsSelling()) throw new JupiterDeferredError();
  const response = await fetch(
    "https://api.jup.ag/tokens/v2/tag?query=" + source,
    {
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    },
  );
  if (!response.ok)
    throw new Error(
      "Categorias do scanner indisponíveis na Jupiter (HTTP " +
        response.status +
        ").",
    );
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Lista de tokens inválida.");
  const rows = payload.filter(
    (t): t is JupToken =>
      t &&
      typeof t.id === "string" &&
      /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t.id) &&
      typeof t.symbol === "string" &&
      typeof t.name === "string",
  );
  if (!rows.length)
    throw new Error("A Jupiter não retornou tokens para a categoria.");
  const lists = source === "lst" ? classify([], rows) : classify(rows, []);
  return Object.fromEntries(
    Object.entries(lists).map(([k, v]) => [
      k,
      [...new Set(v.map((t) => t.id))],
    ]),
  );
}

// Coalesce concurrent lookups for the same source across tabs.
export async function categoryMints(
  category: ScannerCategory,
): Promise<string[]> {
  const source = category === "lst" ? "lst" : "verified";
  const entry: Entry = cache.get(source) ?? { until: 0 };
  cache.set(source, entry);
  if (entry.until > Date.now() && entry.groups) return entry.groups[category];
  entry.pending ??= load(source)
    .then((groups) => {
      entry.groups = groups;
      entry.until = Date.now() + 3600000;
      return groups;
    })
    .finally(() => {
      entry.pending = undefined;
    });
  return (await entry.pending)[category];
}
const liquidity = (t: JupToken) =>
  typeof t.liquidity === "number" && Number.isFinite(t.liquidity)
    ? t.liquidity
    : 0;
const TOKENIZED =
  /xStock$|Backpack Securities|\(Ondo Tokenized\)|PreStocks|Remora|Tokenized|Dinari/i;
const FUND =
  /\bETF\b|\bTrust\b|\bFund\b|\bIndex\b|\bShares\b|SPDR|iShares|Vanguard|ProShares/i;
/** Index and sector funds whose names don't say "ETF". */
const ETF_SYMBOLS = new Set([
  "SPY",
  "QQQ",
  "TQQQ",
  "SQQQ",
  "VTI",
  "VOO",
  "IVV",
  "IWM",
  "DIA",
  "SCHD",
  "ARKK",
  "SMH",
  "SOXX",
  "TLT",
  "XLK",
  "XLF",
  "XLE",
  "EWY",
  "EWZ",
  "URA",
  "UVXY",
  "SCHH",
  "DRAM",
  "COPX",
  "MSTY",
  "BITO",
  "IBIT",
  "GBTC",
  "ETHA",
]);
const COMMODITY =
  /\bgold\b|\bsilver\b|\boil\b|platinum|palladium|\bcopper\b|commodit|\bbrent\b/i;
/** Companies in those markets: equity, not the commodity itself. */
const COMPANY =
  /miners|royal gold|southern copper|b2gold|anglogold|zijin|laopu|first majestic|goldman|freeport|newmont|barrick|oil services|exploration/i;
/** Gold and silver tokens backed by the metal. */
const METAL_SYMBOLS = new Set(["PAXG", "XAUt0", "XAUM", "VNXAU", "KAG"]);
/** Large, liquid tokens, by symbol (the deepest token of each). */
const BLUECHIP_SYMBOLS = [
  "SOL",
  "WBTC",
  "cbBTC",
  "zBTC",
  "ETH",
  "JUP",
  "JTO",
  "Bonk",
  "$WIF",
  "PYTH",
  "RAY",
  "TRUMP",
  "PENGU",
  "PUMP",
  "W",
  "RENDER",
  "HNT",
  "ORCA",
  "DRIFT",
  "KMNO",
  "MEW",
  "POPCAT",
  "Fartcoin",
  "JLP",
  "TNSR",
  "GRASS",
  "MOODENG",
  "USELESS",
  "LINK",
  "BNB",
  "HYPE",
  "XRP",
];
/** The base ticker of a tokenized share ("SPYx" → "SPY", "QQQon" → "QQQ"). */
const baseSymbol = (symbol: string) => symbol.replace(/(x|on)$/, "");

export function classify(verified: JupToken[], lst: JupToken[]) {
  const out: Record<string, JupToken[]> = {
    stablecoin: [],
    equity: [],
    commodity: [],
    etf: [],
    bluechips: [],
    lst: [],
  };
  for (const t of verified) {
    if (liquidity(t) < 1000) continue;
    if (TOKENIZED.test(t.name)) {
      if (COMMODITY.test(t.name) && !COMPANY.test(t.name))
        out.commodity.push(t);
      else if (FUND.test(t.name) || ETF_SYMBOLS.has(baseSymbol(t.symbol)))
        out.etf.push(t);
      else out.equity.push(t);
      continue;
    }
    if (METAL_SYMBOLS.has(t.symbol)) {
      out.commodity.push(t);
      continue;
    }
    const price = t.usdPrice ?? 0;
    if (
      price > 0.97 &&
      price < 1.03 &&
      /usd|dollar|\bdai\b|^cash$/i.test(`${t.symbol} ${t.name}`) &&
      !/wrapped|portal|saber|lend|strc|piggy/i.test(t.name)
    )
      out.stablecoin.push(t);
  }
  for (const symbol of BLUECHIP_SYMBOLS) {
    const best = verified
      .filter((t) => t.symbol === symbol)
      .sort((a, b) => liquidity(b) - liquidity(a))[0];
    if (best && liquidity(best) > 50_000) out.bluechips.push(best);
  }
  for (const t of lst)
    if (t.symbol !== "SOL" && liquidity(t) >= 10_000) out.lst.push(t);
  for (const list of Object.values(out))
    list.sort((a, b) => liquidity(b) - liquidity(a));
  return out;
}
