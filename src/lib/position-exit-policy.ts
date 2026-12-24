import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "./operation-defaults";
import Decimal from "decimal.js";
import { z } from "zod";
import { SOL } from "./tokens";
import { tokenIsInverted, tokenSide } from "./token-side";
import {
  REALIZABLE_COST_MAX_AGE_MS,
  REALIZABLE_PEAK_PAIR_MAX_MS,
  REALIZABLE_QUOTE_MAX_AGE_MS,
  REALIZABLE_STOP_BIRTH_GRACE_MS,
  realizableProtectiveCeiling,
  realizableReading,
  type PnlBasis,
  type RealizableGap,
  type RealizableInput,
} from "./realizable-pnl";
import {
  lastMeasuredCost,
  takeProfitQuoteFallback,
  type QuoteFallbackVerdict,
} from "./quote-log";
import {
  POOL_PRICE_DROP_MAX_GAP_MS,
  POOL_PRICE_DROP_PERSIST_MS,
  POOL_PRICE_TP_REFERENCE_MAX_AGE_SLOTS,
  poolCounterMint,
  poolDropConfirmed,
  poolImpliedUsd,
  poolPriceConfirmed,
} from "./pool-price";
import { poolFees, poolTvl, poolVolume } from "./pool-volume";
import { slotsIn } from "./slot-time";
import { parseStored } from "./stored-schema";
import type {
  ExitTriggerConfig,
  PnlPriceEvidence,
  Pool,
  Position,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";

export const EXIT_MAX_OBSERVATION_AGE_MS = 30_000;
/** About 30 s, like the reading above: past it, the live price of the pool
 * itself decides (pool-price.ts). It lasted a minute with 400 ms slots and
 * stays at the shorter one on purpose: longer would let an older Jupiter
 * price stand in for the pool's during a fall. */
export const EXIT_MAX_PRICE_AGE_SLOTS = slotsIn(EXIT_MAX_OBSERVATION_AGE_MS);
export const defaultExitTriggerLimits = {
  slippageBps: 100,
  priorityFeeLamports: DEFAULT_PRIORITY_FEE_LAMPORTS,
  maxPriceImpactBps: 300,
} as const;

/** The trailing take profit alone, as every rule validates it (the bot
 * checks a choice with it before showing it). */
export const trailingSchema = z
  .object({
    activationPercent: z.number().finite().positive().max(1_000_000),
    givebackPercent: z.number().finite().positive().lt(100),
    minLockPercent: z.number().finite().min(0).max(1_000_000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.minLockPercent === undefined ||
      value.minLockPercent < value.activationPercent,
    {
      message:
        "O lucro mínimo travado deve ser menor que a ativação do trailing.",
      path: ["minLockPercent"],
    },
  );
const outOfRangeSchema = z
  .object({
    minutes: z.number().int().min(1).max(10_080),
    downsideOnly: z.boolean().default(false),
  })
  .strict();
/** Fee-decay exit ("Saída por fees esfriando"): off unless present. */
export const FEE_DECAY_DEFAULT_FRACTION_PERCENT = 50;
export const FEE_DECAY_DEFAULT_READINGS = 2;
/** Fewest readings in a row the exit fires on: a single reading (one low
 * hour of the index, read once) never closes a position. */
export const FEE_DECAY_MIN_READINGS = 2;
/** Shortest time the readings in a row must cover, first to last, on top
 * of their number. Each reading judges the index's last hour: readings
 * minutes apart re-read the same hour, so one quiet hour (a night with no
 * trade) would meet any count. An hour apart, the last reading judges an
 * hour the first one never saw. */
export const FEE_DECAY_MIN_SPAN_MS = 60 * 60_000;
/** The readings in a row a rule needs: never under the minimum, whatever
 * an older record holds. */
export const feeDecayReadings = (rule: { readings: number }) =>
  Math.max(rule.readings, FEE_DECAY_MIN_READINGS);
export const feeDecaySchema = z
  .object({
    fractionPercent: z
      .number()
      .finite()
      .min(1)
      .max(99)
      .default(FEE_DECAY_DEFAULT_FRACTION_PERCENT),
    // 1 was accepted before: a rule (or an operation's exit) saved with it
    // counts as the minimum instead of failing its whole exit config.
    readings: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(FEE_DECAY_DEFAULT_READINGS)
      .transform((readings) => feeDecayReadings({ readings })),
  })
  .strict();

/** Take profit and stop loss at a level of the token's price (config
 * `levels`): bins of the pool, at least one of them. */
const binSchema = z.number().int().min(-500_000).max(500_000);
const levelValueSchema = z.number().finite().positive().max(1e15);
export const levelsSchema = z
  .object({
    takeProfitBin: binSchema.optional(),
    stopLossBin: binSchema.optional(),
    takeProfitValue: levelValueSchema.optional(),
    stopLossValue: levelValueSchema.optional(),
    scale: z.enum(["mc", "usd"]).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.takeProfitBin !== undefined || value.stopLossBin !== undefined,
    { message: "Informe o nível do take profit ou do stop loss." },
  )
  .refine(
    (value) =>
      value.takeProfitBin === undefined ||
      value.stopLossBin === undefined ||
      value.takeProfitBin !== value.stopLossBin,
    { message: "O take profit e o stop loss não podem estar no mesmo nível." },
  );

export const exitTriggerConfigSchema = z
  .object({
    unit: z.enum(["sol", "usd"]).default("sol"),
    takeProfitPercent: z.number().finite().positive().max(1_000_000).optional(),
    stopLossPercent: z.number().finite().positive().max(100).optional(),
    slippageBps: z.number().int().min(1).max(500).default(100),
    priorityFeeLamports: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(DEFAULT_PRIORITY_FEE_LAMPORTS),
    maxPriceImpactBps: z.number().int().min(0).max(10_000).default(300),
    /** Highest slippage the sale of a protective exit may reach (its last
     * step). Absent = 99%, sell at any price. The take profit keeps
     * `slippageBps`. */
    protectiveMaxSlippageBps: z.number().int().min(1).max(9_900).optional(),
    /** Judge TP, SL and trailing by the realizable value (sale quote, fees
     * and impact included) instead of the reference price. Absent = off. */
    realizablePnl: z.boolean().optional(),
    takeProfitFallbackMinutes: z.number().int().min(1).max(1_440).optional(),
    /** With `realizablePnl`: the owner confirmed a stop loss at or under
     * the exit cost (it may fire as soon as the position opens). */
    stopBelowCostConfirmed: z.boolean().optional(),
    trailing: trailingSchema.optional(),
    outOfRange: outOfRangeSchema.optional(),
    maxAgeHours: z.number().finite().positive().max(8_760).optional(),
    feeDecay: feeDecaySchema.optional(),
    levels: levelsSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.takeProfitPercent !== undefined ||
      value.stopLossPercent !== undefined ||
      value.trailing !== undefined ||
      value.outOfRange !== undefined ||
      value.maxAgeHours !== undefined ||
      value.feeDecay !== undefined ||
      value.levels !== undefined,
    { message: "Ative o take profit ou o stop loss e informe o percentual." },
  );

export interface PositionExitObservation {
  /** Captured before fetching the portfolio, not after a slow read finishes. */
  observedAt: number;
  now: number;
  /** Confirmed slot observed by the read: the account snapshot's context slot
   * (no older than snapshotSlot). Read duration is bounded by observedAt. */
  currentSlot: number;
}

export type PositionExitDecision = {
  kind: "wait" | PositionExitTriggerKind | "unavailable";
  /** Undefined when there is no PnL to judge: "unavailable", and a time
   * exit that fired without one (`reason` then says what was missing). */
  percent?: number;
  reason?: string;
  snapshotSlot?: number;
  /** Trailing peak to persist (ratchets up only after activation). Always
   * the peak of the reference PnL. */
  peakPercent?: number;
  /** Current trailing floor (exit at or below it), once armed. */
  floorPercent?: number;
  /** The same pair for the realizable PnL (rule option on): its own peak,
   * armed and ratcheted only by realizable readings, and its own floor. */
  realizablePeakPercent?: number;
  realizableFloorPercent?: number;
  realizablePeakCandidate?: { percent: number; at: number };
  realizableMinCost?: { percent: number; at: number };
  /** Set only with the rule's `realizablePnl` on. `basis` is what `percent`
   * measures: a trigger carries the measure that fired it (realizable or
   * reference); a wait may carry the estimate. */
  basis?: PnlBasis;
  referencePercent?: number;
  realizablePercent?: number;
  estimatedPercent?: number;
  /** Exit cost behind the realizable or estimated value, in SOL, and the
   * same as PnL percentage points (reference minus reported). */
  exitCostSol?: number;
  exitCostPercent?: number;
  /** Why this reading has no realizable value. */
  basisFallback?: string;
  basisGap?: RealizableGap;
  /** The take profit fired by the reference: it stayed past the rule's
   * `takeProfitFallbackMinutes` without a valid realizable value. */
  takeProfitFallback?: boolean;
  takeProfitQuoteMissing?: {
    since: number;
    asks: number;
    missingMs: number;
    estimatePercent?: number;
    estimateAgeMs?: number;
  };
  /** "wait" with `heldTakeProfit` on a rule without
   * `takeProfitFallbackMinutes`: what the fallback is waiting for. */
  takeProfitQuoteWait?: QuoteFallbackVerdict;
  /** On a trailing exit by the realizable value alone: the same quote also
   * pays the take profit. That floor still needs a second quote 15 to 30 s
   * later (the monitor's rule) and the take profit needs none: the monitor
   * does not make the exit wait for it. */
  takeProfitDue?: boolean;
  /** The realizable value crossed a protective limit and was not allowed
   * to fire it: its sale cost is past what protection by the realizable
   * value alone accepts ("cost-ceiling"), or the stop loss was born at or
   * under the exit cost and the owner did not confirm it
   * ("stop-below-cost"). The reference keeps protecting. */
  protectionHeld?: {
    kind: "stop-loss" | "trailing-take-profit";
    reason: "cost-ceiling" | "stop-below-cost";
  };
  /** "wait" only: the estimate of the realizable value (no quote on this
   * reading) is past this protective limit, with a cost a quote would be
   * allowed to protect at. It fires nothing: it says a pair of quotes is
   * what stands between this reading and an exit. */
  estimateCrossed?: "stop-loss" | "trailing-take-profit";
  /** Sale cost of this reading's quote, as a share of the token value. */
  saleCostRate?: number;
  /** The quote of this reading stated an implausible cost and was not used. */
  implausibleQuote?: boolean;
  /** The reference PnL reached the take profit and the realizable value has
   * not (or there is none for this reading, or `poolTakeProfitHeld`): the
   * take profit waits. */
  heldTakeProfit?: boolean;
  /** "wait" only: this reading's price is one the last Jupiter price does
   * not support (a pool price above it, or a reward valued at its last
   * known price; pool-price.ts): no take profit fires and no trailing peak
   * arms or rises on it, by either measure. */
  priceUnconfirmed?: boolean;
  /** "wait" only: the take profit was reached on such a price, so it waits
   * by either measure (named apart from the rule's `takeProfitHeld`, the
   * realizable wait). */
  poolTakeProfitHeld?: boolean;
  /** "wait" only: this protective exit was reached on a pool price far
   * below the last Jupiter price and is still proving that it persists. By
   * either measure: the realizable value is the reference minus a cost, so
   * it is no confirmation of the pool price. */
  poolDropHeld?: "stop-loss" | "trailing-take-profit";
  /** Persistence of that condition, to be stored with the rule after every
   * verified reading (absent = the condition is gone: clear it). */
  poolDropSince?: string;
  poolDropSlot?: number;
  poolDropSeenAt?: string;
  /** The same persistence for the realizable value, counted apart: only
   * readings on which that value (quoted, or its estimate between quotes)
   * is past a protective limit feed it, and only it lets that value fire. */
  realizableDropSince?: string;
  realizableDropSlot?: number;
  realizableDropSeenAt?: string;
};
/** Monitor state persisted in the rule record and fed back to the policy. */
export type PositionExitState = Pick<
  PositionExitRule,
  | "peakPercent"
  | "realizablePeakPercent"
  | "realizablePeakCandidate"
  | "realizableMinCost"
  | "watchSince"
  | "takeProfitHeld"
  | "outOfRangeSince"
  | "outOfRangeSide"
  | "rangeObservedAt"
  | "poolDropSince"
  | "poolDropSlot"
  | "poolDropSeenAt"
  | "realizableDropSince"
  | "realizableDropSlot"
  | "realizableDropSeenAt"
  | "feeDecayStreak"
  | "levelSince"
  | "levelKind"
>;
/** Longest gap between two range observations that still counts as
 * continuous (the monitor reads at least every 30 s). After a pause, a
 * restart or an outage the price may have re-entered the range unobserved,
 * so the out-of-range timer starts again. */
export const OUT_OF_RANGE_MAX_GAP_MS = 5 * 60_000;

/** Side of the range in the TOKEN's price; undefined while in range. "below"
 * means the token's price fell under the range: the position holds only the
 * token (the volatile asset), i.e. the downside side, the one "Só abaixo da
 * faixa" means. An inverted pool (SOL is X, token-side.ts) prices the token
 * as 1 / the bin price, so there it is the active bin ABOVE maxBin. */
export function positionRangeSide(
  position: Pick<Position, "activeId" | "minBin" | "maxBin"> & {
    pool: { x: { mint: string }; y: { mint: string } };
  },
): "below" | "above" | undefined {
  if (
    !Number.isSafeInteger(position.activeId) ||
    !Number.isSafeInteger(position.minBin) ||
    !Number.isSafeInteger(position.maxBin)
  )
    return undefined;
  return tokenSide(
    position.pool,
    position.activeId < position.minBin
      ? "below"
      : position.activeId > position.maxBin
        ? "above"
        : undefined,
  );
}
/** New out-of-range timer after an observation: keeps the start while the
 * position stays on the same side, restarts on a side change, clears in range. */
export function nextOutOfRangeState(
  previous: PositionExitState,
  side: "below" | "above" | undefined,
  now: number,
): Pick<PositionExitRule, "outOfRangeSince" | "outOfRangeSide"> {
  if (!side) return { outOfRangeSince: undefined, outOfRangeSide: undefined };
  const since = Date.parse(previous.outOfRangeSince || "");
  const observed = Date.parse(previous.rangeObservedAt || "");
  const continuous =
    previous.rangeObservedAt === undefined ||
    (Number.isFinite(observed) &&
      observed <= now &&
      now - observed <= OUT_OF_RANGE_MAX_GAP_MS);
  if (
    previous.outOfRangeSide === side &&
    Number.isFinite(since) &&
    since <= now &&
    continuous
  )
    return {
      outOfRangeSince: previous.outOfRangeSince,
      outOfRangeSide: side,
    };
  return { outOfRangeSince: new Date(now).toISOString(), outOfRangeSide: side };
}
/** How long the token's price has to stay at or past a level (config
 * `levels`), in readings with no long gap between them, before its exit
 * fires: a pool price pushed for a moment (one swap, a sandwich) sells
 * nothing. The pre-execution read confirms it once more. */
export const LEVEL_PERSIST_MS = 30_000;
/** Two readings further apart than this are not one continuous
 * observation: the level's count starts again. */
export const LEVEL_MAX_GAP_MS = 120_000;
/** The level the token's price is at or past on this snapshot (the stop
 * loss first), or undefined. The token's price rises with the bin unless
 * the pool is inverted (SOL is X, token-side.ts). */
export function positionLevelCrossed(
  config: Pick<ExitTriggerConfig, "levels">,
  position: Pick<Position, "activeId"> & {
    pool: { x: { mint: string }; y: { mint: string } };
  },
): "level-take-profit" | "level-stop-loss" | undefined {
  const levels = config.levels;
  const active = position.activeId;
  if (!levels || !Number.isSafeInteger(active)) return undefined;
  const inverted = tokenIsInverted(position.pool);
  const atOrAbove = (bin: number) => (inverted ? active <= bin : active >= bin);
  const atOrBelow = (bin: number) => (inverted ? active >= bin : active <= bin);
  if (
    Number.isSafeInteger(levels.stopLossBin) &&
    atOrBelow(levels.stopLossBin!)
  )
    return "level-stop-loss";
  if (
    Number.isSafeInteger(levels.takeProfitBin) &&
    atOrAbove(levels.takeProfitBin!)
  )
    return "level-take-profit";
  return undefined;
}
/** The level count after an observation: keeps its start while every
 * reading (no gap over LEVEL_MAX_GAP_MS, by `rangeObservedAt`) sees the same
 * level crossed; restarts on another level; clears when none is. */
export function nextLevelState(
  previous: PositionExitState,
  crossed: "level-take-profit" | "level-stop-loss" | undefined,
  now: number,
): Pick<PositionExitRule, "levelSince" | "levelKind"> {
  if (!crossed) return { levelSince: undefined, levelKind: undefined };
  const since = Date.parse(previous.levelSince || "");
  const observed = Date.parse(previous.rangeObservedAt || "");
  const continuous =
    Number.isFinite(observed) &&
    observed <= now &&
    now - observed <= LEVEL_MAX_GAP_MS;
  if (
    previous.levelKind === crossed &&
    Number.isFinite(since) &&
    since <= now &&
    continuous
  )
    return { levelSince: previous.levelSince, levelKind: crossed };
  return { levelSince: new Date(now).toISOString(), levelKind: crossed };
}
/** Remaining milliseconds of a level's count (0 = its exit is due), or
 * undefined while no level of the rule is crossed by this snapshot. */
export function levelRemainingMs(
  config: Pick<ExitTriggerConfig, "levels">,
  state: PositionExitState,
  crossed: "level-take-profit" | "level-stop-loss" | undefined,
  now: number,
) {
  if (!config.levels || !crossed || state.levelKind !== crossed)
    return undefined;
  const since = Date.parse(state.levelSince || "");
  if (!Number.isFinite(since) || since > now) return undefined;
  return Math.max(0, since + LEVEL_PERSIST_MS - now);
}
/** Remaining milliseconds of the out-of-range timer (0 = condition met), or
 * undefined when the rule has no such exit or the timer does not apply. */
export function outOfRangeRemainingMs(
  config: Pick<ExitTriggerConfig, "outOfRange">,
  state: PositionExitState,
  side: "below" | "above" | undefined,
  now: number,
) {
  const rule = config.outOfRange;
  if (!rule || !side || state.outOfRangeSide !== side) return undefined;
  if (rule.downsideOnly && side !== "below") return undefined;
  const since = Date.parse(state.outOfRangeSince || "");
  if (!Number.isFinite(since) || since > now) return undefined;
  return Math.max(0, since + rule.minutes * 60_000 - now);
}
/** Trailing floor for a peak: peak × (1 − giveback) but never below the
 * minimum locked profit. Undefined until the peak reached the activation. */
export function trailingFloor(
  trailing: ExitTriggerConfig["trailing"],
  peak: number | undefined,
) {
  if (!trailing || peak === undefined || !Number.isFinite(peak))
    return undefined;
  if (peak < trailing.activationPercent) return undefined;
  const giveback = new Decimal(peak)
    .mul(new Decimal(1).minus(new Decimal(trailing.givebackPercent).div(100)))
    .toNumber();
  return trailing.minLockPercent === undefined
    ? giveback
    : Math.max(giveback, trailing.minLockPercent);
}
/** Peak after a verified reading: tracked only once the activation is reached. */
export function nextTrailingPeak(
  trailing: ExitTriggerConfig["trailing"],
  previous: number | undefined,
  percent: number,
) {
  if (!trailing || !Number.isFinite(percent)) return previous;
  const armed =
    previous !== undefined && previous >= trailing.activationPercent;
  if (!armed && percent < trailing.activationPercent) return previous;
  return previous === undefined ? percent : Math.max(previous, percent);
}
export function nextRealizablePeak(input: {
  trailing: ExitTriggerConfig["trailing"];
  previous?: number;
  candidate?: { percent: number; at: number };
  minCost?: { percent: number; at: number };
  /** Peak of the reference PnL after this same reading. */
  referencePeak?: number;
  value?: number;
  quotedAt?: number;
  /** Exit cost of this reading, in PnL points. */
  costPercent?: number;
  now: number;
}): {
  peak?: number;
  candidate?: { percent: number; at: number };
  minCost?: { percent: number; at: number };
} {
  const { trailing, previous, value, quotedAt, now } = input;
  if (!trailing) return { peak: previous };
  const usable = (
    row: { percent: number; at: number } | undefined,
    maxAge: number,
  ) =>
    row &&
    Number.isFinite(row.percent) &&
    Number.isFinite(row.at) &&
    row.at <= now &&
    now - row.at <= maxAge
      ? row
      : undefined;
  let minCost = usable(input.minCost, REALIZABLE_COST_MAX_AGE_MS);
  let candidate = usable(input.candidate, REALIZABLE_PEAK_PAIR_MAX_MS);
  if (value === undefined || !Number.isFinite(value))
    return { peak: previous, candidate, minCost };
  const cost = input.costPercent;
  if (
    cost !== undefined &&
    Number.isFinite(cost) &&
    (!minCost || cost <= minCost.percent)
  )
    minCost = { percent: Math.max(0, cost), at: quotedAt ?? now };
  let proposed: number | undefined;
  if (quotedAt === undefined) {
    proposed = value;
    candidate = undefined;
  } else {
    if (candidate && candidate.at < quotedAt)
      proposed = Math.min(candidate.percent, value);
    if (!candidate || candidate.at < quotedAt)
      candidate = { percent: value, at: quotedAt };
  }
  // The realizable value is the reference minus a cost: its peak cannot
  // pass the reference peak minus the smallest cost seen lately.
  if (proposed !== undefined)
    proposed =
      input.referencePeak === undefined
        ? undefined
        : Math.min(proposed, input.referencePeak - (minCost?.percent ?? 0));
  return {
    peak:
      proposed === undefined
        ? previous
        : nextTrailingPeak(trailing, previous, proposed),
    candidate,
    minCost,
  };
}
/** The fee-decay exit reads the pool (Meteora's index, cached 20 s by
 * read-json) at most this often per rule: the 1 h window it judges moves
 * slowly, and nothing is polled on its behalf beyond it. */
export const FEE_DECAY_READING_MS = 5 * 60_000;
/** Longest gap between two readings that still counts as "in a row" (a
 * pause, a restart, an outage of the index): past it the count starts
 * again at the next reading that meets the condition. */
export const FEE_DECAY_MAX_GAP_MS = 3 * FEE_DECAY_READING_MS;
/** A count that reached the rule's readings fires only while its last
 * reading is this recent: an exit never acts on an older pool reading. */
export const FEE_DECAY_STREAK_MAX_AGE_MS = 2 * FEE_DECAY_READING_MS;
/** Below this TVL (USD) the pool's fee/TVL is not judged (dust pools carry
 * absurd ratios; pool-score PROJECTED_YIELD_MIN_TVL_USD): unknown. */
export const FEE_DECAY_MIN_TVL_USD = 500;
/** The pool's fee pace as fees/TVL in % per day (the unit of pool-score's
 * dailyFeeYield): the last hour's (`ratePercent`) and the pool's own 24 h
 * normal (`normalPercent`). That normal is the quieter of the two halves of
 * the day before the hour judged (the 11 h before it, and the 12 h before
 * those): a spike lives in one half only, so a pace that merely went back
 * to where it was before a spike is never under it, where the plain 24 h
 * average (the spike inside it) would be. Each absent when unknown (no
 * index record, a window missing or inconsistent, a TVL unknown or too
 * small): never zero for missing data. An hour that traded but shows no
 * fees inside a day that has some is the index lagging behind the pool,
 * not a pool gone cold: that rate is unknown too, and so is an hour without
 * fees whose volume is unknown. An hour without fees and with a volume
 * known to be 0 is a pool that stopped, the clearest decay there is: it
 * counts (the readings in a row, their hour of span and the fresh
 * confirmation keep a passing gap of the index from closing on its own). A
 * pool younger than a day has windows that cover its whole life; its older
 * half is then empty (a normal of 0) and nothing fires: the safe side. */
export function feeDecayRates(
  pool:
    | Pick<
        Pool,
        | "tvl"
        | "unindexed"
        | "feesByWindow"
        | "fees24h"
        | "volumeByWindow"
        | "volume1h"
        | "volume24h"
      >
    | null
    | undefined,
): { ratePercent?: number; normalPercent?: number } {
  if (!pool) return {};
  const tvl = poolTvl(pool);
  if (tvl === undefined || !(tvl >= FEE_DECAY_MIN_TVL_USD)) return {};
  if (!pool.feesByWindow) return {};
  const perDay = (fees: number | undefined, hours: number) => {
    if (fees === undefined || !(fees >= 0)) return undefined;
    const percent = ((fees * 24) / hours / tvl) * 100;
    return Number.isFinite(percent) && percent >= 0 ? percent : undefined;
  };
  const hour = poolFees(pool, "1h");
  const half = poolFees(pool, "12h");
  const day = poolFees(pool, "24h");
  // An hour with volume but no fees, while the 12 h / 24 h windows have
  // some, contradicts itself (every trade pays the base fee): the index has
  // not filled the hour's fees yet. No reading counts on it, as with a
  // missing window. Only an hour whose volume is known to be 0 is a pool
  // that stopped (a real zero): with the hour's volume unknown (absent, not
  // a number) the zero may be the same lag, and missing data is never read
  // as a zero.
  const hourVolume = poolVolume(pool, "1h");
  const lagging =
    hour === 0 &&
    (hourVolume === undefined ||
      (hourVolume > 0 && ((half ?? 0) > 0 || (day ?? 0) > 0)));
  const ratePercent = lagging ? undefined : perDay(hour, 1);
  // Windows that contradict each other (a longer one with less) are no
  // normal at all.
  const consistent =
    hour !== undefined &&
    half !== undefined &&
    day !== undefined &&
    hour <= half &&
    half <= day;
  const recent = consistent ? perDay(half! - hour!, 11) : undefined;
  const older = consistent ? perDay(day! - half!, 12) : undefined;
  const normalPercent =
    recent !== undefined && older !== undefined
      ? Math.min(recent, older)
      : undefined;
  return {
    ...(ratePercent !== undefined ? { ratePercent } : {}),
    ...(normalPercent !== undefined ? { normalPercent } : {}),
  };
}
const knownRate = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
export function feeDecayMet(
  rule: ExitTriggerConfig["feeDecay"],
  baselinePercent: number | undefined,
  reading: { ratePercent?: number; normalPercent?: number } | undefined,
) {
  if (!rule || !reading) return false;
  const { ratePercent, normalPercent } = reading;
  if (
    !knownRate(baselinePercent) ||
    !(baselinePercent > 0) ||
    !knownRate(ratePercent) ||
    !knownRate(normalPercent)
  )
    return false;
  return (
    ratePercent < (baselinePercent * rule.fractionPercent) / 100 &&
    ratePercent < normalPercent
  );
}
/** The count of readings in a row that met the condition, after one more
 * reading at `now`: one more when it meets it and the previous one is
 * recent (FEE_DECAY_MAX_GAP_MS), 1 when it meets it after a gap, gone when
 * it does not (missing data included). `since` is the first reading of the
 * count; a count stored without one (an older release) starts its span at
 * its last reading, the earliest time it can prove. */
export function nextFeeDecayStreak(
  previous: PositionExitRule["feeDecayStreak"],
  met: boolean,
  now: number,
): PositionExitRule["feeDecayStreak"] {
  if (!met) return undefined;
  const at = Date.parse(previous?.at || "");
  const continuing =
    !!previous &&
    Number.isSafeInteger(previous.count) &&
    previous.count > 0 &&
    Number.isFinite(at) &&
    at <= now &&
    now - at <= FEE_DECAY_MAX_GAP_MS;
  const since = Date.parse(previous?.since || "");
  return {
    count: continuing ? previous!.count + 1 : 1,
    at: new Date(now).toISOString(),
    since: !continuing
      ? new Date(now).toISOString()
      : Number.isFinite(since) && since <= at
        ? previous!.since!
        : previous!.at,
  };
}
/** How long the count covers, first reading to last (0 when it cannot
 * tell: no count, or one stored without its first reading). */
export function feeDecaySpanMs(streak: PositionExitRule["feeDecayStreak"]) {
  const at = Date.parse(streak?.at || "");
  const since = Date.parse(streak?.since || "");
  return Number.isFinite(at) && Number.isFinite(since) && since <= at
    ? at - since
    : 0;
}
/** The fee-decay exit is due: the rule's readings in a row (never fewer
 * than FEE_DECAY_MIN_READINGS, even for a config not parsed here), covering
 * at least FEE_DECAY_MIN_SPAN_MS, the last one recent
 * (FEE_DECAY_STREAK_MAX_AGE_MS). */
export function feeDecayDue(
  config: Pick<ExitTriggerConfig, "feeDecay">,
  state: Pick<PositionExitState, "feeDecayStreak">,
  now: number,
) {
  const rule = config.feeDecay;
  const streak = state.feeDecayStreak;
  if (!rule || !streak || !Number.isSafeInteger(streak.count)) return false;
  const at = Date.parse(streak.at || "");
  return (
    streak.count >= feeDecayReadings(rule) &&
    feeDecaySpanMs(streak) >= FEE_DECAY_MIN_SPAN_MS &&
    Number.isFinite(at) &&
    at <= now &&
    now - at <= FEE_DECAY_STREAK_MAX_AGE_MS
  );
}
/** Hours since opening, from verified history (undefined when unknown). */
export function positionAgeHours(
  position: Pick<Position, "openedAt">,
  now: number,
) {
  const opened = Date.parse(position.openedAt || "");
  return Number.isFinite(opened) && opened <= now
    ? (now - opened) / 3_600_000
    : undefined;
}

/** Take profit reached on a price the monitor could not confirm. */
export const TAKE_PROFIT_HELD =
  "Take profit atingido pelo preço da pool, ainda sem confirmação da Jupiter. Aguardando a cotação confirmar.";
export const TAKE_PROFIT_HELD_BY_REWARD =
  "Take profit atingido com uma recompensa sem cotação recente. Aguardando a cotação confirmar.";
/** A protective exit seen only on a pool price far below Jupiter's last. */
export const POOL_DROP_HELD =
  "Queda vista só no preço da pool, bem abaixo da última cotação da Jupiter. Confirmando por alguns segundos antes de vender.";
export const REWARD_PRICE_MISSING =
  "Falta o preço de uma recompensa da posição na Jupiter. O TP/SL aguarda esse preço para avaliar.";
const unavailable = (reason: string): PositionExitDecision => ({
  kind: "unavailable",
  reason,
});
const validSlot = (value: number | undefined): value is number =>
  Number.isSafeInteger(value) && value! >= 0;
const validNumber = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

// This policy only consumes verified position accounting. Missing evidence is
// an unavailable observation, never a zero profit or an assumed stop loss. A
// time exit needs no PnL: due, it fires with `percent` undefined.
export function evaluatePositionExit(
  config: ExitTriggerConfig,
  position: Position,
  observation: PositionExitObservation,
  state: PositionExitState = {},
  realizable?: RealizableInput,
): PositionExitDecision {
  // The stored rule, not a request: a key a newer version wrote is left out
  // (logged) instead of turning every exit of the rule off; a known one
  // with a bad value still makes it unavailable.
  const parsed = parseStored(
    exitTriggerConfigSchema,
    config,
    "saída automática",
  ).result;
  if (!parsed.success)
    return unavailable(
      "Revise os percentuais e os limites da saída automática.",
    );
  const { now, observedAt, currentSlot } = observation;
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < 0 ||
    observedAt > now ||
    now - observedAt > EXIT_MAX_OBSERVATION_AGE_MS
  )
    return unavailable(
      "A consulta da posição expirou. Aguardando dados recentes.",
    );

  const snapshotSlot = position.snapshotSlot;
  const checkpoint = position.historyCheckpoint;
  const unverified =
    "Aguardando saldos recentes e histórico de aportes, retiradas e taxas reconciliado.";
  // The account snapshot itself: recent, and no movement of the position
  // after it. Without it nothing is known about the position, not even its
  // range.
  if (
    !validSlot(snapshotSlot) ||
    !validSlot(currentSlot) ||
    snapshotSlot > currentSlot ||
    currentSlot - snapshotSlot > EXIT_MAX_PRICE_AGE_SLOTS ||
    !checkpoint?.signature ||
    !validSlot(checkpoint.slot) ||
    checkpoint.slot > snapshotSlot ||
    checkpoint.snapshotSlot !== snapshotSlot
  )
    return unavailable(unverified);

  const unit = parsed.data.unit;
  const requiredPrices = new Set<string>(unit === "sol" ? [SOL] : []);
  const rewardMints = new Set<string>();
  const pairMints = [position.pool.x.mint, position.pool.y.mint];
  try {
    for (const row of [
      { mint: position.pool.x.mint, amount: position.amountX },
      { mint: position.pool.y.mint, amount: position.amountY },
      {
        mint: position.pool.x.mint,
        amount: position.feesOwnedByWallet === false ? "0" : position.feeX,
      },
      {
        mint: position.pool.y.mint,
        amount: position.feesOwnedByWallet === false ? "0" : position.feeY,
      },
    ]) {
      const amount = new Decimal(row.amount);
      if (!amount.isFinite() || amount.isNegative() || !row.mint)
        return unavailable("Os saldos da posição ainda não foram conferidos.");
      if (amount.gt(0)) requiredPrices.add(row.mint);
    }
    for (const row of position.rewards || []) {
      const amount = new Decimal(row.amount);
      if (!amount.isFinite() || amount.isNegative() || !row.mint)
        return unavailable("Os saldos da posição ainda não foram conferidos.");
      if (!amount.gt(0)) continue;
      // A reward in one of the pair's own tokens is priced like the pair.
      if (pairMints.includes(row.mint)) requiredPrices.add(row.mint);
      else rewardMints.add(row.mint);
    }
  } catch {
    return unavailable("Os saldos da posição ainda não foram conferidos.");
  }

  // Time exits need only what was verified above (the range of this
  // snapshot), the opening time and the timer the monitor keeps. Every
  // check below is about the PnL value: the reconciled history, the quote,
  // the prices and the PnL itself. One missing holds the PnL triggers, as
  // always, but never a time exit that is due: it fires without a PnL.
  const crossedLevel = positionLevelCrossed(parsed.data, position);
  const levelDue =
    levelRemainingMs(parsed.data, state, crossedLevel, now) === 0
      ? crossedLevel
      : undefined;
  const timeExit = () => {
    // A level of the token's price is about the price alone: like the
    // time exits it needs only this snapshot. Its stop loss is protection
    // and comes first; its take profit is ordinary and comes last.
    if (levelDue === "level-stop-loss") return levelDue;
    if (
      outOfRangeRemainingMs(
        parsed.data,
        state,
        positionRangeSide(position),
        now,
      ) === 0
    )
      return "out-of-range" as const;
    const age = positionAgeHours(position, now);
    if (
      parsed.data.maxAgeHours !== undefined &&
      age !== undefined &&
      age >= parsed.data.maxAgeHours
    )
      return "max-age" as const;
    if (levelDue === "level-take-profit") return levelDue;
    // The fees cooling down: pool data counted by the monitor, not the PnL.
    return feeDecayDue(parsed.data, state, now)
      ? ("fee-decay" as const)
      : undefined;
  };
  const withoutPnl = (reason: string): PositionExitDecision => {
    const kind = timeExit();
    if (!kind) return unavailable(reason);
    // Such a reading says nothing about the price: the persistence of a
    // pool-only drop and the realizable peak's memory stay as they were
    // (the monitor writes back what a trigger carries).
    return {
      kind,
      snapshotSlot,
      reason,
      ...(parsed.data.realizablePnl === true
        ? {
            realizablePeakCandidate: state.realizablePeakCandidate,
            realizableMinCost: state.realizableMinCost,
          }
        : {}),
      poolDropSince: state.poolDropSince,
      poolDropSlot: state.poolDropSlot,
      poolDropSeenAt: state.poolDropSeenAt,
      realizableDropSince: state.realizableDropSince,
      realizableDropSlot: state.realizableDropSlot,
      realizableDropSeenAt: state.realizableDropSeenAt,
    };
  };

  // `checked` says the history of deposits, withdrawals and claims (Meteora's
  // API) was read and reconciled with this snapshot's last movement and with
  // the receipts of our own rebalances: the cost basis. False when that API
  // is down or behind the chain, or a rebalance is not reconciled yet; the
  // balances and the range of the snapshot stand all the same.
  const accounting = position.accounting;
  const accountingCheckpoint = accounting?.checkpoint;
  if (
    accounting?.checked !== true ||
    accountingCheckpoint?.signature !== checkpoint.signature ||
    accountingCheckpoint?.slot !== checkpoint.slot ||
    accountingCheckpoint?.snapshotSlot !== snapshotSlot
  )
    return withoutPnl(unverified);

  const quotedAt = Date.parse(position.valuation?.updatedAt || "");
  if (
    position.valuation?.source !== "jupiter" ||
    !Number.isFinite(quotedAt) ||
    quotedAt > now ||
    now - quotedAt > EXIT_MAX_OBSERVATION_AGE_MS
  )
    return withoutPnl(
      "Aguardando cotação recente da Jupiter para avaliar o PnL.",
    );
  const missingPrice = () =>
    withoutPnl(
      "Falta cotação recente e verificável para um dos ativos da posição.",
    );
  const evidenceOf = (mint: string) => {
    const matches = accounting.prices.filter((price) => price.mint === mint);
    return matches.length === 1 ? matches[0] : undefined;
  };
  // A Jupiter price as the PnL used it: verified against this snapshot.
  const verifiedJupiter = (price: PnlPriceEvidence | undefined) =>
    !!price &&
    price.source !== "pool" &&
    price.status === "fresh" &&
    validNumber(price.usd) &&
    price.usd > 0 &&
    validSlot(price.blockId) &&
    price.referenceSlot === snapshotSlot;
  const recentJupiter = (price: PnlPriceEvidence | undefined) =>
    verifiedJupiter(price) &&
    currentSlot - price!.blockId <= EXIT_MAX_PRICE_AGE_SLOTS &&
    price!.blockId - currentSlot <= EXIT_MAX_PRICE_AGE_SLOTS;
  // Pool-priced tokens whose last Jupiter price does not support the pool
  // price, and rewards valued at a price too old for a trigger: they hold a
  // take profit back, never a protective exit.
  let unconfirmed: string | undefined;
  // Pool price far below the last Jupiter price (or nothing to compare it
  // with): a protective exit on it has to persist before it sells.
  let dropUnconfirmed = false;
  for (const mint of requiredPrices) {
    const price = evidenceOf(mint);
    if (price?.source !== "pool") {
      if (!recentJupiter(price)) return missingPrice();
      continue;
    }
    // Pool price: the active bin of this same snapshot, converted by the
    // pair's reference asset, whose Jupiter price must itself be recent.
    // Recomputed here, so the evidence cannot say anything the snapshot
    // does not.
    const reference = price.via ? evidenceOf(price.via) : undefined;
    const expected =
      reference && recentJupiter(reference)
        ? poolImpliedUsd(position, mint, reference.usd)
        : undefined;
    if (
      expected === undefined ||
      price.via !== poolCounterMint(position, mint) ||
      price.status !== "fresh" ||
      price.blockId !== snapshotSlot ||
      price.referenceSlot !== snapshotSlot ||
      !validNumber(price.usd) ||
      new Decimal(price.usd)
        .minus(expected)
        .abs()
        .gt(new Decimal(expected).mul("1e-9"))
    )
      return missingPrice();
    if (!poolPriceConfirmed(price)) unconfirmed = TAKE_PROFIT_HELD;
    if (!poolDropConfirmed(price)) dropUnconfirmed = true;
  }
  // Farm rewards have no pool price, and for a trigger one is never worth
  // zero: a reward that merely lost its quote would read as a loss and fire
  // a stop loss on a healthy position. Without a recent Jupiter price the
  // PnL carries the last one Jupiter knew (accepted but older, or stale and
  // marked `lastKnown` by the accounting): the same basis in every reading,
  // so a trailing peak and its floor always compare like with like. On that
  // price the protection acts; a take profit and the peak wait. With no
  // price at all the rule is unavailable, as it always was.
  const unpriced = new Set(accounting.unpricedRewards || []);
  for (const mint of rewardMints) {
    const price = evidenceOf(mint);
    if (unpriced.has(mint) || !price) return withoutPnl(REWARD_PRICE_MISSING);
    if (recentJupiter(price)) continue;
    const lastKnown =
      price.lastKnown === true &&
      price.source !== "pool" &&
      validNumber(price.usd) &&
      price.usd > 0 &&
      validSlot(price.blockId) &&
      price.referenceSlot === snapshotSlot &&
      snapshotSlot - price.blockId <= POOL_PRICE_TP_REFERENCE_MAX_AGE_SLOTS;
    if (!verifiedJupiter(price) && !lastKnown)
      return withoutPnl(REWARD_PRICE_MISSING);
    unconfirmed ||= TAKE_PROFIT_HELD_BY_REWARD;
  }

  const pnl = position.pnl;
  // A rule in USD measures real dollars (the historical USD PnL), never the
  // SOL PnL converted at today's price that the card shows.
  const profit = unit === "sol" ? pnl?.sol : pnl?.usdHistorical;
  const basis = unit === "sol" ? pnl?.depositsSol : pnl?.depositsUsd;
  const reportedPercent =
    unit === "sol" ? pnl?.solPercent : pnl?.usdHistoricalPercent;
  const accountingBasis =
    unit === "sol" ? accounting.depositsSol : accounting.depositsUsd;
  if (
    !pnl ||
    pnl.status === "unavailable" ||
    !validNumber(profit) ||
    !validNumber(basis) ||
    basis <= 0 ||
    !validNumber(accountingBasis) ||
    accountingBasis !== basis ||
    !validNumber(reportedPercent)
  )
    return withoutPnl(
      `Aguardando o PnL e o aporte histórico completos em ${unit.toUpperCase()}.`,
    );

  const percent = new Decimal(profit).div(basis).mul(100);
  // PnL is exposed as JS numbers. Only tolerate serialization residue between
  // its independently recorded percentage and the reconstructed percentage.
  if (
    !percent.isFinite() ||
    !Number.isFinite(percent.toNumber()) ||
    percent
      .minus(reportedPercent)
      .abs()
      .gt(Decimal.max("1e-10", percent.abs().mul("1e-12")))
  )
    return withoutPnl("O percentual do PnL aguarda conferência do aporte.");

  const reference = percent.toNumber();
  const on = parsed.data.realizablePnl === true;
  // Option off: `reading` is the reference PnL, untouched. Option on: the
  // reading may also carry a realizable value (a believable quote of this
  // very reading), and reports the estimate between quotes.
  const reading = realizableReading({
    config: parsed.data,
    position,
    profit,
    basisAmount: basis,
    referencePercent: reference,
    observedAt,
    now,
    realizable,
  });
  const decisive = new Decimal(reference);
  const realizableValue = on ? reading.realizablePercent : undefined;
  const { trailing, stopLossPercent, takeProfitPercent } = parsed.data;
  // One trailing per measure, each with its own peak and floor. The
  // reference one is the trailing of the option off, unchanged. The
  // realizable one arms and ratchets on realizable readings alone (an
  // estimate or the reference never moves it). A peak is a profit mark like
  // the take profit: an unconfirmed price raises neither (the floor a peak
  // already set keeps working), so such a reading counts as unquoted.
  const peakPercent = unconfirmed
    ? state.peakPercent
    : nextTrailingPeak(trailing, state.peakPercent, reference);
  const floorPercent = trailingFloor(trailing, peakPercent);
  const peakValue = unconfirmed ? undefined : realizableValue;
  const tracked = on
    ? nextRealizablePeak({
        trailing,
        previous: state.realizablePeakPercent,
        candidate: state.realizablePeakCandidate,
        minCost: state.realizableMinCost,
        referencePeak: peakPercent,
        value: peakValue,
        quotedAt: reading.quotedAt,
        costPercent:
          peakValue !== undefined ? reading.exitCostPercent : undefined,
        now,
      })
    : {};
  const realizablePeakPercent = tracked.peak;
  const realizableFloorPercent = trailingFloor(trailing, realizablePeakPercent);
  // Protection by the realizable value alone (the reference has not
  // crossed) is refused when the quote's cost is past the protective
  // ceiling, and, for a stop loss born at or under the exit cost that the
  // owner did not confirm, during the first minutes of the rule.
  const watchSince = Date.parse(state.watchSince || "");
  const youngRule =
    Number.isFinite(watchSince) &&
    watchSince <= now &&
    now - watchSince < REALIZABLE_STOP_BIRTH_GRACE_MS;
  let protectionHeld: PositionExitDecision["protectionHeld"];
  type ProtectiveKind = "stop-loss" | "trailing-take-profit";
  const heldBy = (kind: ProtectiveKind, beyondCeiling: boolean) =>
    beyondCeiling
      ? ("cost-ceiling" as const)
      : kind === "stop-loss" &&
          !parsed.data.stopBelowCostConfirmed &&
          youngRule &&
          stopLossPercent !== undefined &&
          reading.exitCostPercent !== undefined &&
          reading.exitCostPercent >= stopLossPercent
        ? ("stop-below-cost" as const)
        : undefined;
  const realizableProtects = (kind: ProtectiveKind): boolean => {
    const reason = heldBy(kind, !!reading.beyondProtectiveCeiling);
    if (reason) protectionHeld ??= { kind, reason };
    return !reason;
  };
  // A PnL trigger of protection on an unconfirmed pool drop fires only
  // after the drop held for POOL_PRICE_DROP_PERSIST_MS across readings of
  // different slots with no long gap between them. A Jupiter price that
  // catches up (fresh, or within the tolerance) ends the wait at once.
  // Each measure proves it on its own count, fed only by the readings on
  // which that very measure is past a protective limit: the realizable
  // value is the reference minus a cost, so it confirms nothing about the
  // pool price, and what keeps its count alive never counts for the
  // reference.
  const seenNow = new Date(now).toISOString();
  const dropCount = (
    sinceIso: string | undefined,
    first: number | undefined,
    seenIso: string | undefined,
  ) => {
    const since = Date.parse(sinceIso || "");
    const seen = Date.parse(seenIso || "");
    const continuing =
      Number.isFinite(since) &&
      Number.isFinite(seen) &&
      since <= seen &&
      seen <= now &&
      now - seen <= POOL_PRICE_DROP_MAX_GAP_MS &&
      validSlot(first) &&
      first <= snapshotSlot;
    return {
      continuing,
      since: continuing ? sinceIso! : seenNow,
      slot: continuing ? first! : snapshotSlot,
      persisted:
        continuing &&
        now - since >= POOL_PRICE_DROP_PERSIST_MS &&
        snapshotSlot > first!,
    };
  };
  const stop =
    stopLossPercent !== undefined
      ? new Decimal(stopLossPercent).neg()
      : undefined;
  // The reference: the count of the option off, whatever the option says.
  const referenceStop = !!stop && decisive.lte(stop);
  const referenceFloor =
    floorPercent !== undefined && decisive.lte(floorPercent);
  const referenceCount =
    dropUnconfirmed && (referenceStop || referenceFloor)
      ? dropCount(state.poolDropSince, state.poolDropSlot, state.poolDropSeenAt)
      : undefined;
  const referenceProtects = !referenceCount || referenceCount.persisted;
  // The realizable value: a quote of this reading that crosses and may
  // protect starts or continues its count. A reading without a quote
  // (refused by the quota, failed, held back between two quotes) cannot
  // judge that value, but its estimate still tells whether the drop is
  // there: while the estimate is past a protective limit, with a cost a
  // quote would be allowed to protect at, a count already running goes on
  // and the next quote finds it. An estimate starts no count and fires
  // nothing, and a quote refused as implausible is no estimate at all.
  const realizableStop =
    !!stop &&
    realizableValue !== undefined &&
    stop.gte(realizableValue) &&
    realizableProtects("stop-loss");
  const realizableFloor =
    realizableFloorPercent !== undefined &&
    realizableValue !== undefined &&
    realizableValue <= realizableFloorPercent &&
    realizableProtects("trailing-take-profit");
  const estimate = reading.implausible ? undefined : reading.estimatedPercent;
  const lastRate = realizable?.last?.rate;
  const estimateProtects = (kind: ProtectiveKind) =>
    lastRate !== undefined &&
    !heldBy(
      kind,
      lastRate > realizableProtectiveCeiling(parsed.data, position.pool),
    );
  const estimateCrossed: ProtectiveKind | undefined =
    estimate === undefined
      ? undefined
      : !!stop && stop.gte(estimate) && estimateProtects("stop-loss")
        ? "stop-loss"
        : realizableFloorPercent !== undefined &&
            estimate <= realizableFloorPercent &&
            estimateProtects("trailing-take-profit")
          ? "trailing-take-profit"
          : undefined;
  const estimateCrosses = !!estimateCrossed;
  const realizablePrevious = dropCount(
    state.realizableDropSince,
    state.realizableDropSlot,
    state.realizableDropSeenAt,
  );
  const realizableCount =
    dropUnconfirmed &&
    (realizableStop ||
      realizableFloor ||
      (estimateCrosses && realizablePrevious.continuing))
      ? realizablePrevious
      : undefined;
  const realizablePersisted = !dropUnconfirmed || !!realizableCount?.persisted;
  const drop = {
    ...(referenceCount
      ? {
          poolDropSince: referenceCount.since,
          poolDropSlot: referenceCount.slot,
          poolDropSeenAt: seenNow,
        }
      : {}),
    ...(realizableCount
      ? {
          realizableDropSince: realizableCount.since,
          realizableDropSlot: realizableCount.slot,
          realizableDropSeenAt: seenNow,
        }
      : {}),
  };
  const poolDropHeld: PositionExitDecision["poolDropHeld"] =
    (referenceStop && !referenceProtects) ||
    (realizableStop && !realizablePersisted)
      ? "stop-loss"
      : (referenceFloor && !referenceProtects) ||
          (realizableFloor && !realizablePersisted)
        ? "trailing-take-profit"
        : undefined;
  const result = {
    percent: reading.percent,
    snapshotSlot,
    ...(peakPercent !== undefined ? { peakPercent } : {}),
    ...(floorPercent !== undefined ? { floorPercent } : {}),
    ...(on
      ? {
          ...(realizablePeakPercent !== undefined
            ? { realizablePeakPercent }
            : {}),
          ...(realizableFloorPercent !== undefined
            ? { realizableFloorPercent }
            : {}),
          ...(tracked.candidate
            ? { realizablePeakCandidate: tracked.candidate }
            : {}),
          ...(tracked.minCost ? { realizableMinCost: tracked.minCost } : {}),
          basis: reading.basis,
          referencePercent: reference,
          ...(reading.realizablePercent !== undefined
            ? { realizablePercent: reading.realizablePercent }
            : {}),
          ...(reading.estimatedPercent !== undefined
            ? { estimatedPercent: reading.estimatedPercent }
            : {}),
          ...(reading.exitCostSol !== undefined
            ? {
                exitCostSol: reading.exitCostSol,
                exitCostPercent: reading.exitCostPercent,
              }
            : {}),
          ...(reading.fallback ? { basisFallback: reading.fallback } : {}),
          ...(reading.gap ? { basisGap: reading.gap } : {}),
          ...(reading.saleCostRate !== undefined
            ? { saleCostRate: reading.saleCostRate }
            : {}),
          ...(reading.implausible ? { implausibleQuote: true } : {}),
        }
      : {}),
  };
  // A trigger reports the measure that fired it. Time exits are not about
  // the PnL: they report the reference.
  const byReference = {
    ...result,
    percent: reference,
    ...(on ? { basis: "reference" as const } : {}),
  };
  const byRealizable = {
    ...result,
    percent: realizableValue,
    basis: "realizable" as const,
  };
  // Protection fires when either measure crosses. The reference comes first
  // and needs nothing else but the persistence of a pool-only drop, proved
  // by readings on which the reference itself was past the limit: nothing
  // the option adds (a quote, an estimate, the realizable count) enters
  // that, so on the same readings it fires exactly when it would with the
  // option off.
  if (referenceStop && referenceProtects)
    return { kind: "stop-loss", ...byReference, ...drop };
  if (realizableStop && realizablePersisted)
    return { kind: "stop-loss", ...byRealizable, ...drop };
  // The trailing floor is protection too, and protection always comes
  // before a take profit: on a reading where both are due (a take profit
  // that was held, or whose exit could not be built, while the price turned)
  // the exit is the protective one, with its kind and its path.
  if (referenceFloor && referenceProtects)
    return { kind: "trailing-take-profit", ...byReference, ...drop };
  if (realizableFloor && realizablePersisted)
    return {
      kind: "trailing-take-profit",
      ...byRealizable,
      ...drop,
      ...(!unconfirmed &&
      takeProfitPercent !== undefined &&
      realizableValue !== undefined &&
      realizableValue >= takeProfitPercent
        ? { takeProfitDue: true }
        : {}),
    };
  // The take profit with the option on needs the realizable value, which is
  // never above the reference: without it the take profit waits. On an
  // unconfirmed price it waits by either measure (a spike in one pool could
  // show a profit the sale would not realize), past the deadline too.
  // A trailing floor above the take profit (one held near the peak) crossed
  // on a pool-only drop that is still proving itself does not hold back a
  // take profit that can sell now, but the take profit carries the floor's
  // count: if its sale is refused, reading after reading, the floor keeps
  // counting and, once the drop persisted, fires first (above), as
  // protection.
  const reached =
    takeProfitPercent !== undefined && decisive.gte(takeProfitPercent);
  if (reached && !on && !unconfirmed)
    return { kind: "take-profit", ...byReference, ...drop };
  if (
    !unconfirmed &&
    takeProfitPercent !== undefined &&
    realizableValue !== undefined &&
    realizableValue >= takeProfitPercent
  )
    return { kind: "take-profit", ...byRealizable, ...drop };
  // The rule's own deadline: a take profit left that long without a valid
  // realizable value falls back to the reference.
  const heldSince = Date.parse(state.takeProfitHeld?.since || "");
  if (
    !unconfirmed &&
    reached &&
    on &&
    realizableValue === undefined &&
    parsed.data.takeProfitFallbackMinutes !== undefined &&
    Number.isFinite(heldSince) &&
    heldSince <= now &&
    now - heldSince >= parsed.data.takeProfitFallbackMinutes * 60_000
  )
    return {
      kind: "take-profit",
      ...byReference,
      ...drop,
      takeProfitFallback: true,
    };
  let quoteWait: QuoteFallbackVerdict | undefined;
  if (
    on &&
    reached &&
    takeProfitPercent !== undefined &&
    parsed.data.takeProfitFallbackMinutes === undefined
  ) {
    // The log is read at the instant it was handed over (never more than
    // a quote's life after the reading): the quote this reading asked
    // counts.
    const loggedAt = realizable?.loggedAt;
    const logNow =
      loggedAt !== undefined &&
      Number.isFinite(loggedAt) &&
      loggedAt > now &&
      loggedAt - now <= REALIZABLE_QUOTE_MAX_AGE_MS
        ? loggedAt
        : now;
    const logged = lastMeasuredCost(realizable?.log);
    const known = realizable?.last;
    const cost =
      known &&
      Number.isFinite(known.at) &&
      Number.isFinite(known.rate) &&
      (!logged || known.at > logged.at)
        ? known
        : logged;
    const estimated = cost
      ? realizableReading({
          config: parsed.data,
          position,
          profit,
          basisAmount: basis,
          referencePercent: reference,
          observedAt,
          now,
          realizable: {
            last: cost,
            tipLamports: realizable?.tipLamports,
            at: logNow,
          },
        }).estimatedPercent
      : undefined;
    const verdict = takeProfitQuoteFallback({
      entries: realizable?.log,
      now: logNow,
      referencePercent: reference,
      targetPercent: takeProfitPercent,
      confirmedPrice: !unconfirmed,
      presentPercent: realizableValue,
      ...(cost ? { estimate: { percent: estimated, at: cost.at } } : {}),
    });
    if (verdict.fire)
      return {
        kind: "take-profit",
        ...byReference,
        ...drop,
        takeProfitQuoteMissing: {
          since: verdict.since!,
          asks: verdict.asks,
          missingMs: verdict.missingMs!,
          ...(verdict.estimate
            ? {
                estimatePercent: verdict.estimate.percent,
                estimateAgeMs: verdict.estimate.ageMs,
              }
            : {}),
        },
      };
    quoteWait = verdict;
  }
  // Range status comes from the same verified account snapshot; the timer
  // start was persisted by earlier observations of the monitor. A time exit
  // carries the persistence of a pool-only drop, so that its exit, refused
  // or failed, does not start that count again. A stop loss or trailing
  // floor still proving that drop outranks an ordinary exit (the fees
  // cooling down): the reading is that protective wait, not an exit whose
  // sale preview may refuse it reading after reading while the count of
  // the protection never grows.
  const due = timeExit();
  if (due && (isProtectiveExit(due) || !poolDropHeld))
    return { kind: due, ...byReference, ...drop };
  const priceHeld = reached && !!unconfirmed;
  return {
    kind: "wait",
    ...result,
    ...drop,
    ...(reached && on ? { heldTakeProfit: true } : {}),
    ...(quoteWait ? { takeProfitQuoteWait: quoteWait } : {}),
    ...(protectionHeld ? { protectionHeld } : {}),
    ...(estimateCrossed ? { estimateCrossed } : {}),
    ...(unconfirmed ? { priceUnconfirmed: true } : {}),
    ...(priceHeld ? { poolTakeProfitHeld: true } : {}),
    ...(poolDropHeld
      ? { poolDropHeld, reason: POOL_DROP_HELD }
      : priceHeld
        ? { reason: unconfirmed }
        : {}),
  };
}

/** Defensive exits: the stop loss and the other automatic exits that guard
 * the position's value (trailing, time out of range, maximum age). They
 * withdraw the liquidity as soon as the trigger is confirmed, whatever the
 * sale preview says: in a falling market, leaving the position in the pool
 * keeps buying the token on the way down. The ordinary exits
 * (isOrdinaryExit) have no such urgency and keep refusing an exit they
 * cannot convert. */
export const isProtectiveExit = (kind: PositionExitDecision["kind"]) =>
  kind === "stop-loss" ||
  kind === "trailing-take-profit" ||
  kind === "out-of-range" ||
  kind === "max-age" ||
  kind === "level-stop-loss";
/** Ordinary exits: the take profit, and the fees cooling down (the owner's
 * choice: a pool earning less is no emergency). None of the protective
 * exceptions apply: a sale preview with a blocked token refuses the exit,
 * a failed build backs off like the take profit's, and nothing else of
 * the wallet (sweep, auto-resume, the claim of "taxas ao sair por cima")
 * waits for it. */
export const isOrdinaryExit = (kind: PositionExitDecision["kind"]) =>
  kind === "take-profit" ||
  kind === "fee-decay" ||
  kind === "level-take-profit";

export const PROTECTIVE_RETRY_MS = 3_000;
export const PROTECTIVE_SLOW_RETRY_MS = 15_000;
export const PROTECTIVE_FAST_RETRIES = 20;
/** The longest wait between two attempts of a committed exit whose provider
 * keeps failing: it is never given up, only spaced out. */
export const EXIT_RETRY_MAX_MS = 5 * 60_000;
/** Wait, counted from the failure, before a failed evaluation is repeated. A
 * protective exit whose trigger was already observed retries within seconds
 * (20 attempts at the fast pace, then slower so a lasting outage does not
 * spend the provider quota); everything else keeps the progressive backoff
 * up to one minute. `elapsedMs`: for how long a committed exit has been
 * failing on the provider; past 10 minutes it waits at least a minute, past
 * 30 minutes EXIT_RETRY_MAX_MS. */
export function exitRetryDelayMs(
  triggered: PositionExitDecision["kind"] | undefined,
  failures: number,
  elapsedMs = 0,
) {
  const base =
    triggered && isProtectiveExit(triggered)
      ? failures <= PROTECTIVE_FAST_RETRIES
        ? PROTECTIVE_RETRY_MS
        : PROTECTIVE_SLOW_RETRY_MS
      : Math.min(60_000, 5_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 4));
  if (elapsedMs >= 30 * 60_000) return EXIT_RETRY_MAX_MS;
  if (elapsedMs >= 10 * 60_000) return Math.max(base, 60_000);
  return base;
}

/** Monitors of one wallet may evaluate the same position snapshot for this
 * long. Well inside EXIT_MAX_OBSERVATION_AGE_MS, which the policy still
 * enforces from the original observedAt; executions always read fresh. */
export const EXIT_OBSERVATION_SHARE_MS = 4_000;
export const EXIT_MIN_FALLBACK_MS = 10_000;
export const EXIT_MAX_FALLBACK_MS = 30_000;
/** When PnL also moves with off-chain prices (USD unit, or no SOL leg for a SOL
 * unit) pair notifications do not cover every move, so poll more often. */
export const EXIT_OFFCHAIN_FALLBACK_MS = 15_000;

/** Percentage points from a PnL to the nearest PnL trigger of the rule: take
 * profit, stop loss, and the trailing floor once armed (its activation
 * before that). Zero or less = reached; Infinity without a PnL trigger. */
export function exitTriggerDistance(
  config: Pick<
    ExitTriggerConfig,
    "takeProfitPercent" | "stopLossPercent" | "trailing"
  >,
  percent: number,
  state: PositionExitState = {},
) {
  const floor = trailingFloor(config.trailing, state.peakPercent);
  return Math.min(
    config.takeProfitPercent !== undefined
      ? config.takeProfitPercent - percent
      : Infinity,
    config.stopLossPercent !== undefined
      ? percent + config.stopLossPercent
      : Infinity,
    config.trailing
      ? floor !== undefined
        ? percent - floor
        : config.trailing.activationPercent - percent
      : Infinity,
  );
}

/** Distances the realizable-PnL quotes are planned by. `closing`: to the
 * triggers that close the position (take profit, stop loss, the armed
 * trailing floor); zero or less = reached. `arming`: how far the PnL is from
 * the trailing activation while it is not armed, on either side (a peak is
 * only recorded there, nothing closes). */
export function exitQuoteDistances(
  config: Pick<
    ExitTriggerConfig,
    "takeProfitPercent" | "stopLossPercent" | "trailing"
  >,
  percent: number,
  state: PositionExitState = {},
) {
  const armed = trailingFloor(config.trailing, state.peakPercent) !== undefined;
  return {
    closing: exitTriggerDistance(
      { ...config, trailing: armed ? config.trailing : undefined },
      percent,
      state,
    ),
    arming:
      config.trailing && !armed
        ? Math.abs(config.trailing.activationPercent - percent)
        : Infinity,
  };
}

/** HTTP fallback by distance (percentage points) from PnL to TP/SL. Websocket
 * wake-ups on active-bin changes still cover fast on-chain moves. */
export function exitFallbackMs(
  config: ExitTriggerConfig,
  position:
    | (Pick<Position, "pool"> &
        Partial<Pick<Position, "activeId" | "minBin" | "maxBin" | "openedAt">>)
    | undefined,
  percent: number | undefined,
  state: PositionExitState = {},
  now = Date.now(),
) {
  if (percent === undefined || !Number.isFinite(percent))
    return EXIT_MIN_FALLBACK_MS;
  const distance = exitTriggerDistance(config, percent, state);
  let delay =
    !Number.isFinite(distance) || distance < 2
      ? EXIT_MIN_FALLBACK_MS
      : distance < 5
        ? 15_000
        : distance < 10
          ? 20_000
          : EXIT_MAX_FALLBACK_MS;
  const solLeg = position?.pool.x.mint === SOL || position?.pool.y.mint === SOL;
  if ((config.unit ?? "sol") === "usd" || !solLeg)
    delay = Math.min(delay, EXIT_OFFCHAIN_FALLBACK_MS);
  // Time-based exits: read again right after the deadline, not a full
  // interval later (the pre-execution read still confirms it).
  const deadlines: number[] = [];
  if (position && position.activeId !== undefined) {
    const remaining = outOfRangeRemainingMs(
      config,
      state,
      positionRangeSide(position as Position),
      now,
    );
    if (remaining !== undefined) deadlines.push(remaining);
    const level = levelRemainingMs(
      config,
      state,
      positionLevelCrossed(config, position as Position),
      now,
    );
    if (level !== undefined) deadlines.push(level);
  }
  if (config.maxAgeHours !== undefined && position?.openedAt) {
    const opened = Date.parse(position.openedAt);
    if (Number.isFinite(opened))
      deadlines.push(opened + config.maxAgeHours * 3_600_000 - now);
  }
  for (const remaining of deadlines)
    if (remaining >= 0 && remaining + 250 < delay)
      delay = Math.max(1_000, remaining + 250);
  return delay;
}

/** A rule the OWNER paused says so with one of these: the automatic resume
 * of a paused Zap Out (zap-out-auto-resume.ts) never undoes them. */
export const EXIT_PAUSED_BY_OWNER = "TP/SL pausado por você.";
export const EXIT_PAUSED_FOR_MANUAL =
  "TP/SL pausado para uma operação manual nesta posição.";
/** The owner switched the TP/SL off: with nothing fired, and in the middle
 * of an exit. */
export const EXIT_DISABLED = "TP/SL desativado.";
export const EXIT_DISABLED_MID_EXIT =
  "TP/SL desativado. Transações já enviadas ainda podem confirmar.";
export const EXIT_REMOVED_BY_OWNER = "TP/SL removido por você.";
export const EXIT_REVIEW_BY_OWNER =
  "Conversão interrompida por você para revisão.";
export const EXIT_RESUMED_BY_OWNER = "Venda retomada por você.";
export const EXIT_RESUMED = "Venda retomada.";
/** The automatic resume met a pause of the owner's on the way. */
export const EXIT_HELD_BY_OWNER =
  "Pausado por você: a retomada automática não continua esta venda.";
