import Decimal from "decimal.js";
import type { FollowLimits, OperationInput, RangeFollowRule } from "./types";
import { SOL } from "./tokens";
import { QUOTE_NAME, USDC_MINT, type Quote } from "./quote";
import { ONE_TRANSACTION_REBALANCE_MAX_BINS } from "./compute-limit";
import { placedHeadroom } from "./headroom";
// SDK MAX_ACTIVE_BIN_SLIPPAGE (kept local: this module stays SDK-free).
const MAX_ACTIVE_BIN_SLIPPAGE = 3;

export function prepareFollowOpening(
  input: OperationInput,
  quoteMint: string,
  amountX: string,
  amountY: string,
  activeId: number,
  /** The pool's world (absent = SOL). The quote asset the pool must have. */
  quote: Quote = "SOL",
  /** An Auto Grid with room above the price (headroom.ts): bins of its range
   * above the active bin, empty at the opening. */
  headroom = 0,
) {
  if (input.action !== "open")
    throw new Error("O acompanhamento inicial exige uma nova posição.");
  if (quoteMint !== (quote === "USDC" ? USDC_MINT : SOL))
    throw new Error(
      `O acompanhamento abaixo exige ${QUOTE_NAME[quote]} como ativo de cotação da pool.`,
    );
  if (!new Decimal(amountX).isZero() || !new Decimal(amountY).gt(0))
    throw new Error(
      `Para acompanhar abaixo, deposite somente ${QUOTE_NAME[quote]} e deixe o outro ativo em zero.`,
    );
  const minBin = input.minBin!,
    maxBin = input.maxBin!;
  if (headroom > 0) {
    // Drawn around the active bin of this very read (autoGridRange).
    if (maxBin !== activeId + headroom || minBin >= activeId)
      throw new Error(
        "O preço mudou durante a preparação. Atualize a pool e revise a faixa.",
      );
    return { minBin, maxBin, anchor: activeId, adjusted: false };
  }
  if (input.followAnchorBin === undefined) {
    if (maxBin >= activeId)
      throw new Error(
        "O preço entrou na faixa durante a preparação. Atualize a pool e revise a faixa abaixo do preço atual.",
      );
    return { minBin, maxBin, anchor: activeId, adjusted: false };
  }
  const range = followingRange(
    {
      width: maxBin - minBin + 1,
      gap: input.followAnchorBin - maxBin,
    },
    activeId,
  );
  return {
    ...range,
    anchor: activeId,
    adjusted: range.minBin !== minBin || range.maxBin !== maxBin,
  };
}

export interface FollowSnapshot {
  activeId: number;
  binStep: number;
  minBin: number;
  maxBin: number;
  amountX: string;
  amountY: string;
  /** Pending fees or farm rewards. */
  hasEarnings: boolean;
  /** Pending farm rewards (never claimed by the automatic move). */
  hasRewards: boolean;
}
/** Raw token X below one atomic unit is residue of the share arithmetic: the
 * rebalance reads it as zero. */
export const holdsTokenX = (amountX: string) => new Decimal(amountX).gte(1);
/** The range is as close to the price as a range below it can be: its top
 * is the bin right under the active one. It is where a move with the
 * smallest distance lands (followingRange, gap 1), and the very test of the
 * manual move's refusal "A faixa já está junto ao preço atual"
 * (follow-rebalance.ts manualFollowingRange). Such a range holds SOL only
 * and earns again as soon as the price falls one bin. */
export function rangeGluedBelowPrice(
  range: Pick<FollowSnapshot, "minBin" | "maxBin" | "activeId">,
) {
  if (!(range.activeId > range.maxBin)) return false;
  try {
    return (
      followingRange(
        { width: range.maxBin - range.minBin + 1, gap: 1 },
        range.activeId,
      ).maxBin <= range.maxBin
    );
  } catch {
    return false;
  }
}
export const FOLLOW_REWARDS_REASON =
  "Movimento adiado: recompensas de farm pendentes. Colete-as e retome o acompanhamento.";
export type FollowDecision = "move" | "wait" | "farming" | "exited" | "changed";
/** What a rule without a choice of its own uses (every rule before the
 * threshold could be chosen stored 5). */
export const FOLLOW_DEFAULT_THRESHOLD_PERCENT = 5;
/** The rule's percent trigger; anything unusable falls back to the default,
 * never to a looser or tighter one. */
export const followThresholdPercent = (
  rule: Pick<Partial<RangeFollowRule>, "thresholdPercent">,
) =>
  typeof rule.thresholdPercent === "number" &&
  Number.isFinite(rule.thresholdPercent) &&
  rule.thresholdPercent > 0
    ? rule.thresholdPercent
    : FOLLOW_DEFAULT_THRESHOLD_PERCENT;
/** 1.05 for 5%: the rise the percent trigger compares with. */
const riseTarget = (rule: Pick<Partial<RangeFollowRule>, "thresholdPercent">) =>
  new Decimal(100).plus(followThresholdPercent(rule)).div(100);
/** Minutes of the time trigger; 0 = off. */
export const followOutMinutes = (
  rule: Pick<Partial<RangeFollowRule>, "outMinutes">,
) =>
  typeof rule.outMinutes === "number" &&
  Number.isFinite(rule.outMinutes) &&
  rule.outMinutes > 0
    ? rule.outMinutes
    : 0;
/** A round trip through the range converts back at the same bin prices and
 * fees accrue apart from the liquidity: the SOL amount moves by rounding
 * only. A larger change is liquidity added or removed outside the follower. */
export const FOLLOW_ROUND_TRIP_TOLERANCE = "0.01";
const roundTrip = (baseline: string, amountY: string) => {
  const before = new Decimal(baseline);
  return (
    before.gt(0) &&
    new Decimal(amountY)
      .minus(before)
      .abs()
      .lte(before.mul(FOLLOW_ROUND_TRIP_TOLERANCE))
  );
};
/** Atomic units of SOL per bin of the range accepted as share dust. */
export const FOLLOW_SHARE_DUST_PER_BIN = 32;
/** The amount is a sum of floors of the position's share of each bin
 * (share × reserve / supply). A deposit or withdrawal of another LP in a bin
 * changes that ratio and may shift this position's floor by an atomic unit
 * with the position untouched; repeated ones between two observations add
 * up. The allowance is not a bound of that drift: it is far below any
 * liquidity a person adds or removes, and never looser than a round trip. */
export const withinShareDust = (
  baseline: string,
  snapshot: Pick<FollowSnapshot, "minBin" | "maxBin" | "amountY">,
) =>
  roundTrip(baseline, snapshot.amountY) &&
  new Decimal(snapshot.amountY)
    .minus(baseline)
    .abs()
    .lte((snapshot.maxBin - snapshot.minBin + 1) * FOLLOW_SHARE_DUST_PER_BIN);
