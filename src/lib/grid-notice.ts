import { cardPrice } from "./card-format";
import { tokenIsInverted } from "./token-side";

/** The short words of the Auto Grid's and the Auto Grid dual's rebalances and
 * moves (Telegram's `headline`, notify.ts): one line, pt-BR numbers, no bin
 * ids. Which way it went is the TOKEN's price (an inverted pool, SOL as X,
 * reads the other way round: token-side.ts), and the percent is the move of
 * that price since the last reference. Pure. */

export type NoticeWay = "up" | "down";
type Sides = { x: { mint: string }; y: { mint: string } };

const ptFormats = new Map<string, Intl.NumberFormat>();
const pt = (value: number, options: Intl.NumberFormatOptions) => {
  const key = JSON.stringify(options);
  let format = ptFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat("en-US", options);
    ptFormats.set(key, format);
  }
  return format.format(value);
};

/** "0,0412", "1,61", "1.234", "0,0₅123" (the card's subscript zeros). */
export function ptPrice(value: number) {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (value < 0.01) return cardPrice(value);
  return value >= 1000
    ? pt(value, { maximumFractionDigits: 0 })
    : pt(value, { maximumSignificantDigits: 4 });
}
/** "+2,5%", "−5,1%", "0%". */
export function ptSignedPercent(value: number) {
  if (!Number.isFinite(value)) return undefined;
  const text = pt(Math.abs(value), { maximumFractionDigits: 1 });
  return `${/[1-9]/.test(text) ? (value < 0 ? "−" : "+") : ""}${text}%`;
}
/** "+0,0123 SOL", "−0,5 SOL", "+$1,50". */
export function ptSignedAmount(value: number, quote: "SOL" | "USDC") {
  if (!Number.isFinite(value)) return undefined;
  const text = pt(Math.abs(value), {
    ...(quote === "USDC"
      ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
      : { maximumFractionDigits: 4 }),
  });
  const sign = /[1-9]/.test(text) ? (value < 0 ? "−" : "+") : "";
  return quote === "USDC" ? `${sign}$${text}` : `${sign}${text} SOL`;
}

/** The pool price (Y per X, whole tokens) at `bin`. */
export const poolBinPrice = (
  bin: number,
  binStep: number,
  decimalsX: number,
  decimalsY: number,
) => Math.pow(1 + binStep / 10_000, bin) * Math.pow(10, decimalsX - decimalsY);

/** What a rebalance or move says of the price: the way the token's price went
 * from the last reference, its price now and the percent since it. */
export type PriceMove = {
  way?: NoticeWay;
  /** "0,0412 SOL" / "$4,26" (absent: not known). */
  priceText?: string;
  /** "−5,1%" (absent: the same bin, or not known). */
  percentText?: string;
};

const quoteUnit = (price: string, quote: "SOL" | "USDC") =>
  quote === "USDC" ? `$${price}` : `${price} SOL`;

/** From the bins (the reference before and after) and the pool's price at the
 * new one (the pool's Y per X); `pool` flips both for an inverted pool. */
export function priceMove(input: {
  fromBin?: number;
  toBin: number;
  binStep?: number;
  /** The pool's price at `toBin` (Y per X), if known. */
  poolPrice?: number;
  quote: "SOL" | "USDC";
  pool?: Sides;
}): PriceMove {
  const inverted = input.pool ? tokenIsInverted(input.pool) : false;
  const delta = input.fromBin === undefined ? 0 : input.toBin - input.fromBin;
  const binWay: NoticeWay | undefined =
    delta > 0 ? "up" : delta < 0 ? "down" : undefined;
  const way: NoticeWay | undefined = !binWay
    ? undefined
    : inverted
      ? binWay === "up"
        ? "down"
        : "up"
      : binWay;
  const step =
    input.binStep !== undefined && input.binStep > 0
      ? 1 + input.binStep / 10_000
      : undefined;
  const ratio =
    step !== undefined && delta !== 0
      ? Math.pow(step, inverted ? -delta : delta)
      : undefined;
  const tokenPrice =
    input.poolPrice !== undefined && input.poolPrice > 0
      ? inverted
        ? 1 / input.poolPrice
        : input.poolPrice
      : undefined;
  const price = tokenPrice !== undefined ? ptPrice(tokenPrice) : undefined;
  const percent =
    ratio !== undefined ? ptSignedPercent((ratio - 1) * 100) : undefined;
  return {
    ...(way ? { way } : {}),
    ...(price ? { priceText: quoteUnit(price, input.quote) } : {}),
    ...(percent ? { percentText: percent } : {}),
  };
}

export function priceTail(move: PriceMove) {
  if (!move.priceText && !move.percentText) return "";
  if (!move.priceText) return ` · ${move.percentText}`;
  return ` · preço ${move.priceText}${move.percentText ? ` (${move.percentText})` : ""}`;
}
export const WAY_EMOJI: Record<NoticeWay, string> = { up: "📈", down: "📉" };
const wayWords = (way: NoticeWay) =>
  way === "up" ? "para cima" : "para baixo";

export function rebalancedHeadline(move: PriceMove, manual = false) {
  return {
    emoji: move.way ? WAY_EMOJI[move.way] : "🔄",
    text: `rebalanceou${move.way ? ` ${wayWords(move.way)}` : ""}${manual ? " (pedido por você)" : ""}${priceTail(move)}`,
  };
}
export function movedHeadline(way: NoticeWay, move: PriceMove) {
  return {
    emoji: way === "up" ? "⏫" : "⏬",
    text: `moveu a faixa ${wayWords(way)}${priceTail(move)}`,
  };
}
/** The rebalance left one side undone and finished it later. */
export function completedHeadline(move: PriceMove) {
  return {
    emoji: "✅",
    text: `: rebalanceamento completo${priceTail(move)}`,
  };
}
/** The full sentence for the other channels (webhook, Discord, history). */
export const headlineTitle = (name: string, headline: { text: string }) =>
  `${name}${headline.text.startsWith(":") ? "" : " "}${headline.text}`;
