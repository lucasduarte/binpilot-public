import Decimal from "decimal.js";
import { currentLanguage } from "./i18n";
import { z } from "zod";
import { positionMetrics } from "./position-monitor";
import { solPriceOf } from "./position-capital";
import { USDC_MINT } from "./quote";
import type {
  ClosedPositionPnl,
  EntryCurrency,
  EntryView,
  Operation,
  Position,
} from "./types";

/** "Entrada": the money you say you really put in a position (e.g. what you
 * had before buying the token outside the bot and opening),
 * optional, per wallet and position, in US$ or SOL. With it, the position's
 * PnL on every screen (panel and bot, open and closed) is "Meu capital −
 * Entrada" in the entry's currency, and both figures stay in sight:
 * "Entrada (informada) $2,000.00 · colocado (calculado) $1,982.00".
 *
 * DISPLAY ONLY. The entry is laid over the reads the panel and the bot show
 * the owner (`applyEntry`, `applyClosedEntry`), never over what the engine
 * reads: TP/SL, the realized-loss breaker, the PnL alerts and every other
 * automation keep the calculated base, which stays in `entry.calculated`.
 * Unset: every object is exactly as it was (no key added).
 *
 * Conversions: the PnL is in the position's world (SOL, or US$ for a dollar
 * pool). An entry in the other currency is converted with the SOL price the
 * PnL itself is valued at (the same one "Meu capital" in US$ uses), and the
 * view carries that price (`solUsd`) so the screens say so. Without such a
 * price nothing is mixed: the PnL stays the calculated one (`no-price`).
 *
 * Pure (no I/O, no clock), light enough for the panel. The store is
 * position-entry-store.ts. */

export const ENTRY_KIND = "position-entry";
/** Highest amount accepted (either currency). */
export const ENTRY_MAX = 1_000_000_000;

export type StoredEntry = {
  /** Decimal text, as typed (normalized), above zero. */
  amount: string;
  currency: EntryCurrency;
  setAt: string;
  /** The pool, only to tell the owner which position it was. */
  pool?: string;
};
/** One record per wallet: its entries by position address. */
export type EntryBook = { entries: Record<string, StoredEntry> };

/** Why a typed amount was refused (said to the owner as is). */
export const ENTRY_AMBIGUOUS =
  "Valor ambíguo: use 2000, 2.000 ou 2.000,50 (vírgula = decimal; 2,000 pode ser 2 ou 2 mil).";
/** A stored amount as the text of the entry field: one the typing parser
 * reads back as the same number. A stored "12.345" (12 and 345 thousandths)
 * typed like that is twelve thousand in pt-BR: it goes as "12.3450". */
export function entryFieldText(amount: number | string) {
  const text = String(amount);
  return /^[1-9]\d{0,2}\.\d{3}$/.test(text) ? `${text}0` : text;
}
export const ENTRY_INVALID = `Valor inválido: informe um número acima de zero (até ${ENTRY_MAX.toLocaleString("pt-BR")}).`;
export const ENTRY_OTHER_CURRENCY =
  "Moeda não aceita: a Entrada é só em USD ou SOL (R$ e outras não). Informe o valor em USD ou SOL.";
const mismatch = (chosen: EntryCurrency) =>
  `O valor diz ${chosen === "usd" ? "SOL" : "USD"}, mas a Entrada escolhida é em ${chosen === "usd" ? "USD" : "SOL"}: envie só o número.`;

/** An amount as the owner types it, pt-BR only: "2.000" and "1.500" are
 * thousands (a dot followed by groups of exactly 3 digits), "2.000,50" is
 * 2000.5, "2,5" is 2.5, "12.5" is 12.5; "2,000.50", as the app writes it,
 * is 2000.5 too (no other reading). In English "2.000" may be 2: refused as
 * well. A comma before exactly 3 digits
 * ("2,000", "1,234,567") is the US way, which reads as a decimal here:
 * refused, never guessed. A currency other than US$/USD/SOL (R$, €, …) is
 * refused, never saved as US$; one that differs from `currency` too. */
