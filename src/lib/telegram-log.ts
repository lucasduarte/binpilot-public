import { pseudonym } from "./log-secret";
import { errorText, telegramTrail } from "./diagnostic-log";
import { withLogContext } from "./log-context";
import {
  MAX_RETRY_SLIPPAGE_BPS,
  isSlippageFailure,
  slippageRetryBlockReason,
} from "./slippage-retry-policy";
import type { SendOptions } from "./telegram-api";
import type { Operation } from "./types";

/** What the bot showed, for a later investigation: the text of each message,
 * the buttons it offered and, for the conditional ones it left out, why.
 *
 * Only what the bot SENDS is recorded. What the owner types (a vault
 * password, a pairing contact) never is, nor the bot token, a chat id or the
 * callback data behind a button (an HMAC reference valid in that chat). */
type Recorder = (event: string, fields: Record<string, unknown>) => void;
// Under an empty log scope: a line of this trail says what it is about
// itself, and never borrows the operation the calling code happens to be in.
const toTrail: Recorder = (event, fields) =>
  withLogContext({}, () => telegramTrail().record(event, fields));

/** Any bot token shape, wherever it shows up. */
const BOT_TOKEN = /\b(?:bot)?\d{5,15}:[A-Za-z0-9_-]{20,64}\b/g;
const lines = (text: unknown) =>
  String(text ?? "")
    .replace(BOT_TOKEN, "[omitido]")
    .split("\n")
    .slice(0, 120);
/** Button labels by row (also of a reply keyboard); never the callback data. */
function labels(markup: unknown) {
  const rows =
    (markup as { inline_keyboard?: unknown })?.inline_keyboard ??
    (markup as { keyboard?: unknown })?.keyboard;
  if (!Array.isArray(rows)) return undefined;
  return rows.map((row) =>
    Array.isArray(row)
      ? row.map((item) => String((item as { text?: unknown })?.text ?? ""))
      : [],
  );
}

/** A stable pseudonym for a chat (or a user): lets the log count what went
 * to whom without writing the id (an identifier of the owner's account). An
 * HMAC with this installation's random secret (log-secret.ts), so it cannot
 * be matched to a known id from the logs alone. */
export function chatRef(chatId: unknown) {
  if (chatId === undefined || chatId === null || chatId === "")
    return undefined;
  return pseudonym("chat", chatId);
}
/** What each button does, without the reference that makes it valid in the
 * chat: `m:<action>` for the menu, the leading kind for the rest. */
export function callbackKinds(markup: unknown) {
  const rows = (markup as { inline_keyboard?: unknown })?.inline_keyboard;
  if (!Array.isArray(rows)) return undefined;
  const kinds = new Set<string>();
  for (const row of rows)
    if (Array.isArray(row))
      for (const item of row) {
        const data = (item as { callback_data?: unknown })?.callback_data;
        if (typeof data !== "string") continue;
        const parts = data.split(":");
        kinds.add(
          (parts[0] === "m" ? parts.slice(0, 2) : parts.slice(0, 1))
            .join(":")
            .slice(0, 20),
        );
      }
  return [...kinds].slice(0, 40);
}
/** What the Telegram API said when it refused, as the client keeps it. */
function apiFailure(error: unknown) {
  const { code, retryAfter } = (error ?? {}) as {
    code?: unknown;
    retryAfter?: unknown;
  };
  return {
    ...(typeof code === "number" ? { errorCode: code } : {}),
    ...(typeof retryAfter === "number" ? { retryAfterS: retryAfter } : {}),
    ...(code === 429 ? { rateLimited: true } : {}),
  };
}

export type CardAbout = { operation?: string; position?: string };
const ID = /^[A-Za-z0-9:_-]{1,200}$/;
function about(value: unknown): CardAbout {
  const out: CardAbout = {};
  if (!value || typeof value !== "object") return out;
  const { operation, position } = value as Record<string, unknown>;
  if (typeof operation === "string" && ID.test(operation))
    out.operation = operation;
  if (typeof position === "string" && ID.test(position))
    out.position = position;
  return out;
}

type TextApi = {
  sendMessage: (
    chatId: number,
    text: string,
    markup?: unknown,
    about?: CardAbout,
    options?: SendOptions,
  ) => Promise<{ message_id: number }>;
  editMessageText: (
    chatId: number,
    messageId: number,
    text: string,
    markup?: unknown,
    about?: CardAbout,
  ) => Promise<unknown>;
  sendPhoto: (
    chatId: number,
    photo: Uint8Array,
    caption: string,
    markup?: unknown,
    about?: CardAbout,
    options?: SendOptions,
  ) => Promise<{ message_id: number }>;
  editMessageMedia: (
    chatId: number,
    messageId: number,
    photo: Uint8Array,
    caption: string,
    markup?: unknown,
    about?: CardAbout,
  ) => Promise<unknown>;
  answerCallbackQuery: (
    id: string,
    text?: string,
    about?: CardAbout,
  ) => Promise<unknown>;
  deleteMessage: (
    chatId: number,
    messageId: number,
    about?: CardAbout,
  ) => Promise<unknown>;
};