/** "farming": in range, below it or holding token X (never moves). "exited":
 * the price left the range above with SOL-only liquidity, so `amountY` must
 * be re-baselined before the normal trigger applies again. */
export function followDecision(
  rule: RangeFollowRule,
  snapshot: FollowSnapshot,
): FollowDecision {
  if (snapshot.minBin !== rule.minBin || snapshot.maxBin !== rule.maxBin)
    return "changed";
  if (snapshot.activeId <= snapshot.maxBin || holdsTokenX(snapshot.amountX))
    return "farming";
  if (!new Decimal(snapshot.amountY).eq(rule.amountY)) {
    // Without an observed episode, pending earnings (they accrue only in the
    // active bin) prove the price crossed the range between observations,
    // e.g. a wick inside one slot. Without them, or beyond rounding, the
    // liquidity changed outside the follower.
    if (
      (rule.inRangeSince || snapshot.hasEarnings) &&
      roundTrip(rule.amountY, snapshot.amountY)
    )
      return "exited";
    // Share dust is not a change: the normal trigger applies (the job
    // re-baselines the amount).
    if (!withinShareDust(rule.amountY, snapshot)) return "changed";
  }
  if (rule.inRangeSince) return "exited";
  // The upper edge of a bin is the price of the next bin, not its lower edge.
  const rise = new Decimal(1)
    .plus(new Decimal(snapshot.binStep).div(10000))
    .pow(snapshot.activeId - (rule.maxBin + 1));
  // Never a move that shifts the range by less than FOLLOW_MIN_SHIFT_BINS:
  // the trigger is the percent AND a new top at least that far above the
  // current one (the follower waits, with no send and no cost).
  return snapshot.activeId > rule.anchor &&
    rise.gte(riseTarget(rule)) &&
    followOutBins(rule, snapshot.activeId) >= FOLLOW_MIN_SHIFT_BINS
    ? "move"
    : "wait";
}
/** An automatic move (the percent, the time trigger, the Auto Grid's rebuild
 * above the top) puts the top of the range at least this many bins above the
 * current top: `activeId - gap - maxBin >= 3`. Never back on the same bins,
 * never a one-bin shift paid in fees for nothing. Below it the follower
 * waits: no send, no cost, no pause. The manual move keeps its own rule
 * (only that the top rises). */
export const FOLLOW_MIN_SHIFT_BINS = 3;
/** Bins the price is above where a move would leave it: the top of the
 * range sits `gap` bins under the active bin right after a move, so the
 * price is "out" only when it is further than that (1 or more here). It is
 * also exactly when a move takes the range up (followMoveRefusal). */
export const followOutBins = (
  rule: Pick<RangeFollowRule, "maxBin" | "gap">,
  activeId: number,
) => activeId - rule.maxBin - rule.gap;
/** How far beyond the place a move would leave it (followOutBins) the price
 * has to be for the time trigger's clock to run: FOLLOW_MIN_SHIFT_BINS, so a
 * time move always shifts the top at least that far up. */
export const FOLLOW_TIME_MIN_OUT_BINS = FOLLOW_MIN_SHIFT_BINS;
/** The price is where the time trigger's clock runs. */
export const followClockOut = (
  rule: Pick<RangeFollowRule, "maxBin" | "gap">,
  activeId: number,
) => followOutBins(rule, activeId) >= FOLLOW_TIME_MIN_OUT_BINS;
/** Bins above the top of the range from which the clock runs. */
export const followClockBins = (gap: number) => gap + FOLLOW_TIME_MIN_OUT_BINS;
/** A running clock is cleared only after the price was seen back under
 * that place for this long without being seen out again: a price that
 * flickers across the edge neither restarts the clock at every crossing
 * (it would never fire) nor asks for a read at each one. */
export const FOLLOW_OUT_BACK_MS = 60_000;
/** Two observations further apart than this are not one watch: the time
 * between them is not counted by the time trigger's clock. */
export const FOLLOW_OUT_BLIND_MS = 3 * 60_000;
/** Watched time is stored at least this often while the clock counts. */
export const FOLLOW_OUT_SEEN_EVERY_MS = 60_000;
type FollowClockFields = Pick<
  RangeFollowRule,
  "outMs" | "outSeenAt" | "outBackSince"
>;
/** What ONE job remembers between two of its observations: an unbroken
 * run of observations that all saw the price out, from `from` (the instant
 * up to which the watched time is already in the stored `outMs`) to `at`
 * (the last of them). It lives in the job and nowhere else: a new job, or
 * an observation that did not see the price out, has none, and so has no
 * interval it could count. */
export type FollowClockMemory = { from: number; at: number };
export type FollowOutClock = {
  /** The clock exists after this observation (counting, or paused by a
   * visit back shorter than FOLLOW_OUT_BACK_MS). */
  running: boolean;
  /** The rule's minutes were watched with the price out AND this
   * observation sees the price out. */
  due: boolean;
  /** Time watched with the price out, counting this observation. */
  watchedMs?: number;
  /** Left to watch; only while this observation sees the price out. */
  remainingMs?: number;
  /** What this observation changes in the stored clock. */
  patch?: FollowClockFields;
  /** What the job remembers once `patch` (if any) is stored. */
  memory?: FollowClockMemory;
};
const storedOutMs = (rule: Pick<RangeFollowRule, "outMs">) =>
  typeof rule.outMs === "number" &&
  Number.isFinite(rule.outMs) &&
  rule.outMs >= 0
    ? rule.outMs
    : undefined;
/** Time the stored clock of a rule has counted (undefined: no clock). */
export const followWatchedMs = storedOutMs;
/** The time trigger's clock after one observation (`decision` is
 * followDecision's for the same snapshot). The clock is an ACCUMULATOR:
 * `outMs`, the time one job actually watched with the price out
 * (followClockOut). The only thing ever added to it is the interval between
 * two consecutive observations of the same job (`memory`) that both saw the
 * price out and are at most FOLLOW_OUT_BLIND_MS apart. So, whatever the
 * order of what the observations see:
 *
 * - time nobody watched (engine stopped, a pause, a suspended machine, an
 *   RPC outage) is never counted, and neither is the first interval after
 *   it: a job that has not yet seen the price out has no memory;
 * - an interval with the price seen back at either end is never counted;
 * - a visit back shorter than FOLLOW_OUT_BACK_MS pauses the count, one that
 *   lasts that long clears the clock, and so does at once anything that is
 *   not "SOL only above the range" (in the range, token X, a change
 *   outside, the trigger turned off);
 * - it is due only on an observation that sees the price out.
 *
 * Between two writes (FOLLOW_OUT_SEEN_EVERY_MS) the run in `memory` is the
 * part not stored yet: lost with the process, never invented by it. */
