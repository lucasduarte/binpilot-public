import { countOf } from "./plural";
import {
  autoGridTriggerPoolText,
  type AutoGridSettings,
} from "./auto-grid-policy";
import {
  dualSettingsProblem,
  type AutoGridDualSettings,
} from "./auto-grid-dual-policy";
import { autoGridSettingsSchema } from "./validation";
import type { SimCandle, SimResult } from "./trigger-advice-model";
import {
  ADVICE_WINDOW_DAYS,
  ADVICE_WINDOW_STEP_HOURS,
  ppText as pp,
  type TriggerAdvice,
} from "./trigger-advice-view";

export { ADVICE_WINDOW_DAYS, ADVICE_WINDOW_STEP_HOURS };

/** The trigger advisor's decision rule (trigger-advice.ts runs it). Pure.
 *
 * Each open Auto Grid (and Auto Grid dual with its automatic rebalance) is
 * simulated on the pool's last ~3 weeks of 15-minute candles, over rolling
 * 7-day windows (one every 12 h), with its own trigger and with the
 * alternatives (2%, 5%, 10%). An alternative is ADVISED only when, against
 * the current trigger, it:
 * - wins in at least ADVICE_MIN_WIN_SHARE (65%) of the windows, AND
 * - gains on average at least ADVICE_MIN_GAIN_PP (0.3 p.p. of the hand per
 *   week), AND
 * - is a trigger the owner could set in "Ajustar" for that position (the same
 *   validation: the price trigger's list, at most the width, at least
 *   AUTO_GRID_TRIGGER_MIN_BINS bins in the pool for 1-4%, and for the dual its
 *   whole settings, the 130-bin transaction limit included).
 * Several alternatives passing: the one with the largest average gain. The
 * windows overlap (neighbours share ~93% of their candles): they weigh ~3
 * weeks of one market, not many independent weeks, and the advice's words
 * say so (trigger-advice-view.ts). The trigger is NEVER changed by this: the
 * owner is only told. */

export const ADVICE_CANDIDATES = [2, 5, 10] as const;
/** Fewer windows than this (a young pool, sparse candles): no advice. */
export const ADVICE_MIN_WINDOWS = 6;
export const ADVICE_MIN_WIN_SHARE = 0.65;
/** Percentage points of the hand per week (a 7-day window). */
export const ADVICE_MIN_GAIN_PP = 0.3;
/** A window needs at least this share of its candles (thin pools skip
 * minutes without trades). */
export const ADVICE_MIN_COVERAGE = 0.6;
/** The same advice is not told again before this (unless it changes). */
export const ADVICE_REPEAT_MS = 7 * 24 * 60 * 60_000;
/** At most this many advices remembered as told per position. */
export const ADVICE_TOLD_LIMIT = 8;

/** The rolling windows over the candles (oldest first, sorted by time). */
export function rollingWindows(
  candles: readonly SimCandle[],
  candleMinutes: number,
  days = ADVICE_WINDOW_DAYS,
  stepHours = ADVICE_WINDOW_STEP_HOURS,
): SimCandle[][] {
  if (!candles.length) return [];
  const span = days * 86_400;
  const step = stepHours * 3_600;
  const expected = span / (candleMinutes * 60);
  const out: SimCandle[][] = [];
  const first = candles[0][0];
  const last = candles.at(-1)![0];
  let lo = 0;
  for (let t = first; t + span <= last + candleMinutes * 60; t += step) {
    while (lo < candles.length && candles[lo][0] < t) lo++;
    let hi = lo;
    while (hi < candles.length && candles[hi][0] < t + span) hi++;
    if (hi - lo >= expected * ADVICE_MIN_COVERAGE)
      out.push(candles.slice(lo, hi));
  }
  return out;
}

export type TriggerStats = {
  trigger: number;
  /** Mean result per window, p.p. of the hand (a window is a week). */
  meanPp: number;
  feesPp: number;
  /** Network costs, p.p. (positive: what they took). */
  costsPp: number;
  roundTripPp: number;
  rebalancesPerWeek: number;
  /** Per-window results, p.p. (same order as the windows). */
  results: number[];
};

