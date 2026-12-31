import type { Position } from "./types";
import {
  reminderNotice,
  reminderScreen,
  reminderToast,
} from "./telegram-menu-reminder";
import type { MenuTap, Screen } from "./telegram-menu";
import {
  REMINDER_GONE_GRACE_MS,
  dueReminders,
  readReminders,
  reminderOf,
  saveReminders,
  withMissingSince,
  withReminder,
} from "./telegram-reminders";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";
import type { TelegramStore } from "./telegram-store";

type ReminderTap = Extract<MenuTap, { type: "remind" | "remindSet" }>;

/** "⏰ Lembrar" of a position (in ⚙️ Mais): its screen, a time, taking it
 * off. Only the bot's own note: nothing is sent to the chain and no rule
 * reads it. One tap of runMenu (telegram-bot-menu.ts). */
export async function runReminderTap(
  run: MenuRun,
  tap: ReminderTap,
): Promise<string | void> {
  const { bot, chatId, render, ref, located } = run;
  if (!located) return void (await render(goneScreen()));
  const { position, wallet } = located;
  const store = bot.d.store;
  const now = bot.d.now();
  const book = await readReminders(wallet, store);
  if (tap.type === "remind") {
    bot.noteFreshScreen(
      chatId,
      await render(
        reminderScreen({
          position,
          ref,
          reminder: reminderOf(book, position.address),
          now,
        }),
      ),
    );
    return;
  }
  const next = withReminder(book, position.address, tap.minutes, now);
  await saveReminders(wallet, next, store);
  await render(
    reminderScreen({
      position,
      ref,
      reminder: reminderOf(next, position.address),
      now,
    }),
  );
  return reminderToast(tap.minutes);
}

/** Says the reminders whose time has come (the bot's cycle). The positions
 * are read only when one is due. A reminder goes off the book once its
 * message was sent; one whose position is not in the read waits
 * REMINDER_GONE_GRACE_MS from the first read without it before it is
 * dropped unsaid (the close was told by its own notice). A send that fails
 * keeps it for the next cycle. Returns how many were said. */
export async function fireReminders(input: {
  wallet: string;
  now: number;
  store: TelegramStore;
  positions: () => Promise<Position[]>;
  refOf: (address: string) => Promise<string>;
  send: (screen: Screen) => Promise<unknown>;
}) {
  const { wallet, now, store } = input;
  let book = await readReminders(wallet, store);
  const due = dueReminders(book, now);
  if (!due.length) return 0;
  const positions = await input.positions();
  let said = 0;
  for (const reminder of due) {
    const position = positions.find((p) => p.address === reminder.position);
    if (!position) {
      // The grace runs from the first read without the position, not from
      // the reminder's time: one already overdue (the bot was off, the reads
      // failed) is not lost to a single read that came back short.
      const since = reminder.missingSince;
      if (since === undefined || since > now) {
        book = withMissingSince(book, reminder.position, now);
        await saveReminders(wallet, book, store);
        continue;
      }
      if (now - since < REMINDER_GONE_GRACE_MS) continue;
    } else {
      // Seen again: a later miss starts its own grace, also when this send
      // fails and the reminder stays.
      if (reminder.missingSince !== undefined) {
        book = withMissingSince(book, reminder.position, undefined);
        await saveReminders(wallet, book, store);
      }
      await input.send(
        reminderNotice({
          position,
          ref: await input.refOf(position.address),
          reminder,
          now,
        }),
      );
      said++;
    }
    book = withReminder(book, reminder.position, null, now);
    await saveReminders(wallet, book, store);
  }
  return said;
}