export function followOutClock(
  rule: Pick<RangeFollowRule, "maxBin" | "gap" | "outMinutes"> &
    FollowClockFields,
  decision: FollowDecision,
  snapshot: Pick<FollowSnapshot, "activeId">,
  now = Date.now(),
  memory?: FollowClockMemory,
): FollowOutClock {
  const minutes = followOutMinutes(rule);
  // A count last written longer ago than the blind limit was not watched
  // to now: it is not resumed after a long stop, on any branch below, and
  // the clock starts again from zero.
  const writtenAt = Date.parse(rule.outSeenAt || "");
  const stale =
    Number.isFinite(writtenAt) && now - writtenAt > FOLLOW_OUT_BLIND_MS;
  const stored = stale ? undefined : storedOutMs(rule);
  const any =
    rule.outMs !== undefined ||
    rule.outSeenAt !== undefined ||
    rule.outBackSince !== undefined;
  const cleared = (): FollowOutClock => ({
    running: false,
    due: false,
    ...(any
      ? {
          patch: {
            outMs: undefined,
            outSeenAt: undefined,
            outBackSince: undefined,
          },
        }
      : {}),
  });
  if (
    !minutes ||
    (decision !== "wait" && decision !== "move") ||
    !Number.isSafeInteger(rule.gap) ||
    rule.gap < 1
  )
    return cleared();
  const iso = (at: number) => new Date(at).toISOString();
  // The run this job watched, usable only if the clock did not go back.
  const run =
    memory &&
    Number.isFinite(memory.from) &&
    Number.isFinite(memory.at) &&
    memory.from <= memory.at &&
    memory.at <= now
      ? memory
      : undefined;
  if (!followClockOut(rule, snapshot.activeId)) {
    if (stored === undefined) return cleared();
    const back = Date.parse(rule.outBackSince || "");
    const known = Number.isFinite(back) && back <= now;
    if (known && now - back >= FOLLOW_OUT_BACK_MS) return cleared();
    // What was watched up to the last observation that saw it out is
    // kept; the interval that ends here, with the price back, is not.
    const watchedMs = stored + (run ? run.at - run.from : 0);
    return {
      running: true,
      due: false,
      watchedMs,
      ...(!known || watchedMs !== stored
        ? {
            patch: {
              outMs: watchedMs,
              outSeenAt: iso(now),
              outBackSince: known ? rule.outBackSince : iso(now),
            },
          }
        : {}),
    };
  }
  const total = minutes * 60_000;
  const fresh = { from: now, at: now };
  if (stored === undefined)
    return {
      running: true,
      due: false,
      watchedMs: 0,
      remainingMs: total,
      patch: { outMs: 0, outSeenAt: iso(now), outBackSince: undefined },
      memory: fresh,
    };
  // Counted only when this job's previous observation also saw the price
  // out, a short while ago.
  const joined = run && now - run.at <= FOLLOW_OUT_BLIND_MS ? run : undefined;
  const pending = joined ? now - joined.from : 0;
  // A run that this observation does not continue was still watched.
  const before = !joined && run ? run.at - run.from : 0;
  const watchedMs = stored + before + pending;
  const due = watchedMs >= total;
  const write =
    !joined ||
    rule.outBackSince !== undefined ||
    pending >= FOLLOW_OUT_SEEN_EVERY_MS ||
    (due && watchedMs !== stored);
  return {
    running: true,
    due,
    watchedMs,
    remainingMs: Math.max(0, total - watchedMs),
    ...(write
      ? {
          patch: {
            outMs: watchedMs,
            outSeenAt: iso(now),
            outBackSince: undefined,
          },
          memory: fresh,
        }
      : { memory: { from: joined!.from, at: now } }),
  };
}
/** What the job remembers after an observation. An observation that did
 * not see the price out ends the run at once, whether or not its write
 * reached the store (the next interval begins with the price seen back).
 * One that saw it out moves the memory forward only once its write is
 * stored: what could not be written stays uncounted. */
export const followClockMemoryAfter = (
  clock: Pick<FollowOutClock, "memory">,
  stored: boolean,
  previous: FollowClockMemory | undefined,
) => (clock.memory ? (stored ? clock.memory : previous) : undefined);
/** What the time trigger adds to the schedule of one observation: ONE read
 * aimed at the deadline. The wake band and the pace of the periodic reads
 * are the follower's own, untouched: the clock starts, stops and is
 * confirmed on the reads the follower already makes. */
export function followClockSchedule(
  rule: Pick<RangeFollowRule, "outMinutes">,
  band: FollowWakeBand,
  fallbackMs: number,
  clock: Pick<FollowOutClock, "running" | "due" | "remainingMs">,
): { band: FollowWakeBand; fallbackMs: number } {
  return {
    band,
    fallbackMs:
      followOutMinutes(rule) &&
      !band.farming &&
      clock.running &&
      !clock.due &&
      clock.remainingMs !== undefined
        ? Math.max(1000, Math.min(fallbackMs, clock.remainingMs + 250))
        : fallbackMs,
  };
}
/** The builder's own check of a time-triggered move, on its fresh read: the
 * STORED clock has counted the rule's minutes AND the price is still out. */
export function followTimeDue(
  rule: Pick<RangeFollowRule, "maxBin" | "gap" | "outMinutes" | "outMs">,
  snapshot: Pick<FollowSnapshot, "activeId">,
) {
  const minutes = followOutMinutes(rule);
  const watched = storedOutMs(rule);
  return (
    minutes > 0 &&
    Number.isSafeInteger(rule.gap) &&
    rule.gap >= 1 &&
    followClockOut(rule, snapshot.activeId) &&
    watched !== undefined &&
    watched >= minutes * 60_000
  );
}
/** Bins beyond the place a move leaves the price (followOutBins) any
 * automatic move needs to be built: FOLLOW_MIN_SHIFT_BINS, by the percent,
 * by the time trigger and after a landing on the range it left alike (the
 * arguments stay for the callers; the minimum no longer depends on them). */
export const followNeededOutBins = (
  _rule?: Pick<Partial<RangeFollowRule>, "sameLandings">,
  _byTime = false,
) => FOLLOW_MIN_SHIFT_BINS;
/** The drift of the active bin a move may be signed with, given how far
 * beyond in-place the builder's OWN read sees the price (`outBins`): never
 * so much that the worst landing puts the range on the bins it left, as
 * long as one bin of tolerance is left. With the price a single bin beyond
 * (a move by the percent only) one bin stays, as always: zero would turn
 * every tick during the send into a failed transaction. */
export const followLandingTolerance = (bins: number, outBins: number) =>
  outBins >= 2
    ? Math.max(0, Math.min(bins, outBins - 1))
    : // One bin beyond: at most one bin, whose worst landing is the range it
      // leaves, never below it (more is refused by the builder:
      // followToleranceFromFurther).
      Math.max(0, Math.min(bins, 1));
