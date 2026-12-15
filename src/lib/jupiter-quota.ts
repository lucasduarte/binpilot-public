
/** Assumed until the headers say otherwise. */
export const JUPITER_FALLBACK_LIMIT = 60;
export const JUPITER_FALLBACK_WINDOW_MS = 60_000;

export const JUPITER_PROTECTIVE_REQUESTS = 9;
export const JUPITER_PROTECTIVE_TENTHS = 8;

/** Optional lookups, most important first. Each class leaves the classes
 * above it this many tenths of the part of the bucket open to optional
 * traffic. */
export type JupiterOptionalClass =
  /** Realizable quote of a crossed trigger, or of a confirmation (never
   * from the protective share). */
  | "urgent"
  /** Routine realizable quotes (near, seed, refresh, the TP/SL screen). */
  | "routine"
  | "sweep"
  | "scanner"
  | "images";
const KEEP_TENTHS: Record<
  JupiterOptionalClass,
  { tenths: number; up: boolean }
> = {
  urgent: { tenths: 0, up: false },
  routine: { tenths: 1, up: false },
  sweep: { tenths: 1, up: false },
  scanner: { tenths: 2, up: true },
  images: { tenths: 4, up: true },
};

const whole = (value: number) =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
export const jupiterWindowMs = (windowMs: number | undefined) =>
  windowMs !== undefined && Number.isFinite(windowMs) && windowMs > 0
    ? windowMs
    : JUPITER_FALLBACK_WINDOW_MS;

/** Requests of the bucket no optional lookup may take: they belong to the
 * protective sales (and to the quote that confirms an exit already built). */
export function jupiterProtectiveReserve(limit: number) {
  const size = whole(limit);
  return Math.min(
    size,
    JUPITER_PROTECTIVE_REQUESTS,
    // Integer arithmetic: 0.7 * 10 is not 7 in floating point.
    Math.round((size * JUPITER_PROTECTIVE_TENTHS) / 10),
  );
}
/** Size of the part of the bucket open to optional lookups. */
export const jupiterOptionalRoom = (limit: number) =>
  whole(limit) - jupiterProtectiveReserve(limit);
/** The same as a rate: optional requests per minute the bucket can carry. */
export const jupiterOptionalPerMinute = (limit: number, windowMs?: number) =>
  Math.floor((jupiterOptionalRoom(limit) * 60_000) / jupiterWindowMs(windowMs));
/** What must still be left in the bucket AFTER a request of this class: the
 * protective share plus what the class leaves to the ones above it. */
export function jupiterOptionalFloor(
  limit: number,
  optional: JupiterOptionalClass,
) {
  const room = jupiterOptionalRoom(limit);
  const { tenths, up } = KEEP_TENTHS[optional];
  const keep = (room * tenths) / 10;
  return (
    jupiterProtectiveReserve(limit) +
    // Never the whole room: a class that exists can use at least one.
    Math.min(Math.max(0, room - 1), up ? Math.ceil(keep) : Math.floor(keep))
  );
}
/** Whether `requests` of this class fit now, with `remaining` left in the
 * bucket (in-flight requests already taken off). */
export const jupiterOptionalFits = (
  account: { limit: number; remaining: number },
  optional: JupiterOptionalClass,
  requests = 1,
) =>
  account.remaining - Math.max(1, requests) >=
  jupiterOptionalFloor(account.limit, optional);

/** "10 consultas a cada 10 segundos (60 por minuto)", or "60 consultas por
 * minuto" when the bucket is one minute wide. */
export function jupiterQuotaText(limit: number, windowMs?: number) {
  const window = jupiterWindowMs(windowMs);
  if (window === 60_000) return `${limit} consultas por minuto`;
  const seconds = Math.round(window / 1000);
  const perMinute = Math.floor((limit * 60_000) / window);
  return `${limit} consultas a cada ${seconds === 1 ? "segundo" : `${seconds} segundos`} (${perMinute} por minuto)`;
}
