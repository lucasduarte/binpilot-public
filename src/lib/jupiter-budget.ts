import { join } from "node:path";
import { dataDirectory } from "./engine-control";
import { createTrail, type Trail } from "./diagnostic-log";
import { serverEnv } from "./runtime-config";
import type { NotificationEvent } from "./notify";
import type { JupiterOrigin, JupiterUsage } from "./types";
import {
  JUPITER_FALLBACK_LIMIT,
  JUPITER_FALLBACK_WINDOW_MS,
  jupiterOptionalFloor,
  jupiterProtectiveReserve,
  jupiterQuotaText,
  type JupiterOptionalClass,
} from "./jupiter-quota";

export type { JupiterOrigin, JupiterUsage };

/** Lookups the terminal works without for a while (caches, optional data),
 * with the class each one has in the part of the bucket open to them. */
const OPTIONAL: ReadonlyMap<JupiterOrigin, JupiterOptionalClass> = new Map([
  ["scanner", "scanner"],
  ["images", "images"],
  // The TP/SL monitor falls back to the reference PnL without it. Its own
  // budget (realizable-pnl.ts) holds the routine quotes further back.
  ["realizable-pnl", "urgent"],
  // The wallet sweep is a clean-up: it waits for a protective exit.
  ["sweep", "sweep"],
  // "Coletar na faixa" waits a cycle without its cost (fees-in-range.ts):
  // as a routine quote.
  ["fees-in-range", "routine"],
  // An opening's review says the market price is unknown meanwhile: an
  // informational check, below the realizable quotes and the sweep.
  ["opening", "scanner"],
] as const);
/** A lookup of this class is deferred while a protective exit sells, and
 * never takes from the share of the bucket kept for one. */
export const jupiterOriginDeferrable = (origin: JupiterOrigin) =>
  OPTIONAL.has(origin);
/** `/swap/v2/execute` has its own bucket: its headers describe that bucket and
 * must not move the main meter. */
const OWN_BUCKET: ReadonlySet<JupiterOrigin> = new Set(["execute"]);

export { JUPITER_FALLBACK_LIMIT };
/** The minute the notices reason in ("no último minuto", an episode of
 * refusals) and for which requests are remembered; also the bucket's window
 * until the headers tell it. The bucket itself is `bucketWindowMs`. */
export const JUPITER_WINDOW_MS = JUPITER_FALLBACK_WINDOW_MS;
/** A reset further away than this is not the window of a rate bucket. */
const WINDOW_MAX_MS = JUPITER_WINDOW_MS;
/** Readings of the window kept: a stray one is forgotten, a plan change
 * is followed. */
const WINDOW_READINGS_KEPT = 8;
/** Longest round trip of an answer whose reset is read as the window. */
export const JUPITER_WINDOW_RTT_MS = 500;
/** The reset comes in whole seconds, so one reading of the window may be up
 * to a second short: requests are counted for this much longer. */
const WINDOW_SLACK_MS = 1_000;
export const JUPITER_USAGE_WARNING_RATIO = 0.7;
export const JUPITER_USAGE_WARNING_AFTER_MS = 2 * 60_000;
/** A notice of each kind is repeated only after this long without one. */
export const JUPITER_NOTICE_QUIET_MS = 30 * 60_000;
/** Refusals (429) are an episode while no full window passes without one.
 * The episode is announced when a refusal still arrives this long after its
 * first: the quota is a sliding 60 s window, so a burst (the scanner opening,
 * a few previews at once) is over within one window and Jupiter does not
 * punish it, while a refusal one whole window later means the steady use
 * does not fit the plan. */
export const JUPITER_REFUSALS_SUSTAINED_MS = JUPITER_WINDOW_MS;
/** Refusals of protective-exit quotes inside one window that are announced
 * at once. One or two are the designed path (the quote waits for the window
 * and goes on); the third means the sale has already waited twice, seconds
 * of a ladder that reaches its last step in about 15 s. */
export const JUPITER_PROTECTIVE_REFUSALS = 3;
/** Refusals that never last a whole window are still news when they keep
 * coming back: one every 61 s for hours, or every step of a backoff ladder
 * (0, 8, 24, 56, 120, 240 s) refused, never fit the episode above. They are
 * announced when the long window holds at least JUPITER_SPREAD_REFUSALS of
 * them in at least JUPITER_SPREAD_EPISODES separate episodes. Three episodes
 * because one is a burst and two may be the scanner opened twice; five
 * refusals so three lone ones in ten minutes (of some 600 requests a free
 * plan allows in that time) say nothing. Ten minutes covers the whole
 * backoff ladder of a paused operation twice over and is a third of the
 * quiet period, so this is told at most once per long window. */