/** The tolerance the move was asked with is more than one bin while the
 * builder's own read sees the price a single bin beyond in-place: it was
 * set from a reading where the price was further. Signing it could land
 * the range BELOW the one it leaves; the builder refuses and the next
 * reading decides. When the two reads agree this never happens: at one bin
 * beyond, the observation itself asks for one bin (followMoveSlippageBps). */
export const followToleranceFromFurther = (bins: number, outBins: number) =>
  outBins <= 1 && bins > 1;
/** Same-range landings in a row before applying a five-minute cooldown. */
export const FOLLOW_SAME_LANDINGS_PAUSE = 3;
/** What one follower evaluation compared, for the monitor trail: the same
 * field names as the TP/SL trail plus the distance to the move trigger. */
export function followTraceFields(
  rule: Pick<
    RangeFollowRule,
    "minBin" | "maxBin" | "anchor" | "amountY" | "inRangeSince" | "moves"
  > &
    Pick<
      Partial<RangeFollowRule>,
      "thresholdPercent" | "outMinutes" | "outMs" | "gap" | "sameLandings"
    >,
  snapshot: FollowSnapshot,
): Record<string, unknown> {
  try {
    const moveAtBin = followMoveBin(rule, snapshot.binStep);
    return {
      activeBin: snapshot.activeId,
      binStep: snapshot.binStep,
      minBin: snapshot.minBin,
      maxBin: snapshot.maxBin,
      amountX: snapshot.amountX,
      amountY: snapshot.amountY,
      hasEarnings: snapshot.hasEarnings,
      hasRewards: snapshot.hasRewards,
      ruleMinBin: rule.minBin,
      ruleMaxBin: rule.maxBin,
      ruleAmountY: rule.amountY,
      anchor: rule.anchor,
      inRangeSince: rule.inRangeSince,
      moves: rule.moves,
      // The move needs the price the rule's percent above the top of the
      // range and past the anchor; `binsToMove` zero or less = trigger zone.
      moveAtBin: Number.isFinite(moveAtBin) ? moveAtBin : undefined,
      binsToMove: Number.isFinite(moveAtBin)
        ? moveAtBin - snapshot.activeId
        : undefined,
      risePercent: new Decimal(1)
        .plus(new Decimal(snapshot.binStep).div(10000))
        .pow(snapshot.activeId - (rule.maxBin + 1))
        .minus(1)
        .mul(100)
        .toDecimalPlaces(4)
        .toNumber(),
      riseTriggerPercent: followThresholdPercent(rule),
      // Time trigger (only when the rule has one).
      ...(followOutMinutes(rule)
        ? {
            outMinutes: followOutMinutes(rule),
            outMs: rule.outMs,
            ...(typeof rule.gap === "number"
              ? {
                  outBins: snapshot.activeId - rule.maxBin - rule.gap,
                  outBinsNeeded: FOLLOW_TIME_MIN_OUT_BINS,
                }
              : {}),
          }
        : {}),
    };
  } catch {
    return {};
  }
}
/** Where a move puts the range: its top `gap` bins under the price, or, for
 * an Auto Grid with room above (headroom.ts), that many bins above it. Same
 * width either way. */
export function followingRange(
  rule: Pick<RangeFollowRule, "width" | "gap" | "headroom">,
  activeId: number,
) {
  const headroom = placedHeadroom(rule);
  if (
    !Number.isSafeInteger(rule.width) ||
    rule.width < 1 ||
    rule.width > 1400 ||
    !Number.isSafeInteger(rule.gap) ||
    rule.gap < 1
  )
    throw new Error("Geometria do acompanhamento inválida.");
  const maxBin = headroom ? activeId + headroom : activeId - rule.gap,
    minBin = maxBin - rule.width + 1;
  if (minBin < -443636 || maxBin > 443636)
    throw new Error("A nova faixa ultrapassa os limites do protocolo.");
  return { minBin, maxBin };
}

/** Most bins one move of the expander adds to the position: the program
 * reallocates the position account inside the rebalance, and one
 * instruction may grow an account by at most 10 KiB (112 bytes a bin): the
 * SDK's MAX_RESIZE_LENGTH (91; kept local: this module stays SDK-free). */
export const FOLLOW_EXPAND_MAX_GROWTH_BINS = 91;
export const FOLLOW_EXPANDER_MIN_BINS = 2;
export const FOLLOW_EXPANDER_MAX_BINS = ONE_TRANSACTION_REBALANCE_MAX_BINS;
/** The widest maximum a rule stored before the compute bound may carry. */
export const FOLLOW_EXPANDER_STORED_MAX_BINS = 1400;
/** What a due automatic move does with the range:
 * - "shift": what the follower always did (followingRange: same width, top
 *   `gap` bins under the price);
 * - "expand" (modo expander): the bottom stays, the top goes up to where a
 *   shift would put it (or, when that is more than one transaction can grow
 *   or than the maximum width, as far as it can), and the whole liquidity is
 *   spread over the wider range with the same strategy;
 * - "stop": the expander is at its maximum width and the owner chose to
 *   stop following there (nothing is built; the follower pauses). */
export type FollowMovePlan =
  | { kind: "shift" | "expand"; minBin: number; maxBin: number }
  | { kind: "stop"; maxBins: number };
/** The expander's settings of a rule: undefined when off (no maximum, or an
 * Auto Grid: its range is the grid's own). A maximum stored before the
 * compute bound is taken as FOLLOW_EXPANDER_MAX_BINS: an expansion past it
 * would not fit in one transaction, so there the expander is at its
 * maximum. */
export function followExpander(
  rule: Pick<RangeFollowRule, "limits"> &
    Pick<Partial<RangeFollowRule>, "grid">,
) {
  const max = rule.limits?.expanderMaxBins;
  if (
    rule.grid ||
    typeof max !== "number" ||
    !Number.isSafeInteger(max) ||
    max < FOLLOW_EXPANDER_MIN_BINS ||
    max > FOLLOW_EXPANDER_STORED_MAX_BINS
  )
    return undefined;
  return {
    maxBins: Math.min(max, FOLLOW_EXPANDER_MAX_BINS),
    atMax: rule.limits?.expanderAtMax === "stop" ? "stop" : "shift",
  } as const;
}
/** Why the expander's maximum width cannot be saved for a range of `width`
 * bins (pt-BR), or undefined: an expander whose maximum is not above the
 * width the range already has never widens it (with "stop" it pauses at
 * its first move). Unknown width: not judged here. */