export function triggerStats(
  trigger: number,
  results: readonly SimResult[],
): TriggerStats {
  const n = results.length || 1;
  const mean = (f: (r: SimResult) => number) =>
    results.reduce((s, r) => s + f(r), 0) / n;
  return {
    trigger,
    meanPp: mean((r) => r.total * 100),
    feesPp: mean((r) => r.fees * 100),
    costsPp: mean((r) => r.costs * 100),
    roundTripPp: mean((r) => r.roundTrip * 100),
    rebalancesPerWeek: (mean((r) => r.rebalances) * 7) / ADVICE_WINDOW_DAYS,
    results: results.map((r) => r.total * 100),
  };
}

export type AdviceComparison = {
  trigger: number;
  /** Mean of (alternative − current) per window, p.p./week. */
  gainPp: number;
  wins: number;
  windows: number;
  valid: boolean;
  problem?: string;
};

export type AdviceDecision =
  | {
      kind: "advice";
      current: number;
      suggested: number;
      gainPp: number;
      wins: number;
      windows: number;
      reason: string;
      comparisons: AdviceComparison[];
    }
  | {
      kind: "none";
      current: number;
      why: string;
      comparisons: AdviceComparison[];
    };

/** Why the alternative won, in the owner's words (pt-BR): the part of the
 * result that improved the most (the fees, the network costs, or the
 * position's own value: the round trips and what the price did to it), with
 * its numbers, so the words never contradict them. */
export function adviceReason(cur: TriggerStats, alt: TriggerStats) {
  const reb = `${Math.round(cur.rebalancesPerWeek)} → ${Math.round(alt.rebalancesPerWeek)} rebalanceamentos por semana`;
  const larger = alt.trigger > cur.trigger;
  // The result is the position's value at the end + fees − costs.
  const value = (s: TriggerStats) => s.meanPp - s.feesPp + s.costsPp;
  const gains = {
    fees: alt.feesPp - cur.feesPp,
    costs: cur.costsPp - alt.costsPp,
    value: value(alt) - value(cur),
  };
  const best = (Object.keys(gains) as (keyof typeof gains)[]).reduce((a, b) =>
    gains[b] > gains[a] ? b : a,
  );
  const fees = `taxas ${pp(cur.feesPp)} → ${pp(alt.feesPp)} p.p./semana`;
  if (best === "fees")
    return larger
      ? `rebalancear menos (${reb}) deixa mais liquidez perto do preço: ${fees}`
      : `o gatilho menor traz a liquidez de volta para perto do preço mais vezes: ${fees}; ${reb}`;
  if (best === "costs")
    return `${larger ? "rebalancear menos" : "o gatilho menor"} gasta menos em transações: custos ${pp(-cur.costsPp)} → ${pp(-alt.costsPp)} p.p./semana; ${reb}`;
  if (!larger && alt.roundTripPp > cur.roundTripPp)
    return `nesta pool o preço cai e volta rápido: o gatilho menor ganha mais nas idas e voltas (${pp(cur.roundTripPp)} → ${pp(alt.roundTripPp)} p.p./semana); ${reb}`;
  return `${larger ? `rebalancear menos (${reb})` : "o gatilho menor"} perde menos com o movimento do preço: a posição sem taxas e custos ${pp(value(cur))} → ${pp(value(alt))} p.p./semana${larger ? "" : `; ${reb}`}`;
}

/** The decision from the stats of every trigger simulated (the current one
 * among them) and the validity of each alternative. */
