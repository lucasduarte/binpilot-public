import {
  TELEGRAM_KIND,
  defaultTelegramStore,
  type TelegramStore,
} from "./telegram-store";

/** "⏰ Lembrar" of a position: the owner asks
 * the bot to send a message in some time ("me lembre em 2 h"), with the
 * button of the position. It only tells: no rule reads it and nothing is
 * sent to the chain. One reminder per position; asking again replaces it.
 * Kept in the bot's store, per wallet, so it survives a restart: one that
 * came due while the bot was off is said when it is back, with the real
 * time since it was asked. */

/** The times offered, in minutes. */
export const REMINDER_CHOICES = [30, 60, 120, 240, 720, 1440] as const;
export type ReminderMinutes = (typeof REMINDER_CHOICES)[number];
export const isReminderChoice = (value: number): value is ReminderMinutes =>
  (REMINDER_CHOICES as readonly number[]).includes(value);

export type Reminder = {
  /** The position's address. */
  position: string;
  /** When it was asked and when it is due (ms). */
  setAt: number;
  dueAt: number;
  /** What was asked ("2 h"), in minutes. */
  minutes: number;
  /** Its time came and the position was not in the read: since when (ms).
   * Absent while the position is seen. */
  missingSince?: number;
};
export type ReminderBook = { reminders: Reminder[] };

/** More than a wallet ever has open; the oldest asked goes first. */
export const REMINDER_LIMIT = 40;
/** A due reminder whose position is not in the read is kept this long,
 * counted from the first read without it (`missingSince`), before it is
 * dropped unsaid: one read without the position (a read that came back
 * short) must not lose it, however late the reminder already is; a position
 * really closed was told by its own notice. */
export const REMINDER_GONE_GRACE_MS = 10 * 60_000;

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** What the store holds, as a book: anything that is not a whole reminder
 * is left out (never a reminder with a time that is not one). */
export function parseReminderBook(value: unknown): ReminderBook {
  const list = (value as { reminders?: unknown } | null)?.reminders;
  if (!Array.isArray(list)) return { reminders: [] };
  const seen = new Set<string>();
  const reminders: Reminder[] = [];
  for (const item of list as Partial<Reminder>[]) {
    if (
      !item ||
      typeof item.position !== "string" ||
      !item.position ||
      seen.has(item.position) ||
      !finite(item.setAt) ||
      !finite(item.dueAt) ||
      !finite(item.minutes) ||
      item.minutes <= 0
    )
      continue;
    seen.add(item.position);
    reminders.push({
      position: item.position,
      setAt: item.setAt,
      dueAt: item.dueAt,
      minutes: item.minutes,
      ...(finite(item.missingSince) ? { missingSince: item.missingSince } : {}),
    });
  }
  return { reminders };
}

export const reminderOf = (book: ReminderBook, position: string) =>
  book.reminders.find((reminder) => reminder.position === position);

/** The book with the position's reminder set to `minutes` from `now`, or
 * without it (null). Never more than REMINDER_LIMIT: the oldest asked go. */
export function withReminder(
  book: ReminderBook,
  position: string,
  minutes: number | null,
  now: number,
): ReminderBook {
  const others = book.reminders.filter((r) => r.position !== position);
  if (minutes === null) return { reminders: others };
  const reminders = [
    ...others,
    { position, setAt: now, dueAt: now + minutes * 60_000, minutes },
  ];
  return {
    reminders: reminders
      .sort((a, b) => a.setAt - b.setAt)
      .slice(-REMINDER_LIMIT),
  };
}

/** The book with the position's reminder marked as missing from the reads
 * since `since`, or seen again (undefined). */
export const withMissingSince = (
  book: ReminderBook,
  position: string,
  since: number | undefined,
): ReminderBook => ({
  reminders: book.reminders.map((r) =>
    r.position !== position
      ? r
      : {
          position: r.position,
          setAt: r.setAt,
          dueAt: r.dueAt,
          minutes: r.minutes,
          ...(since === undefined ? {} : { missingSince: since }),
        },
  ),
});

/** The reminders whose time has come, the earliest first. */
export const dueReminders = (book: ReminderBook, now: number) =>
  book.reminders
    .filter((reminder) => reminder.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt);

const reminderId = (wallet: string) => `reminders:${wallet}`;
export const readReminders = async (
  wallet: string,
  store: TelegramStore = defaultTelegramStore,
) => parseReminderBook(await store.get(TELEGRAM_KIND, reminderId(wallet)));
export const saveReminders = (
  wallet: string,
  book: ReminderBook,
  store: TelegramStore = defaultTelegramStore,
) =>
  book.reminders.length
    ? store.put(TELEGRAM_KIND, reminderId(wallet), wallet, book)
    : store.remove(TELEGRAM_KIND, reminderId(wallet));