export function readEntryAmount(
  raw: string,
  currency?: EntryCurrency,
): { amount: string } | { error: string } {
  let text = raw.trim().replace(/\s+/g, " ");
  let named: EntryCurrency | undefined;
  const prefix = /^(US\$|USD|\$)\s*/i.exec(text);
  if (prefix) {
    named = "usd";
    text = text.slice(prefix[0].length);
  }
  const suffix = /\s*(US\$|USD|SOL)$/i.exec(text);
  if (suffix) {
    const said: EntryCurrency = /SOL/i.test(suffix[1]) ? "sol" : "usd";
    if (named && named !== said) return { error: ENTRY_INVALID };
    named = said;
    text = text.slice(0, -suffix[0].length);
  }
  text = text.replace(/\s/g, "");
  if (!/^\d[\d.,]*$/.test(text))
    return {
      error: /[^\d.,\s+-]/.test(text) ? ENTRY_OTHER_CURRENCY : ENTRY_INVALID,
    };
  if (currency && named && named !== currency)
    return { error: mismatch(currency) };
  const grouped = (integer: string, sep: string) =>
    new RegExp(`^[1-9]\\d{0,2}(\\${sep}\\d{3})+$`).test(integer);
  const dots = text.split(".").length - 1;
  const commas = text.split(",").length - 1;
  let plain: string;
  // The form the app writes: commas by 3, then a dot and the cents.
  if (/^[1-9]\d{0,2}(,\d{3})+\.\d{1,2}$/.test(text))
    plain = text.split(",").join("");
  else if (commas > 1) return { error: ENTRY_AMBIGUOUS };
  else if (commas) {
    // The one comma is the decimal separator; dots before it group by 3.
    const [integer, fraction] = text.split(",");
    if (dots && !grouped(integer, ".")) return { error: ENTRY_INVALID };
    // "2,000": the US thousands, a decimal in pt-BR.
    if (!dots && /^\d{3}$/.test(fraction) && /^[1-9]\d{0,2}$/.test(integer))
      return { error: ENTRY_AMBIGUOUS };
    plain = `${integer.split(".").join("")}.${fraction}`;
  } else if (dots) {
    if (dots === 1 && grouped(text, ".") && currentLanguage() === "en")
      return { error: ENTRY_AMBIGUOUS };
    if (grouped(text, ".")) plain = text.split(".").join("");
    else if (dots === 1) plain = text;
    else return { error: ENTRY_INVALID };
  } else plain = text;
  if (!/^\d+(\.\d{1,9})?$/.test(plain)) return { error: ENTRY_INVALID };
  const value = new Decimal(plain);
  if (!value.gt(0) || value.gt(ENTRY_MAX)) return { error: ENTRY_INVALID };
  return { amount: value.toFixed() };
}

/** readEntryAmount's amount, or undefined when refused. */
export function parseEntryAmount(
  raw: string,
  currency?: EntryCurrency,
): string | undefined {
  const read = readEntryAmount(raw, currency);
  return "amount" in read ? read.amount : undefined;
}

/** The canonical amount parseEntryAmount returns, stored and sent to the
 * API: a plain decimal, "." as the decimal point, no thousands ("1.234" is
 * 1.234, never 1234). Typed text is parsed where it is typed, never here. */
export const isCanonicalEntryAmount = (v: string) =>
  /^\d+(\.\d{1,9})?$/.test(v) &&
  new Decimal(v).gt(0) &&
  new Decimal(v).lte(ENTRY_MAX) &&
  new Decimal(v).toFixed() === v;

/** The body of a change: a canonical amount (the panel parses what was
 * typed and sends this) and its currency, or null to clear. */
export const entryInputSchema = z
  .object({
    amount: z.string().max(32),
    currency: z.enum(["usd", "sol"]),
  })
  .strict()
  .refine((value) => isCanonicalEntryAmount(value.amount), {
    message: ENTRY_INVALID,
    path: ["amount"],
  });

/** The body of POST /api/terminal/position-entry. */
export const positionEntryBodySchema = z
  .object({
    pool: z.string().max(44),
    position: z.string().max(44),
    entry: entryInputSchema.nullable(),
  })
  .strict();

/** What the panel's field sends: the typed text parsed here, in the
 * browser, into the canonical amount (or why it is refused). */
export function typedEntry(
  text: string,
  currency: EntryCurrency,
): { amount: string; currency: EntryCurrency } | { error: string } | undefined {
  if (!text.trim()) return undefined;
  const read = readEntryAmount(text, currency);
  return "error" in read ? read : { amount: read.amount, currency };
}

const storedSchema = z.object({
  amount: z.string().refine(isCanonicalEntryAmount),
  currency: z.enum(["usd", "sol"]),
  setAt: z.string(),
  pool: z.string().optional(),
});
/** A stored book, keeping only the entries that read well (a bad one is
 * dropped, never a reason to fail the read). */
