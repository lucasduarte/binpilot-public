import type { QuotePurpose, RealizableGap } from "./realizable-pnl";

/** The log of the realizable sale quotes of one TP/SL rule, and the take
 * profit's fallback to the reference price read from it.
 *
 * The owner's decision: with the realizable PnL on, a take profit the
 * reference reached does not wait forever for a sale quote that does not
 * come; it fires by the reference and says so. "The quote does not come" is
 * not a state anyone keeps: it is a question asked of this log, which holds
 * every quote the monitor asked, with what came of it. The log is written in
 * ONE place, where the monitor asks the quote (position-exit
 * `realizableFor`), and saved beside the rule (QUOTE_LOG_KIND), so no other
 * path (the owner's edit, a reading that asked nothing, a build that failed,
 * a restart) can leave it saying something the market did not. An edit of
 * the rule never clears it: it is about the market, not about the
 * configuration.
 *
 * Everything here is pure. */

/** Store kind of the log, one record per rule (id = the rule's id). */
export const QUOTE_LOG_KIND = "position-exit-quote-log";
export const QUOTE_LOG_MAX_ENTRIES = 32;
export const QUOTE_LOG_KEEP_MS = 10 * 60_000;
/** The take profit falls back to the reference once the sale quote has been
 * asked and not answered for this long: two asks at least this far apart,
 * no answer since the first. One minute is the longest a position near a
 * trigger is meant to go between two quotes (REALIZABLE_SLOW_TURN_MS). */
export const TAKE_PROFIT_QUOTE_MISSING_MS = 60_000;
export const TAKE_PROFIT_QUOTE_MISSING_ASKS = 2;
/** Only asks this recent count: older ones say nothing about the quote now. */
export const TAKE_PROFIT_QUOTE_MISSING_WINDOW_MS = 3 * 60_000;
export const TAKE_PROFIT_QUOTE_COST_MAX_AGE_MS = 5 * 60_000;

/** What came of one quote asked:
 * - "answered": Jupiter answered with a plausible cost (the measure);
 * - "implausible": it answered with a cost past the plausible ceiling;
 * - "failed": asked and not answered: an error from Jupiter (a refused
 *   route, a 429) or a local one that kept the request from going out (no
 *   API key, the keep list unreadable, no reference price to plan the sale);
 * - "timeout": asked and not answered in time;
 * - "refused": never sent, refused by the budget of these quotes or by
 *   the Jupiter gate (the share kept for protective sales, a protective
 *   sale in progress). It says nothing about the market. */
export type QuoteOutcome =
  | "answered"
  | "implausible"
  | "failed"
  | "timeout"
  | "refused";
export type QuoteLogEntry = {
  /** When the quote was asked (epoch ms). */
  at: number;
  outcome: QuoteOutcome;
  purpose?: QuotePurpose;
  /** "answered" / "implausible": when it answered, the SOL it quoted for
   * the tokens, their reference value, and the sale cost as a share of it
   * (the rate the estimate between quotes uses) and in SOL with the network
   * costs. */
  quotedAt?: number;
  quotedSol?: number;
  referenceSol?: number;
  rate?: number;
  costSol?: number;
  /** Not answered: why, in the words of the quote, and its gap code. */
  reason?: string;
  code?: RealizableGap;
};
export type QuoteLogRecord = {
  rule: string;
  wallet: string;
  position: string;
  entries: QuoteLogEntry[];
};

const OUTCOMES = new Set<QuoteOutcome>([
  "answered",
  "implausible",
  "failed",
  "timeout",
  "refused",
]);
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
/** A quote that reached Jupiter and came back with a price. */
export const quoteAnswered = (entry: QuoteLogEntry) =>
  entry.outcome === "answered" || entry.outcome === "implausible";
/** A quote that reached (or was sent to) Jupiter and got no price. */
export const quoteUnanswered = (entry: QuoteLogEntry) =>
  entry.outcome === "failed" || entry.outcome === "timeout";