export const JUPITER_SPREAD_WINDOW_MS = 10 * 60_000;
export const JUPITER_SPREAD_REFUSALS = 5;
export const JUPITER_SPREAD_EPISODES = 3;
/** Refusals of protective-exit quotes that repeat without ever being three
 * in one window (two a minute, minute after minute) are the same harm: by
 * the fourth in five minutes the sale has waited four times. A single quote
 * that comes through after two waits stays the designed path. */
export const JUPITER_PROTECTIVE_REPEAT_WINDOW_MS = 5 * 60_000;
export const JUPITER_PROTECTIVE_REPEAT_REFUSALS = 4;
export const JUPITER_PROTECTIVE_RETRIES = 5;
export const JUPITER_PROTECTIVE_MAX_WAIT_MS = 5_000;
export const JUPITER_NEXT_PLAN =
  "Developer: $25 por mês, 10 consultas por segundo";
export const JUPITER_PORTAL_URL = "https://developers.jup.ag";

export class JupiterDeferredError extends Error {
  constructor(
    message = "Consulta à Jupiter adiada: há uma saída de proteção em andamento.",
  ) {
    super(message);
    this.name = "JupiterDeferredError";
  }
}
/** An optional lookup not sent because it would take from the share of the
 * bucket kept for the protective sales. Nothing was spent. */
export class JupiterQuotaError extends JupiterDeferredError {
  constructor() {
    super(
      "Consulta à Jupiter adiada: a cota livre agora fica guardada para as vendas de proteção.",
    );
    this.name = "JupiterQuotaError";
  }
}

type Sample = {
  at: number;
  origin: JupiterOrigin;
  status: number;
  /** When the request left (absent in states kept from before). */
  startedAt?: number;
};
type State = {
  samples: Sample[];
  /** From the last response of the main bucket. */
  limit?: number;
  used?: number;
  remaining?: number;
  resetAt?: number;
  headersAt?: number;
  /** When the request that brought `used` was sent. */
  headerStartedAt?: number;
  /** Local instant from which one request of `used` is known to have left. */
  usedDropsAt?: number;
  /** The bucket's window as the resets say: the furthest reset seen in each
   * of the last periods (WINDOW_MEMORY_MS). */
  windowReadings?: number[];
  /** Requests of the main bucket sent and not answered yet. */
  pending?: number;
  /** The main bucket answered at least once (with or without headers). */
  answered?: boolean;

  /** Optional lookups not sent to leave the protective share alone. */
  held?: number;
  /** A lower quota read once, waiting for a second reading to confirm it. */
  lowerLimit?: number;
  /** Protective exits selling now: token → instant the mark expires. */
  protective: Map<symbol | string, number>;
  deferred: number;
  overSince?: number;
  watchedAt?: number;
  usageNoticeAt?: number;
  lastRejectedAt?: number;
  /** Refusals of the main bucket in the long window, oldest first. */
  refusals: { at: number; protective: boolean }[];
  /** First refusal of the current episode of refusals. */
  refusedSince?: number;
  /** The current episode was already announced (either notice). */
  refusalsAnnounced?: boolean;
  refusalNoticeAt?: number;
  /** The current episode already told of a protective exit held back. */
  protectiveAnnounced?: boolean;
  protectiveNoticeAt?: number;
  /** Highest use of the window in the last 24 h (hourly buckets). */
  peaks: { hour: number; used: number }[];
};
export type JupiterBudgetIo = {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  trail: () => Pick<Trail, "record">;
  notify: (event: NotificationEvent) => void;
};

const DAY_MS = 24 * 60 * 60_000;
const runtime = globalThis as unknown as {
  binpilotJupiterBudget?: State;
  binpilotJupiterTrail?: Map<string, Trail>;
};
const fresh = (): State => ({
  samples: [],
  refusals: [],
  protective: new Map(),
  deferred: 0,
  peaks: [],
});
const state = () => {
  const s = (runtime.binpilotJupiterBudget ||= fresh());
  // A state kept across a hot reload from before this list existed.
  s.refusals ||= [];
  return s;
};
export const resetJupiterBudget = () => {
  runtime.binpilotJupiterBudget = fresh();
};

/** One line per request: 30 days or 500 MB (about 200 bytes a line; a free
 * plan used to its limit writes some 15 MB a day). */