export function readBook(value: unknown): EntryBook {
  const entries: Record<string, StoredEntry> = {};
  const raw =
    value && typeof value === "object"
      ? (value as { entries?: unknown }).entries
      : undefined;
  if (raw && typeof raw === "object")
    for (const [address, entry] of Object.entries(raw)) {
      const parsed = storedSchema.safeParse(entry);
      if (parsed.success) entries[address] = parsed.data;
    }
  return { entries };
}

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown): value is number => known(value) && value > 0;

function safePrice(position: Position) {
  try {
    const m = positionMetrics(position);
    return solPriceOf(position, m.valueSol, m.feesSol);
  } catch {
    return solPriceOf(position, position.valueSol, position.feesSol);
  }
}

type PnlLike = {
  status: "ready" | "partial" | "unavailable";
  usd?: number;
  sol?: number;
  usdPercent?: number;
  solPercent?: number;
  depositsUsd?: number;
  depositsSol?: number;
};

/** The core: the PnL `pnl` re-based on the entry. `dollar`: the PnL is in
 * US$ only. `price`: US$ per SOL the PnL's dollars are valued at (undefined:
 * unknown). Returns the fields to replace, or the reason it was not. */
function rebase(
  pnl: PnlLike,
  entry: StoredEntry,
  dollar: boolean,
  price: number | undefined,
):
  | {
      status: "applied";
      fields: Partial<PnlLike>;
      placed: number;
      solUsd?: number;
    }
  | { status: "no-price" | "no-base"; placed?: number } {
  const amount = Number(entry.amount);
  const usdEntry = entry.currency === "usd";
  if (pnl.status === "unavailable") return { status: "no-base" };
  const solBase =
    !dollar && known(pnl.sol) && positive(pnl.depositsSol)
      ? { capital: pnl.depositsSol + pnl.sol, placed: pnl.depositsSol }
      : undefined;
  const usdBase =
    known(pnl.usd) && positive(pnl.depositsUsd)
      ? { capital: pnl.depositsUsd + pnl.usd, placed: pnl.depositsUsd }
      : undefined;
  if (solBase) {
    // The SOL world: the PnL is SOL, its dollars the SOL figures × price.
    const p = positive(price) ? price : undefined;
    const placed = usdEntry
      ? p
        ? solBase.placed * p
        : undefined
      : solBase.placed;
    if (usdEntry && !p) return { status: "no-price" };
    const entrySol = usdEntry ? amount / p! : amount;
    const sol = solBase.capital - entrySol;
    const solPercent = (sol / entrySol) * 100;
    return {
      status: "applied",
      placed: placed!,
      ...(usdEntry ? { solUsd: p } : {}),
      fields: {
        sol,
        solPercent,
        depositsSol: entrySol,
        // Without a price the dollars are unknown, never the SOL figure.
        usd: p ? sol * p : undefined,
        usdPercent: p ? solPercent : undefined,
        depositsUsd: p ? entrySol * p : undefined,
      },
    };
  }
  if (usdBase) {
    // The dollar world, or a SOL position whose PnL has only dollars.
    const p = positive(price) ? price : undefined;
    if (!usdEntry && !p) return { status: "no-price" };
    const entryUsd = usdEntry ? amount : amount * p!;
    const usd = usdBase.capital - entryUsd;
    return {
      status: "applied",
      placed: usdEntry ? usdBase.placed : usdBase.placed / p!,
      ...(usdEntry ? {} : { solUsd: p }),
      fields: {
        usd,
        usdPercent: (usd / entryUsd) * 100,
        depositsUsd: entryUsd,
      },
    };
  }
  return { status: "no-base" };
}

function view<P>(
  entry: StoredEntry,
  result: ReturnType<typeof rebase>,
  calculated: P,
): EntryView<P> {
  return {
    amount: Number(entry.amount),
    currency: entry.currency,
    status: result.status,
    ...(known(result.placed) ? { placed: result.placed } : {}),
    ...(result.status === "applied" && known(result.solUsd)
      ? { solUsd: result.solUsd }
      : {}),
    calculated,
  };
}

/** `position` as the owner's screens show it with `entry`: a new object (the
 * read itself is never touched); without an entry, the same object. */
export function applyEntry(
  position: Position,
  entry: StoredEntry | undefined,
): Position {
  if (!entry) return position;
  const pnl = position.entry?.calculated ?? position.pnl;
  if (!pnl)
    return {
      ...position,
      entry: {
        amount: Number(entry.amount),
        currency: entry.currency,
        status: "no-base",
      },
    };
  const dollar = position.quote === "USDC";
  // The dollar world converts only network costs with a SOL price: it is the
  // one it has (verified Jupiter SOL price).
  const price = dollar ? position.costSolUsd : safePrice(position);
  const result = rebase(pnl, entry, dollar, price);
  return {
    ...position,
    pnl: result.status === "applied" ? { ...pnl, ...result.fields } : pnl,
    entry: view(entry, result, pnl),
  };
}

