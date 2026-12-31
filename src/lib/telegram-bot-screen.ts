import type { AuditInput } from "./audit-model";
import type { CardAbout } from "./telegram-log";
import { logFailure } from "./diagnostic-log";
import {
  errorText,
  escapeHtml,
  splitMessage,
  userErrorText,
} from "./telegram-format";
import { FAST_SETTLE_MS, type Screen } from "./telegram-menu";
import type {
  InlineButton,
  ReplyMarkup,
  SendOptions,
  SentMessage,
} from "./telegram-api";
import type { Prompt } from "./telegram-bot-types";
import {
  EDIT_RETRY_MAX_SECONDS,
  EDIT_GONE,
  DELETE_GONE,
} from "./telegram-bot-texts";
import { aboutArgs } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** The Telegram bot's screen primitives (telegram-bot.ts): send, edit in
 * place (with its 429 retry), show a screen, ask and drop a typed prompt,
 * toasts and failures, and when each screen was drawn (the ⚡ settle
 * wait). */

const keyboardLayout = (keyboard: InlineButton[][]) =>
  JSON.stringify(keyboard.map((row) => row.map((b) => b.callback_data)));

export function createBotScreen(bot: BotContext) {
  const { d } = bot;
  const track = (work: Promise<void>) => {
    const task = work.catch((error) =>
      d.log(`[telegram] Falha: ${errorText(error, [bot.currentToken])}`),
    );
    bot.tasks.add(task);
    void task.finally(() => bot.tasks.delete(task));
  };
  const audit = (
    message: string,
    data?: Record<string, unknown>,
    level: AuditInput["level"] = "info",
    wallet = "",
  ) => d.audit({ wallet, category: "system", level, message, data });
  async function send(
    chatId: number,
    text: string,
    markup?: ReplyMarkup,
    about?: CardAbout,
  ) {
    let last: SentMessage | undefined;
    const parts = splitMessage(text);
    for (const [index, part] of parts.entries())
      last = await bot.api!.sendMessage(
        chatId,
        part,
        index === parts.length - 1 ? markup : undefined,
        ...aboutArgs(about),
      );
    return last!;
  }
  /** The newest edit asked of each message: a 429 retry only lands while
   * nothing newer was drawn there. */
  const drawn = new Map<string, number>();
  let draws = 0;
  /** What each message's keyboard does where (the callback data, row by
   * row), as last drawn. A redraw that lays it out otherwise (a row added
   * or removed, another action where one was) is a new screen under the
   * owner's thumb: noted for the ⚡ settle wait (noteFreshScreen), whatever
   * drew it. One not in here (sent, or drawn before a restart) counts as
   * changed. */
  const layouts = new Map<string, string>();
  /** Messages whose refused edit is tried again by itself (a 429). */
  const retried = new Set<string>();
  /** Edit in place. "gone": the message can no longer be edited (only then
   * a caller sends a new one); "failed": Telegram refused it (a 4xx, e.g.
   * 429), the message stays as it was; "unknown": no answer worth trusting
   * (timeout, network, 5xx), the message may show either content. A 429
   * (retry_after up to 30 s) is retried once:
   * "wait" waits for it (a result card, background work: it always lands),
   * "later" retries in the background so an update handler never holds the
   * update loop, unless a newer edit of that message came first. An
   * unchanged screen is fine. */
  async function edit(
    chatId: number,
    messageId: number,
    text: string,
    keyboard: InlineButton[][],
    retry: "wait" | "later" | "never",
    about?: CardAbout,
  ): Promise<"ok" | "gone" | "failed" | "unknown"> {
    const key = `${chatId}:${messageId}`;
    const draw = ++draws;
    drawn.delete(key);
    drawn.set(key, draw);
    while (drawn.size > 500) drawn.delete(drawn.keys().next().value!);
    const layout = keyboardLayout(keyboard);
    const changed = layouts.get(key) !== layout;
    if (changed) noteFreshScreen(chatId, messageId);
    layouts.delete(key);
    layouts.set(key, layout);
    while (layouts.size > 500) layouts.delete(layouts.keys().next().value!);
    /** "ok", "gone", or the error (with its retry_after when retryable). */
    const once = async () => {
      try {
        await bot.api!.editMessageText(
          chatId,
          messageId,
          text,
          { inline_keyboard: keyboard },
          ...aboutArgs(about),
        );
        return "ok" as const;
      } catch (error) {
        const message = errorText(error, [bot.currentToken]);
        if (/message is not modified/i.test(message)) return "ok" as const;
        if (EDIT_GONE.test(message)) return "gone" as const;
        const { code, retryAfter } = error as {
          code?: number;
          retryAfter?: number;
        };
        return {
          message,
          // Only an answer of Telegram itself (4xx) says the edit was not
          // applied. A timeout, a dropped connection or a 5xx says nothing:
          // the message may show the new content.
          refused: code !== undefined && code >= 400 && code < 500,
          wait:
            code === 429 &&
            retryAfter !== undefined &&
            retryAfter <= EDIT_RETRY_MAX_SECONDS
              ? retryAfter
              : undefined,
        };
      }
    };
    const failed = (attempt: { message: string; refused: boolean }) => {
      d.log(`[telegram] Edição falhou: ${attempt.message}`);
      return attempt.refused ? ("failed" as const) : ("unknown" as const);
    };
    // The settle wait counts again from when the new layout may be on the
    // screen: a slow edit, or a 429 retried up to 30 s later, must not land
    // with its time already spent. An "unknown" edit may have landed too.
    const landed = <T extends "ok" | "gone" | "failed" | "unknown">(
      result: T,
    ) => {
      if (changed && (result === "ok" || result === "unknown"))
        noteFreshScreen(chatId, messageId);
      return result;
    };
    const first = await once();
    if (typeof first === "string") return landed(first);
    if (
      first.wait === undefined ||
      retry === "never" ||
      bot.stopSignal?.aborted
    )
      return landed(failed(first));
    const seconds = first.wait;
    const again = async () => {
      await d.sleep(seconds * 1000, bot.stopSignal);
      if (retry === "later" && drawn.get(key) !== draw) return "ok" as const;
      if (bot.stopSignal?.aborted) return failed(first);
      const second = await once();
      return landed(typeof second === "string" ? second : failed(second));
    };
    if (retry === "wait") return again();
    retried.add(key);
    track(again().then(() => undefined));
    return "failed";
  }
  /** How the last redraw of a message by a tap ended; "later": Telegram asked
   * for a pause and it is redrawn by itself. */
  const outcomes = new Map<string, "ok" | "later" | "failed" | "unknown">();
  const drawOutcome = (chatId: number, messageId: number) =>
    outcomes.get(`${chatId}:${messageId}`);
  /** "digitando…" at the top of the chat while `work` takes more than a
   * second (Telegram shows each for about 5 s); quick work shows nothing. */
  async function typing<T>(chatId: number, work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const again = (ms: number) => {
      timer = setTimeout(() => {
        void bot.api?.sendChatAction?.(chatId, "typing").catch(() => undefined);
        again(4_000);
      }, ms);
      timer.unref?.();
    };
    again(1_000);
    try {
      return await work;
    } finally {
      clearTimeout(timer!);
    }
  }
  /** Show a screen in place (or as a new message without an id). A new
   * message only replaces one that is gone: a 429 or a timeout never
   * duplicates a screen with live buttons. Returns its id. */
  async function show(
    chatId: number,
    messageId: number | undefined,
    screen: Screen,
    about?: CardAbout,
    options: SendOptions = {},
  ) {
    if (messageId !== undefined) {
      const key = `${chatId}:${messageId}`;
      const result = await edit(
        chatId,
        messageId,
        screen.text,
        screen.keyboard,
        "later",
        about,
      );
      outcomes.delete(key);
      if (result !== "gone") {
        outcomes.set(
          key,
          result === "failed" && retried.delete(key) ? "later" : result,
        );
        while (outcomes.size > 500)
          outcomes.delete(outcomes.keys().next().value!);
        return messageId;
      }
    }
    const keyboard = { inline_keyboard: screen.keyboard };
    const sent = (
      await (options.silent
        ? bot.api!.sendMessage(chatId, screen.text, keyboard, about, {
            silent: true,
          })
        : bot.api!.sendMessage(
            chatId,
            screen.text,
            keyboard,
            ...aboutArgs(about),
          ))
    ).message_id;
    // Drawn by a tap, a new message is a new screen under the owner's thumb
    // too: a chat at its end shows its keyboard where the last message's
    // was (a notice's "🧹 Resolver pendência" opens its "🧹 Sim, resolver"
    // there). Noted for the settle wait like an edit that changed the
    // layout; a typed command's screen is not (no thumb on a button).
    if (screen.keyboard.length && tapsInHand.has(chatId))
      noteFreshScreen(chatId, sent);
    return sent;
  }
  /** Best-effort edit (progress), never waits: false only when the message
   * is gone. */
  const editQuiet = async (
    chatId: number,
    messageId: number,
    text: string,
    keyboard: InlineButton[][],
    about?: CardAbout,
  ) =>
    (await edit(chatId, messageId, text, keyboard, "never", about)) !== "gone";
  const ask = (chatId: number, text: string, placeholder: string) =>
    send(chatId, text, {
      force_reply: true,
      input_field_placeholder: placeholder,
    });
  /** Delete a question of the bot or the owner's answer to it, off the
   * update loop. It never fails the flow: a message already gone (or too
   * old) is left; a 429 is retried once after retry_after. */
  function forget(chatId: number, messageId: number | undefined) {
    if (messageId === undefined || !bot.api) return;
    const target = bot.api;
    const attempt = async (retried: boolean): Promise<void> => {
      try {
        await target.deleteMessage(chatId, messageId);
      } catch (error) {
        const message = errorText(error, [bot.currentToken]);
        if (DELETE_GONE.test(message)) return;
        const { code, retryAfter } = error as {
          code?: number;
          retryAfter?: number;
        };
        if (
          !retried &&
          code === 429 &&
          retryAfter !== undefined &&
          retryAfter <= EDIT_RETRY_MAX_SECONDS &&
          !bot.stopSignal?.aborted
        ) {
          await d
            .sleep(retryAfter * 1000, bot.stopSignal)
            .catch(() => undefined);
          if (!bot.stopSignal?.aborted) return attempt(true);
        }
        d.log(`[telegram] Mensagem não apagada: ${message}`, "info");
      }
    };
    track(attempt(false));
  }
  /** End the chat's open question (`only`: if it is one of those); its
   * message goes too. */
  function dropPrompt(chatId: number, only?: (prompt: Prompt) => boolean) {
    const prompt = bot.prompts.get(chatId);
    if (!prompt || (only && !only(prompt))) return;
    bot.prompts.delete(chatId);
    forget(chatId, prompt.question);
  }
  /** A typed question (ForceReply); it replaces the chat's open one. Open
   * only once asked: a question that failed to go out takes no answer. */
  async function askFor(
    chatId: number,
    prompt: Prompt,
    text: string,
    placeholder: string,
  ) {
    dropPrompt(chatId);
    prompt.question = (await ask(chatId, text, placeholder)).message_id;
    bot.prompts.set(chatId, prompt);
  }
  /** Answered: the question and the answer go, only the card stays. */
  function answered(chatId: number, prompt: Prompt, answer?: number) {
    if (bot.prompts.get(chatId) === prompt) bot.prompts.delete(chatId);
    forget(chatId, prompt.question);
    forget(chatId, answer);
  }
  /** A wrong answer goes with the question; a new one says what is wrong
   * and what to send. Asked anew, not edited: the Bot API only edits
   * messages without reply_markup or with an inline keyboard. Not sent:
   * the old question and the answer stay. */
  async function wrongAnswer(
    chatId: number,
    prompt: Prompt,
    answer: number | undefined,
    text: string,
    placeholder: string,
  ) {
    const asked = (await ask(chatId, text, placeholder)).message_id;
    forget(chatId, answer);
    forget(chatId, prompt.question);
    prompt.question = asked;
  }
  const answer = (id: string, text?: string, about?: CardAbout) =>
    bot
      .api!.answerCallbackQuery(id, text, ...aboutArgs(about))
      .catch(() => undefined);
  /** Chat-facing error text; internals are logged (redacted), not shown. */
  function failure(error: unknown) {
    const shown = userErrorText(error, [bot.currentToken]);
    const raw = errorText(error, [bot.currentToken]);
    if (shown !== raw) d.log(`[telegram] Erro: ${raw}`);
    // The owner sees the short text; the trail keeps the cause.
    logFailure("telegram-error-shown", "telegram:failure", error, { shown });
    return escapeHtml(shown);
  }
  /** Screens with ⚡ buttons that send, by message: when one was drawn
   * there by a tap (FAST_SETTLE_MS). The position card and its "💸 Taxas" /
   * "⚙️ Mais" sections, "➕ Adicionar", "♻️ Reshape", "⚠️ Ações" and the
   * ➕ Abrir steps whose chips open the position: each is drawn in the
   * message of the button that opened it, and a row of the new screen may
   * sit where that button was (counted from the bottom, an Auto Grid's
   * "🪙 Coletar" sits where its card had "💸 Taxas"). The buttons that
   * change something on their first tap (INSTANT_TAPS) wait the same. A
   * redraw that keeps the rows (a strategy chip) keeps the instant; a switch
   * redrawn with the opposite one in its place does not. A message not in
   * here was drawn before a restart: on screen for longer than that. */
  const freshScreens = new Map<string, number>();
  /** Chats with a menu tap being handled, and how many: a new message `show`
   * sends meanwhile was drawn by that tap. */
  const tapsInHand = new Map<number, number>();
  const monotonic = d.monotonic ?? (() => performance.now());
  const noteFreshScreen = (chatId: number, messageId: number | undefined) => {
    if (messageId === undefined) return;
    const key = `${chatId}:${messageId}`;
    freshScreens.delete(key);
    freshScreens.set(key, monotonic());
    while (freshScreens.size > 200)
      freshScreens.delete(freshScreens.keys().next().value!);
  };
  /** A ⚡ tap that would send from a screen opened under FAST_SETTLE_MS
   * ago: the second tap of a double tap on its opener. `fast`: the button
   * sends without its review (a ⚡-marked one, or a chip of an ➕ Abrir
   * wizard drawn with the mode on), or applies on its first tap. */
  const fastTooSoon = (
    chatId: number,
    messageId: number | undefined,
    fast: boolean,
  ) => {
    if (!fast || messageId === undefined) return false;
    const at = freshScreens.get(`${chatId}:${messageId}`);
    return at !== undefined && monotonic() - at < FAST_SETTLE_MS;
  };
  return {
    track,
    audit,
    send,
    edit,
    show,
    drawOutcome,
    typing,
    editQuiet,
    forget,
    dropPrompt,
    askFor,
    answered,
    wrongAnswer,
    answer,
    failure,
    tapsInHand,
    noteFreshScreen,
    fastTooSoon,
  };
}
