import Decimal from "decimal.js";
import { cardSol } from "./card-format";
import { toAtomic } from "./math";
import { RefusalError } from "./refusal";

export type Quote = "SOL" | "USDC";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Stablecoin mints (USDC, USDT, USDS,
 * PYUSD, USD1, USDe, USDG, FDUSD, EURC). EURC is a euro coin (about $1.12),
 * so the price band alone would miss it: the mint rule matters. */
export const STABLE_MINTS: ReadonlySet<string> = new Set([
  USDC_MINT,
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", // USDS
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", // USD1
  "DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT", // USDe
  "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", // USDG
  "9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u", // FDUSD
  "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", // EURC
]);

/** Copy of `BIG_CANDIDATES.exclude.stablecoins.symbols` (compared without
 * regard to case). */
export const STABLE_SYMBOLS: readonly string[] = [
  "USDC",
  "USDT",
  "USD1",
  "PYUSD",
  "USDS",
  "USDe",
  "USDG",
  "FDUSD",
  "EURC",
];
const STABLE_SYMBOL_SET: ReadonlySet<string> = new Set(
  STABLE_SYMBOLS.map((s) => s.toLowerCase()),
);

/** Price band (USDC per token) that counts as stable: copy of `BIG.stable`. */
export const STABLE_PRICE_MIN = 0.97;
export const STABLE_PRICE_MAX = 1.03;

export const QUOTE_DECIMALS: Readonly<Record<Quote, number>> = {
  SOL: 9,
  USDC: 6,
};
/** Short tag for amounts, and name for prose. */
export const QUOTE_TAG: Readonly<Record<Quote, string>> = {
  SOL: "SOL",
  USDC: "USD",
};
export const QUOTE_NAME: Readonly<Record<Quote, string>> = {
  SOL: "SOL",
  USDC: "USDC",
};

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** Stable-like: a known stablecoin MINT, OR a stablecoin SYMBOL (any case),
 * OR a price (USDC per token) inside 0.97-1.03. `mintOrSymbol` is tested
 * against both lists. The bot passes a price only at the admission of a new
 * dollar-world opening (`quoteStrictOfPool(..., { admitting: true })`). */
export function isStableLike(
  mintOrSymbol: string | undefined,
  price?: number,
): boolean {
  if (mintOrSymbol) {
    if (STABLE_MINTS.has(mintOrSymbol)) return true;
    if (STABLE_SYMBOL_SET.has(mintOrSymbol.toLowerCase())) return true;
  }
  return (
    finite(price) && price >= STABLE_PRICE_MIN && price <= STABLE_PRICE_MAX
  );
}

/** What the quote reads of a pool, in any shape the bot already has:
 * `Pool` / `Position.pool` (`x.mint`, `y.mint`, `price`), a `RangeFollowRule`
 * (`mintX`, `mintY`), an `OperationInput` (`tokenX`, `tokenY`). All optional:
 * a pool with a missing mint belongs to no world. */
export type QuotePoolLike = {
  x?: { mint?: string; symbol?: string };
  y?: { mint?: string; symbol?: string };
  mintX?: string;
  mintY?: string;
  tokenX?: string;
  tokenY?: string;
  /** Symbol of token_x (shapes that carry only mints). */
  symbolX?: string;
  /** Price of token_x in token_y (USDC per token in the dollar world). Read
   * only when judging with `admitting: true`. */
  price?: number;
};

/** How the world of a pool is judged.
 * - default (`admitting` false/absent): by MINTS and SYMBOL only, never by
 *   price. Everything already in the system (a position, a rule, an
 *   operation and its retries, the PnL, the history) is classified this way,
 *   so a token that wanders across the 0.97-1.03 band never changes world
 *   (a grid opened at $0.50 stays a dollar-world grid at $0.99).
 * - `admitting: true`: the ADMISSION of a NEW dollar-world opening
 *   additionally refuses a token_x priced inside the stable band. */
export interface QuoteJudging {
  admitting?: boolean;
}

export function quoteStrictOfPool(
  pool: QuotePoolLike,
  judging: QuoteJudging = {},
): Quote | undefined {
  const xMint = pool.x?.mint ?? pool.mintX ?? pool.tokenX;
  const yMint = pool.y?.mint ?? pool.mintY ?? pool.tokenY;
  if (!xMint || !yMint) return undefined;
  if (xMint === SOL_MINT || yMint === SOL_MINT) return "SOL";
  if (yMint !== USDC_MINT) return undefined;
  const symbol = pool.x?.symbol ?? pool.symbolX;
  if (
    isStableLike(xMint, judging.admitting ? pool.price : undefined) ||
    (symbol && isStableLike(symbol))
  )
    return undefined;
  return "USDC";
}

