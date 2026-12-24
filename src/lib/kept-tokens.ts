import Decimal from "decimal.js";
import { SAME_MOMENT_SLOTS } from "./slot-time";
import { SOL } from "./tokens";
import { isSweepMint, keepSymbol, sweepAlwaysProtected } from "./keep-mints";
import type { LedgerEvent, Operation, OperationInput } from "./types";

/** Tokens an exit withdraws and does not sell (the owner's "🔒 Não vender").
 *
 * The owner's list lives in its own record per wallet (keep-list.ts),
 * whoever is paired in Telegram. An exit does not read
 * it while it runs: the list is copied into the operation (`input.keepMints`)
 * once, when the plan is built (manual Zap Out, "Coletar + vender") or when
 * the trigger fires (TP/SL), and that copy is what the review shows, what
 * the review hash covers and what holds until the end. Marking or unmarking
 * a token later changes nothing in an exit already planned or under way.
 *
 * A token is its MINT. SOL (the destination of every sale) and the stables
 * are never kept this way, whatever a record says. An operation without the
 * copy (older than this rule) sells everything, as it always did. Pure: no
 * I/O (the reader of the list is owner-keep-list.ts). */

export const KEPT_BY_OWNER = "você marcou para não vender";

/** The list as an operation carries it: valid mints, one of each, sorted,
 * without SOL and the stables. Undefined when nothing is left. */
export function keepDecision(mints: Iterable<unknown>): string[] | undefined {
  const list = [
    ...new Set(
      [...mints].filter(
        (mint): mint is string =>
          isSweepMint(mint) && !sweepAlwaysProtected(mint),
      ),
    ),
  ].sort();
  return list.length ? list : undefined;
}
/** The input of a plan with the decision of this instant written on it (or
 * with none: a decision never comes from whoever asked for the plan). Only
 * an exit that sells carries one. */
export function withKeepDecision<T extends OperationInput>(
  input: T,
  mints: Iterable<unknown>,
): T {
  const rest = { ...input };
  delete rest.keepMints;
  const sells =
    !!input.zapOut && (input.action === "close" || input.action === "claim");
  const decision = sells ? keepDecision(mints) : undefined;
  return decision ? { ...rest, keepMints: decision } : rest;
}
/** The mints this operation keeps: only what is written on it, checked
 * again at every read (a record never makes SOL or a stable "kept"). */
export function keptMints(op: { input: OperationInput }): Set<string> {
  const { input } = op;
  if (
    !input.zapOut ||
    (input.action !== "close" && input.action !== "claim") ||
    !Array.isArray(input.keepMints)
  )
    return new Set();
  return new Set(keepDecision(input.keepMints));
}
export const keepsMint = (op: { input: OperationInput }, mint: string) =>
  keptMints(op).has(mint);

/** A kept token's name: the plan's ticker of the pool's token, else the
 * given one, else the short mint. Never the mint-prefix a preview carries. */
export function keptName(
  op: Pick<Operation, "details"> | { details?: undefined },
  mint: string,
  tickers: Readonly<Record<string, string | undefined>> = {},
) {
  const details = op.details;
  const planned =
    details?.tokenX === mint
      ? details.symbolX
      : details?.tokenY === mint
        ? details.symbolY
        : undefined;
  return keepSymbol(planned || tickers[mint], mint);
}
/** A token amount for a phone, written as every other number of the bot
 * ("1,234.5"): cut (never rounded up to more than there is), at most six
 * decimals. */
export function keptAmount(amount: string) {
  if (!/^\d+(\.\d+)?$/.test(amount)) return "";
  const [whole, fraction = ""] = amount.split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  if (/^0+$/.test(whole) && !kept)
    return /[1-9]/.test(fraction) ? "<0.000001" : "0";
  const grouped = whole
    .replace(/^0+(?=\d)/, "")
    .replace(/\B(?=(\d{3})+$)/g, ",");
  return kept ? `${grouped}.${kept}` : grouped;
}
const units = (atomic: string, decimals: number) =>
  new Decimal(atomic).div(new Decimal(10).pow(decimals)).toFixed();
const estimateText = (sol?: string, quote?: "USDC") => {
  const value = Number(sol);
  return sol !== undefined && Number.isFinite(value) && value > 0
    ? ` · vale ≈ ${quote === "USDC" ? `$${value.toFixed(2)}` : `${value.toFixed(value >= 1 ? 2 : 4)} SOL`} (estimativa)`
    : "";
};

export type KeptRow = {
  mint: string;
  symbol: string;
  /** Token units; absent when the plan has no amount for it yet. */
  amount?: string;
  /** Its value at the reference price of the withdrawal (an estimate), in
   * the exit's output unit: SOL, or US$ when `quote` is "USDC". */
  estimatedSol?: string;
  /** Dollar world only: `estimatedSol` is in US$. */
  quote?: "USDC";
};
/** What the plan of an exit keeps, for its review: the tokens of the pool
 * (and the rewards the preview read) that are written on it, with the
 * amount the preview read. */
