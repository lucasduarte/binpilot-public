import { createHash } from "node:crypto";

/** Telegram command bot: pure pairing and authorization rules.
 *
 * Telegram never sends phone numbers with ordinary messages. The owner pairs
 * once by sharing their OWN contact in a private chat; from then on only that
 * user id in that private chat is obeyed. Everything else is dropped. */

export type TelegramUser = { id: number; is_bot?: boolean; username?: string };
export type TelegramChat = { id: number; type: string };
export type TelegramMessage = {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  contact?: { phone_number: string; user_id?: number; first_name?: string };
  forward_origin?: unknown;
  forward_date?: number;
  /** Older Bot API forward fields. */
  forward_from?: unknown;
  forward_from_chat?: unknown;
  is_automatic_forward?: boolean;
};
/** A forwarded message is someone else's text (or an old one of the owner):
 * never a command, an answer or a pairing contact. */
export const isForwarded = (message: TelegramMessage) =>
  message.forward_origin !== undefined ||
  message.forward_date !== undefined ||
  message.forward_from !== undefined ||
  message.forward_from_chat !== undefined ||
  message.is_automatic_forward === true;
export type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: { message_id: number; date?: number; chat: TelegramChat };
};
export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};
export type TelegramOwner = {
  userId: number;
  chatId: number;
  pairedAt: string;
  username?: string;
  phoneHash: string;
};

/** E.164 digits without "+": 8–15 digits. Accepts "+", spaces, dashes,
 * dots and parentheses as separators; anything else is rejected. */
export function normalizePhone(input: string | undefined | null) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length > 32 || !/^\+?[\d\s().-]+$/.test(value))
    return null;
  const digits = value.replace(/\D/g, "");
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}
export const phoneHash = (digits: string) =>
  createHash("sha256").update(`binpilot-telegram:${digits}`).digest("hex");
/** "•••1234": the only part of the phone that leaves the server. */
export const phoneHint = (digits: string | undefined) =>
  digits && digits.length >= 4 ? `•••${digits.slice(-4)}` : undefined;

export type PairingRejection =
  | "not-configured"
  | "not-private"
  | "no-contact"
  | "forwarded"
  | "not-own-contact"
  | "phone-mismatch";
export type PairingDecision =
  | { ok: true; owner: TelegramOwner }
  | { ok: false; reason: PairingRejection };

/** Accept a contact only when it is the sender's own number (not a forwarded
 * or third-party card), in a private chat, matching the configured phone. */
export function pairingDecision(
  message: TelegramMessage,
  configuredPhone: string | undefined,
  now: number,
): PairingDecision {
  const expected = normalizePhone(configuredPhone);
  if (!expected) return { ok: false, reason: "not-configured" };
  if (message.chat?.type !== "private" || !message.from)
    return { ok: false, reason: "not-private" };
  if (!message.contact) return { ok: false, reason: "no-contact" };
  if (isForwarded(message)) return { ok: false, reason: "forwarded" };
  if (
    message.from.is_bot ||
    typeof message.contact.user_id !== "number" ||
    message.contact.user_id !== message.from.id
  )
    return { ok: false, reason: "not-own-contact" };
  // A private chat's id is the user's id; anything else is not this user.
  if (message.chat.id !== message.from.id)
    return { ok: false, reason: "not-private" };
  if (normalizePhone(message.contact.phone_number) !== expected)
    return { ok: false, reason: "phone-mismatch" };
  return {
    ok: true,
    owner: {
      userId: message.from.id,
      chatId: message.chat.id,
      pairedAt: new Date(now).toISOString(),
      ...(message.from.username ? { username: message.from.username } : {}),
      phoneHash: phoneHash(expected),
    },
  };
}

/** Who sent an update and from which chat (both message and callback). */
export function updateOrigin(update: TelegramUpdate) {
  if (update.message)
    return {
      kind: "message" as const,
      from: update.message.from,
      chat: update.message.chat,
    };
  if (update.callback_query)
    return {
      kind: "callback" as const,
      from: update.callback_query.from,
      chat: update.callback_query.message?.chat,
    };
  return undefined;
}

export type Authorization =
  | { ok: true; kind: "message" | "callback" }
  | { ok: false; userId?: number };
/** After pairing: only the owner's user id, in the owner's private chat. */
export function authorize(
  update: TelegramUpdate,
  owner: TelegramOwner | null | undefined,
): Authorization {
  const origin = updateOrigin(update);
  if (!origin) return { ok: false };
  const userId =
    typeof origin.from?.id === "number" ? origin.from.id : undefined;
  if (
    !owner ||
    !origin.from ||
    !origin.chat ||
    origin.from.is_bot ||
    origin.chat.type !== "private" ||
    origin.from.id !== owner.userId ||
    origin.chat.id !== owner.chatId
  )
    return { ok: false, userId };
  return { ok: true, kind: origin.kind };
}

/** The saved pairing is only valid for the phone currently configured. */
export function ownerMatchesPhone(
  owner: TelegramOwner,
  configuredPhone: string | undefined,
) {
  const expected = normalizePhone(configuredPhone);
  return !!expected && owner.phoneHash === phoneHash(expected);
}
