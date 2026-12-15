/** RPC credits: how many the bot spends a day, how many are left and when
 * they run out (rpc-credits.ts keeps the counters and sends the alerts).
 * Pure: no clock, no file, no network.
 *
 * Two sources, the first one that is available:
 *  - "helius": Helius' own numbers (Admin API, GET /v0/admin/projects/{id}/
 *    usage) when the RPC is Helius and the owner saved the project ID: the
 *    credits left in the cycle (plan + prepaid), the cycle's end and the
 *    credits used, read every 30 min. The daily use is the growth of
 *    `creditsUsed` between those readings (every app on the key counted).
 *    Only a reading of the current cycle counts (an ended cycle says nothing
 *    of the new one). One older than RPC_CREDITS_HELIUS_FRESH_MS (the reads
 *    failing since) is counted down by the use since: within a cycle the
 *    credits only go down, so an old reading can only overstate what is
 *    left, and dropping it would clear the alert it raised.
 *  - "estimate": the bot's own RPC calls weighted by Helius' price per
 *    method (HELIUS_METHOD_CREDITS), against the monthly credits and the
 *    reset day the owner saved. Only this engine's HTTP calls are counted:
 *    WebSocket traffic (2 credits per 0.1 MB on Helius) and other apps on
 *    the same key are not, and the cycle's use before the counting began is
 *    unknown. It is shown as an estimate. */

export const DAY_MS = 24 * 60 * 60_000;
/** Days of history the average looks at (the last complete ones). */
export const RPC_CREDITS_AVERAGE_DAYS = 7;
/** A day the engine ran at least this long counts as a complete day. */
export const RPC_CREDITS_FULL_DAY_MS = 12 * 60 * 60_000;
export const RPC_CREDITS_TODAY_MIN_MS = 60 * 60_000;
/** Today's pace overrides a lower average after this much of it (a sudden
 * rise in use must not wait a day to show). */
export const RPC_CREDITS_TODAY_TRUST_MS = 6 * 60 * 60_000;
/** The alert: this many days of credits left (or fewer)... */
export const RPC_CREDITS_ALERT_DAYS = 2;
/** Refusals that say the credits are gone ("max usage reached") keep the
 * alert on for this long after the last one. */
export const RPC_QUOTA_ERROR_WINDOW_MS = 30 * 60_000;
/** Plain 429s (rate limit, not credits) are an alert only when they keep
 * coming: this many in the window... */
export const RPC_REFUSALS_ALERT_COUNT = 30;
/** ...and at least this share of the calls of the window. */
export const RPC_REFUSALS_ALERT_RATIO = 0.3;
export const RPC_REFUSALS_WINDOW_MS = 10 * 60_000;
/** A Helius reading this young stands for now as it is (read every 30 min,
 * retried every hour after a failure); an older one is counted down. */
export const RPC_CREDITS_HELIUS_FRESH_MS = 2 * 60 * 60_000;

export const HELIUS_METHOD_CREDITS: Readonly<Record<string, number>> = {
  getProgramAccounts: 10,
  getTransactionsForAddress: 10,
  sendBundle: 10,
  // DAS API: 10 each.
  getAsset: 10,
  getAssetBatch: 10,
  getAssetProof: 10,
  getAssetProofBatch: 10,
  getAssetsByOwner: 10,
  getAssetsByAuthority: 10,
  getAssetsByCreator: 10,
  getAssetsByGroup: 10,
  searchAssets: 10,
  getSignaturesForAsset: 10,
  getTokenAccounts: 10,
  getNftEditions: 10,
};
export const HELIUS_WS_CONNECTION_CREDITS = 1;
export const HELIUS_STREAM_CREDITS_PER_MB = 20;
export const heliusStreamCredits = (bytes: number, connections = 0) =>
  Math.max(0, bytes) * (HELIUS_STREAM_CREDITS_PER_MB / 1_000_000) +
  Math.max(0, connections) * HELIUS_WS_CONNECTION_CREDITS;
export const heliusMethodCredits = (method: string) =>
  HELIUS_METHOD_CREDITS[method] ?? 1;

