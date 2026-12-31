import type { Position } from "./types";
import {
  escapeHtml,
  pairName,
  pnlBothText,
  positionValueText,
  quote,
} from "./telegram-format-basics";
import { rangeStatus } from "./telegram-format-range";
import type { Screen } from "./telegram-menu";
import { button, menuButton } from "./telegram-menu-common";
import { menuData } from "./telegram-menu-codec";
import { REMINDER_CHOICES, type Reminder } from "./telegram-reminders";
import { ageShort, spanText } from "./telegram-time-exits";

/** "1 h 12 min" from `from` to `to`; never under a minute. */
const span = (from: number, to: number) =>
  ageShort(new Date(Math.min(from, to - 60_000)).toISOString(), to);

/** A reminder said later than this names what was asked. Why it is late is
 * not said: the bot may have been off, or running with a read or a send
 * that failed. */
const LATE_MS = 5 * 60_000;

/** "⏰ Lembrar" of a position (in ⚙️ Mais): what is set and the times. */
export function reminderScreen(input: {
  position: Position;
  ref: string;
  reminder?: Reminder;
  now: number;
}): Screen {
  const { position, ref, reminder, now } = input;
  const due = reminder ? reminder.dueAt - now : 0;
  return {
    text: [
      `<b>⏰ Lembrete</b> · ${escapeHtml(pairName(position.pool))}`,
      quote([
        reminder
          ? due > 0
            ? `Marcado: aviso daqui a ${span(now, reminder.dueAt)} (pedido há ${span(reminder.setAt, now)}).`
            : "Marcado: o aviso sai na próxima leitura do bot."
          : "Sem lembrete marcado.",
        "O bot manda uma mensagem aqui quando o tempo passar, com o botão desta posição. Só avisa: não mexe em nada.",
      ]),
    ].join("\n"),
    keyboard: [
      ...[REMINDER_CHOICES.slice(0, 3), REMINDER_CHOICES.slice(3)].map((row) =>
        row.map((minutes) =>
          button(
            `${reminder?.minutes === minutes && due > 0 ? "✓ " : ""}${spanText(minutes)}`,
            menuData.remindSet(ref, minutes),
          ),
        ),
      ),
      [
        button("⬅ Mais", menuData.positionSection(ref, "more")),
        button("⬅ Posição", menuData.position(ref)),
      ],
      ...(reminder
        ? [[button("✖ Tirar lembrete", menuData.remindSet(ref, null))]]
        : []),
    ],
  };
}

/** The toast of a tap on a time, or on "✖ Tirar lembrete". */
export const reminderToast = (minutes: number | null) =>
  minutes === null
    ? "Lembrete tirado."
    : `⏰ Lembrete em ${spanText(minutes)}.`;

/** The message when the time comes: the position as it is now and its
 * button. Said late, it names what had been asked. */
export function reminderNotice(input: {
  position: Position;
  ref: string;
  reminder: Reminder;
  now: number;
}): Screen {
  const { position, ref, reminder, now } = input;
  const late = now - reminder.dueAt > LATE_MS;
  return {
    text: [
      `<b>⏰ Lembrete</b> · ${escapeHtml(pairName(position.pool))}`,
      quote([
        `Você pediu há ${span(reminder.setAt, now)}${late ? ` (era para ${spanText(reminder.minutes)}: saiu com atraso)` : ""}.`,
        `💰 ${escapeHtml(positionValueText(position))} · PnL ${escapeHtml(pnlBothText(position))}`,
        rangeStatus(position),
      ]),
    ].join("\n"),
    keyboard: [
      [button("📍 Abrir posição", menuData.position(ref)), menuButton()],
      [button("⏰ Lembrar de novo", menuData.remind(ref))],
    ],
  };
}
