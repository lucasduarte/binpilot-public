import { uiLocale } from "./i18n";

/** What the screen knows of one of its reads. */
export type ReadState = {
  /** When the data on screen was read (ms). None: never read. */
  at?: number;
  /** A read is running now. */
  busy?: boolean;
  /** Why the last read failed; kept until one works. */
  failed?: string;
};

/** The one rule of every page about what is on screen:
 * - `first`: nothing was read yet ("Lendo…"), never a zero or an "off";
 * - `unread`: nothing was read and the last try failed;
 * - `fresh`: young enough to pass for now;
 * - `old`: older than it should be, with nothing wrong heard yet (a tab that
 *   comes back, a slow read);
 * - `stuck`: old, and the last try failed. A failure alone says nothing while
 *   the data is young. */
export type AgeKind = "first" | "unread" | "fresh" | "old" | "stuck";

export function ageKind(
  read: ReadState,
  now: number,
  staleMs: number,
): AgeKind {
  if (read.at === undefined) return read.failed ? "unread" : "first";
  if (now - read.at <= staleMs) return "fresh";
  return read.failed ? "stuck" : "old";
}

/** What is on screen may no longer be true: it is shown faded. */
export const isAged = (kind: AgeKind) => kind === "old" || kind === "stuck";

const MIN = 60_000;
const ZONE = "America/Sao_Paulo";

/** "4 min", "2 h", "3 d": never less than a minute (nothing younger is said
 * to be old) and never the seconds, which would tick on screen. */
export function ageSpan(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / MIN));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/** "14:12"; another day's carries its date ("25/12 14:12"). */
export function clockText(at: number, now: number): string {
  const day = (ms: number) =>
    new Date(ms).toLocaleDateString(uiLocale(), {
      timeZone: ZONE,
      day: "2-digit",
      month: "2-digit",
    });
  const hour = new Date(at).toLocaleTimeString(uiLocale(), {
    timeZone: ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return day(at) === day(now) ? hour : `${day(at)} ${hour}`;
}

/** The line beside a page's data. `label` names a young read ("Atualizado",
 * "lidas"); `every` says when a failed one is tried again. While a failed read
 * is tried again the words stay (only the sign turns), so nothing blinks. */
export function ageText({
  read,
  now,
  staleMs,
  label = "Atualizado",
  every,
}: {
  read: ReadState;
  now: number;
  staleMs: number;
  label?: string;
  every?: string;
}): string {
  const kind = ageKind(read, now, staleMs);
  if (kind === "first") return "Lendo…";
  if (kind === "unread") return "Não consegui ler";
  const at = read.at!;
  // The clock starts at 0 (use-now.ts): the read's own day, then.
  const clock = clockText(at, now || at);
  if (kind === "fresh") return `${label} ${clock}`;
  if (kind === "stuck")
    return `Sem resposta desde ${clock}${every ? ` · tentando a cada ${every}` : ""}`;
  return `De ${clock}, há ${ageSpan(now - at)}${read.busy ? " · atualizando…" : ""}`;
}

/** How a refresh the owner asked for ended. */
export const refreshedText = (failed: string | undefined, at: number) =>
  failed
    ? `Não atualizou: ${failed}`
    : `Atualizado às ${new Date(at).toLocaleTimeString(uiLocale(), { timeZone: ZONE, hourCycle: "h23" })}.`;

/** The two states a poll keeps (shared-poll.ts), as a read. */
export const pollRead = (state: {
  at?: number;
  loading?: boolean;
  error?: string;
}): ReadState => ({
  ...(state.at !== undefined ? { at: state.at } : {}),
  ...(state.loading ? { busy: true } : {}),
  ...(state.error ? { failed: state.error } : {}),
});