/** The JSON-RPC methods of a request body (a batch has several). */
export function rpcBodyMethods(body: unknown): string[] {
  if (typeof body !== "string" || !body) return ["unknown"];
  try {
    const parsed = JSON.parse(body) as unknown;
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    const methods = entries.map((entry) =>
      typeof (entry as { method?: unknown })?.method === "string"
        ? (entry as { method: string }).method
        : "unknown",
    );
    return methods.length ? methods : ["unknown"];
  } catch {
    return ["unknown"];
  }
}

/** A refusal that says the plan's credits are gone, not a rate limit. */
export function isCreditExhaustedText(text: string) {
  return /max usage|usage (limit|exceeded)|credits?\b.*\b(exhausted|exceeded|limit|reached|insufficient|out)|out of credits|no credits/i.test(
    text,
  );
}

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

export type RpcCreditDay = {
  day: string;
  /** Credits by Helius' price per method (estimate). */
  credits: number;
  requests: number;
  /** Refusals (HTTP 429 or a rate-limit body) and the ones about credits. */
  refusals: number;
  exhausted: number;
  /** First and last counted call of the day (how much of it was seen). */
  firstAt: number;
  lastAt: number;
};

export type HeliusUsageSnapshot = {
  at: number;
  creditsRemaining: number;
  creditsUsed: number;
  prepaidCreditsRemaining: number;
  creditsLimit?: number;
  plan?: string;
  /** Credit cycle, "YYYY-MM-DD" (UTC). */
  cycleStart: string;
  cycleEnd: string;
};

/** Reads Helius' answer; undefined when it is not the expected shape. */
export function parseHeliusUsage(
  body: unknown,
  at: number,
): HeliusUsageSnapshot | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = body as Record<string, unknown>;
  const number = (input: unknown) =>
    typeof input === "number" && Number.isFinite(input) && input >= 0
      ? input
      : undefined;
  const cycle = value.creditCycle as Record<string, unknown> | undefined;
  const subscription = value.subscriptionDetails as
    | Record<string, unknown>
    | undefined;
  const billing = subscription?.billingCycle as
    | Record<string, unknown>
    | undefined;
  const start = cycle?.start ?? billing?.start;
  const end = cycle?.end ?? billing?.end;
  const remaining = number(value.creditsRemaining);
  const used = number(value.creditsUsed);
  if (
    remaining === undefined ||
    used === undefined ||
    typeof start !== "string" ||
    typeof end !== "string" ||
    !Number.isFinite(dayStart(start.slice(0, 10))) ||
    !Number.isFinite(dayStart(end.slice(0, 10)))
  )
    return undefined;
  return {
    at,
    creditsRemaining: remaining,
    creditsUsed: used,
    prepaidCreditsRemaining: number(value.prepaidCreditsRemaining) ?? 0,
    creditsLimit: number(subscription?.creditsLimit),
    plan:
      typeof subscription?.plan === "string" ? subscription.plan : undefined,
    cycleStart: start.slice(0, 10),
    cycleEnd: end.slice(0, 10),
  };
}

/** The estimate's credit cycle: from the last reset day (1-28, UTC) to the
 * next one. */
export function estimateCycle(now: number, resetDay: number) {
  const date = new Date(now);
  const day = Math.min(28, Math.max(1, Math.floor(resetDay) || 1));
  const year = date.getUTCFullYear();
  // Date.UTC carries a month of -1 into December of the year before.
  const month = date.getUTCMonth() - (date.getUTCDate() < day ? 1 : 0);
  return {
    start: Date.UTC(year, month, day),
    end: Date.UTC(year, month + 1, day),
  };
}

/** Credits a day: the mean of the last complete days (up to 7), or today's
 * pace while there is none; today's pace wins when it is higher and covers
 * enough of the day (so a sudden rise shows the same day). */