export function lastMeasuredCost(
  entries: readonly QuoteLogEntry[] | undefined,
): { at: number; rate: number } | undefined {
  let best: { at: number; rate: number } | undefined;
  for (const entry of entries ?? []) {
    if (entry.outcome !== "answered") continue;
    const at = entry.quotedAt ?? entry.at;
    if (!finite(at) || !finite(entry.rate) || entry.rate > 1) continue;
    if (!best || at > best.at) best = { at, rate: entry.rate };
  }
  return best;
}

/** The entries of a stored record that can be read, in time order; anything
 * else is dropped (never trusted to say a quote failed or answered). */
export function readQuoteLog(
  value: unknown,
  rule: { id: string; position: string },
): QuoteLogEntry[] {
  if (!value || typeof value !== "object") return [];
  const record = value as Partial<QuoteLogRecord>;
  if (record.rule !== rule.id || record.position !== rule.position) return [];
  if (!Array.isArray(record.entries)) return [];
  return record.entries
    .filter(
      (entry): entry is QuoteLogEntry =>
        !!entry &&
        typeof entry === "object" &&
        finite((entry as QuoteLogEntry).at) &&
        OUTCOMES.has((entry as QuoteLogEntry).outcome),
    )
    .sort((a, b) => a.at - b.at);
}

/** The log after one more quote: in time order, bounded (see
 * QUOTE_LOG_MAX_ENTRIES), the newest answered entry always kept. */
export function appendQuoteLog(
  entries: readonly QuoteLogEntry[],
  entry: QuoteLogEntry,
  now: number,
): QuoteLogEntry[] {
  const all = [...entries, entry].sort((a, b) => a.at - b.at);
  let cost = -1;
  for (let index = all.length - 1; index >= 0; index--)
    if (all[index].outcome === "answered") {
      cost = index;
      break;
    }
  const recent = all.filter(
    (row, index) => index === cost || now - row.at <= QUOTE_LOG_KEEP_MS,
  );
  if (recent.length <= QUOTE_LOG_MAX_ENTRIES) return recent;
  const kept = recent.slice(-QUOTE_LOG_MAX_ENTRIES);
  const newestAnswered = cost >= 0 ? all[cost] : undefined;
  return newestAnswered && !kept.includes(newestAnswered)
    ? [newestAnswered, ...kept.slice(1)]
    : kept;
}

/** What the take profit's fallback reads of the log at `now`: the run of
 * quotes asked and not answered since the last answer (only asks inside
 * TAKE_PROFIT_QUOTE_MISSING_WINDOW_MS), and the refusals of the budget in
 * that time (which count for nothing). Entries from the future (a clock
 * that went back) are ignored. */
export function quoteMissingRun(
  entries: readonly QuoteLogEntry[] | undefined,
  now: number,
) {
  const past = (entries ?? []).filter((entry) => entry.at <= now);
  let answeredAt = -Infinity;
  for (const entry of past)
    if (quoteAnswered(entry)) answeredAt = Math.max(answeredAt, entry.at);
  const from = Math.max(answeredAt, now - TAKE_PROFIT_QUOTE_MISSING_WINDOW_MS);
  const asks = past.filter(
    (entry) => quoteUnanswered(entry) && entry.at > from,
  );
  const refused = past.filter(
    (entry) => entry.outcome === "refused" && entry.at > from,
  ).length;
  const first = asks.length ? Math.min(...asks.map((e) => e.at)) : undefined;
  const last = asks.length ? Math.max(...asks.map((e) => e.at)) : undefined;
  return { asks: asks.length, refused, first, last };
}

export type QuoteFallbackWait =
  /** The reference is under the target. */
  | "not-reached"
  /** The price of the reading is not confirmed by Jupiter (pool-price.ts). */
  | "unconfirmed-price"
  /** This reading has a quote of its own: it decides, not the fallback. */
  | "present-quote"
  /** Not yet two asks a minute apart without an answer. */
  | "asks"
  /** A cost measured in the last 5 min estimates the realizable value
   * under the target. */
  | "estimate";