export function jupiterTrail() {
  const directory = join(dataDirectory(), "logs");
  const trails = (runtime.binpilotJupiterTrail ||= new Map());
  let trail = trails.get(directory);
  if (!trail)
    trails.set(
      directory,
      (trail = createTrail(directory, "jupiter.log", {
        maxBytes: 10 * 1024 * 1024,
        files: 49,
        maxAgeMs: 30 * DAY_MS,
      })),
    );
  return trail;
}

const defaults: JupiterBudgetIo = {
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  trail: jupiterTrail,
  // Loaded on demand: this module sits under price and token readers that the
  // panel also imports, and a notice is rare.
  notify: (event) =>
    void import("./notify").then(
      (module) => module.notify(event),
      () => undefined,
    ),
};

function prune(s: State, now: number) {
  let drop = 0;
  while (
    drop < s.samples.length &&
    now - s.samples[drop].at >= JUPITER_WINDOW_MS + WINDOW_SLACK_MS
  )
    drop++;
  if (drop) s.samples.splice(0, drop);
  // Bounded even if the clock stalls: far above any plan's per-minute quota.
  if (s.samples.length > 20_000) s.samples.splice(0, s.samples.length - 20_000);
  // A clock that went back makes the later entries unreadable: start over.
  if (s.refusals.length && s.refusals.at(-1)!.at > now) s.refusals = [];
  let old = 0;
  while (
    old < s.refusals.length &&
    now - s.refusals[old].at >= JUPITER_SPREAD_WINDOW_MS
  )
    old++;
  if (old) s.refusals.splice(0, old);
  if (s.refusals.length > 5_000)
    s.refusals.splice(0, s.refusals.length - 5_000);
}
const header = (response: Response, name: string) => {
  const raw = response.headers?.get?.(name);
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

function measuredWindowMs(s: State) {
  const readings = s.windowReadings ?? [];
  const agree = readings.some((one, i) =>
    readings.some((other, j) => i !== j && Math.abs(one - other) <= 1_000),
  );
  return agree ? Math.max(...readings) : undefined;
}
const bucketWindowMs = (s: State) => measuredWindowMs(s) ?? JUPITER_WINDOW_MS;
/** One reading of the window: how far the reset was from a request that was
 * alone in its bucket (Jupiter counted 1), in whole seconds. Only such a
 * request reads the whole window: any other reads less, and a window
 * believed too short would let requests be forgotten here while Jupiter
 * still counts them. Both ends are Jupiter's own clock (the reset and the
 * Date header), so a local clock that is off, ahead or behind by any
 * amount, changes nothing. The Date is stamped when Jupiter answers: only
 * an answer back within JUPITER_WINDOW_RTT_MS is read (a slow one would
 * read the window short by its delay). Without a Date nothing is learned
 * and the fallback minute stands. A reading past a minute is not a rate
 * window and is ignored. */
function noteWindow(
  s: State,
  resetMs: number,
  serverNow: number | undefined,
  roundTripMs: number,
) {
  if (serverNow === undefined) return;
  if (!(roundTripMs >= 0 && roundTripMs <= JUPITER_WINDOW_RTT_MS)) return;
  const reading = resetMs - serverNow;
  if (!(reading > 0) || reading > WINDOW_MAX_MS) return;
  const ms = Math.min(WINDOW_MAX_MS, Math.ceil(reading / 1000) * 1000);
  s.windowReadings = [...(s.windowReadings ?? []), ms].slice(
    -WINDOW_READINGS_KEPT,
  );
}
/** Requests of the main bucket this process had answered inside the
 * bucket's window. A request counts from its answer, later than Jupiter
 * counted it, and for WINDOW_SLACK_MS more: it is never forgotten here
 * before it left the bucket there. */
function localUse(s: State, now: number, holdMs: number) {
  let count = 0;
  for (const sample of s.samples)
    if (!OWN_BUCKET.has(sample.origin) && now - sample.at < holdMs) count++;
  return count;
}
const holdMs = (s: State) => {
  const measured = measuredWindowMs(s);
  return (measured ?? JUPITER_WINDOW_MS) + WINDOW_SLACK_MS;
};
/** The samples of the minute the notices and the screen speak of. */
const lastMinute = (s: State, now: number) =>
  s.samples.filter((sample) => now - sample.at < JUPITER_WINDOW_MS);
/** The account's use: Jupiter's own count when recent (it also sees other
 * programs on the same key), otherwise what this process sent. The count
 * of the last answer is believed for a whole window after it, whichever
 * way Jupiter slides it: only the request the reset spoke of is known to
 * have left before that (`usedDropsAt`). This process's requests that left
 * after the one that brought the count are not in it (they may have been
 * answered first, or failed): they are added to it. */
function accountUse(s: State, now: number) {
  const hold = holdMs(s);
  const local = localUse(s, now, hold);
  if (
    s.used === undefined ||
    s.headersAt === undefined ||
    now < s.headersAt ||
    now - s.headersAt >= hold
  )
    return local;
  const left = s.usedDropsAt !== undefined && now >= s.usedDropsAt ? 1 : 0;
  let since = 0;
  for (const sample of s.samples)
    if (
      !OWN_BUCKET.has(sample.origin) &&
      (sample.startedAt === undefined ||
        s.headerStartedAt === undefined ||
        sample.startedAt > s.headerStartedAt)
    )
      since++;
  return Math.max(s.used - left + since, local);
}
/** The bucket as it is now, for the gate: what is left counts the requests
 * still unanswered as spent. */
function bucket(s: State, now: number) {
  const limit = s.limit ?? JUPITER_FALLBACK_LIMIT;
  const windowMs = bucketWindowMs(s);
  const used = accountUse(s, now);
  const pending = Math.max(0, s.pending ?? 0);
  return {
    limit,
    windowMs,
    windowMeasured: measuredWindowMs(s) !== undefined,
    used,
    pending,
    left: limit - used - pending,
  };
}

export function jupiterUsage(now = Date.now()): JupiterUsage {
  const s = state();
  prune(s, now);
  const { limit, windowMs, windowMeasured, used, pending } = bucket(s, now);
  const byOrigin: Partial<Record<JupiterOrigin, number>> = {};
  const minute = lastMinute(s, now);
  for (const sample of minute)
    byOrigin[sample.origin] = (byOrigin[sample.origin] || 0) + 1;
  const hour = Math.floor(now / 3_600_000);
  return {
    limit,
    measured: s.limit !== undefined,
    windowMs,
    windowMeasured,
    reserve: jupiterProtectiveReserve(limit),
    pending,
    used,
    // Before the first answer the gate lets one optional lookup out at a
    // time (the bucket's size is a guess): its readers see that as full.
    remaining:
      !s.answered && (pending > 0 || used > 0) ? 0 : Math.max(0, limit - used),
    ratio: limit > 0 ? used / limit : 0,
    ...(s.resetAt ? { resetAt: new Date(s.resetAt).toISOString() } : {}),
    byOrigin,
    rejected: minute.filter((sample) => sample.status === 429).length,
    deferred: s.deferred,
    held: s.held ?? 0,
    protectiveExits: selling(s, now),
    ...(s.overSince ? { overSince: new Date(s.overSince).toISOString() } : {}),
    ...(s.lastRejectedAt
      ? { lastRejectedAt: new Date(s.lastRejectedAt).toISOString() }
      : {}),
    peak24h: Math.max(
      used,
      ...s.peaks.filter((peak) => hour - peak.hour < 24).map((p) => p.used),
    ),
  };
}

export const JUPITER_PROTECTIVE_MARK_MS = 15 * 60_000;
/** Protective exits still marked as selling (expired marks are dropped). */
function selling(s: State, now: number) {
  for (const [key, until] of s.protective)
    if (until <= now) s.protective.delete(key);
  return s.protective.size;
}
/** How many protective exits are selling right now (in this process),
 * other than `except` (a sale never waits for its own mark). */
export function protectiveExitsSelling(now = Date.now(), except?: string) {
  const s = state();
  const all = selling(s, now);
  return except !== undefined && s.protective.has(except) ? all - 1 : all;
}
/** Marks a protective exit as selling until the returned function is called
 * (idempotent). While any is active, optional lookups are deferred. The mark
 * expires by itself: a sale that never reports its end must not leave the
 * scanner suspended until the process restarts. */
export function beginProtectiveExit(
  ttlMs = JUPITER_PROTECTIVE_MARK_MS,
  now = Date.now(),
  /** Same sale, same mark: renewing does not pile marks up. */
  id?: string,
) {
  const s = state();
  const key = id ?? Symbol("protective-exit");
  s.protective.set(key, now + ttlMs);
  return () => void s.protective.delete(key);
}

const clock = (at: number) => new Date(at).toISOString().slice(11, 19) + " UTC";
const ORIGIN_LABEL: Record<JupiterOrigin, string> = {
  "protective-exit": "saída de proteção",
  exit: "venda de uma saída",
  preview: "prévia de saída",
  "realizable-pnl": "PnL realizável do TP/SL",
  "fees-in-range": "coleta de taxas na faixa",
  swap: "swap",
  "atomic-exit": "saída atômica",
  sweep: "varredura da carteira",
  prices: "preços",
  opening: "preço na abertura",
  scanner: "scanner",
  images: "imagens de token",
  execute: "envio de swap",
  submission: "envio de transação",
};
function watch(s: State, now: number, io: JupiterBudgetIo) {
  const { limit, windowMs, used: counted } = bucket(s, now);
  // Jupiter's own count when this very answer brought one: the gate's count
  // keeps each request a little longer than Jupiter does, on purpose.
  const used = s.headersAt === now && s.used !== undefined ? s.used : counted;
  const hour = Math.floor(now / 3_600_000);
  const last = s.peaks.at(-1);
  if (last?.hour === hour) last.used = Math.max(last.used, used);
  else {
    s.peaks.push({ hour, used });
    while (s.peaks.length > 25) s.peaks.shift();
  }
  // "In a row" needs observations in a row: after a gap longer than the
  // bucket's window nothing is known about the time in between (on a 10 s
  // bucket, two bursts a minute apart are not two minutes of high use).
  const gap = s.watchedAt !== undefined && now - s.watchedAt > windowMs;
  s.watchedAt = now;
  if (limit <= 0 || used / limit < JUPITER_USAGE_WARNING_RATIO) {
    s.overSince = undefined;
    return;
  }
  if (gap) s.overSince = undefined;
  s.overSince ??= now;
  if (
    now - s.overSince < JUPITER_USAGE_WARNING_AFTER_MS ||
    // "Near the limit, nothing blocked" is not true while lookups are being
    // refused: that has its own notice (rejected).
    (s.lastRejectedAt !== undefined &&
      now - s.lastRejectedAt <= JUPITER_WINDOW_MS) ||
    (s.usageNoticeAt !== undefined &&
      now - s.usageNoticeAt < JUPITER_NOTICE_QUIET_MS)
  )
    return;
  s.usageNoticeAt = now;
  // "Nothing was blocked" only when it is true of the whole long window: a
  // refusal a few minutes ago is over as an episode, not as a fact.
  const refused = s.refusals.length;
  const details = [
    `Você está usando ${used} de ${jupiterQuotaText(limit, windowMs)} da Jupiter há mais de 2 minutos${s.limit === undefined ? " (cota presumida: a API não informou o plano)" : ""}.`,
    refused
      ? `${refused === 1 ? "A Jupiter recusou 1 consulta" : `A Jupiter recusou ${refused} consultas`} por falta de cota nos últimos ${JUPITER_SPREAD_WINDOW_MS / 60_000} minutos: uma consulta recusada falha, e preços e PnL podem ter ficado desatualizados.`
      : "Nada foi bloqueado. Perto do limite, cotações e preços podem falhar.",
    `Plano seguinte: ${JUPITER_NEXT_PLAN}.`,
    // Also makes each notice distinct: identical texts are deduplicated.
    `Medido às ${clock(now)}.`,
  ];
  io.trail().record("usage-warning", {
    used,
    limit,
    windowMs,
    since: s.overSince,
    ...(refused ? { refused } : {}),
  });
  io.notify({
    type: "jupiter-quota",
    level: "warning",
    title: "Cota da Jupiter perto do limite",
    details,
    subject: "jupiter-quota-usage",
  });
}
const quietSince = (at: number | undefined, now: number) =>
  at === undefined || now - at >= JUPITER_NOTICE_QUIET_MS;
const lasted = (ms: number) =>
  ms < 90_000 ? "1 minuto" : `${Math.round(ms / 60_000)} minutos`;
/** "preços 4, scanner 2", most frequent first. */
const byOriginText = (counts: Map<JupiterOrigin, number>) =>
  [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([origin, count]) => `${ORIGIN_LABEL[origin]} ${count}`)
    .join(", ");
/** A refusal (429) of the main bucket. One refusal is not news: the next
 * request passes as soon as the window moves. Two things are, never more
 * often than JUPITER_NOTICE_QUIET_MS: refusals that go on (once per episode,
 * JUPITER_REFUSALS_SUSTAINED_MS) or keep coming back (JUPITER_SPREAD_*), and
 * refusals holding a protective exit back (JUPITER_PROTECTIVE_REFUSALS in a
 * window, or JUPITER_PROTECTIVE_REPEAT_REFUSALS spread over a few). */
function rejected(
  s: State,
  now: number,
  origin: JupiterOrigin,
  io: JupiterBudgetIo,
) {
  s.refusals.push({ at: now, protective: origin === "protective-exit" });
  // A full window without a refusal ended the episode before this one.
  if (
    s.lastRejectedAt === undefined ||
    now < s.lastRejectedAt ||
    now - s.lastRejectedAt > JUPITER_WINDOW_MS
  ) {
    s.refusedSince = now;
    s.refusalsAnnounced = false;
    s.protectiveAnnounced = false;
  }
  s.lastRejectedAt = now;
  const since = s.refusedSince ?? now;
  const refused = new Map<JupiterOrigin, number>();
  const others = new Map<JupiterOrigin, number>();
  for (const sample of lastMinute(s, now)) {
    if (OWN_BUCKET.has(sample.origin)) continue;
    if (sample.status === 429)
      refused.set(sample.origin, (refused.get(sample.origin) || 0) + 1);
    if (sample.origin !== "protective-exit")
      others.set(sample.origin, (others.get(sample.origin) || 0) + 1);
  }
  const total = [...refused.values()].reduce((sum, count) => sum + count, 0);
  const protective = refused.get("protective-exit") || 0;
  const repeated = s.refusals.filter(
    (refusal) =>
      refusal.protective &&
      now - refusal.at < JUPITER_PROTECTIVE_REPEAT_WINDOW_MS,
  ).length;
  // Episodes inside the long window: a full window without a refusal
  // separates two of them, as above.
  let episodes = 0;
  for (let index = 0; index < s.refusals.length; index++)
    if (
      index === 0 ||
      s.refusals[index].at - s.refusals[index - 1].at > JUPITER_WINDOW_MS
    )
      episodes++;
  const spread =
    s.refusals.length >= JUPITER_SPREAD_REFUSALS &&
    episodes >= JUPITER_SPREAD_EPISODES;
  const limit = s.limit ?? JUPITER_FALLBACK_LIMIT;
  const quota = jupiterQuotaText(limit, bucketWindowMs(s));
  const plan =
    s.limit === undefined
      ? `Cota presumida de ${quota} (a API não informou o plano).`
      : `Plano atual: ${quota}.`;
  const upgrade = [
    `Plano seguinte: ${JUPITER_NEXT_PLAN}.`,
    `Trocar de plano: ${JUPITER_PORTAL_URL}`,
    // Also makes each notice distinct: identical texts are deduplicated.
    `Medido às ${clock(now)}.`,
  ];
  const held = protective >= JUPITER_PROTECTIVE_REFUSALS;
  if (
    (held || repeated >= JUPITER_PROTECTIVE_REPEAT_REFUSALS) &&
    !s.protectiveAnnounced &&
    quietSince(s.protectiveNoticeAt, now)
  ) {
    s.protectiveAnnounced = true;
    s.protectiveNoticeAt = now;
    // The same episode: this notice already says the quota is short.
    s.refusalsAnnounced = true;
    s.refusalNoticeAt = now;
    io.trail().record("limit-notice", {
      kind: "protective",
      refused: total,
      protective: held ? protective : repeated,
      ...(held ? {} : { repeated: true }),
      limit,
      since,
      deferred: s.deferred,
    });
    io.notify({
      // Not in the group the owner can silence: it is a sale being delayed.
      type: "automation-error",
      level: "error",
      title: "Cota da Jupiter atrasando uma saída de proteção",
      details: [
        held
          ? `A Jupiter recusou ${protective} cotações de uma saída de proteção no último minuto por falta de cota.`
          : `A Jupiter recusou ${repeated} cotações de saída de proteção nos últimos ${JUPITER_PROTECTIVE_REPEAT_WINDOW_MS / 60_000} minutos por falta de cota.`,
        "A venda não parou: ela espera a vaga e tenta de novo, mas cada espera atrasa a venda com o preço em movimento.",
        plan,
        others.size
          ? `O que mais consumiu a cota no último minuto: ${byOriginText(others)}.`
          : "",
        s.deferred
          ? `Consultas não essenciais adiadas até agora: ${s.deferred}.`
          : "",
        "O que fazer agora: feche o scanner e não abra prévias nem outras operações até a venda terminar. Acompanhe a posição.",
        "Para não repetir: menos posições com PnL realizável no TP/SL, ou um plano com mais cota.",
        ...upgrade,
      ],
      subject: "jupiter-quota-protective",
    });
    return;
  }
  const sustained =
    now - since >= JUPITER_REFUSALS_SUSTAINED_MS && !s.refusalsAnnounced;
  // The quiet period is longer than the long window: once per window.
  if ((!sustained && !spread) || !quietSince(s.refusalNoticeAt, now)) return;
  s.refusalsAnnounced = true;
  s.refusalNoticeAt = now;
  io.trail().record("limit-notice", {
    kind: sustained ? "sustained" : "spread",
    refused: total,
    ...(sustained ? {} : { inWindow: s.refusals.length, episodes }),
    limit,
    since,
    deferred: s.deferred,
  });
  io.notify({
    type: "jupiter-quota",
    level: "warning",
    title: "Cota da Jupiter insuficiente",
    details: [
      sustained
        ? `A Jupiter está recusando consultas por falta de cota há ${lasted(now - since)}.`
        : `A Jupiter recusou ${s.refusals.length} consultas por falta de cota nos últimos ${JUPITER_SPREAD_WINDOW_MS / 60_000} minutos, em ${episodes} momentos separados: as recusas param e voltam.`,
      `Recusadas no último minuto: ${byOriginText(refused)}.`,
      plan,
      "Uma consulta recusada falha: preços e PnL podem ficar desatualizados, e uma operação que dependia de uma cotação pode ter pausado (confira o histórico). Uma saída de proteção não para: ela espera a vaga.",
      s.deferred
        ? `Consultas não essenciais adiadas até agora: ${s.deferred}.`
        : "",
      "O que fazer: feche o scanner quando não estiver usando, deixe o PnL realizável do TP/SL só nas posições que precisam dele, ou troque de plano.",
      ...upgrade,
    ],
    subject: "jupiter-quota-refusals",
  });
}

/** `fetch` that sends Jupiter API URLs through the budget and leaves every
 * other host alone: for readers that query several providers. */
export const budgetedFetch =
  (origin: JupiterOrigin): typeof fetch =>
  (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const base = serverEnv().JUPITER_API_URL;
    return url.startsWith("https://api.jup.ag/") || url.startsWith(`${base}/`)
      ? jupiterFetch(url, init, { origin })
      : fetch(input, init);
  };

/** Endpoint without query string or host: the key travels in a header and a
 * query may carry the wallet. */
const endpoint = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split("?")[0];
  }
};