export function plannedKept(
  op: Pick<Operation, "input" | "details" | "exitPreview">,
  tickers: Readonly<Record<string, string | undefined>> = {},
): KeptRow[] {
  const keep = keptMints(op);
  if (!keep.size) return [];
  const preview = op.exitPreview?.tokens ?? [];
  const mints = [
    ...new Set([
      ...[op.details?.tokenX, op.details?.tokenY].filter(
        (mint): mint is string => typeof mint === "string",
      ),
      ...preview.map((token) => token.mint),
    ]),
  ].filter((mint) => keep.has(mint));
  return mints.map((mint) => {
    const row = preview.find((token) => token.mint === mint);
    return {
      mint,
      symbol: keptName(op, mint, tickers),
      ...(row ? { amount: units(row.amountAtomic, row.decimals) } : {}),
    };
  });
}
/** Nothing of this exit is converted: its plan keeps every token it
 * withdraws that is not already SOL. */
export function keepsEverything(
  op: Pick<Operation, "input" | "details" | "exitPreview">,
) {
  const keep = keptMints(op);
  const tokens = op.exitPreview?.tokens ?? [];
  return (
    tokens.some((token) => keep.has(token.mint)) &&
    tokens.every((token) => token.status === "native" || keep.has(token.mint))
  );
}
/** What a trigger says it is doing, on the rule and in its notice. */
export const exitStartText = (
  op: Pick<Operation, "input" | "details" | "exitPreview"> &
    Partial<Pick<Operation, "quote">>,
) =>
  keepsEverything(op)
    ? "Retirando a liquidez, sem converter: o que você marcou para não vender fica na carteira."
    : `Retirando a liquidez e convertendo para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}.`;
/** What the exit did keep, from its record (sized from the receipts). */
export function recordedKept(
  op: Pick<Operation, "input" | "details" | "zapOut"> &
    Partial<Pick<Operation, "quote">>,
  tickers: Readonly<Record<string, string | undefined>> = {},
): KeptRow[] {
  const keep = keptMints(op);
  const quote = (op.quote ?? op.input.quote) === "USDC" ? "USDC" : undefined;
  return (op.zapOut?.kept ?? [])
    .filter((token) => keep.has(token.mint))
    .map((token) => ({
      mint: token.mint,
      symbol: keptName(op, token.mint, tickers),
      amount: token.amount,
      ...(token.estimatedSol !== undefined
        ? { estimatedSol: token.estimatedSol }
        : {}),
      ...(quote && token.estimatedSol !== undefined
        ? { quote: "USDC" as const }
        : {}),
    }));
}
/** "📌 1,234 ALFA fica na carteira (você marcou para não vender)". */
export const keptLine = (row: KeptRow) => {
  const amount = row.amount === undefined ? "" : keptAmount(row.amount);
  return `📌 ${amount ? `${amount} ` : ""}${row.symbol} fica na carteira (${KEPT_BY_OWNER})${estimateText(row.estimatedSol, row.quote)}`;
};
/** The lines of a review, a trigger notice or a result: what the record
 * kept once it is sized, what the plan keeps before that. */
export function keptLines(
  op: Pick<Operation, "input" | "details" | "exitPreview" | "zapOut"> &
    Partial<Pick<Operation, "quote">>,
  tickers: Readonly<Record<string, string | undefined>> = {},
) {
  const recorded = recordedKept(op, tickers);
  return (
    recorded.length || op.zapOut?.version === 2
      ? recorded
      : plannedKept(op, tickers)
  ).map(keptLine);
}

/** The value in SOL of `amount` units of `mint` at the reference price the
 * withdrawal's own receipts carry (the latest one with evidence for both
 * the token and SOL, read near its slot). Undefined without it. */
export function estimateKeptSol(
  events: readonly LedgerEvent[],
  mint: string,
  amount: string,
  /** The world's output: absent/"SOL" = the value in SOL (as ever); "USDC" =
   * the value in US$ (the token's own USD price: USDC counts as $1). */
  quote?: "SOL" | "USDC",
): string | undefined {
  const price = (event: LedgerEvent, of: string) => {
    const quote = event.pricesAtExecution?.[of];
    return quote &&
      event.slot &&
      Math.abs(event.slot - quote.blockId) <= SAME_MOMENT_SLOTS &&
      Number.isFinite(quote.usd) &&
      quote.usd > 0
      ? new Decimal(quote.usd)
      : undefined;
  };
  let value: Decimal | undefined;
  for (const event of [...events].sort(
    (a, b) => (a.slot ?? 0) - (b.slot ?? 0),
  )) {
    const token = price(event, mint);
    if (quote === "USDC") {
      if (token) value = token;
      continue;
    }
    const sol = price(event, SOL);
    if (token && sol) value = token.div(sol);
  }
  try {
    const total = value?.mul(amount);
    return total?.isFinite() && total.gte(0)
      ? total.toDecimalPlaces(9, Decimal.ROUND_DOWN).toFixed()
      : undefined;
  } catch {
    return undefined;
  }
}
