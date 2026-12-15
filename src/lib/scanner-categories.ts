import { poolMarketTokens } from "./pool-market";
import { SOL, USDC, USDT } from "./tokens";
import type { Pool } from "./types";

/** The scanner's tabs, in order. "degen" is the scanner as it always was
 * (its filters apply); the categories list the pools of a live token list;
 * "watchlist" lists the pools of the tokens starred in this browser. */
export const SCANNER_TABS = [
  { id: "watchlist", label: "Watchlist" },
  { id: "degen", label: "Degen" },
  { id: "stablecoin", label: "Stablecoin" },
  { id: "equity", label: "Equity" },
  { id: "commodity", label: "Commodity" },
  { id: "etf", label: "ETF" },
  { id: "bluechips", label: "Bluechips" },
  { id: "lst", label: "LST" },
] as const;
export type ScannerTab = (typeof SCANNER_TABS)[number]["id"];
export type ScannerCategory = Exclude<ScannerTab, "watchlist" | "degen">;

export const isScannerTab = (value: unknown): value is ScannerTab =>
  SCANNER_TABS.some((tab) => tab.id === value);
export const isScannerCategory = (value: unknown): value is ScannerCategory =>
  isScannerTab(value) && value !== "degen" && value !== "watchlist";

/** Most tokens a watchlist search names (the URL and the index's filter
 * stay small). */
export const WATCHLIST_LIMIT = 100;
/** Category tabs leave out pools with less liquidity than this (USD): a
 * pool nobody can trade is noise. The watchlist shows them all. */
export const CATEGORY_MIN_TVL = 1000;

const QUOTES = [SOL, USDC, USDT];
/** How a token list picks its pools. "all": every market token listed (a
 * category: PEPE-JitoSOL is not an LST pool). "any": one market token
 * listed is enough (the watchlist: a starred PEPE shows its PEPE-BONK pool
 * too). "within": both sides of the pair listed (Stablecoin: SOL-USD1
 * carries SOL's whole price, it is not a stable pool). */
export type TokenListMode = "all" | "any" | "within";

/** How each list tab picks its pools. */
export const tokenListMode = (tab: ScannerTab): TokenListMode =>
  tab === "watchlist" ? "any" : tab === "stablecoin" ? "within" : "all";

export function tokenListFilter(
  mints: readonly string[],
  mode: TokenListMode = "all",
) {
  if (!mints.length) return undefined;
  if (mode === "within") {
    const list = `[${mints.join(",")}]`;
    return `(token_x=${list} && token_y=${list})`;
  }
  const assets = mints.filter((mint) => !QUOTES.includes(mint));
  const quotes = QUOTES.filter((mint) => mints.includes(mint));
  const parts: string[] = [];
  if (assets.length) {
    const list = `[${assets.join(",")}]`;
    parts.push(`token_x=${list}`, `token_y=${list}`);
  }
  // A quote is a market token only against another quote (poolMarketTokens).
  for (const quote of quotes) {
    const others = `[${QUOTES.filter((mint) => mint !== quote).join(",")}]`;
    parts.push(
      `(token_x=${quote} && token_y=${others})`,
      `(token_y=${quote} && token_x=${others})`,
    );
  }
  return parts.length ? `(${parts.join(" || ")})` : undefined;
}

/** Whether `pool` belongs to the list `mints` under `mode`. */
export function matchesTokenList(
  pool: Pool,
  mints: ReadonlySet<string>,
  mode: TokenListMode = "all",
) {
  if (mode === "within")
    return (
      pool.x.mint !== pool.y.mint &&
      mints.has(pool.x.mint) &&
      mints.has(pool.y.mint)
    );
  const tokens = poolMarketTokens(pool);
  return mode === "any"
    ? tokens.some((token) => mints.has(token.mint))
    : tokens.every((token) => mints.has(token.mint));
}