export function averageDailyCredits(days: RpcCreditDay[], now: number) {
  const today = utcDay(now);
  const complete = days
    .filter(
      (entry) =>
        entry.day < today &&
        entry.lastAt - entry.firstAt >= RPC_CREDITS_FULL_DAY_MS,
    )
    .sort((a, b) => (a.day < b.day ? 1 : -1))
    .slice(0, RPC_CREDITS_AVERAGE_DAYS);
  const current = days.find((entry) => entry.day === today);
  const measured = current
    ? now - Math.max(current.firstAt, dayStart(today))
    : 0;
  const pace =
    current && measured >= RPC_CREDITS_TODAY_MIN_MS
      ? (current.credits / measured) * DAY_MS
      : undefined;
  if (complete.length) {
    const mean =
      complete.reduce((sum, entry) => sum + entry.credits, 0) / complete.length;
    if (
      pace !== undefined &&
      measured >= RPC_CREDITS_TODAY_TRUST_MS &&
      pace > mean
    )
      return { perDay: pace, basis: "today" as const, days: complete.length };
    return { perDay: mean, basis: "days" as const, days: complete.length };
  }
  if (pace !== undefined)
    return { perDay: pace, basis: "today" as const, days: 0 };
  return { perDay: undefined, basis: "none" as const, days: 0 };
}

/** Credits a day from Helius' readings: the growth of `creditsUsed` over
 * the last 7 days of the current cycle (at least 6 h of readings), else the
 * cycle's use so far over its elapsed days (at least half a day). */
export function heliusDailyCredits(
  snapshots: HeliusUsageSnapshot[],
  now: number,
): number | undefined {
  const last = snapshots.at(-1);
  if (!last) return undefined;
  const cycle = snapshots.filter(
    (entry) =>
      entry.cycleStart === last.cycleStart &&
      entry.at >= now - RPC_CREDITS_AVERAGE_DAYS * DAY_MS &&
      entry.creditsUsed <= last.creditsUsed,
  );
  const first = cycle[0];
  if (first && last.at - first.at >= RPC_CREDITS_TODAY_TRUST_MS)
    return (
      ((last.creditsUsed - first.creditsUsed) / (last.at - first.at)) * DAY_MS
    );
  const elapsed = last.at - dayStart(last.cycleStart);
  if (elapsed >= DAY_MS / 2) return (last.creditsUsed / elapsed) * DAY_MS;
  return undefined;
}

/** A reading of a cycle that has not ended: an ended one says nothing about
 * the credits of the new cycle, and the projection drops it. */
export const heliusCycleCurrent = (
  snapshot: HeliusUsageSnapshot,
  now: number,
) => dayStart(snapshot.cycleEnd) > now;

/** A reading young enough to stand for now as it is. */
export const isFreshHelius = (snapshot: HeliusUsageSnapshot, now: number) =>
  now - snapshot.at < RPC_CREDITS_HELIUS_FRESH_MS;

export type RpcCreditsProjection = {
  source: "helius" | "estimate" | "none";
  perDay?: number;
  /** Credits left (plan + prepaid on Helius). */
  remaining?: number;
  /** Helius: when the reading used was made. */
  readAt?: number;
  /** Helius: the reading is older than RPC_CREDITS_HELIUS_FRESH_MS, so
   * `remaining` is it minus the use since at `perDay` (when known). */
  aged?: true;
  /** Credits of the plan's cycle (limit), when known. */
  limit?: number;
  daysLeft?: number;
  /** When the credits renew (cycle end), ms. */
  resetAt?: number;
  daysToReset?: number;
  /** The credits end before they renew. */
  runsOutBeforeReset?: boolean;
};