/** A closed position's result with `entry`: "capital at close − Entrada".
 * Its dollars are the SOL result at the price the withdrawals were valued at,
 * so that price converts the entry. A new object; without an entry, the same
 * one. */
export function applyClosedEntry(
  pnl: ClosedPositionPnl,
  entry: StoredEntry | undefined,
): ClosedPositionPnl {
  if (!entry) return pnl;
  // Always from the calculated result (a result already re-based is
  // re-based again from its own calculated one, never stacked).
  const { entry: earlier, ...rest } = pnl;
  const calculated: Omit<ClosedPositionPnl, "entry"> =
    earlier?.calculated ?? rest;
  const dollar = calculated.quote === "USDC";
  const price = dollar
    ? undefined
    : known(calculated.usd) &&
        known(calculated.sol) &&
        Math.abs(calculated.sol) > 1e-6
      ? calculated.usd / calculated.sol
      : positive(calculated.withdrawalsUsd) &&
          positive(calculated.withdrawalsSol)
        ? calculated.withdrawalsUsd / calculated.withdrawalsSol
        : positive(calculated.depositsUsd) && positive(calculated.depositsSol)
          ? calculated.depositsUsd / calculated.depositsSol
          : undefined;
  const result = rebase(calculated, entry, dollar, price);
  return {
    ...calculated,
    ...(result.status === "applied" ? result.fields : {}),
    entry: view(entry, result, calculated),
  };
}

/** The entry's book over a list of positions (their reads untouched). */
export const applyEntries = (positions: Position[], book: EntryBook) =>
  positions.map((p) => applyEntry(p, book.entries[p.address]));

/** The PnL a rule judges by: the calculated one, whatever the entry. */
export function calculatedOf(position: Position): Position {
  const calculated = position.entry?.calculated;
  if (!position.entry) return position;
  const { entry: _drop, ...rest } = position;
  void _drop;
  return calculated ? { ...rest, pnl: calculated } : rest;
}

const dotted = (amount: number, min: number, max: number) =>
  new Intl.NumberFormat("en-US", {
    minimumFractionDigits: min,
    maximumFractionDigits: max,
  }).format(amount);
/** An Entrada amount, written as every other amount of the app:
 * "$2,000.00", "2.5 SOL". */
export const entryAmountText = (amount: number, currency: EntryCurrency) =>
  currency === "usd"
    ? `$${dotted(amount, 2, 2)}`
    : `${entryFieldText(dotted(amount, 0, amount !== 0 && Math.abs(amount) < 1 ? 6 : 4))} SOL`;

/** "Entrada (informada) $2,000.00 · colocado (calculado) $1,982.00",
 * plus the conversion or why the PnL did not change. */
export function entryLine(
  entry: Pick<
    EntryView<unknown>,
    "amount" | "currency" | "status" | "placed" | "solUsd"
  >,
) {
  const parts = [
    `Entrada (informada) ${entryAmountText(entry.amount, entry.currency)}`,
    `colocado (calculado) ${known(entry.placed) ? entryAmountText(entry.placed, entry.currency) : "—"}`,
  ];
  if (entry.status === "applied" && known(entry.solUsd))
    parts.push(`convertido a ${entryAmountText(entry.solUsd, "usd")}/SOL`);
  if (entry.status === "no-price")
    parts.push("sem preço do SOL: PnL calculado");
  if (entry.status === "no-base") parts.push("PnL sem base: calculado");
  return parts.join(" · ");
}

/** What TP/SL measures, said where it is set. */
export const ENTRY_TPSL_NOTE =
  "TP/SL usa a base calculada (colocado), não a Entrada informada.";

/** How long before the opening a purchase of the token by the bot counts
 * as the money of that opening. */
export const ENTRY_SUGGESTION_WINDOW_MS = 30 * 60_000;
/** The token deposited and the token bought agree within this share. */
const MATCH_TOLERANCE = 0.05;

export type EntrySuggestion = {
  amount: string;
  currency: "usd";
  /** "compra de $1,500.00 de TOKEN + $500.00 em USDC na abertura". */
  text: string;
};

const confirmedOpen = (op: Operation) =>
  op.input.action === "open" &&
  (op.status === "completed" ||
    (op.steps ?? []).some((step) => step.status === "confirmed"));