export function followExpanderWidthError(
  limits: Pick<FollowLimits, "expanderMaxBins"> | undefined,
  width: number | undefined,
) {
  const max = limits?.expanderMaxBins;
  if (max === undefined || width === undefined || !Number.isFinite(width))
    return undefined;
  if (max > width) return undefined;
  return width >= FOLLOW_EXPANDER_MAX_BINS
    ? `Modo expander: a faixa já tem ${width} bins e o expander alarga só até ${FOLLOW_EXPANDER_MAX_BINS} (o que cabe em uma transação). Desligue o expander para esta posição.`
    : `Modo expander: a largura máxima (${max} bins) precisa ser maior que a da faixa atual (${width} bins), de ${width + 1} a ${FOLLOW_EXPANDER_MAX_BINS}.`;
}
/** The move a due trigger builds with the price at `activeId`. Without the
 * expander it is exactly followingRange (a "shift"). With it:
 * - the range is widened keeping its bottom, its new top `gap` bins under the
 *   price, when that width is within the maximum and within what one move
 *   may grow (FOLLOW_EXPAND_MAX_GROWTH_BINS);
 * - farther than that, it is widened as far as both allow (its top then
 *   still under where a shift would put it; the next due move goes on),
 *   as long as that adds at least FOLLOW_MIN_SHIFT_BINS;
 * - at the maximum (or less than FOLLOW_MIN_SHIFT_BINS from it): a shift
 *   with the width it has, or "stop" when the owner chose so.
 * Never a narrower range, never the bottom moved by an expansion. */
export function followMovePlan(
  rule: Pick<
    RangeFollowRule,
    "width" | "gap" | "headroom" | "minBin" | "maxBin" | "limits"
  > &
    Pick<Partial<RangeFollowRule>, "grid">,
  activeId: number,
): FollowMovePlan {
  const expander = followExpander(rule);
  const shift = () => ({
    kind: "shift" as const,
    ...followingRange(rule, activeId),
  });
  if (!expander) return shift();
  const top = activeId - rule.gap;
  // Not above the current top: nothing to widen; the shift's own refusal
  // (followMoveRefusal) says so, as without the expander.
  if (
    !Number.isSafeInteger(top) ||
    top <= rule.maxBin ||
    rule.maxBin - rule.minBin + 1 !== rule.width
  )
    return shift();
  const reach = Math.min(
    expander.maxBins,
    rule.width + FOLLOW_EXPAND_MAX_GROWTH_BINS,
  );
  const needed = top - rule.minBin + 1;
  if (needed <= reach) {
    // Validates the geometry (gap, limits of the protocol) like a shift.
    followingRange({ width: needed, gap: rule.gap }, activeId);
    return { kind: "expand", minBin: rule.minBin, maxBin: top };
  }
  if (reach - rule.width >= FOLLOW_MIN_SHIFT_BINS)
    return {
      kind: "expand",
      minBin: rule.minBin,
      maxBin: rule.minBin + reach - 1,
    };
  return expander.atMax === "stop"
    ? { kind: "stop", maxBins: expander.maxBins }
    : shift();
}
/** Why an automatic move to this plan is refused (followMoveRefusal for a
 * shift; an expansion must keep the bottom and raise the top). */
export function followPlanRefusal(
  plan: Exclude<FollowMovePlan, { kind: "stop" }>,
  current: Pick<FollowSnapshot, "minBin" | "maxBin">,
) {
  if (plan.kind === "shift") return followMoveRefusal(plan, current);
  return plan.maxBin <= current.maxBin || plan.minBin !== current.minBin
    ? `Movimento adiado: a faixa alargada (bins ${plan.minBin}–${plan.maxBin}) não ficaria acima da atual (bins ${current.minBin}–${current.maxBin}). Nada foi movido.`
    : undefined;
}
/** The follower paused because the expander reached its maximum width and
 * the owner chose to stop there. */
export const followExpanderStopText = (maxBins: number) =>
  `Modo expander: a faixa chegou à largura máxima de ${maxBins} bins e você escolheu parar de acompanhar aí. Nada foi movido; ajuste os limites e retome para continuar.`;

/** Why an automatic move to `range` is refused, or undefined when the new
 * range sits above the current one. The follower only ever moves a range
 * up: a rule whose distance to the price is larger than the rise that
 * triggered it would otherwise put the range back below where it is. */
export function followMoveRefusal(
  range: { minBin: number; maxBin: number },
  current: Pick<FollowSnapshot, "minBin" | "maxBin">,
) {
  return range.maxBin <= current.maxBin || range.minBin <= current.minBin
    ? `Movimento adiado: a faixa nova (bins ${range.minBin}–${range.maxBin}) não ficaria acima da atual (bins ${current.minBin}–${current.maxBin}). Nada foi movido; move quando o preço subir mais.`
    : undefined;
}
/** The automatic move's minimum shift: true when the top of `range` is at
 * least FOLLOW_MIN_SHIFT_BINS above the current top. */
export const followShiftEnough = (
  range: Pick<FollowSnapshot, "maxBin">,
  current: Pick<FollowSnapshot, "maxBin">,
) => range.maxBin - current.maxBin >= FOLLOW_MIN_SHIFT_BINS;

/** Bins of rise that reach the rule's percent in a pool of this bin step
 * (5 for 5% at bin step 100: 1.01^5 = 1.051). */
export function followRiseBins(
  rule: Pick<Partial<RangeFollowRule>, "thresholdPercent">,
  binStep: number,
): number {
  if (!(binStep > 0)) return Infinity;
  const step = new Decimal(1).plus(new Decimal(binStep).div(10000));
  const target = riseTarget(rule);
  // Same Decimal arithmetic as followDecision; the float estimate only seeds it.
  let rise = Math.max(
    0,
    Math.floor(Math.log(target.toNumber()) / Math.log(step.toNumber())) - 2,
  );
  while (step.pow(rise).lt(target)) rise++;
  return rise;
}
/** First active bin at which followDecision() returns "move" for this range. */
export function followMoveBin(
  rule: Pick<RangeFollowRule, "maxBin" | "anchor"> &
    Pick<Partial<RangeFollowRule>, "thresholdPercent">,
  binStep: number,
): number {
  if (!(binStep > 0)) return Infinity;
  return Math.max(
    rule.maxBin + 1 + followRiseBins(rule, binStep),
    rule.anchor + 1,
  );
}

/** First active bin at which the follower really builds a move by the
 * percent: followMoveBin, and far enough for the new range (the rule's
 * distance under the price) to sit above the current one
 * (followMoveRefusal). The two differ only when the range is closer to the
 * price than the distance the rule keeps. */
export function followBuildBin(
  rule: Pick<RangeFollowRule, "maxBin" | "anchor" | "gap"> &
    Pick<Partial<RangeFollowRule>, "thresholdPercent" | "sameLandings">,
  binStep: number,
): number {
  return Math.max(
    followMoveBin(rule, binStep),
    rule.maxBin + rule.gap + followNeededOutBins(rule),
  );
}

/** Lowest bin whose price exceeds `priceSol` (prices increase with the bin).
 * The name is historical: the price is in the pool's quote per token (SOL or
 * USDC), with `yDecimals` the quote's. */