export function projectRpcCredits(input: {
  now: number;
  days: RpcCreditDay[];
  helius?: HeliusUsageSnapshot[];
  /** Estimate only: the plan's monthly credits (0/undefined = unknown). */
  monthlyCredits?: number;
  resetDay?: number;
}): RpcCreditsProjection {
  const { now } = input;
  const local = averageDailyCredits(input.days, now).perDay;
  const last = input.helius?.at(-1);
  if (last && heliusCycleCurrent(last, now)) {
    const perDay = heliusDailyCredits(input.helius!, now) ?? local;
    const read = last.creditsRemaining + last.prepaidCreditsRemaining;
    // Within a cycle the credits only go down (a top-up aside): an old
    // reading can only overstate what is left, so the use since is taken
    // off, never the reading dropped (that would clear the alert it raised).
    const aged = !isFreshHelius(last, now);
    const remaining =
      aged && perDay
        ? Math.max(0, read - (perDay * Math.max(0, now - last.at)) / DAY_MS)
        : read;
    const resetAt = dayStart(last.cycleEnd);
    return {
      ...finish({
        source: "helius",
        perDay,
        remaining,
        limit: last.creditsLimit,
        resetAt,
        now,
      }),
      readAt: last.at,
      ...(aged ? { aged: true as const } : {}),
    };
  }
  if (input.monthlyCredits && input.monthlyCredits > 0) {
    const cycle = estimateCycle(now, input.resetDay ?? 1);
    const used = input.days
      .filter((entry) => {
        const start = dayStart(entry.day);
        return start >= cycle.start && start < cycle.end;
      })
      .reduce((sum, entry) => sum + entry.credits, 0);
    return finish({
      source: "estimate",
      perDay: local,
      remaining: Math.max(0, input.monthlyCredits - used),
      limit: input.monthlyCredits,
      resetAt: cycle.end,
      now,
    });
  }
  return { source: "none", perDay: local };
}

function finish(input: {
  source: "helius" | "estimate";
  perDay?: number;
  remaining: number;
  limit?: number;
  resetAt: number;
  now: number;
}): RpcCreditsProjection {
  const daysToReset = Math.max(0, (input.resetAt - input.now) / DAY_MS);
  const daysLeft =
    input.remaining <= 0
      ? 0
      : input.perDay && input.perDay > 0
        ? input.remaining / input.perDay
        : undefined;
  return {
    source: input.source,
    perDay: input.perDay,
    remaining: input.remaining,
    limit: input.limit,
    resetAt: input.resetAt,
    daysToReset,
    daysLeft,
    runsOutBeforeReset: daysLeft !== undefined && daysLeft < daysToReset,
  };
}

export type RpcCreditsAlert = {
  kind: "exhausted" | "refusing" | "low";
  level: "warning" | "error";
  /** The Telegram headline and the banner's text. */
  title: string;
};

/** "~1,5" days (one decimal under 10, whole days above). */
export function daysText(days: number) {
  const value = days < 10 ? Math.floor(days * 10) / 10 : Math.floor(days);
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** What the owner must be told now, if anything (the worst first):
 *  - the RPC refused calls for lack of credits in the last 30 min;
 *  - plain refusals (429) that keep coming (≥30 and ≥30% in 10 min);
 *  - credits for 2 days or fewer, ending before they renew. */
export function rpcCreditsAlert(input: {
  now: number;
  projection: RpcCreditsProjection;
  lastExhaustedAt?: number;
  recentRequests: number;
  recentRefusals: number;
}): RpcCreditsAlert | null {
  if (
    input.lastExhaustedAt !== undefined &&
    input.now - input.lastExhaustedAt >= 0 &&
    input.now - input.lastExhaustedAt < RPC_QUOTA_ERROR_WINDOW_MS
  )
    return {
      kind: "exhausted",
      level: "error",
      title:
        "Seu RPC está sem créditos: o provedor está recusando as consultas. Troque/recarregue o RPC.",
    };
  if (
    input.recentRefusals >= RPC_REFUSALS_ALERT_COUNT &&
    input.recentRefusals >=
      RPC_REFUSALS_ALERT_RATIO * Math.max(1, input.recentRequests)
  )
    return {
      kind: "refusing",
      level: "warning",
      title:
        "Seu RPC está recusando consultas (erro 429) há minutos. Confira os créditos e o limite do plano; troque/recarregue o RPC se for o caso.",
    };
  const { daysLeft, runsOutBeforeReset } = input.projection;
  if (
    daysLeft !== undefined &&
    daysLeft <= RPC_CREDITS_ALERT_DAYS &&
    runsOutBeforeReset
  )
    return {
      kind: "low",
      level: "warning",
      title: `Seu RPC está quase no fim: ~${daysText(daysLeft)} dias de créditos. Troque/recarregue o RPC.`,
    };
  return null;
}
