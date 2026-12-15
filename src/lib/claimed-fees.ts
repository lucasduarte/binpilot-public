import Decimal from "decimal.js";
import { pricedSide } from "./token-side";
import type { Operation } from "./types";


/** Raw amounts of the pool's real X and Y (never the mirrored view). */
export type ClaimedFees = { x: string; y: string };
/** How a notice names the pool's tokens. */
export type FeeTokens = {
  x: { mint: string; symbol: string; decimals: number };
  y: { mint: string; symbol: string; decimals: number };
};

const atomic = (value: unknown) => {
  const text = String(value ?? "");
  return /^\d+$/.test(text) ? BigInt(text) : 0n;
};

/** The operation's details of the fees its move collects (the build's own
 * amounts: what the position held in the bins it leaves). */
export const claimedFeeDetails = (
  fees: { x: { toString(): string }; y: { toString(): string } },
  decimals: { x: number; y: number },
) => ({
  claimedFeeXRaw: fees.x.toString(),
  claimedFeeYRaw: fees.y.toString(),
  claimedFeeDecimalsX: decimals.x,
  claimedFeeDecimalsY: decimals.y,
});

/** What a landed operation collected to the wallet; undefined when nothing.
 * A block of a wide Auto Grid says it in its own fields (only a rebuild's
 * block claims); a move, in claimedFeeDetails'. */
export function claimedFeesOf(
  op: Pick<Operation, "details"> | undefined,
): ClaimedFees | undefined {
  const d = op?.details;
  if (!d) return undefined;
  const block = d.reshapeMode === "grid-block";
  if (block && d.gridBlockClaimsFees !== true) return undefined;
  const x = atomic(block ? d.gridBlockFeesXRaw : d.claimedFeeXRaw);
  const y = atomic(block ? d.gridBlockFeesYRaw : d.claimedFeeYRaw);
  return x > 0n || y > 0n ? { x: x.toString(), y: y.toString() } : undefined;
}

/** Two collections added (an episode's blocks). */
export function addClaimedFees(
  a: ClaimedFees | undefined,
  b: ClaimedFees | undefined,
): ClaimedFees | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    x: (atomic(a.x) + atomic(b.x)).toString(),
    y: (atomic(a.y) + atomic(b.y)).toString(),
  };
}

/** The pool's tokens as the operation recorded them; undefined when it lacks
 * a symbol or the decimals. */
export function feeTokensOf(
  op: Pick<Operation, "details"> | undefined,
): FeeTokens | undefined {
  const d = op?.details;
  if (!d) return undefined;
  const decimals = (key: "X" | "Y") => {
    const value = Number(d[`claimedFeeDecimals${key}`] ?? d[`decimals${key}`]);
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const dx = decimals("X"),
    dy = decimals("Y");
  if (
    dx === undefined ||
    dy === undefined ||
    typeof d.tokenX !== "string" ||
    typeof d.tokenY !== "string"
  )
    return undefined;
  return {
    x: { mint: d.tokenX, symbol: String(d.symbolX || "token"), decimals: dx },
    y: { mint: d.tokenY, symbol: String(d.symbolY || "token"), decimals: dy },
  };
}

const amountFormats = new Map<string, Intl.NumberFormat>();
/** "1.5655", "0.000512", "1,234.5" (the panel's dot decimals). */
function amountText(value: Decimal) {
  const options: Intl.NumberFormatOptions = value.gte(1)
    ? { maximumFractionDigits: 4 }
    : { maximumSignificantDigits: 4 };
  const key = JSON.stringify(options);
  let format = amountFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat("en-US", options);
    amountFormats.set(key, format);
  }
  return format.format(value.toNumber());
}

export function claimedFeesWords(
  fees: ClaimedFees | undefined,
  tokens: FeeTokens | undefined,
): string | undefined {
  if (!fees || !tokens) return undefined;
  const side = (key: "x" | "y") => {
    const raw = atomic(fees[key]);
    if (raw <= 0n) return undefined;
    const value = new Decimal(raw.toString()).div(
      new Decimal(10).pow(tokens[key].decimals),
    );
    return `${amountText(value)} ${tokens[key].symbol}`;
  };
  // The token is what the pool prices; the other side is the SOL or USDC.
  const order: ("x" | "y")[] =
    pricedSide(tokens) === "y" ? ["x", "y"] : ["y", "x"];
  const parts = order.map(side).filter(Boolean);
  return parts.length
    ? `taxas para a carteira: ${parts.join(" + ")}`
    : undefined;
}

/** The same words of a landed operation (its own amounts and tokens). */
export const operationClaimedFeesWords = (
  op: Pick<Operation, "details"> | undefined,
) => claimedFeesWords(claimedFeesOf(op), feeTokensOf(op));

/** The line of a notice with details: "Taxas para a carteira: …" (none
 * when nothing was collected). */
export function claimedFeesLines(op: Pick<Operation, "details"> | undefined) {
  const words = operationClaimedFeesWords(op);
  return words
    ? [`T${words.slice(1)} (coletadas no movimento; nada vendido).`]
    : [];
}

/** A headline with the collected fees after it ("… · taxas para a carteira:
 * …"); the same headline when nothing was collected. */
export const withClaimedFees = <H extends { emoji: string; text: string }>(
  headline: H,
  words: string | undefined,
): H =>
  words ? { ...headline, text: `${headline.text} · ${words}` } : headline;
