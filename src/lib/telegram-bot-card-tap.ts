import type { CardAbout } from "./telegram-log";
import { logSwallowed } from "./diagnostic-log";
import { PNL_MEMES, type PnlMeme, type PnlMemeMood } from "./pnl-card-art";
import type { PnlShareModel } from "./pnl-share-card";
import {
  CARD_UNAVAILABLE,
  cardCaption,
  cardMood,
  cardPnl,
  closedCardModel,
  drawMeme,
  memeIndex,
  openCardModel,
  type CardUnit,
} from "./telegram-card";
import { errorText, pairName, shortAddress } from "./telegram-format";
import { cardKeyboard } from "./telegram-menu";
import {
  readMemeDeck,
  sameRef,
  saveMemeDeck,
  telegramRef,
} from "./telegram-store";
import { worldOf } from "./portfolio-world";
import { operationQuote } from "./quote";
import type { Operation, Pool } from "./types";
import type { CardTap } from "./telegram-bot-types";
import {
  CARD_PENDING,
  CARD_PENDING_MS,
  EDIT_RETRY_MAX_SECONDS,
  GONE,
  NO_WALLET,
  USDC_UNAVAILABLE,
} from "./telegram-bot-texts";
import { aboutArgs } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** The PnL card in the Telegram bot (telegram-bot.ts): "🖼 Card PnL" and
 * the buttons under a card. */