export type QuoteFallbackVerdict = {
  fire: boolean;
  wait?: QuoteFallbackWait;
  /** Quotes asked and not answered since the last answer (in the window),
   * the first and last of them, and the budget's refusals meanwhile. */
  asks: number;
  refused: number;
  since?: number;
  lastAskedAt?: number;
  /** now − since. */
  missingMs?: number;
  estimate?: { percent: number; ageMs: number };
};

export function takeProfitQuoteFallback(input: {
  entries: readonly QuoteLogEntry[] | undefined;
  now: number;
  referencePercent: number;
  targetPercent: number;
  confirmedPrice: boolean;
  /** The realizable value of this reading's own quote. */
  presentPercent?: number;
  estimate?: { percent?: number; at: number };
}): QuoteFallbackVerdict {
  const run = quoteMissingRun(input.entries, input.now);
  const base = {
    asks: run.asks,
    refused: run.refused,
    ...(run.first !== undefined
      ? {
          since: run.first,
          lastAskedAt: run.last,
          missingMs: input.now - run.first,
        }
      : {}),
  };
  const age =
    input.estimate && finite(input.estimate.at)
      ? input.now - input.estimate.at
      : undefined;
  const standing =
    !!input.estimate &&
    age !== undefined &&
    age <= TAKE_PROFIT_QUOTE_COST_MAX_AGE_MS;
  const estimate =
    standing && finite(input.estimate!.percent)
      ? { percent: input.estimate!.percent, ageMs: Math.max(0, age!) }
      : undefined;
  const wait = (why: QuoteFallbackWait): QuoteFallbackVerdict => ({
    fire: false,
    wait: why,
    ...base,
    ...(estimate ? { estimate } : {}),
  });
  if (
    !finite(input.referencePercent) ||
    !finite(input.targetPercent) ||
    input.referencePercent < input.targetPercent
  )
    return wait("not-reached");
  if (!input.confirmedPrice) return wait("unconfirmed-price");
  if (input.presentPercent !== undefined) return wait("present-quote");
  // Both conditions must hold; the one named is the one that outlasts the
  // other in the usual case (a standing cost under the target is minutes).
  if (standing && !(estimate && estimate.percent >= input.targetPercent))
    return wait("estimate");
  if (
    run.asks < TAKE_PROFIT_QUOTE_MISSING_ASKS ||
    run.first === undefined ||
    run.last === undefined ||
    run.last - run.first < TAKE_PROFIT_QUOTE_MISSING_MS
  )
    return wait("asks");
  return { fire: true, ...base, ...(estimate ? { estimate } : {}) };
}

export function quoteLogEntry(input: {
  at: number;
  purpose?: QuotePurpose;
  outcome:
    | {
        measure: {
          quotedAt: number;
          quotedSol: number;
          referenceSol: number;
          rate: number;
          costSol: number;
        };
      }
    | { unavailable: string; code?: RealizableGap; timedOut?: boolean };
  plausible?: boolean;
}): QuoteLogEntry {
  const { at, purpose, outcome } = input;
  if ("measure" in outcome) {
    const { measure } = outcome;
    return {
      at,
      outcome: input.plausible ? "answered" : "implausible",
      ...(purpose ? { purpose } : {}),
      quotedAt: measure.quotedAt,
      quotedSol: measure.quotedSol,
      referenceSol: measure.referenceSol,
      rate: measure.rate,
      costSol: measure.costSol,
    };
  }
  return {
    at,
    outcome:
      outcome.code === "quota" || outcome.code === "protective-sale"
        ? "refused"
        : outcome.timedOut
          ? "timeout"
          : "failed",
    ...(purpose ? { purpose } : {}),
    reason: outcome.unavailable.slice(0, 200),
    ...(outcome.code ? { code: outcome.code } : {}),
  };
}
