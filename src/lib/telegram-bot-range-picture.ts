import { logSwallowed } from "./diagnostic-log";
import { positionPicture, type RangePicture } from "./range-picture";
import type { CardAbout } from "./telegram-log";
import type { Pending } from "./telegram-bot-types";
import type { BotContext } from "./telegram-bot-context";
import { errorText, escapeHtml, pairName } from "./telegram-format";
import { button } from "./telegram-menu-common";
import { menuData } from "./telegram-menu-codec";
import { formatLocalTime } from "./telegram-format-basics";
import { EDIT_RETRY_MAX_SECONDS, GONE } from "./telegram-bot-texts";
import { aboutArgs, aboutPending } from "./telegram-bot-lines";

/** The picture of a range in the Telegram bot (telegram-bot.ts): under the
 * review of an opening, gone with it, and "🖼 Faixa" of an open position.
 * Never needed for anything: a picture that fails is a line in the log. */

export const PICTURE_UNAVAILABLE = "Imagem indisponível no momento.";
const HIDE = {
  inline_keyboard: [[button("✖ Ocultar", menuData.cardHide())]],
};

export function createBotRangePicture(bot: BotContext) {
  const { d } = bot;
  /** Draw and send it, without a sound; the new message's id. */
  async function sendPicture(
    chatId: number,
    picture: RangePicture,
    caption: string,
    about: CardAbout | undefined,
    /** Asked again once it is drawn: the review may be gone by then. */
    wanted: () => boolean = () => true,
  ) {
    const png = await d.renderRangeCard!(picture);
    if (!wanted()) return undefined;
    const upload = () =>
      bot.api!.sendPhoto(chatId, png, caption, HIDE, aboutArgs(about)[0], {
        silent: true,
      });
    try {
      return (await upload()).message_id;
    } catch (error) {
      // Telegram's 429: wait what it asks (up to 30 s) and try once more.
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
      return wanted() ? (await upload()).message_id : undefined;
    }
  }
  const failed = (error: unknown) =>
    d.log(
      `[telegram] Imagem da faixa falhou: ${errorText(error, [bot.currentToken])}`,
    );
  const remove = async (chatId: number, messageId: number) => {
    // Hidden by the owner already, or too old: nothing to do.
    await bot
      .api!.deleteMessage(chatId, messageId)
      .catch((error) => logSwallowed("telegram-bot:rangePicture", error));
  };
  /** The picture of the opening under review, under it. */
  async function showPicture(entry: Pending) {
    if (!entry.picture || !d.renderRangeCard) return;
    const open = () => bot.pending.get(entry.nonce) === entry;
    try {
      const sent = await sendPicture(
        entry.chatId,
        entry.picture,
        `🖼 ${escapeHtml(entry.label)}: como a faixa vai ficar`,
        aboutPending(entry),
        open,
      );
      if (sent === undefined) return;
      // Answered while it was going up: it goes with its review.
      if (open()) entry.pictureId = sent;
      else await remove(entry.chatId, sent);
    } catch (error) {
      failed(error);
    }
  }
  /** The review was answered, replaced or expired: its picture goes. */
  function dropPicture(entry: Pending) {
    if (entry.pictureId === undefined) return;
    const { pictureId } = entry;
    entry.pictureId = undefined;
    bot.track(remove(entry.chatId, pictureId));
  }
  const making = new Set<string>();
  /** "🖼 Faixa" of an open position; resolves to a toast when there is
   * nothing to send. */
  async function rangePictureTap(
    chatId: number,
    ref: string,
  ): Promise<string | undefined> {
    const asked = `${chatId}:${ref}`;
    if (making.has(asked)) return "Já estou desenhando.";
    making.add(asked);
    try {
      if (!d.renderRangeCard) return PICTURE_UNAVAILABLE;
      const located = await bot.locate(chatId, ref);
      if (!located) return GONE;
      const { position, wallet } = located;
      const [value, rules] = await Promise.all([
        bot.capOf(position.pool),
        bot.rulesFor(wallet),
      ]);
      const rule = rules.exits.find(
        (r) => r.position === position.address && !r.endedAt,
      );
      const picture = positionPicture(position, {
        value,
        // A paused exit closes nothing: it is not on the picture.
        exits:
          rule && rule.state !== "paused" && rule.state !== "completed"
            ? rule.config
            : undefined,
      });
      if (!picture) return PICTURE_UNAVAILABLE;
      await sendPicture(
        chatId,
        picture,
        `🖼 <b>${escapeHtml(pairName(position.pool))}</b> · faixa às ${formatLocalTime(d.now())}`,
        { position: position.address },
      );
      return undefined;
    } catch (error) {
      failed(error);
      return PICTURE_UNAVAILABLE;
    } finally {
      making.delete(asked);
    }
  }
  return { showPicture, dropPicture, rangePictureTap };
}
