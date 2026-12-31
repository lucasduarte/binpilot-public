import type { get, put, remove } from "./store";
import type { NotificationEvent, NotificationType } from "./notify";
import { logSwallowed } from "./diagnostic-log";
import { localDayKey } from "./telegram-format";

/** The Telegram message a later notice may rewrite or take the place of, so
 * that one episode is one message in the chat:
 * - `move`: a movement of a position (Auto Grid, Acompanhar, blocks): its
 *   start, each retry and its end are the same message, rewritten;
 * - `below`: the position under its range: the daily reminder takes the place
 *   of the one before, the return rewrites it;
 * - `updated`: "Bot atualizado", one line a day.
 *
 * Kept in the store: every deploy restarts the engine, and a message left at
 * "refazendo a faixa" would never be closed. */
export const NOTICE_SLOT_KIND = "notification-message";
/** An edit makes no sound and moves nothing up the chat: past this long
 * since it was last written, the news goes out as a new message (and the old
 * one leaves). */
export const NOTICE_REWRITE_MS = 60 * 60_000;

export type NoticeSlot = {
  messageId: number;
  /** The chat it is in: another one was paired since, and it is not ours. */
  chatId: string;
  /** Last written (sent or rewritten). */
  at: number;
};
type SlotName = "move" | "below" | "updated";

/** The notices that say a movement stopped: with one of them out, the
 * message still telling it as under way is wrong and leaves. */
const STOPS_MOVE = new Set<NotificationType>([
  "follow-failed",
  "follow-stopped",
  "automation-paused",
  "operation-attention",
]);

export type SlotPlan = {
  /** The messages this notice may rewrite, the first one open wins; the
   * others leave. */
  closes: string[];
  /** The one it is from now on; absent: nothing rewrites it later. */
  keeps?: string;
  /** Rewritten in place; otherwise a new message goes out and the ones it
   * closes leave once it did. */
  rewrite: boolean;
  /** The old message stays in the chat when a new one had to be sent. */
  leaves?: true;
};
const slotKey = (name: SlotName, event: NotificationEvent) =>
  name === "updated"
    ? name
    : `${name}:${event.wallet ?? ""}:${event.position ?? ""}`;

/** What a notice does with the messages before it. Undefined: a message of
 * its own, like any other. Pure. */
export function slotPlan(
  event: NotificationEvent,
  rings: boolean,
): SlotPlan | undefined {
  if (event.type === "engine-updated")
    return event.level === "info" || event.level === undefined
      ? {
          closes: [slotKey("updated", event)],
          keeps: slotKey("updated", event),
          rewrite: !rings,
          leaves: true,
        }
      : undefined;
  if (!event.position) return undefined;
  const move = slotKey("move", event);
  const below = slotKey("below", event);
  if (event.type === "accumulate-below")
    return { closes: [below], keeps: below, rewrite: false };
  const closes = [
    ...(event.move || (rings && STOPS_MOVE.has(event.type)) ? [move] : []),
    ...(event.type === "range-enter" ? [below] : []),
  ];
  if (!closes.length) return undefined;
  return {
    closes,
    ...(event.move === "step" ? { keeps: move } : {}),
    // A notice that rings is a message of its own: an edit makes no sound.
    rewrite: !rings,
  };
}
/** The message of the movement under way of a notice's position. */
export const moveSlot = (event: NotificationEvent) =>
  event.position ? slotKey("move", event) : undefined;

/** Still the message to rewrite: recent, and for "Bot atualizado" of the
 * same day. */
export function rewritable(key: string, slot: NoticeSlot, now: number) {
  const age = now - slot.at;
  if (age < 0) return false;
  return key === "updated"
    ? localDayKey(slot.at) === localDayKey(now)
    : age < NOTICE_REWRITE_MS;
}

export function createNoticeSlots(d: {
  get: typeof get;
  put: typeof put;
  remove?: typeof remove;
}) {
  /** Reads and writes of one message, in order: an end waits for its start
   * to have a message to rewrite. */
  const turns = new Map<string, Promise<unknown>>();
  return {
    inTurn<T>(keys: readonly string[], run: () => Promise<T>): Promise<T> {
      const before = Promise.all(
        keys.map((key) => turns.get(key)?.catch(() => undefined)),
      );
      const result = before.then(run);
      for (const key of keys) turns.set(key, result);
      const done = () => {
        for (const key of keys)
          if (turns.get(key) === result) turns.delete(key);
      };
      result.then(done, done);
      return result;
    },
    /** Its message, if one is on record in this chat. Never throws. */
    async read(key: string, chatId: string): Promise<NoticeSlot | undefined> {
      const slot = await d
        .get<NoticeSlot>(NOTICE_SLOT_KIND, key)
        .catch((error) => (logSwallowed("notice-slots:read", error), null));
      return slot &&
        slot.chatId === chatId &&
        Number.isSafeInteger(slot.messageId) &&
        slot.messageId > 0 &&
        Number.isFinite(slot.at)
        ? slot
        : undefined;
    },
    async write(key: string, wallet: string, slot: NoticeSlot) {
      await d
        .put<NoticeSlot>(NOTICE_SLOT_KIND, key, wallet, slot)
        .catch((error) => logSwallowed("notice-slots:write", error));
    },
    async clear(key: string) {
      // Without a way to remove it, a record that names no message.
      await (
        d.remove
          ? d.remove(NOTICE_SLOT_KIND, key)
          : d.put<NoticeSlot>(NOTICE_SLOT_KIND, key, "", {
              messageId: 0,
              chatId: "",
              at: 0,
            })
      ).catch((error) => logSwallowed("notice-slots:clear", error));
    },
  };
}
