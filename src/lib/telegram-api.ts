import { buttonLabels, uiText } from "./i18n";
import { redactSecrets } from "./http-errors";
import { telegramHtml } from "./telegram-html";
import type { TelegramUpdate } from "./telegram-auth";

/** Minimal Telegram Bot API client for the command bot. The token only ever
 * appears in the request URL; every error message is scrubbed of it. */

/** What a toast (answerCallbackQuery) shows: Telegram refuses over 200. */
const TOAST_MAX = 190;

export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }
}
/** Button color (Bot API 9.4 `style`): "success" green, "danger" red,
 * "primary" blue; omitted = the app's own. Clients that do not know the field
 * ignore it. */
export type ButtonStyle = "primary" | "success" | "danger";
export type InlineButton = {
  text: string;
  callback_data: string;
  style?: ButtonStyle;
};
export type ReplyMarkup =
  | { inline_keyboard: InlineButton[][] }
  | {
      keyboard: { text: string; request_contact?: boolean }[][];
      one_time_keyboard?: boolean;
      resize_keyboard?: boolean;
    }
  | { remove_keyboard: true }
  | { force_reply: true; input_field_placeholder?: string };
function translatedMarkup(markup: ReplyMarkup) {
  if ("inline_keyboard" in markup)
    return { ...markup, inline_keyboard: buttonLabels(markup.inline_keyboard) };
  if ("keyboard" in markup)
    return { ...markup, keyboard: buttonLabels(markup.keyboard) };
  if ("force_reply" in markup && markup.input_field_placeholder)
    return {
      ...markup,
      input_field_placeholder: uiText(markup.input_field_placeholder),
    };
  return markup;
}
export type SentMessage = { message_id: number; chat: { id: number } };
export const TELEGRAM_API_TIMEOUT_MS = 15_000;
/** A photo upload (a PnL card PNG) gets more time than a text call. */
export const TELEGRAM_UPLOAD_TIMEOUT_MS = 45_000;
/** A file sent as multipart/form-data next to the method's fields. */
export type TelegramUpload = {
  field: string;
  data: Uint8Array;
  filename: string;
  type: string;
};

/** The body with every inline button's `style` removed, or undefined when no
 * button has one (nothing to retry without). */
export function withoutButtonStyle(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const markup = body.reply_markup as
    | { inline_keyboard?: Record<string, unknown>[][] }
    | undefined;
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows) || !rows.some((r) => r.some((b) => "style" in b)))
    return undefined;
  return {
    ...body,
    reply_markup: {
      ...markup,
      inline_keyboard: rows.map((row) =>
        row.map(({ style: _style, ...button }) => button),
      ),
    },
  };
}

export function scrubToken(text: string, token: string) {
  let result = token ? text.split(token).join("[omitido]") : text;
  // Any other bot token shape that might appear in an echoed URL.
  result = result.replace(/bot\d{5,15}:[A-Za-z0-9_-]{20,64}/g, "bot[omitido]");
  return redactSecrets(result);
}

/** " (ETIMEDOUT)": the network code behind fetch's bare "fetch failed"
 * (undici puts it in `cause`, a happy-eyeballs failure in an
 * AggregateError's `errors`), so the log says why a call failed. */
export function networkCause(error: unknown): string {
  const codes = new Set<string>();
  let current = (error as { cause?: unknown } | undefined)?.cause;
  for (let depth = 0; current && depth < 4; depth++) {
    const item = current as {
      code?: unknown;
      errors?: unknown;
      cause?: unknown;
    };
    if (typeof item.code === "string") codes.add(item.code);
    if (Array.isArray(item.errors))
      for (const inner of item.errors)
        if (typeof (inner as { code?: unknown })?.code === "string")
          codes.add((inner as { code: string }).code);
    current = item.cause;
  }
  return codes.size ? ` (${[...codes].join(", ")})` : "";
}