export function firstBinAbovePrice(
  priceSol: string,
  binStep: number,
  xDecimals: number,
  yDecimals: number,
  price: (bin: number) => number,
): number | undefined {
  const limit = new Decimal(priceSol);
  if (!limit.isFinite() || limit.lte(0) || !(binStep > 0)) return undefined;
  let bin = Math.round(
    Math.log(limit.toNumber() / 10 ** (xDecimals - yDecimals)) /
      Math.log(1 + binStep / 10000),
  );
  if (!Number.isSafeInteger(bin)) return undefined;
  for (let i = 0; i < 64 && new Decimal(price(bin)).gt(limit); i++) bin--;
  for (let i = 0; i < 64 && !new Decimal(price(bin)).gt(limit); i++) bin++;
  return new Decimal(price(bin)).gt(limit) ? bin : undefined;
}

export type FollowWakeBand = {
  /** At or below this bin the range was entered. */
  enterAt: number;
  /** At or above this bin a move, an exit above (while farming) or a price
   * limit is due. */
  moveAt: number;
  /** Pool notifications are ignored until then (move cooldown). */
  quietUntil?: number;
  /** Nothing is due until the price exits above (in-range episode) or the
   * owner collects pending farm rewards: the HTTP fallback stays at its
   * slowest pace. */
  farming?: boolean;
};

/** Pool notifications matter only when the active bin can change a decision. */
export function followWakeRelevant(
  band: FollowWakeBand | undefined,
  activeId: number,
  now = Date.now(),
) {
  if (!band) return true;
  if (band.quietUntil !== undefined && now < band.quietUntil) return false;
  return activeId <= band.enterAt || activeId >= band.moveAt;
}

export const FOLLOW_MIN_FALLBACK_MS = 10_000;
export const FOLLOW_MAX_FALLBACK_MS = 60_000;
/** HTTP fallback by distance (in bins) to the nearest decision edge. Websocket
 * wake-ups on the pair still cover fast moves between fallback reads. */
export function followFallbackMs(
  activeId: number,
  band: FollowWakeBand,
  now = Date.now(),
  expiresAt?: number,
) {
  const distance = Math.min(activeId - band.enterAt, band.moveAt - activeId);
  let delay = band.farming
    ? FOLLOW_MAX_FALLBACK_MS
    : !Number.isFinite(distance) || distance <= 2
      ? FOLLOW_MIN_FALLBACK_MS
      : distance <= 5
        ? 20_000
        : distance <= 15
          ? 30_000
          : FOLLOW_MAX_FALLBACK_MS;
  if (band.quietUntil !== undefined && band.quietUntil > now)
    delay = Math.min(delay, band.quietUntil - now + 250);
  if (expiresAt !== undefined && Number.isFinite(expiresAt))
    delay = Math.min(delay, Math.max(1000, expiresAt - now + 250));
  return Math.max(1000, delay);
}

/** Dwell timer: a move is due only after the price stayed in the trigger
 * zone for `dwellSeconds` (0 or absent = move on the first observation). */
export function followDwell(
  rule: Pick<RangeFollowRule, "limits" | "triggerSince">,
  decision: FollowDecision,
  now = Date.now(),
): { ready: boolean; triggerSince?: string; remainingMs?: number } {
  if (decision !== "move") return { ready: false, triggerSince: undefined };
  const dwellMs = Math.max(0, rule.limits?.dwellSeconds ?? 0) * 1000;
  if (!dwellMs) return { ready: true, triggerSince: rule.triggerSince };
  const since = Date.parse(rule.triggerSince || "");
  if (!Number.isFinite(since) || since > now)
    return {
      ready: false,
      triggerSince: new Date(now).toISOString(),
      remainingMs: dwellMs,
    };
  const remainingMs = since + dwellMs - now;
  return remainingMs <= 0
    ? { ready: true, triggerSince: rule.triggerSince }
    : { ready: false, triggerSince: rule.triggerSince, remainingMs };
}

/** The rebalance-endpoint deposit (Bid-Ask Spot) places bins relative to the
 * active bin when the transaction lands, within the approved active-bin
 * slippage: the landed position can sit a few bins off the plan with the
 * same width. Anything else is a range change outside the follower. */
export function landedRangeMatches(
  planned: { minBin: number; maxBin: number },
  landed: { minBin: number; maxBin: number },
  slippageBps: number,
  binStep: number,
) {
  if (landed.minBin === planned.minBin && landed.maxBin === planned.maxBin)
    return true;
  if (
    landed.maxBin - landed.minBin !== planned.maxBin - planned.minBin ||
    !(binStep > 0) ||
    !(slippageBps >= 0)
  )
    return false;
  return (
    Math.abs(landed.minBin - planned.minBin) <=
    activeBinTolerance(slippageBps, binStep)
  );
}
/** An opening sent in several deposit groups can land with another width:
 * each group is placed relative to the active bin of the moment it confirms,
 * so a group confirming one bin later lands one bin off the others (planned
 * 161 bins, landed 162). That is the range the follower has to follow, as
 * long as each edge is within the approved active-bin slippage of the plan;
 * anything further is a change made outside the follower. Where the price
 * is and what the position holds are not judged here: as for a same-width
 * landing, followDecision treats a price in the range or a token balance as
 * farming. */
export function landedOpeningAdoptable(
  planned: { minBin: number; maxBin: number },
  landed: Pick<FollowSnapshot, "minBin" | "maxBin" | "binStep">,
  slippageBps: number,
) {
  const width = landed.maxBin - landed.minBin + 1;
  if (
    !(landed.binStep > 0) ||
    !(slippageBps >= 0) ||
    // Each relative deposit group can land independently: the occupied
    // interval may shrink as well as grow. Both edges still need to be
    // inside the opening's approved tolerance.
    !Number.isSafeInteger(width) ||
    width < 1 ||
    // What followingRange can rebuild on the next move.
    width > 1400
  )
    return false;
  const tolerance = activeBinTolerance(slippageBps, landed.binStep);
  return (
    Math.abs(landed.minBin - planned.minBin) <= tolerance &&
    Math.abs(landed.maxBin - planned.maxBin) <= tolerance
  );
}
/** Active-bin tolerance of an automatic move on a calm market: what every
 * move was signed with before the speed was taken into account. */
export const FOLLOW_BASE_TOLERANCE_BINS = 2;
/** Widest active-bin tolerance an automatic move is ever signed with, on
 * the fastest market. Four bins: at bin step 125 (the owner's fast pools)
 * it is exactly the 5% the operation's slippage can carry (500 bps, the
 * schema's maximum), and it covers about 4.6 s of flight at the fastest
 * speed seen (13 bins in 15 s). What it costs: a move may land up to that
 * many bins off the plan (always `gap` bins under the price AT LANDING,
 * since the deposit is relative to that bin), so the range it leaves bounds
 * it again in the builder (moveActiveBinSlippage, followLandingTolerance):
 * whatever the speed, a landing never reaches the old range's bins once the
 * price is two bins or more beyond in-place, and never goes below it. */