export function createBotCardTap(bot: BotContext) {
  const { d } = bot;
  // ---- PnL card ------------------------------------------------------------
  const random = d.random ?? Math.random;
  /** A pair from an operation's stored name, with real tickers. */
  async function operationPair(op: Operation) {
    const { name, tokenX, tokenY, symbolX, symbolY } = op.details ?? {};
    if (typeof name !== "string")
      return op.input.pool ? shortAddress(op.input.pool) : "DLMM";
    if (typeof tokenX !== "string" || typeof tokenY !== "string")
      return pairName({ name });
    const [pool] = await bot.withSymbols([
      {
        name,
        x: { mint: tokenX, symbol: typeof symbolX === "string" ? symbolX : "" },
        y: { mint: tokenY, symbol: typeof symbolY === "string" ? symbolY : "" },
      } as unknown as Pool,
    ]);
    return pairName(pool);
  }
  /** What a card shows: the open position now, or the latest completed
   * close of the position behind `ref` (with its realized PnL). */
  async function cardSubject(
    chatId: number,
    ref: string,
    closed: boolean,
  ): Promise<
    | {
        model: PnlShareModel;
        pair: string;
        about: CardAbout;
        /** A close of less than CARD_PENDING_MS ago: Meteora may not have
         * indexed it yet. */
        recentClose?: boolean;
      }
    | string
  > {
    const wallet = d.wallet();
    if (!wallet) return NO_WALLET;
    if (!closed) {
      const located = await bot.locate(chatId, ref);
      if (!located) return GONE;
      // The PnL card is a SOL/USD share image: not drawn for a dollar-world
      // position (its button is not offered; an old one is answered).
      if (worldOf(located.position) === "USDC") return USDC_UNAVAILABLE;
      const pair = pairName(located.position.pool);
      return {
        pair,
        about: { position: located.position.address },
        model: openCardModel(
          located.position,
          new Date(d.now()).toISOString(),
          pair,
        ),
      };
    }
    const [operations, secret] = await Promise.all([
      d.operations(wallet),
      bot.refSecret(),
    ]);
    const close = operations
      .filter(
        (op) =>
          op.input.action === "close" &&
          op.status === "completed" &&
          !op.details?.zapParentId &&
          !!op.input.position &&
          sameRef(ref, telegramRef(secret, chatId, op.input.position)),
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!close) return "Encerramento não encontrado.";
    if (operationQuote(close) === "USDC") return USDC_UNAVAILABLE;
    const enriched =
      (
        await d
          .closedPnl?.(wallet, [close])
          .catch(
            (error) => (
              logSwallowed("telegram-bot:cardSubject", error),
              undefined
            ),
          )
      )?.[0] ?? close;
    const pair = await operationPair(enriched);
    const completedAt = Date.parse(
      close.metrics?.completedAt ?? close.createdAt,
    );
    return {
      pair,
      about: { operation: enriched.id, position: enriched.input.position },
      recentClose:
        Number.isFinite(completedAt) && d.now() - completedAt < CARD_PENDING_MS,
      model: closedCardModel(
        enriched,
        operations.map((op) => (op.id === enriched.id ? enriched : op)),
        pair,
      ),
    };
  }
  /** The chat's next meme of this mood, persisted (no repeat until the deck
   * is used up); a store failure still draws one. */
  let memeDraws: Promise<unknown> = Promise.resolve();
  function nextMeme(chatId: number, mood: PnlMemeMood) {
    if (mood === "neutral") return Promise.resolve(undefined);
    // One draw at a time: two quick taps never read the same deck.
    const draw = memeDraws.then(async () => {
      const deck = await readMemeDeck(chatId, d.store).catch(
        (error) => (logSwallowed("telegram-bot:nextMeme", error), {}),
      );
      const drawn = drawMeme(deck, mood, random);
      await saveMemeDeck(chatId, drawn.deck, d.store).catch((error) =>
        d.log(`[telegram] Memes não salvos: ${errorText(error)}`),
      );
      return drawn.meme;
    });
    memeDraws = draw.catch(() => undefined);
    return draw;
  }
  const making = new Set<string>();
  /** "🖼 Card PnL" (a new photo) and the buttons under a card (edited in
   * place). Resolves to a toast; any failure is only that toast. */
  async function cardTap(
    chatId: number,
    messageId: number | undefined,
    tap: CardTap,
  ): Promise<string | undefined> {
    if (tap.type === "cardHide") {
      if (messageId === undefined) return undefined;
      try {
        await bot.api!.deleteMessage(chatId, messageId);
        return undefined;
      } catch (error) {
        d.log(
          `[telegram] Card não ocultado: ${errorText(error, [bot.currentToken])}`,
        );
        return "Não foi possível ocultar.";
      }
    }
    if (tap.type === "rangePicture")
      return bot.rangePictureTap(chatId, tap.ref);
    // A new photo of the same position is on its way: a second tap waits
    // for it instead of asking for another.
    const asked = `${chatId}:${tap.ref}:${tap.closed ? "closed" : "open"}`;
    if (tap.type === "card") {
      if (making.has(asked)) return "Já estou gerando o card.";
      making.add(asked);
    }
    try {
      const subject = await cardSubject(chatId, tap.ref, tap.closed);
      if (typeof subject === "string") return subject;
      const known = (unit: CardUnit) =>
        cardPnl(subject.model, unit).value !== undefined;
      // A new card opens in SOL, or in US$ when only the dollar result is
      // known (a USDC pool's close may have no SOL value).
      const unit: CardUnit =
        tap.type === "card"
          ? !known("sol") && known("usd")
            ? "usd"
            : "sol"
          : tap.unit;
      // Right after a close the history has no PnL yet: an empty card
      // ("—", "o histórico não informa o aporte") would read as a fault.
      // Only when no unit has it: one known value is a card worth drawing.
      if (subject.recentClose && !known("sol") && !known("usd"))
        return CARD_PENDING;
      const mood = cardMood(subject.model, unit);
      // Same mood, same meme (another unit); a new mood draws from its deck.
      const kept =
        tap.type === "cardUnit" && tap.meme !== undefined
          ? PNL_MEMES[tap.meme]
          : undefined;
      const meme: PnlMeme | undefined =
        kept?.mood === mood ? kept : await nextMeme(chatId, mood);
      if (!d.renderPnlCard) throw new Error("Renderizador indisponível.");
      const { png, memeDrawn } = await d.renderPnlCard(
        subject.model,
        unit,
        meme,
      );
      const caption = cardCaption(subject.pair, subject.model, unit);
      const keyboard = {
        inline_keyboard: cardKeyboard({
          ref: tap.ref,
          closed: tap.closed,
          unit,
          mood,
          meme: memeDrawn ? memeIndex(meme) : undefined,
        }),
      };
      // Telegram's 429: wait retry_after (up to 30 s) and try once more.
      const upload = async (work: () => Promise<unknown>) => {
        try {
          await work();
        } catch (error) {
          const { code, retryAfter } = error as {
            code?: number;
            retryAfter?: number;
          };
          if (
            code !== 429 ||
            retryAfter === undefined ||
            retryAfter > EDIT_RETRY_MAX_SECONDS ||
            bot.stopSignal?.aborted
          )
            throw error;
          await d.sleep(retryAfter * 1000, bot.stopSignal);
          await work();
        }
      };
      if (tap.type === "card" || messageId === undefined)
        await upload(() =>
          bot.api!.sendPhoto(
            chatId,
            png,
            caption,
            keyboard,
            ...aboutArgs(subject.about),
          ),
        );
      else
        await upload(() =>
          bot.api!.editMessageMedia(
            chatId,
            messageId,
            png,
            caption,
            keyboard,
            ...aboutArgs(subject.about),
          ),
        ).catch((error) => {
          if (!/message is not modified/i.test(errorText(error))) throw error;
        });
      return undefined;
    } catch (error) {
      d.log(
        `[telegram] Card PnL falhou: ${errorText(error, [bot.currentToken])}`,
      );
      return CARD_UNAVAILABLE;
    } finally {
      if (tap.type === "card") making.delete(asked);
    }
  }
  return {
    cardTap,
  };
}