/** The bot's buy-token operations (engine-buy-token.ts `sweepId`). */
const BUY_TOKEN_SWEEP_PREFIX = "engine-control-buy-";

/** A mint's net change on the receipt of `op`'s confirmed steps (atomic),
 * as engine-buy-token.ts reads it; undefined while unread. */
function receiptDelta(op: Operation, mint: string): bigint | undefined {
  const confirmed = op.steps.filter(
    (step) => step.status === "confirmed" && step.signature,
  );
  if (!confirmed.length) return undefined;
  let total = 0n;
  for (const step of confirmed) {
    const event = op.events?.find((e) => e.signature === step.signature);
    if (!event) return undefined;
    for (const token of event.tokens)
      if (token.mint === mint) {
        if (!/^-?\d+$/.test(token.delta)) return undefined;
        total += BigInt(token.delta);
      }
  }
  return total;
}

/** The suggestion of an entry: the bot's own purchase of the position's
 * token with USDC (buy-token: a swap USDC → token) completed at most
 * ENTRY_SUGGESTION_WINDOW_MS before the position was opened by the bot, of
 * the amount the opening deposited (±5%), plus the USDC the opening
 * deposited beside it. Only in US$: an opening that also took SOL is not
 * summed (no mixing), and nothing is suggested. The owner confirms it;
 * nothing is saved from here. */
export function entrySuggestion(
  position: Pick<Position, "address" | "pool">,
  operations: readonly Operation[],
): EntrySuggestion | undefined {
  const open = operations.find(
    (op) => op.input.position === position.address && confirmedOpen(op),
  );
  if (!open) return undefined;
  const openedAt = Date.parse(open.createdAt);
  if (!Number.isFinite(openedAt)) return undefined;
  const { x, y } = position.pool;
  const sides = [
    { token: x, amount: open.input.amountX },
    { token: y, amount: open.input.amountY },
  ];
  // A dollar pool only: the other side of a SOL pool would be SOL, never
  // summed with dollars.
  const usdc = sides.find((side) => side.token.mint === USDC_MINT);
  const tokenSide = sides.find((side) => side.token.mint !== USDC_MINT);
  if (!usdc || !tokenSide) return undefined;
  const deposited = Number(tokenSide.amount ?? "0");
  if (!(deposited > 0)) return undefined;
  // Only the bot's own buy-token (engine-buy-token.ts plans it with this
  // sweep id), confirmed, with its receipt read: what was really received
  // and spent, never the quote.
  const buys = operations
    .filter(
      (op) =>
        op.input.action === "swap" &&
        op.status === "completed" &&
        op.input.inputMint === USDC_MINT &&
        op.input.outputMint === tokenSide.token.mint &&
        String(
          (op.details as { sweepId?: unknown } | undefined)?.sweepId ?? "",
        ).startsWith(BUY_TOKEN_SWEEP_PREFIX),
    )
    .filter((op) => {
      const at = Date.parse(op.createdAt);
      return (
        Number.isFinite(at) &&
        at <= openedAt &&
        openedAt - at <= ENTRY_SUGGESTION_WINDOW_MS
      );
    })
    .map((op) => ({
      received: receiptDelta(op, tokenSide.token.mint),
      spent: receiptDelta(op, USDC_MINT),
    }));
  if (
    !buys.length ||
    buys.some(
      (b) =>
        b.received === undefined ||
        b.received <= 0n ||
        b.spent === undefined ||
        b.spent >= 0n,
    )
  )
    return undefined;
  const bought = buys
    .reduce((sum, b) => sum.add(b.received!.toString()), new Decimal(0))
    .div(new Decimal(10).pow(tokenSide.token.decimals))
    .toNumber();
  if (!(bought > 0)) return undefined;
  if (Math.abs(deposited - bought) > bought * MATCH_TOLERANCE) return undefined;
  const spent = buys
    .reduce((sum, b) => sum.add((-b.spent!).toString()), new Decimal(0))
    .div(new Decimal(10).pow(usdc.token.decimals));
  const usdcIn = new Decimal(Number(usdc.amount) > 0 ? usdc.amount! : 0);
  const total = spent.add(usdcIn).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const symbol = tokenSide.token.symbol || "token";
  return {
    amount: total.toFixed(),
    currency: "usd",
    text: [
      `compra de ${entryAmountText(spent.toNumber(), "usd")} de ${symbol}`,
      ...(usdcIn.gt(0)
        ? [`${entryAmountText(usdcIn.toNumber(), "usd")} em USDC na abertura`]
        : []),
    ].join(" + "),
  };
}
