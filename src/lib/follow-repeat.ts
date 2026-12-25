/** A build of the follower's move that is refused the same way again and
 * again with nothing signed or sent (e.g. the unsigned simulation answers the
 * same program error on every attempt) is not a one-off to tell the owner
 * about every few minutes: it is a standing condition. This module keeps the
 * pure rules for it (range-follow wires them):
 * - the first FOLLOW_REPEAT_FREE attempts behave as before;
 * - from the next one, once the streak is 15 minutes old, the retries space
 *   out (repeatDelayMs, capped at 5 min) and the
 *   "checking again" notice is limited to one per FOLLOW_REPEAT_NOTICE_MS;
 * - after FOLLOW_STUCK_MS of the same refusal the owner gets one real
 *   attention notice (repeated at the same limit) saying what is stuck.
 * The streak lives in the follower's job (memory): a restart or a recreated
 * job starts a new one, so "since" counts from the last start (no rule field
 * carries it today; the notice then says so honestly by its own clock). */
import { uiLocale } from "./i18n";
export const FOLLOW_REPEAT_FREE = 3;
export const FOLLOW_REPEAT_NOTICE_MS = 6 * 3_600_000;
export const FOLLOW_STUCK_MS = 3_600_000;
export const FOLLOW_REPEAT_MAX_DELAY_MS = 300_000;
/** Attempts further apart than this are not "in a row": a new streak. */
export const FOLLOW_REPEAT_GAP_MS = 20 * 60_000;

export type RefusalStreak = {
  key: string;
  since: number;
  count: number;
  lastAt: number;
  /** Last "checking again" or attention notice of this streak. */
  noticedAt?: number;
  /** Last attention notice (stuck for over an hour). */
  stuckAt?: number;
};

const CUSTOM = /"Custom"\s*:\s*(\d+)/;
const HEX = /\b0x[0-9a-f]{3,}\b/i;
const NAMED = /\bExceeded[A-Za-z]+/;
/** What makes two refusals "the same": the step that failed and the program
 * error code (or its name), else the text with its numbers blanked. */
export function refusalKey(step: string, text: string) {
  const code =
    CUSTOM.exec(text)?.[1] ?? HEX.exec(text)?.[0] ?? NAMED.exec(text)?.[0];
  return `${step}:${code ?? text.replace(/\d+/g, "#").slice(0, 120)}`;
}

/** The streak after one more refusal with this key at `now`. */
export function nextRefusal(
  previous: RefusalStreak | undefined,
  key: string,
  now: number,
): RefusalStreak {
  if (
    !previous ||
    previous.key !== key ||
    now - previous.lastAt > FOLLOW_REPEAT_GAP_MS
  )
    return { key, since: now, count: 1, lastAt: now };
  return { ...previous, count: previous.count + 1, lastAt: now };
}

export const refusalRepeated = (streak: RefusalStreak) =>
  streak.count > FOLLOW_REPEAT_FREE;

/** The spacing only grows past the caller's own once the streak is this old:
 * a transient refusal (a price race that happens to answer the same code a
 * few times) must keep the follower's usual pace while the market moves. */
export const FOLLOW_REPEAT_GROW_AFTER_MS = 15 * 60_000;

/** Wait before the next attempt of a repeated refusal: 60 s, 2, 4, then 5
 * minutes, but only once the streak is FOLLOW_REPEAT_GROW_AFTER_MS old (a
 * young one keeps `base`, the spacing the caller already had). Never
 * shorter than `base`. */
export const repeatDelayMs = (
  streak: RefusalStreak,
  base = 0,
  now = streak.lastAt,
) =>
  refusalRepeated(streak) && now - streak.since >= FOLLOW_REPEAT_GROW_AFTER_MS
    ? Math.max(
        base,
        Math.min(
          FOLLOW_REPEAT_MAX_DELAY_MS,
          30_000 * 2 ** (streak.count - FOLLOW_REPEAT_FREE),
        ),
      )
    : base;

/** Which notice a repeated refusal owes at `now`, if any. Not repeated: none
 * (the caller keeps its own notice rule). */
export function repeatNoticeDue(
  streak: RefusalStreak,
  now: number,
): "stuck" | "repeat" | undefined {
  if (!refusalRepeated(streak)) return undefined;
  if (
    now - streak.since >= FOLLOW_STUCK_MS &&
    now - (streak.stuckAt ?? -Infinity) >= FOLLOW_REPEAT_NOTICE_MS
  )
    return "stuck";
  if (
    now - streak.since < FOLLOW_STUCK_MS &&
    now - (streak.noticedAt ?? -Infinity) >= FOLLOW_REPEAT_NOTICE_MS
  )
    return "repeat";
  return undefined;
}

const clock = (at: number) =>
  new Date(at).toLocaleString(uiLocale(), {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

/** The notice texts, in Portuguese as the owner reads them. */
export function repeatNoticeText(
  kind: "stuck" | "repeat",
  streak: RefusalStreak,
  reason: string,
  now: number,
) {
  const since = clock(streak.since);
  const minutes = Math.round((now - streak.since) / 60_000);
  const nextMin = Math.round(repeatDelayMs(streak, 0, now) / 60_000);
  if (kind === "repeat")
    return {
      title: "Acompanhamento ativo: a mesma falha se repete",
      details: [
        reason,
        `Já são ${streak.count} tentativas iguais desde ${since} (horário de Brasília). Nada foi enviado e a posição está como estava.`,
        `O acompanhamento segue tentando sozinho (a cada ${nextMin} min, no máximo). Para não encher o Telegram, este aviso só volta daqui a 6 horas.`,
      ],
    };
  return {
    title: "Acompanhamento travado: não consegui mover a faixa",
    details: [
      `Faz mais de 1 hora (${minutes} min, desde ${since}, horário de Brasília) que o acompanhamento não consegue mover a faixa: ${streak.count} tentativas, todas recusadas do mesmo jeito.`,
      reason,
      "Nada foi enviado nem pago: a posição está como estava, parada, enquanto o preço segue longe dela.",
      "Se preferir não esperar, feche a posição pelo card dela (Zap Out ou fechar); o acompanhamento continua tentando enquanto isso. Este aviso volta a cada 6 horas se nada mudar.",
    ],
  };
}