export function decideAdvice(
  current: number,
  stats: readonly TriggerStats[],
  problemOf: (trigger: number) => string | undefined,
): AdviceDecision {
  const cur = stats.find((s) => s.trigger === current);
  if (!cur)
    return {
      kind: "none",
      current,
      why: "o gatilho atual não foi simulado",
      comparisons: [],
    };
  const windows = cur.results.length;
  const comparisons: AdviceComparison[] = stats
    .filter((s) => s.trigger !== current)
    .map((s) => {
      const diffs = s.results.map((r, i) => r - cur.results[i]);
      const problem = problemOf(s.trigger);
      return {
        trigger: s.trigger,
        gainPp: diffs.reduce((a, b) => a + b, 0) / (diffs.length || 1),
        wins: diffs.filter((d) => d > 0).length,
        windows,
        valid: !problem,
        ...(problem ? { problem } : {}),
      };
    });
  if (windows < ADVICE_MIN_WINDOWS)
    return {
      kind: "none",
      current,
      why: `poucos dados: ${countOf(windows, "janela", "janelas")} de ${ADVICE_WINDOW_DAYS} dias (mínimo ${ADVICE_MIN_WINDOWS})`,
      comparisons,
    };
  const passing = comparisons
    .filter(
      (c) =>
        c.valid &&
        c.wins / c.windows >= ADVICE_MIN_WIN_SHARE &&
        c.gainPp >= ADVICE_MIN_GAIN_PP,
    )
    .sort((a, b) => b.gainPp - a.gainPp);
  const best = passing[0];
  if (!best)
    return {
      kind: "none",
      current,
      why: "nenhuma alternativa válida vence com folga",
      comparisons,
    };
  const alt = stats.find((s) => s.trigger === best.trigger)!;
  return {
    kind: "advice",
    current,
    suggested: best.trigger,
    gainPp: best.gainPp,
    wins: best.wins,
    windows,
    reason: adviceReason(cur, alt),
    comparisons,
  };
}

/** Why the Auto Grid's "Ajustar" would refuse this price trigger on this
 * rule (its own validation: updateAutoGridSettings), or undefined. */
export function gridTriggerProblem(
  settings: AutoGridSettings,
  binStep: number,
  trigger: number,
): string | undefined {
  const parsed = autoGridSettingsSchema.safeParse({
    ...settings,
    triggerPercent: trigger,
    triggerMode: "price",
  });
  if (!parsed.success)
    return parsed.error.issues[0]?.message ?? "Gatilho inválido.";
  return autoGridTriggerPoolText(trigger, binStep);
}

/** Why the dual's control would refuse this automatic-rebalance trigger
 * (dualSettingsProblem on the settings it would store), or undefined. */
export function dualTriggerProblem(
  settings: AutoGridDualSettings,
  binStep: number,
  trigger: number,
): string | undefined {
  return dualSettingsProblem(
    { ...settings, autoRebalance: { enabled: true, triggerPercent: trigger } },
    binStep,
  );
}

/** One advice told for a position. */
export type AdviceNotified = { current: number; suggested: number; at: string };

/** The advices told for a position within ADVICE_REPEAT_MS, newest last (a
 * record of before this list holds only the last one told). */
export function toldAdvice(
  told: AdviceNotified | readonly AdviceNotified[] | undefined,
  now: number,
): AdviceNotified[] {
  const list = !told ? [] : Array.isArray(told) ? told : [told];
  return list.filter((mark) => {
    const at = Date.parse(mark?.at);
    return Number.isFinite(at) && now - at < ADVICE_REPEAT_MS;
  });
}

/** Tell this advice? Unless this very advice (both numbers) was told within
 * ADVICE_REPEAT_MS: one alternating between two (10→5, 10→2, 10→5…) is
 * told once each, not on every run. */
export function adviceDue(
  told: AdviceNotified | readonly AdviceNotified[] | undefined,
  advice: Pick<TriggerAdvice, "current" | "suggested">,
  now: number,
) {
  return !toldAdvice(told, now).some(
    (mark) =>
      mark.current === advice.current && mark.suggested === advice.suggested,
  );
}

/** The list once this advice was told at `at` (bounded). */
export function rememberTold(
  told: AdviceNotified | readonly AdviceNotified[] | undefined,
  advice: Pick<TriggerAdvice, "current" | "suggested">,
  at: string,
): AdviceNotified[] {
  return [
    ...toldAdvice(told, Date.parse(at)).filter(
      (mark) =>
        mark.current !== advice.current || mark.suggested !== advice.suggested,
    ),
    { current: advice.current, suggested: advice.suggested, at },
  ].slice(-ADVICE_TOLD_LIMIT);
}