/** The same API, with everything it shows written to the Telegram trail:
 * each message sent or edited, each toast answered to a tap and each message
 * deleted. The call itself is untouched: same arguments (the trailing
 * `about` stays here), same result, same error; a line that cannot be
 * written is dropped. Never recorded: the chat id, the callback query id,
 * the callback data behind a button, the token. */
export function recordedTelegramApi<T extends object>(
  api: T,
  record: Recorder = toTrail,
): T {
  // A progress card is redrawn with the same content many times.
  const last = new Map<string, string>();
  // What each message was last said to be about: a deletion names it.
  const subjects = new Map<number, CardAbout>();
  const write = (event: string, fields: Record<string, unknown>) => {
    try {
      record(event, fields);
    } catch {
      /* a lost line never changes what the bot does */
    }
  };
  const note = (
    method: string,
    chatId: number | undefined,
    messageId: number | undefined,
    text: unknown,
    markup: unknown,
    startedAt: number,
    subject: unknown,
    error?: unknown,
  ) => {
    try {
      const failure = error === undefined ? undefined : errorText(error);
      // Telegram's way of saying the screen already shows this: the call was
      // made and refused, which is still a call.
      const unchanged = !!failure && /message is not modified/i.test(failure);
      const identity = about(subject);
      const shown = { text: lines(text), buttons: labels(markup) };
      const key = String(messageId ?? "new");
      const content = JSON.stringify([method, identity, shown, failure]);
      let redraw = unchanged;
      if (messageId !== undefined) {
        // The same message redrawn as another screen is about something
        // else (or about nothing).
        subjects.delete(messageId);
        if (identity.operation || identity.position)
          subjects.set(messageId, identity);
        while (subjects.size > 300)
          subjects.delete(subjects.keys().next().value!);
        if (last.get(key) === content) redraw = true;
      }
      last.delete(key);
      last.set(key, content);
      while (last.size > 300) last.delete(last.keys().next().value!);
      write("message", {
        ...identity,
        method,
        to: chatRef(chatId),
        messageId,
        outcome: unchanged ? "not-modified" : failure ? "failed" : "sent",
        // A progress card is redrawn with the same content many times: the
        // call is counted, its text is not repeated.
        ...(redraw ? { redraw: true } : { ...shown }),
        callbacks: redraw ? undefined : callbackKinds(markup),
        ms: Date.now() - startedAt,
        ...(failure && !unchanged
          ? {
              error: failure.replace(BOT_TOKEN, "[omitido]"),
              ...apiFailure(error),
            }
          : {}),
      });
    } catch {
      /* a lost line never changes what the bot does */
    }
  };
  const failed = (error: unknown) => {
    try {
      return {
        outcome: "failed",
        error: errorText(error).replace(BOT_TOKEN, "[omitido]"),
        ...apiFailure(error),
      };
    } catch {
      return { error: "erro" };
    }
  };
  const source = api as unknown as Partial<TextApi>;
  const wrapped: Partial<TextApi> = {};
  if (source.sendMessage)
    wrapped.sendMessage = async (chatId, text, markup, subject, options) => {
      const startedAt = Date.now();
      try {
        const sent = await (options
          ? source.sendMessage!(chatId, text, markup, undefined, options)
          : source.sendMessage!(chatId, text, markup));
        note(
          "sendMessage",
          chatId,
          sent?.message_id,
          text,
          markup,
          startedAt,
          subject,
        );
        return sent;
      } catch (error) {
        note(
          "sendMessage",
          chatId,
          undefined,
          text,
          markup,
          startedAt,
          subject,
          error,
        );
        throw error;
      }
    };
  if (source.editMessageText)
    wrapped.editMessageText = async (
      chatId,
      messageId,
      text,
      markup,
      subject,
    ) => {
      const startedAt = Date.now();
      const method = "editMessageText";
      try {
        const result = await source.editMessageText!(
          chatId,
          messageId,
          text,
          markup,
        );
        note(method, chatId, messageId, text, markup, startedAt, subject);
        return result;
      } catch (error) {
        note(
          method,
          chatId,
          messageId,
          text,
          markup,
          startedAt,
          subject,
          error,
        );
        throw error;
      }
    };
  if (source.sendPhoto)
    wrapped.sendPhoto = async (
      chatId,
      photo,
      caption,
      markup,
      subject,
      options,
    ) => {
      const startedAt = Date.now();
      const method = "sendPhoto";
      try {
        const sent = await (options
          ? source.sendPhoto!(chatId, photo, caption, markup, subject, options)
          : source.sendPhoto!(chatId, photo, caption, markup));
        note(
          method,
          chatId,
          sent?.message_id,
          caption,
          markup,
          startedAt,
          subject,
        );
        return sent;
      } catch (error) {
        note(
          method,
          chatId,
          undefined,
          caption,
          markup,
          startedAt,
          subject,
          error,
        );
        throw error;
      }
    };
  if (source.editMessageMedia)
    wrapped.editMessageMedia = async (
      chatId,
      messageId,
      photo,
      caption,
      markup,
      subject,
    ) => {
      const startedAt = Date.now();
      const method = "editMessageMedia";
      try {
        const result = await source.editMessageMedia!(
          chatId,
          messageId,
          photo,
          caption,
          markup,
        );
        note(method, chatId, messageId, caption, markup, startedAt, subject);
        return result;
      } catch (error) {
        note(
          method,
          chatId,
          messageId,
          caption,
          markup,
          startedAt,
          subject,
          error,
        );
        throw error;
      }
    };
  if (source.answerCallbackQuery)
    wrapped.answerCallbackQuery = async (id, text, subject) => {
      const startedAt = Date.now();
      // An answer without text only stops the button's spinner: still a
      // call to Telegram, so still a line (without text).
      const toast = (extra: Record<string, unknown> = {}) =>
        write("toast", {
          ...about(subject),
          outcome: "sent",
          ...(text ? { text: lines(text) } : { spinnerOnly: true }),
          ms: Date.now() - startedAt,
          ...extra,
        });
      try {
        const result = await source.answerCallbackQuery!(id, text);
        toast();
        return result;
      } catch (error) {
        toast(failed(error));
        throw error;
      }
    };
  if (source.deleteMessage)
    wrapped.deleteMessage = async (chatId, messageId, subject) => {
      const startedAt = Date.now();
      const deleted = (extra: Record<string, unknown> = {}) => {
        let identity: CardAbout = {};
        try {
          identity = { ...subjects.get(messageId), ...about(subject) };
          subjects.delete(messageId);
          last.delete(String(messageId));
        } catch {
          /* recorded without its subject */
        }
        write("deleted", {
          ...identity,
          method: "deleteMessage",
          to: chatRef(chatId),
          outcome: "sent",
          messageId,
          ms: Date.now() - startedAt,
          ...extra,
        });
      };
      try {
        const result = await source.deleteMessage!(chatId, messageId);
        deleted();
        return result;
      } catch (error) {
        deleted(failed(error));
        throw error;
      }
    };
  // Calls without a screen: still calls to Telegram, so still lines.
  const plain: Record<string, unknown> = {};
  for (const method of ["setMyCommands", "deleteWebhook"] as const) {
    const original = (api as Record<string, unknown>)[method];
    if (typeof original !== "function") continue;
    plain[method] = async (...args: unknown[]) => {
      const startedAt = Date.now();
      try {
        const result = await (original as (...a: unknown[]) => unknown).apply(
          api,
          args,
        );
        write("api-call", {
          method,
          outcome: "sent",
          ms: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        write("api-call", {
          method,
          ms: Date.now() - startedAt,
          ...failed(error),
        });
        throw error;
      }
    };
  }
  return { ...api, ...wrapped, ...plain } as T;
}

/** What an incoming update was, without what the owner typed (a vault
 * password or a pairing contact would be in it): the kind, the command name
 * (never its arguments), the length of a plain text, the type of a tapped
 * button (never the reference that makes it valid). */
export function describeUpdate(update: unknown) {
  const u = (update ?? {}) as {
    update_id?: unknown;
    message?: {
      message_id?: number;
      from?: { id?: number };
      chat?: { id?: number; type?: string };
      text?: string;
      contact?: unknown;
      date?: number;
      forward_origin?: unknown;
      forward_date?: unknown;
    };
    callback_query?: {
      from?: { id?: number };
      data?: string;
      message?: { message_id?: number; chat?: { id?: number } };
    };
  };
  const base = { updateId: u.update_id };
  if (u.callback_query) {
    const query = u.callback_query;
    const data = typeof query.data === "string" ? query.data : "";
    const parts = data.split(":");
    return {
      ...base,
      kind: "callback" as const,
      callback: (parts[0] === "m" ? parts.slice(0, 2) : parts.slice(0, 1))
        .join(":")
        .slice(0, 20),
      messageId: query.message?.message_id,
      from: chatRef(query.from?.id),
      chat: chatRef(query.message?.chat?.id),
    };
  }
  const message = u.message;
  if (!message) return { ...base, kind: "other" as const };
  const text = typeof message.text === "string" ? message.text : undefined;
  const command = text?.startsWith("/")
    ? /^\/([A-Za-z0-9_]{1,32})/.exec(text)?.[1]
    : undefined;
  return {
    ...base,
    kind: (message.contact
      ? "contact"
      : command
        ? "command"
        : text !== undefined
          ? "text"
          : "other") as "contact" | "command" | "text" | "other",
    ...(command ? { command } : {}),
    ...(text !== undefined && !command ? { textLength: text.length } : {}),
    messageId: message.message_id,
    from: chatRef(message.from?.id),
    chat: chatRef(message.chat?.id),
    chatType: message.chat?.type,
    ...(message.forward_origin !== undefined ||
    message.forward_date !== undefined
      ? { forwarded: true }
      : {}),
    ageS:
      typeof message.date === "number"
        ? Math.round(Date.now() / 1000 - message.date)
        : undefined,
  };
}

export function recordInbound(
  update: unknown,
  result: {
    outcome: "handled" | "ignored" | "failed";
    reason?: string;
    authorized?: boolean;
    error?: unknown;
    ms: number;
  },
  record: Recorder = toTrail,
) {
  try {
    record("inbound", {
      ...describeUpdate(update),
      authorized: result.authorized,
      outcome: result.outcome,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.error !== undefined
        ? {
            error: errorText(result.error).replace(BOT_TOKEN, "[omitido]"),
            ...apiFailure(result.error),
          }
        : {}),
      ms: result.ms,
    });
  } catch {
    /* a lost line never changes what the bot does */
  }
}

/** What the operation card decided about its conditional buttons, as the bot
 * computed it. */
export type OperationButtonFacts = {
  /** The bot itself is executing this operation right now. */
  busy: boolean;
  retry: boolean;
  /** The command that would be repeated is stored (or derivable). */
  hasCommand: boolean;
  inFlight: boolean;
  /** Slippage offered by "🔁 Slippage N%", when offered. */
  slippageBps?: number;
  cancel: boolean;
  resume: boolean;
  position: boolean;
};
/** Offered buttons and, for each one left out, the reason. Pure. */
export function operationButtonReasons(
  op: Operation,
  facts: OperationButtonFacts,
) {
  const offered: string[] = [];
  const omitted: { button: string; reason: string }[] = [];
  const confirmed = op.steps.some((s) => s.status === "confirmed");
  if (facts.retry) offered.push("retry");
  else
    omitted.push({
      button: "retry",
      reason: facts.busy
        ? "O bot está executando esta operação agora."
        : !["failed", "cancelled", "review"].includes(op.status)
          ? `Estado da operação: ${op.status}.`
          : confirmed
            ? "Parte da operação já confirmou."
            : facts.inFlight
              ? "Há envio ainda não resolvido na rede."
              : !facts.hasCommand
                ? "Comando original não está guardado."
                : "Referência do comando indisponível.",
    });
  if (facts.slippageBps) offered.push(`slippage:${facts.slippageBps}`);
  else
    omitted.push({
      button: "slippage",
      reason: !facts.retry
        ? "Depende de “Tentar de novo”, que não foi oferecido."
        : !isSlippageFailure(op)
          ? "A falha registrada não é de slippage."
          : (slippageRetryBlockReason(op) ??
            (op.input.slippageBps >= MAX_RETRY_SLIPPAGE_BPS
              ? "Limite de tolerância atingido."
              : "Não há tolerância maior a oferecer.")),
    });
  for (const [button, shown, reason] of [
    [
      "cancel",
      facts.cancel,
      facts.busy
        ? "O bot está executando esta operação agora."
        : "A operação não pode ser cancelada neste estado.",
    ],
    [
      "resume",
      facts.resume,
      facts.busy
        ? "O bot está executando esta operação agora."
        : "A operação não tem o que retomar neste estado.",
    ],
    [
      "position",
      facts.position,
      "Sem posição para abrir (abertura que não depositou, ou operação sem posição).",
    ],
  ] as const)
    if (shown) offered.push(button);
    else omitted.push({ button, reason });
  return { offered, omitted };
}

const decided = new Map<string, string>();
/** Record the decision once per distinct outcome: the card is redrawn on
 * every status poll. Never throws. */
export function noteOperationButtons(
  op: Operation,
  facts: OperationButtonFacts,
  record: Recorder = toTrail,
) {
  try {
    const result = operationButtonReasons(op, facts);
    const content = JSON.stringify([op.status, result]);
    if (decided.get(op.id) === content) return;
    decided.delete(op.id);
    decided.set(op.id, content);
    while (decided.size > 300) decided.delete(decided.keys().next().value!);
    record("operation-buttons", {
      operation: op.id,
      position: op.input?.position,
      action: op.input?.action,
      status: op.status,
      failedSteps: op.steps
        .filter((s) => s.status === "failed")
        .map((s) => ({ step: s.index, error: s.error })),
      ...result,
    });
  } catch {
    /* a lost line never changes what the bot shows */
  }
}