/** `silent`: the message arrives without sound. */
export type SendOptions = { silent?: boolean };
export function createTelegramApi(
  token: string,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
) {
  /** Multipart body: plain fields as text, objects as JSON (reply_markup,
   * media), the file as its own part. */
  function form(body: Record<string, unknown>, upload: TelegramUpload) {
    const data = new FormData();
    for (const [key, value] of Object.entries(body))
      if (value !== undefined)
        data.append(
          key,
          typeof value === "string" ? value : JSON.stringify(value),
        );
    data.append(
      upload.field,
      new Blob([new Uint8Array(upload.data)], { type: upload.type }),
      upload.filename,
    );
    return data;
  }
  async function callOnce<T>(
    method: string,
    body: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      upload?: TelegramUpload;
    } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(
      options.timeoutMs ??
        (options.upload ? TELEGRAM_UPLOAD_TIMEOUT_MS : TELEGRAM_API_TIMEOUT_MS),
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
    let response: Response;
    try {
      response = await fetchImpl(
        `https://api.telegram.org/bot${token}/${method}`,
        options.upload
          ? // fetch sets the multipart boundary itself.
            { method: "POST", signal, body: form(body, options.upload) }
          : {
              method: "POST",
              signal,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new TelegramApiError(
        scrubToken(
          `Telegram ${method}: ${error instanceof Error ? error.message : String(error)}${networkCause(error)}`,
          token,
        ),
      );
    }
    let data: {
      ok?: boolean;
      result?: T;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    try {
      data = await response.json();
    } catch {
      throw new TelegramApiError(
        `Telegram ${method}: HTTP ${response.status}`,
        response.status,
      );
    }
    if (!data?.ok)
      throw new TelegramApiError(
        scrubToken(
          `Telegram ${method}: ${data?.error_code ?? response.status} ${data?.description ?? ""}`.trim(),
          token,
        ),
        data?.error_code ?? response.status,
        data?.parameters?.retry_after,
      );
    return data.result as T;
  }
  /** One call; if it carries a button `style` and the API refuses it as a bad
   * button / reply markup / style (400), the same call is sent ONCE more with
   * every `style` removed (callbacks, labels and text untouched). A second
   * failure, or any other error, is the original error. */
  async function call<T>(
    method: string,
    body: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      upload?: TelegramUpload;
    } = {},
  ): Promise<T> {
    try {
      return await callOnce<T>(method, body, options);
    } catch (error) {
      const plain = withoutButtonStyle(body);
      if (
        !plain ||
        !(error instanceof TelegramApiError) ||
        error.code !== 400 ||
        !/button|reply.?markup|style/i.test(error.message)
      )
        throw error;
      console.warn(
        `Telegram ${method}: a API recusou a cor dos botões; reenviando sem cor.`,
      );
      try {
        return await callOnce<T>(method, plain, options);
      } catch {
        throw error;
      }
    }
  }
  return {
    getUpdates: (
      offset: number,
      timeoutSeconds: number,
      signal?: AbortSignal,
    ) =>
      call<TelegramUpdate[]>(
        "getUpdates",
        {
          offset,
          timeout: timeoutSeconds,
          allowed_updates: ["message", "callback_query"],
        },
        { signal, timeoutMs: (timeoutSeconds + 10) * 1000 },
      ),
    sendMessage: (
      chatId: number,
      text: string,
      replyMarkup?: ReplyMarkup,
      /** Only the diagnostic recorder reads it (telegram-log). */
      _about?: unknown,
      options: SendOptions = {},
    ) =>
      call<SentMessage>("sendMessage", {
        chat_id: chatId,
        text: telegramHtml(uiText(text)),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(options.silent ? { disable_notification: true } : {}),
        ...(replyMarkup ? { reply_markup: translatedMarkup(replyMarkup) } : {}),
      }),
    editMessageText: (
      chatId: number,
      messageId: number,
      text: string,
      replyMarkup?: { inline_keyboard: InlineButton[][] },
    ) =>
      call<unknown>("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: telegramHtml(uiText(text)),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: translatedMarkup(replyMarkup ?? { inline_keyboard: [] }),
      }),
    /** A PNG as a new photo message (caption in HTML). */
    sendPhoto: (
      chatId: number,
      photo: Uint8Array,
      caption: string,
      replyMarkup?: { inline_keyboard: InlineButton[][] },
      _about?: unknown,
      options: SendOptions = {},
    ) =>
      call<SentMessage>(
        "sendPhoto",
        {
          chat_id: String(chatId),
          ...(options.silent ? { disable_notification: "true" } : {}),
          caption: telegramHtml(uiText(caption)),
          parse_mode: "HTML",
          ...(replyMarkup
            ? { reply_markup: translatedMarkup(replyMarkup) }
            : {}),
        },
        {
          upload: {
            field: "photo",
            data: photo,
            filename: "card.png",
            type: "image/png",
          },
        },
      ),
    /** Replace a photo message's image and caption in place. */
    editMessageMedia: (
      chatId: number,
      messageId: number,
      photo: Uint8Array,
      caption: string,
      replyMarkup?: { inline_keyboard: InlineButton[][] },
    ) =>
      call<unknown>(
        "editMessageMedia",
        {
          chat_id: String(chatId),
          message_id: String(messageId),
          media: {
            type: "photo",
            media: "attach://card",
            caption: telegramHtml(uiText(caption)),
            parse_mode: "HTML",
          },
          reply_markup: translatedMarkup(
            replyMarkup ?? { inline_keyboard: [] },
          ),
        },
        {
          upload: {
            field: "card",
            data: photo,
            filename: "card.png",
            type: "image/png",
          },
        },
      ),
    deleteMessage: (chatId: number, messageId: number) =>
      call<boolean>("deleteMessage", {
        chat_id: chatId,
        message_id: messageId,
      }),
    answerCallbackQuery: (id: string, text?: string) =>
      call<boolean>("answerCallbackQuery", {
        callback_query_id: id,
        // Telegram's limit is 200 characters: cut once translated.
        ...(text ? { text: uiText(text).slice(0, TOAST_MAX) } : {}),
      }),
    /** "digitando…" at the top of the chat, for about 5 s. */
    sendChatAction: (chatId: number, action: "typing") =>
      call<boolean>("sendChatAction", { chat_id: chatId, action }),
    setMyCommands: (commands: { command: string; description: string }[]) =>
      call<boolean>("setMyCommands", {
        commands: commands.map((item) => ({
          ...item,
          description: uiText(item.description),
        })),
      }),
    deleteWebhook: () =>
      call<boolean>("deleteWebhook", { drop_pending_updates: false }),
  };
}