/** `fetch` for the Jupiter API. Behaves like `fetch` (the response is returned
 * whatever its status), except that:
 * - optional lookups throw `JupiterDeferredError` while a protective exit is
 *   selling;
 * - optional lookups throw `JupiterQuotaError` (a `JupiterDeferredError`)
 *   instead of taking from the share of the bucket kept for a protective
 *   sale: after any optional request, at least that share is still free.
 *   The unanswered requests count as spent and a request stays counted
 *   until one whole window after its answer, so the estimate never reads
 *   more room than Jupiter has. Nothing else is ever refused here: prices,
 *   sales and previews go through whatever the bucket holds;
 * - a 429 on a protective exit waits for the window and tries again;
 * - a logging or notification failure never reaches the caller. */
export async function jupiterFetch(
  url: string,
  init: RequestInit | undefined,
  meta: {
    origin: JupiterOrigin;
    operation?: string;
    /** Signed sends are retried only after the caller reconciles the signature. */
    signedSubmission?: boolean;
  },
  io: JupiterBudgetIo = defaults,
): Promise<Response> {
  const s = state();
  const quietly = (run: () => void) => {
    try {
      run();
    } catch {
      /* diagnostics never break a request */
    }
  };
  if (OPTIONAL.has(meta.origin) && selling(s, io.now()) > 0) {
    s.deferred++;
    quietly(() =>
      io.trail().record("deferred", {
        endpoint: endpoint(url),
        origin: meta.origin,
      }),
    );
    throw new JupiterDeferredError();
  }
  const own = OWN_BUCKET.has(meta.origin);
  const optional = OPTIONAL.get(meta.origin);
  if (optional) {
    const now = io.now();
    prune(s, now);
    const { limit, left, pending } = bucket(s, now);
    const floor = jupiterOptionalFloor(limit, optional);
    // Before the first answer the bucket's size is a guess (the fallback
    // may be six times the real one): one request at a time until then.
    // Requests that got no answer at all (timeouts) count the same way.
    const blind =
      !s.answered && (pending > 0 || localUse(s, now, JUPITER_WINDOW_MS) > 0);
    if (blind || !(left - 1 >= floor)) {
      s.deferred++;
      s.held = (s.held ?? 0) + 1;
      quietly(() =>
        io.trail().record("deferred", {
          endpoint: endpoint(url),
          origin: meta.origin,
          reason: blind ? "bucket-unknown" : "protective-share",
          left,
          floor,
          limit,
        }),
      );
      throw new JupiterQuotaError();
    }
  }
  for (let attempt = 1; ; attempt++) {
    const startedAt = io.now();
    let response: Response;
    if (!own) s.pending = Math.max(0, s.pending ?? 0) + 1;
    try {
      response = await io.fetch(url, init);
    } catch (error) {
      // No answer is not proof that Jupiter did not count it (a timeout
      // after the request left): it stays in the meter for a window.
      if (!own) {
        s.pending = Math.max(0, (s.pending ?? 0) - 1);
        const failedAt = io.now();
        prune(s, failedAt);
        s.samples.push({
          at: failedAt,
          origin: meta.origin,
          status: 0,
          startedAt,
        });
      }
      quietly(() =>
        io.trail().record("request", {
          endpoint: endpoint(url),
          origin: meta.origin,
          operation: meta.operation,
          attempt,
          ms: io.now() - startedAt,
          error,
        }),
      );
      throw error;
    }
    const now = io.now();
    if (!own) {
      s.pending = Math.max(0, (s.pending ?? 0) - 1);
      s.answered = true;
    }
    const used = header(response, "x-ratelimit-current");
    const remaining = header(response, "x-ratelimit-remaining");
    const reset = header(response, "x-ratelimit-reset");
    prune(s, now);
    s.samples.push({
      at: now,
      origin: meta.origin,
      status: response.status,
      startedAt,
    });
    if (!own) {
      // Counts are integers; anything else is not Jupiter's meter.
      const counted =
        used !== undefined &&
        remaining !== undefined &&
        Number.isInteger(used) &&
        Number.isInteger(remaining) &&
        used >= 0;
      if (
        counted &&
        // An answer that overtook this one already told of a later
        // instant: the older count only stands if it is the higher. Two
        // requests sent in the same instant are told apart by nothing: the
        // later answer stands only if it is the higher too.
        (s.headersAt === undefined ||
          s.headerStartedAt === undefined ||
          startedAt > s.headerStartedAt ||
          now < s.headersAt ||
          now - s.headersAt >= holdMs(s) ||
          used > (s.used ?? 0))
      ) {
        s.used = used;
        s.remaining = remaining;
        s.headersAt = now;
        // An older count taken because it is the higher: the requests
        // sent since that older one are added to it, more than enough.
        s.headerStartedAt = startedAt;
        // The reset is when the bucket next loses a request (the oldest of
        // a sliding window, all of a fixed one). Told on Jupiter's clock:
        // without its Date nothing is assumed. One second of slack for the
        // rounding of both.
        const date = Date.parse(response.headers?.get?.("date") ?? "");
        s.usedDropsAt =
          reset !== undefined && reset > 0 && Number.isFinite(date) && used > 0
            ? now + Math.max(0, reset * 1000 - date) + 1000
            : undefined;
      }
      if (counted) {
        // Used + remaining is the plan's quota, also when the remainder is
        // negative (over the limit), whatever the order of the answers. A
        // higher quota is taken at once; a lower one only when a second
        // reading repeats it.
        const quota = used + remaining;
        if (quota >= 1 && quota <= 100_000) {
          if (s.limit === undefined || quota >= s.limit) {
            s.limit = quota;
            s.lowerLimit = undefined;
          } else if (s.lowerLimit === quota) {
            s.limit = quota;
            s.lowerLimit = undefined;
          } else s.lowerLimit = quota;
        }
      }
      if (reset !== undefined && reset > 0) s.resetAt = reset * 1000;
      if (reset !== undefined && reset > 0 && used === 1) {
        const date = Date.parse(response.headers?.get?.("date") ?? "");
        noteWindow(
          s,
          reset * 1000,
          Number.isFinite(date) ? date : undefined,
          now - startedAt,
        );
      }
    }
    const wait =
      response.status === 429 &&
      !meta.signedSubmission &&
      meta.origin === "protective-exit" &&
      attempt <= JUPITER_PROTECTIVE_RETRIES &&
      !init?.signal?.aborted
        ? Math.min(
            JUPITER_PROTECTIVE_MAX_WAIT_MS,
            Math.max(250, (s.resetAt ?? now + 1000) - now),
          )
        : undefined;
    quietly(() =>
      io.trail().record("request", {
        endpoint: endpoint(url),
        origin: meta.origin,
        operation: meta.operation,
        attempt,
        ms: now - startedAt,
        status: response.status,
        used,
        remaining,
        resetAt: reset,
        ...(wait !== undefined ? { waitMs: wait } : {}),
      }),
    );
    if (!own)
      quietly(() => {
        if (response.status === 429) rejected(s, now, meta.origin, io);
        watch(s, now, io);
      });
    if (wait === undefined) return response;
    void response.body?.cancel().catch(() => undefined);
    // The caller's deadline ends the wait at once.
    const signal = init?.signal;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      io.sleep(wait),
      new Promise<void>((resolve) => {
        if (!signal) return;
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted)
      throw signal.reason ?? new Error("Consulta à Jupiter cancelada.");
  }
}