export const FOLLOW_MAX_TOLERANCE_BINS = 4;
/** Readings of the active bin a job keeps to measure the speed, and how far
 * back they count: past the slowest HTTP fallback (FOLLOW_MAX_FALLBACK_MS),
 * so two consecutive observations of a quiet job still make a speed. Only
 * the observations the follower already makes are kept: measuring the
 * speed adds no read. */
export const FOLLOW_SPEED_WINDOW_MS = 90_000;
const FOLLOW_SPEED_READINGS = 20;
/** The speed is the one of the most recent readings spanning at least
 * this long: what the market does now, not a burst that is over. */
export const FOLLOW_SPEED_SPAN_MS = 5_000;
export const FOLLOW_FLIGHT_MS = 4_000;
export type FollowReading = { at: number; active: number };
/** The readings after one more observation: the window's, oldest first. */
export function followReadingsAfter(
  readings: readonly FollowReading[] | undefined,
  reading: FollowReading,
) {
  if (!Number.isFinite(reading.at) || !Number.isSafeInteger(reading.active))
    return [...(readings ?? [])];
  return [
    ...(readings ?? []).filter(
      (r) => r.at <= reading.at && reading.at - r.at <= FOLLOW_SPEED_WINDOW_MS,
    ),
    reading,
  ].slice(-FOLLOW_SPEED_READINGS);
}
/** Bins per second the active bin travelled, from the newest reading of the
 * window ending `now` back to the first one at least FOLLOW_SPEED_SPAN_MS
 * before it (or the oldest there is): every step counts, up or down (a
 * price that swings fails a move as surely as one that climbs). Zero
 * without two readings at least a second apart. */
export function followSpeed(
  readings: readonly FollowReading[] | undefined,
  now: number,
) {
  const recent = (readings ?? []).filter(
    (r) => r.at <= now && now - r.at <= FOLLOW_SPEED_WINDOW_MS,
  );
  if (recent.length < 2) return 0;
  const newest = recent.at(-1)!;
  let from = recent.length - 2;
  while (from > 0 && newest.at - recent[from].at < FOLLOW_SPEED_SPAN_MS) from--;
  const span = newest.at - recent[from].at;
  if (!(span >= 1000)) return 0;
  let travelled = 0;
  for (let i = from + 1; i < recent.length; i++)
    travelled += Math.abs(recent[i].active - recent[i - 1].active);
  return (travelled * 1000) / span;
}
/** Bins of tolerance the speed asks for: what the active bin travels during
 * FOLLOW_FLIGHT_MS, never less than the calm market's two bins nor more
 * than FOLLOW_MAX_TOLERANCE_BINS. */
export function followSpeedToleranceBins(binsPerSecond: number) {
  if (!(binsPerSecond > 0) || !Number.isFinite(binsPerSecond))
    return FOLLOW_BASE_TOLERANCE_BINS;
  return Math.max(
    FOLLOW_BASE_TOLERANCE_BINS,
    Math.min(
      FOLLOW_MAX_TOLERANCE_BINS,
      Math.ceil((binsPerSecond * FOLLOW_FLIGHT_MS) / 1000),
    ),
  );
}
/** After a sent move is proven refused by the price (6004 at landing, its
 * failure settled), the next one may be built as soon as a fresh
 * observation still asks for it, no sooner than this after the proof (by
 * the refused sends in a row so far: 1, 2, 3; from the 4th on there is no
 * pause, only a growing spacing, followRefusedRetryMs). Before, a
 * whole minute: the price had walked away again by then on the markets
 * where this happens. Five seconds is more than a build, its send and its
 * landing (so no attempt overlaps the proof of the one before) and more
 * than twice the scheduler's 2 s between reads; doubling it keeps the
 * first four paid sends spread over at least
 * 35 s, so one spike of a few seconds cannot spend them all. */
export const FOLLOW_REFUSED_RETRY_MS = [5_000, 10_000, 20_000] as const;
/** Refused sends in a row from which each notice also tells the owner how
 * long the streak is and how to stop it (the follower keeps trying, its
 * spacing growing). */
export const FOLLOW_REFUSED_STREAK_ALERT = 6;
export const followRefusedRetryMs = (refusedSends: number) =>
  refusedSends >= 4
    ? Math.min(300_000, 60_000 * 2 ** Math.min(3, refusedSends - 4))
    : FOLLOW_REFUSED_RETRY_MS[
        Math.min(
          FOLLOW_REFUSED_RETRY_MS.length,
          Math.max(1, Math.floor(refusedSends) || 1),
        ) - 1
      ];
/** The brake of an Auto Grid's paid sends that do not land: its sends
 * refused by the price or failed on chain (each with a transaction that
 * reached the chain, so it paid) in a row, with no landing between, pause
 * the grid at the GRID_UNLANDED_PAUSE_AT th or once the run has lasted
 * GRID_UNLANDED_WINDOW_MS, whichever comes first, with one notice. Without it a pool that keeps outrunning the send
 * (a rebalance is pinned to the active bin) paid one send every 5 minutes
 * for ever, under the daily budget: about 290 a day. Ten is past the few
 * quick retries of a spike (5, 10, 20 s, then a minute and up) and about 25
 * minutes of them; an hour bounds a run that the price stretches by leaving
 * the trigger and coming back. */
export const GRID_UNLANDED_PAUSE_AT = 10;
export const GRID_UNLANDED_WINDOW_MS = 60 * 60_000;
/** The run of an Auto Grid's paid sends that did not land, with one more
 * just proven (`half`: a side of it landed). The run goes on while each comes
 * less than GRID_UNLANDED_WINDOW_MS after the one before; otherwise this one
 * starts a new run, count and clock alike (a lone refusal hours ago is not
 * part of an hour of refusals, nor one of ten in a row). `brake`: the
 * count reached GRID_UNLANDED_PAUSE_AT, or the run, from its first send to
 * this one, lasted the window. */
export function gridUnlandedRun(
  previous: RangeFollowRule["unlandedRun"],
  now: number,
  half = false,
): NonNullable<RangeFollowRule["unlandedRun"]> & { brake: boolean } {
  const since = Date.parse(previous?.since || "");
  const last = Date.parse(previous?.last || "");
  const goesOn =
    !!previous &&
    Number.isFinite(since) &&
    Number.isFinite(last) &&
    now - last < GRID_UNLANDED_WINDOW_MS;
  const start = goesOn ? since : now;
  const count = goesOn ? previous.count + 1 : 1;
  return {
    since: new Date(start).toISOString(),
    last: new Date(now).toISOString(),
    count,
    ...((goesOn && previous.half) || half ? { half: true as const } : {}),
    brake:
      count >= GRID_UNLANDED_PAUSE_AT || now - start >= GRID_UNLANDED_WINDOW_MS,
  };
}
/** An automatic reposition refused by the value tolerance (DLMM 6003) in the
 * simulation of its own build, nothing signed, judged on the pool read
 * again right after (`readActiveId`) against what it was built for: the
 * pool moved under the build when its active bin is now at or below the top
 * of the range the move leaves (a swap reached the bins it withdraws, so
 * they no longer hold the SOL the exact minimums ask for) or moved more than
 * the drift the move is signed with (the program checks the amounts before
 * the bin tolerance, so this comes back as 6003 rather than 6004). Either
 * way a build at a newer read is what is left to do: a price race. Otherwise
 * the refusal stands at the price it was built for and would come back:
 * not a race. The amounts stay exact (follow-rebalance.ts); this only
 * decides how soon, and in what words, the move is built again. */
