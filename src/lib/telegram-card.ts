import {
  PNL_MEMES,
  pnlMemeMood,
  shufflePnlMemes,
  type PnlMeme,
  type PnlMemeMood,
} from "./pnl-card-art";
import {
  openPnlShareModel,
  pnlShareModel,
  type PnlShareModel,
} from "./pnl-share-card";
import {
  REALIZED_UNVERIFIED,
  cycleUnproven,
  realizedExitPnl,
} from "./realized-exit-pnl";
import { SOL } from "./tokens";
import {
  escapeHtml,
  formatSignedPercent,
  formatSignedSol,
  formatSignedUsd,
} from "./telegram-format";
import type { TelegramMemeDeck } from "./telegram-store";
import type { Operation, Position } from "./types";

/** Telegram PnL card: the panel's share models and memes, pure. */
export const CARD_UNAVAILABLE = "Card indisponível no momento.";
export type CardUnit = "sol" | "usd";

function cardName(name: string, pair: string, mints: (string | undefined)[]) {
  const prefixed = mints.some(
    (mint) =>
      !!mint &&
      mint !== SOL &&
      name.toUpperCase().includes(mint.slice(0, 4).toUpperCase()),
  );
  return prefixed ? pair : name;
}
/** An open position's card (current PnL, the panel's model). */
export function openCardModel(
  position: Position,
  observedAt: string,
  pair: string,
): PnlShareModel {
  const model = openPnlShareModel(position, observedAt);
  return {
    ...model,
    name: cardName(model.name, pair, [
      position.pool.x.mint,
      position.pool.y.mint,
    ]),
  };
}
/** A closed position's card: the panel's model of the close (realized LP
 * PnL from the history); a Zap Out with verified receipts reports what
 * actually arrived instead (realizedExitPnl, like the bot's result),
 * `unverified` when its cycle is known to be unproven. */
export function closedCardModel(
  close: Operation,
  operations: Operation[],
  pair: string,
): PnlShareModel {
  const model = pnlShareModel(close, operations);
  const named = {
    ...model,
    name: cardName(model.name, pair, [
      close.details?.tokenX as string | undefined,
      close.details?.tokenY as string | undefined,
    ]),
  };
  const realized = realizedExitPnl(close, operations);
  if (!realized) return named;
  // The capital beside a realized PnL is the basis of its percentage: what
  // left the wallet in the opening and additions. The history's SOL basis
  // is often missing here (a follow move redeposits both tokens and the
  // history has no SOL price for it), which left the card showing "—".
  const deposits = named.depositsUsd ?? realized.basisUsd;
  return {
    ...named,
    pnlStatus: "ready",
    realized: true,
    ...(cycleUnproven(close) ? { unverified: true } : {}),
    sol: realized.sol,
    solPercent: realized.solPercent,
    // The dollar figure of every card: the SOL result at the exit's SOL
    // price, its percent the SOL one.
    usd:
      realized.solUsd !== undefined
        ? realized.sol * realized.solUsd
        : undefined,
    usdPercent: realized.solUsd !== undefined ? realized.solPercent : undefined,
    tvl: deposits,
    tvlSol: realized.basisSol ?? named.tvlSol,
  };
}
export const cardPnl = (model: PnlShareModel, unit: CardUnit) =>
  unit === "usd"
    ? { value: model.usd, percent: model.usdPercent }
    : { value: model.sol, percent: model.solPercent };
export const cardMood = (model: PnlShareModel, unit: CardUnit) =>
  pnlMemeMood(cardPnl(model, unit).value);
export function cardCaption(
  pair: string,
  model: PnlShareModel,
  unit: CardUnit,
) {
  const { value, percent } = cardPnl(model, unit);
  const amount =
    value === undefined || !Number.isFinite(value)
      ? undefined
      : unit === "usd"
        ? formatSignedUsd(value)
        : formatSignedSol(value);
  const shown =
    percent !== undefined && Number.isFinite(percent)
      ? formatSignedPercent(percent)
      : undefined;
  const text = amount
    ? `${amount}${shown ? ` (${shown})` : ""}`
    : (shown ?? "PnL —");
  const unverified =
    model.realized && model.unverified ? ` · ${REALIZED_UNVERIFIED}` : "";
  return `${escapeHtml(pair)} · ${escapeHtml(text)}${unverified}`;
}
/** Next meme of the chat's deck for this mood (a fresh shuffle, never the
 * last one shown, once it is used up). Neutral: none. */
export function drawMeme(
  deck: TelegramMemeDeck,
  mood: PnlMemeMood,
  random: () => number = Math.random,
): { meme?: PnlMeme; deck: TelegramMemeDeck } {
  if (mood === "neutral") return { deck };
  const valid = (id: string) =>
    PNL_MEMES.some((meme) => meme.id === id && meme.mood === mood);
  let ids = (deck[mood] ?? []).filter(valid);
  if (!ids.length)
    ids = shufflePnlMemes(random, deck.last, mood).map((meme) => meme.id);
  const [id, ...rest] = ids;
  return {
    meme: PNL_MEMES.find((meme) => meme.id === id),
    deck: { ...deck, [mood]: rest, last: id },
  };
}
/** Index of a meme in PNL_MEMES (its callback token); undefined = none. */
export const memeIndex = (meme?: PnlMeme) => {
  const index = meme ? PNL_MEMES.indexOf(meme) : -1;
  return index < 0 ? undefined : index;
};
