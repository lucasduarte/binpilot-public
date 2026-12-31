import { signOf } from "./display-format";
import Decimal from "decimal.js";
import { formatAge } from "./age-format";
import { binText } from "./auto-grid-trigger-view";
import { binPrice } from "./math";
import {
  formatTokenPrice,
  positionPriceRange,
  tokenPriceOfPoolPrice,
} from "./position-price-range";
import { tokenIsInverted, tokenSide } from "./token-side";
import type { Operation, Position } from "./types";

/** The FIXED MARK of the opening of ANY position: the active bin (and its
 * price) at which the bot opened it, drawn on the chart of the card as
 * "Abertura" and written in a line under it. It comes from what the bot
 * itself saved: the opening operation (`input.action === "open"`) of the
 * position, with `details.activeId` (the bin the plan was drawn at, the
 * `plannedActiveBin` of the logs), `details.price` (that bin's price, Y per X)
 * and when it was sent. A position opened outside the bot has no record and
 * so no mark: nothing is ever worked out or invented for it.
 *
 * Pure: no network, no store (the reading is position-opening-read.ts). */

export type OpeningMark = {
  /** The active bin of the opening. */
  bin: number;
  /** The pool's price there (Y per X in whole tokens), when it was recorded. */
  price?: number;
  /** When the opening was sent. */
  at?: string;
};

const isBin = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isPrice = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

/** The mark of an opening operation, or undefined when it is not the opening
 * of a position that landed or does not say the bin. The earliest send is the
 * moment; an operation that never sent anything has none (`createdAt` then). */
export function openingMarkFromOperation(
  op: Pick<Operation, "input" | "details"> &
    Partial<Pick<Operation, "createdAt" | "steps" | "status">>,
): OpeningMark | undefined {
  if (op.input?.action !== "open") return undefined;
  const steps = op.steps ?? [];
  // A plan that never sent or confirmed anything opened nothing.
  if (
    op.status !== "completed" &&
    !steps.some((step) => step.status === "confirmed")
  )
    return undefined;
  const bin = op.details?.activeId;
  if (!isBin(bin)) return undefined;
  const price = op.details?.price;
  const sent = steps
    .map((step) => step.submittedAt)
    .filter((v): v is string => typeof v === "string" && !!Date.parse(v))
    .sort()[0];
  const at =
    sent ??
    (op.createdAt && Date.parse(op.createdAt) ? op.createdAt : undefined);
  return {
    bin,
    ...(isPrice(price) ? { price } : {}),
    ...(at ? { at } : {}),
  };
}

/** The mark an Auto Grid dual rule carries (`openedBin`, `openedPrice`,
 * `openedAt`: written once, never rewritten). */
export function openingMarkOfRule(rule: {
  openedBin?: number;
  openedPrice?: number;
  openedAt?: string;
}): OpeningMark | undefined {
  if (!isBin(rule.openedBin)) return undefined;
  return {
    bin: rule.openedBin,
    ...(isPrice(rule.openedPrice) ? { price: rule.openedPrice } : {}),
    ...(rule.openedAt && Date.parse(rule.openedAt) > 0
      ? { at: rule.openedAt }
      : {}),
  };
}

/** The mark of a card: the dual's own when it has one, else the one the bot
 * saved for the position. Absent = no marker. */
export function openingMarkFor(
  fromRule: OpeningMark | undefined,
  saved: OpeningMark | undefined,
): OpeningMark | undefined {
  return fromRule ?? saved;
}

/** Where the opening is against the shown range, in the token's price (an
 * inverted pool's top bin is its lowest price, token-side.ts). */
export type OpeningSide = "inside" | "below" | "above";

export type OpeningView = {
  bin: number;
  side: OpeningSide;
  priceText?: string;
  /** The same price as the pool says it (Y per X), to read a market cap at. */
  poolPrice?: number;
  /** How far the price of the token is now from the opening, in %
   * (positive: above where it opened); absent when it cannot be told. */
  changePercent?: number;
  /** "atual +4,2% acima", "atual −3,1% abaixo", "atual no mesmo bin". */
  changeText: string;
  /** The line under the chart. */
  line: string;
  /** Long and short chart labels, and the tooltip / accessible name. */
  label: string;
  shortLabel: string;
  title: string;
};