export function quoteOfPool(
  pool: QuotePoolLike,
  judging: QuoteJudging = {},
): Quote {
  return quoteStrictOfPool(pool, judging) ?? "SOL";
}

/** Quote of a stored record: absent = SOL. */
export const quoteOf = (r: { quote?: Quote }): Quote => r.quote ?? "SOL";

/** A follow rule's world: what it stored, else what its mints say. */
export function ruleQuote(rule: {
  quote?: Quote;
  mintX?: string;
  mintY?: string;
}): Quote {
  return rule.quote ?? quoteOfPool(rule);
}

/** An operation's world: what it stored (on itself or on its input), else what
 * the input's mints say. */
export function operationQuote(op: {
  quote?: Quote;
  input?: { quote?: Quote; tokenX?: string; tokenY?: string };
}): Quote {
  return op.quote ?? op.input?.quote ?? quoteOfPool(op.input ?? {});
}

/** An operation's world, reading everything it stored: its mark, its input's
 * pair, then the pool mints (and symbol) the build recorded in `details`. Mints
 * only, never the price. Used where an operation must be sorted into a world
 * after the fact (the history, the safety ledger). */
export function operationWorldOf(op: {
  quote?: Quote;
  input?: { quote?: Quote; tokenX?: string; tokenY?: string };
  details?: Record<string, unknown>;
}): Quote {
  if (operationQuote(op) === "USDC") return "USDC";
  const d = op.details ?? {};
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return quoteOfPool({
    tokenX: text(d.tokenX),
    tokenY: text(d.tokenY),
    symbolX: text(d.symbolX),
  });
}

export function assertStoredQuoteMatches(
  storedQuote: Quote | undefined,
  derivedQuote: Quote,
  what: string,
): void {
  const stored = storedQuote ?? "SOL";
  if (stored === derivedQuote) return;
  throw new RefusalError(
    "limit",
    `Moeda inconsistente em ${what}: está registrada como ${QUOTE_NAME[stored]}, mas a pool é ${QUOTE_NAME[derivedQuote]}. Nada foi alterado.`,
  );
}

const usdFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
/** An amount in its world. SOL: the panel's SOL text (`cardSol`, unchanged).
 * USDC: two decimals with the dot the rest of the panel and the bot write
 * numbers with, `$1,234.56` (negative: `−$1.00`, the panel's minus
 * sign). */
export function fmtQuoteAmount(quote: Quote, value: number): string {
  if (quote === "SOL") return cardSol(value);
  if (!Number.isFinite(value)) return "—";
  const text = usdFormat.format(Math.abs(value));
  return `${value < 0 && /[1-9]/.test(text) ? "−" : ""}$${text}`;
}

const usdFormatPt = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
/** A US$ amount for the notices written as prose, which keep their numbers
 * in pt-BR throughout ("$1.234,56", next to "0,00003 SOL" and "0,4%"):
 * the cards and the panel use fmtQuoteAmount. */
export function fmtUsdProse(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const text = usdFormatPt.format(Math.abs(value));
  return `${value < 0 && /[1-9]/.test(text) ? "−" : ""}$${text}`;
}

/** Atomic units (a decimal integer string) of ONE world's quote token: lamports
 * for SOL, millionths for USDC. The brand keeps the two apart in types. Every
 * cast to it (`quoteAtomic`, or `as QuoteAtomic<...>`) is grep-able and must be
 * reviewed: the value must really be in that world's units. */
export type QuoteAtomic<Q extends Quote> = string & { readonly __quote: Q };

/** The only sanctioned constructor of the brand: checks the text is a plain
 * non-negative integer. */
export function quoteAtomic<Q extends Quote>(_quote: Q, atomic: string) {
  if (!/^\d+$/.test(atomic))
    throw new Error("Quantidade atômica inválida: use um inteiro sem sinal.");
  return atomic as QuoteAtomic<Q>;
}

/** Decimal amount ("12.5") to the quote's atomic units, with `toAtomic`'s
 * rules: at most the quote's decimals (9 SOL, 6 USDC), nothing rounded. */
export function toQuoteAtomic<Q extends Quote>(
  quote: Q,
  decimal: string,
): QuoteAtomic<Q> {
  return quoteAtomic(quote, toAtomic(decimal, QUOTE_DECIMALS[quote]));
}

/** Atomic units back to a decimal string with no trailing zeros ("12.5"). */
export function fromQuoteAtomic<Q extends Quote>(
  quote: Q,
  atomic: QuoteAtomic<Q>,
): string {
  if (!/^\d+$/.test(atomic))
    throw new Error("Quantidade atômica inválida: use um inteiro sem sinal.");
  return new Decimal(atomic)
    .div(new Decimal(10).pow(QUOTE_DECIMALS[quote]))
    .toFixed();
}