export function followAmountRefusalRaced(
  built: {
    activeId: number;
    maxActiveBinSlippage: number;
    previousMaxBin: number;
  },
  readActiveId: number,
) {
  return (
    readActiveId <= built.previousMaxBin ||
    Math.abs(readActiveId - built.activeId) > built.maxActiveBinSlippage
  );
}
/** A rebalance cut in two sides left one side done (halfRebalance): the
 * rebalance is rebuilt by the follower by itself, on fresh reads, for at most
 * this many half results or failed attempts to finish it (each one paid
 * fees), and only this long after the first: up to 4 tries OR 30 min,
 * whichever comes first. Past either, the normal price trigger is all that
 * remains. */
export const GRID_HALF_REDO_MAX = 4;
export const GRID_HALF_REDO_WINDOW_MS = 30 * 60_000;
/** The mark a new half result leaves: the episode goes on (more tries) while
 * the earlier one is inside its window, else it starts over. */
export function gridHalfMark(
  previous: RangeFollowRule["halfRebalance"],
  now: number,
): NonNullable<RangeFollowRule["halfRebalance"]> {
  const since = Date.parse(previous?.since || "");
  return previous &&
    Number.isFinite(since) &&
    now - since < GRID_HALF_REDO_WINDOW_MS
    ? { since: previous.since, tries: previous.tries + 1 }
    : { since: new Date(now).toISOString(), tries: 1 };
}
/** The retries of a half rebalance still have a window and tries left. */
export function gridHalfOpen(
  half: RangeFollowRule["halfRebalance"],
  now: number,
) {
  const since = Date.parse(half?.since || "");
  return (
    !!half &&
    Number.isFinite(since) &&
    now - since < GRID_HALF_REDO_WINDOW_MS &&
    half.tries <= GRID_HALF_REDO_MAX
  );
}
/** The half rebalance still has to be finished now: inside the range (above
 * it the rebuild decides, under it the floor's own rule), within its window
 * and its tries. */
export function gridHalfRedoDue(
  rule: Pick<RangeFollowRule, "halfRebalance" | "minBin" | "maxBin">,
  activeId: number,
  now: number,
) {
  return (
    gridHalfOpen(rule.halfRebalance, now) &&
    activeId >= rule.minBin &&
    activeId <= rule.maxBin
  );
}
/** Until when a rule is held after its last move: a minute after a move
 * that landed (lastMoveAt), and after a send refused by the price only the
 * spacing of followRefusedRetryMs from its proof (refusedAt). The later
 * of the two; undefined when neither holds anything. */
export function followMoveHoldUntil(
  rule: Pick<RangeFollowRule, "lastMoveAt" | "refusedAt" | "refusedSends">,
) {
  const moved = Date.parse(rule.lastMoveAt || "");
  const refused = Date.parse(rule.refusedAt || "");
  const until = Math.max(
    Number.isFinite(moved) ? moved + FOLLOW_MOVE_COOLDOWN_MS : -Infinity,
    Number.isFinite(refused)
      ? refused + followRefusedRetryMs(rule.refusedSends ?? 1)
      : -Infinity,
  );
  return Number.isFinite(until) ? until : undefined;
}
/** Between a move that landed and the next one. */
export const FOLLOW_MOVE_COOLDOWN_MS = 60_000;
/** Bin arrays hold 70 bins each (SDK MAX_BIN_ARRAY_SIZE). */
const BIN_ARRAY_BINS = 70;
const binArrayIndex = (bin: number) => Math.floor(bin / BIN_ARRAY_BINS);
/** Largest drift of the active bin, up to `bins`, at which every landing of
 * the move (the planned range shifted by up to that many bins either way)
 * still lies on bin arrays the transaction carries: those of the range it
 * leaves and of the planned one (what the SDK passes and initializes). A
 * landing beyond them would need an account the transaction does not have
 * and fail, paid. */
export function followCoveredDrift(
  planned: { minBin: number; maxBin: number },
  previous: { minBin: number; maxBin: number },
  bins: number,
) {
  const arrays = new Set<number>();
  for (const range of [planned, previous])
    for (
      let index = binArrayIndex(range.minBin);
      index <= binArrayIndex(range.maxBin);
      index++
    )
      arrays.add(index);
  let drift = 0;
  while (
    drift < bins &&
    arrays.has(binArrayIndex(planned.minBin - drift - 1)) &&
    arrays.has(binArrayIndex(planned.maxBin + drift + 1))
  )
    drift++;
  return drift;
}
/** Slippage of an automatic move, as the percentage the operation carries:
 * the bins the speed asks for (followSpeedToleranceBins: two on a calm
 * market), or fewer when the price is so close to the old range that such
 * a drift could land the new range on top of it (a move that moves nothing
 * still costs a transaction and one of the allowed moves), never less than
 * one. The builder caps it again by the distance to the old range. */
export function followMoveSlippageBps(
  snapshot: Pick<FollowSnapshot, "activeId" | "maxBin" | "binStep">,
  gap: number,
  binsPerSecond = 0,
) {
  if (!(snapshot.binStep > 0)) return 1;
  const room = snapshot.activeId - snapshot.maxBin - 1 - Math.max(0, gap);
  const bins = Math.max(
    1,
    Math.min(followSpeedToleranceBins(binsPerSecond), room),
  );
  // The operation schema accepts 1 to 500 bps: steps of 5% keep one bin.
  return Math.max(1, Math.min(500, Math.round(snapshot.binStep * bins)));
}
/** Same expression as SDK getAndCapMaxActiveBinSlippage(slippage%, binStep,
 * MAX_ACTIVE_BIN_SLIPPAGE), the value opening.ts sends in rebalanceLiquidity:
 * it only falls back to the constant when the slippage is zero (no cap). */
export function activeBinTolerance(slippageBps: number, binStep: number) {
  if (!(binStep > 0) || !(slippageBps >= 0)) return 0;
  const slippage = slippageBps / 100;
  return slippage
    ? Math.ceil(slippage / (binStep / 100))
    : MAX_ACTIVE_BIN_SLIPPAGE;
}