const signed = (value: number) => {
  const text = Math.abs(value).toFixed(Math.abs(value) < 1 ? 2 : 1);
  return `${signOf(value, text)}${text}%`;
};

/** How the price of the TOKEN moved between two bins of the pool, in %. The
 * pool's price is Y per X: where SOL is X (an inverted pool) the token gets
 * dearer as the bin price falls, so the move is the inverse. */
export function openingChangePercent(
  position: Pick<Position, "pool" | "activeId"> &
    Partial<Pick<Position, "quote">>,
  bin: number,
): number | undefined {
  const { binStep } = position.pool;
  if (
    !isBin(bin) ||
    !isBin(position.activeId) ||
    !(Number.isSafeInteger(binStep) && binStep > 0)
  )
    return undefined;
  const ratio = new Decimal(1)
    .plus(new Decimal(binStep).div(10_000))
    .pow(position.activeId - bin);
  const token = tokenIsInverted(position.pool)
    ? new Decimal(1).div(ratio)
    : ratio;
  const value = token.minus(1).mul(100).toNumber();
  return Number.isFinite(value) ? value : undefined;
}

/** What the card says of a mark: the line, the chart labels and the tooltip.
 * The unit is the range's (US$ in the dollar world, SOL in the SOL one, the Y
 * token otherwise) and the direction is the TOKEN's price, whatever way the
 * pool lists the pair. */
export function openingView(
  position: Pick<
    Position,
    "pool" | "activeId" | "minBin" | "maxBin" | "address"
  > &
    Partial<Pick<Position, "quote">>,
  mark: OpeningMark,
  now?: number,
): OpeningView {
  const side: OpeningSide = tokenSide(
    position.pool,
    mark.bin < position.minBin
      ? "below"
      : mark.bin > position.maxBin
        ? "above"
        : "inside",
  );
  const shape = { ...position, minBin: mark.bin, maxBin: mark.bin };
  const range = positionPriceRange(shape);
  let poolPrice = mark.price;
  if (poolPrice === undefined) {
    try {
      const { binStep, x, y } = position.pool;
      poolPrice = binPrice(mark.bin, binStep, x.decimals, y.decimals);
    } catch {
      poolPrice = undefined;
    }
  }
  const tokenPrice =
    poolPrice === undefined
      ? undefined
      : tokenPriceOfPoolPrice(position, poolPrice);
  const priceText =
    range && tokenPrice !== undefined
      ? formatTokenPrice(range, tokenPrice)
      : undefined;
  const changePercent = openingChangePercent(position, mark.bin);
  const changeText =
    changePercent === undefined
      ? "atual: não deu para calcular"
      : position.activeId === mark.bin
        ? "atual no mesmo bin"
        : `atual ${signed(changePercent)} ${changePercent < 0 ? "abaixo" : "acima"}`;
  const where = priceText ? `preço ${priceText}` : `bin ${binText(mark.bin)}`;
  const age = mark.at && now !== undefined ? formatAge(mark.at, now) : "—";
  const outside =
    side === "inside"
      ? ""
      : side === "below"
        ? " · abertura abaixo da faixa de hoje"
        : " · abertura acima da faixa de hoje";
  return {
    bin: mark.bin,
    side,
    ...(priceText ? { priceText } : {}),
    ...(poolPrice !== undefined ? { poolPrice } : {}),
    ...(changePercent !== undefined ? { changePercent } : {}),
    changeText,
    line: `Abertura: ${where} · ${changeText}`,
    label: priceText
      ? `abertura · ${where} · bin ${binText(mark.bin)}`
      : `abertura · ${where}`,
    shortLabel: `abertura · bin ${binText(mark.bin)}`,
    title:
      [
        `Abertura da posição · bin ${binText(mark.bin)}`,
        priceText ? `preço ${priceText}` : undefined,
        mark.at && age !== "—" ? `há ${age}` : undefined,
        changeText,
        "marca fixa: não muda com rebalanceamentos nem com a faixa",
      ]
        .filter(Boolean)
        .join(" · ") + outside,
  };
}
