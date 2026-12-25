import { currentLanguage } from "./i18n";

/** Short age text ("45 min", "5 h", "3 d 4 h", "2 meses", "1 a 3 m") for a
 * past ISO date. Missing, invalid or future dates give "—": never invented. */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function formatAge(iso: string | undefined | null, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) return "—";
  const ms = now - at;
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h`;
  const days = Math.floor(ms / DAY);
  if (days < 7) {
    const hours = Math.floor((ms - days * DAY) / HOUR);
    return hours ? `${days} d ${hours} h` : `${days} d`;
  }
  if (days < 60) return `${days} d`;
  if (days < 365) return `${Math.floor(days / 30)} meses`;
  const years = Math.floor(days / 365);
  const months = Math.floor((days - years * 365) / 30);
  // "1 a 3 m" reads as a range once translated: the units are chosen here.
  const [y, m] = currentLanguage() === "en" ? ["y", "mo"] : ["a", "m"];
  return months ? `${years} ${y} ${months} ${m}` : `${years} ${y}`;
}

/** The two ages of a position row: the pool's and the position's. A part
 * whose date is missing, invalid or in the future is left out (undefined):
 * the panel then shows the other one alone, never a loose "—". */
export function positionAges(
  poolCreatedAt: string | undefined | null,
  openedAt: string | undefined | null,
  now: number,
): { pool?: string; position?: string } {
  const known = (iso: string | undefined | null) => {
    const text = formatAge(iso, now);
    return text === "—" ? undefined : text;
  };
  return { pool: known(poolCreatedAt), position: known(openedAt) };
}
