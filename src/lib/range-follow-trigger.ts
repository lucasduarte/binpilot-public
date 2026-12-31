import { ruleHeadroom } from "./headroom";
import { viewBin } from "./grid-mirror";
import Decimal from "decimal.js";
import { z } from "zod";
import {
  FOLLOW_DEFAULT_THRESHOLD_PERCENT,
  FOLLOW_MIN_SHIFT_BINS,
  FOLLOW_OUT_BACK_MS,
  followBuildBin,
  followClockBins,
  followClockOut,
  followWatchedMs,
  followMoveBin,
  followOutMinutes,
  followRiseBins,
  followThresholdPercent,
} from "./range-follow-policy";
import type { FollowLimits, FollowTrigger, RangeFollowRule } from "./types";
import { uiLocale } from "./i18n";

/** When a follower moves and where it leaves the range: what the owner can
 * choose (percent, minutes out of the range, distance to the price), its
 * bounds, and the words that say what a choice does in one pool. Pure: no
 * chain, no store. */

export const FOLLOW_PERCENT_CHOICES = [2, 3, 5, 10] as const;
export const FOLLOW_PERCENT_MIN = 1;
export const FOLLOW_PERCENT_MAX = 50;
/** Minutes out of the range; "off" is 0. */
export const FOLLOW_MINUTES_CHOICES = [2, 5, 10, 30] as const;
export const FOLLOW_MINUTES_MAX = 24 * 60;
/** Widest distance to the price a rule may be given: the widest range
 * (a rule from before the choice existed holds the distance its position
 * had when it was turned on, and must stay editable). */
export const FOLLOW_GAP_MAX = 1400;
/** Widest distance the owner can type. */
export const FOLLOW_GAP_TYPED_MAX = 200;
export const followTriggerSchema = z
  .object({
    thresholdPercent: z
      .number()
      .finite()
      .min(FOLLOW_PERCENT_MIN)
      .max(FOLLOW_PERCENT_MAX)
      // Two decimals: what the bot's buttons can carry.
      .refine((v) => Number.isInteger(Math.round(v * 1e6) / 1e4))
      .optional(),
    outMinutes: z.number().int().min(0).max(FOLLOW_MINUTES_MAX).optional(),
    gap: z.number().int().min(1).max(FOLLOW_GAP_MAX).optional(),
  })
  .strict();
/** The settings of a rule (or of a choice still without a rule). */
export type FollowTriggerSettings = {
  thresholdPercent: number;
  outMinutes: number;
  gap: number;
};
export const followTriggerOf = (
  rule: Pick<RangeFollowRule, "gap"> &
    Pick<Partial<RangeFollowRule>, "thresholdPercent" | "outMinutes">,
): FollowTriggerSettings => ({
  thresholdPercent: followThresholdPercent(rule),
  outMinutes: followOutMinutes(rule),
  // Every rule stores one; a record without it is shown as one bin.
  gap: Number.isSafeInteger(rule.gap) && rule.gap >= 1 ? rule.gap : 1,
});
/** What a rule is born with when nobody chose: today's 5%, no time trigger. */
export const DEFAULT_FOLLOW_TRIGGER: Required<
  Pick<FollowTrigger, "thresholdPercent" | "outMinutes">
> = { thresholdPercent: FOLLOW_DEFAULT_THRESHOLD_PERCENT, outMinutes: 0 };

/** The distance a follower turned on over an existing position keeps when
 * the caller did not choose one. With the price in the range: one bin (the
 * position cannot tell another). Above the range: the distance the rule this
 * position already had was keeping (the one reviewed at its opening, or
 * chosen since), and one bin when it never had a rule. Never the distance
 * the price happens to have from the range at that moment: nobody reviewed
 * it, and one wider than the percent trigger makes the range move at every
 * bin of rise (followPlan). */
export function defaultEnableGap(
  previous: Pick<RangeFollowRule, "gap"> | null | undefined,
  inRange: boolean,
) {
  if (inRange) return 1;
  const kept = previous?.gap;
  return typeof kept === "number" && Number.isSafeInteger(kept) && kept >= 1
    ? kept
    : 1;
}

const number = (value: number, digits = 1) =>
  new Decimal(value).toDecimalPlaces(digits).toFixed();
// The owner reads pt-BR.;
export const percentText = (value: number) => `${number(value, 2)}%`;
const bins = (count: number) => `${count} bin${count === 1 ? "" : "s"}`;
/** "≈5,1%": the price change of `count` bins in this pool. */
export function binsPercent(count: number, binStep: number) {
  if (!(binStep > 0) || !Number.isFinite(count)) return undefined;
  return new Decimal(1)
    .plus(new Decimal(binStep).div(10000))
    .pow(count)
    .minus(1)
    .mul(100)
    .toNumber();
}
const approx = (count: number, binStep: number) => {
  const percent = binsPercent(count, binStep);
  return percent === undefined ? "" : ` (≈${number(percent)}%)`;
};

export type FollowPlan = {
  /** Bins the price has to rise, counted from where it is when the range
   * is placed, for the percent trigger to move it. */
  riseBins: number;
  /** The minimum shift (FOLLOW_MIN_SHIFT_BINS), not the percent, sets the
   * rise: the percent alone would move the range sooner. */
  everyBin: boolean;
  /** Bins above the top of the range from which the time trigger's clock
   * runs (undefined: off, or it never comes before the percent). */
  clockBins?: number;
  /** The time trigger is on and changes nothing with this choice: the
   * percent always moves first. */
  timeMoot: boolean;
  /** The plan in plain words, one sentence per line. */
  lines: string[];
  /** With the time trigger on: what it takes to move, and how often. */
  timeNote?: string;
  /** One line when the choice moves often (undefined otherwise). */
  warning?: string;
};
/** Fewer bins of rise than this between two moves is "moving often". */
export const FOLLOW_OFTEN_BINS = 3;
/** A time trigger shorter than this is "moving often". */
export const FOLLOW_OFTEN_MINUTES = 5;
export const FOLLOW_OFTEN_WARNING =
  "⚠️ Assim a faixa move mais vezes e compra mais perto do topo se o preço virar.";
const BACK_MINUTES = Math.round(FOLLOW_OUT_BACK_MS / 60_000);
/** What a rule with these settings does in a pool of this bin step, in the
 * steady state: right after its range is placed `gap` bins under the price
 * (what happens before that, with the position where it is now, is
 * followNext's). The percent is counted from the TOP of the range, which
 * already sits `gap` bins under the price: the price has to rise only what
 * is left of it, and at least one bin. */
export function followPlan(
  settings: FollowTriggerSettings,
  binStep: number,
  /** The rule's limit of moves, for the time trigger's note. */
  maxMoves?: number,
): FollowPlan {
  const { thresholdPercent, outMinutes, gap } = settings;
  const toTop = followRiseBins({ thresholdPercent }, binStep);
  // followBuildBin with the range just placed: top at anchor - gap. The
  // percent's rise, and never less than FOLLOW_MIN_SHIFT_BINS (the new top
  // at least that far above the current one): the larger of the two.
  const percentRise = Math.max(toTop - gap + 1, 1);
  const riseBins = Math.max(percentRise, FOLLOW_MIN_SHIFT_BINS);
  // The percent alone would move sooner: the minimum shift sets the rise.
  const everyBin = percentRise < FOLLOW_MIN_SHIFT_BINS;
  // The clock runs from this many bins above the top; the percent moves at
  // gap + riseBins: with nothing in between, the time never comes first.
  const clockBins = followClockBins(gap);
  const timeMoot = outMinutes > 0 && clockBins >= gap + riseBins;
  const timed = outMinutes > 0 && !timeMoot;
  const perHour = Math.max(1, Math.floor(60 / Math.max(1, outMinutes)));
  const lines = [
    everyBin
      ? `Move quando o preço subir ${bins(riseBins)}${approx(riseBins, binStep)}: o mínimo de cada movimento, para o topo da faixa nova ficar pelo menos ${bins(FOLLOW_MIN_SHIFT_BINS)} acima do atual (o gatilho de ${percentText(thresholdPercent)} chegaria antes).`
      : `Move quando o preço subir ${bins(riseBins)}${approx(riseBins, binStep)}: é quando ele fica ${percentText(thresholdPercent)} acima do topo da faixa.`,
    !outMinutes
      ? "Tempo fora da faixa: desligado (só move pela alta)."
      : timeMoot
        ? `Tempo fora da faixa (${outMinutes} min): com a faixa no lugar não muda nada, a alta já move antes.`
        : `Ou após ${outMinutes} min com o preço ${clockBins} bins ou mais acima do topo da faixa: conta só o tempo com o preço lá; uma volta de menos de ${BACK_MINUTES} min pausa a contagem, e ${BACK_MINUTES} min de volta zera.`,
    `Depois de mover, o topo da faixa fica ${bins(gap)} abaixo do preço${approx(gap, binStep)}.`,
  ];
  const often =
    riseBins < FOLLOW_OFTEN_BINS ||
    (timed && outMinutes < FOLLOW_OFTEN_MINUTES);
  return {
    riseBins,
    everyBin,
    timeMoot,
    ...(timed ? { clockBins } : {}),
    lines,
    ...(timed
      ? {
          timeNote: `⏱ ${gap === 1 ? "Com a faixa colada, basta" : "Basta"} o preço ficar ${bins(clockBins)} acima do topo da faixa por ${outMinutes} min para mover: ${outMinutes <= 60 ? `até ${perHour} movimento${perHour === 1 ? "" : "s"} por hora` : `até 1 movimento a cada ${outMinutes} min`}${maxMoves ? `, e o limite é ${maxMoves} no total` : ""}.`,
        }
      : {}),
    ...(often ? { warning: FOLLOW_OFTEN_WARNING } : {}),
  };
}
/** "Hoje a faixa volta a ficar 7 bins (≈7,2%) abaixo do preço a cada
 * movimento."; undefined when the range already sits right under it. */
export const followGapNote = (gap: number, binStep: number) =>
  gap > 1
    ? `Hoje a faixa volta a ficar ${bins(gap)}${approx(gap, binStep)} abaixo do preço a cada movimento.`
    : undefined;
export const followLimitsLine = (limits: FollowLimits) =>
  `🔁 Limites: até ${limits.maxMoves} movimento${limits.maxMoves === 1 ? "" : "s"} · ${limits.dailyBudgetSol} SOL/dia · ${number(limits.durationMinutes / 60)} h`;
/** The plan as the screens list it: its sentences, the time trigger's
 * note, the warning and the limits. */
export function followPlanLines(
  settings: FollowTriggerSettings,
  binStep: number,
  limits: FollowLimits,
) {
  const plan = followPlan(settings, binStep, limits.maxMoves);
  return [
    ...plan.lines.map((line) => `• ${line}`),
    ...(plan.timeNote ? [plan.timeNote] : []),
    ...(plan.warning ? [plan.warning] : []),
    followLimitsLine(limits),
  ];
}

const SP = "America/Sao_Paulo";
const clockTime = (at: number) =>
  new Date(at).toLocaleTimeString("pt-BR", {
    timeZone: SP,
    hour: "2-digit",
    minute: "2-digit",
  });
const day = (at: number) =>
  new Date(at).toLocaleDateString(uiLocale(), {
    timeZone: SP,
    day: "2-digit",
    month: "2-digit",
  });
/** "às 14:37", and the day when it is not the one of `from`:
 * "em 14/10 às 19:54". */
export const whenText = (at: number, from: number) =>
  day(at) === day(from)
    ? `às ${clockTime(at)}`
    : `em ${day(at)} às ${clockTime(at)}`;

/** The fields of a rule (or of a choice over a position, not yet a rule)
 * that decide when its NEXT move comes. */
export type FollowNextRule = Pick<
  RangeFollowRule,
  "maxBin" | "anchor" | "gap"
> &
  Pick<
    Partial<RangeFollowRule>,
    | "thresholdPercent"
    | "solSide"
    | "headroom"
    | "outMinutes"
    | "outMs"
    | "outSeenAt"
    | "outBackSince"
    | "sameLandings"
  >;
export type FollowNext = {
  /** Price in the range or below it: nothing moves before it leaves above. */
  farming: boolean;
  /** Bins from the top of the range to the price, now. */
  distance: number;
  /** The distance the range is left at by a move. */
  gap: number;
  /** First active bin at which a move is built by the percent
   * (followBuildBin), and how many bins of rise that is from now (zero or
   * less: at the next observation). */
  moveBin: number;
  riseBins: number;
  /** The time trigger: off; `moot` (the percent moves before the clock can
   * run); `idle` (on, the price not yet where it runs); `running`; `back`
   * (running, the price came back and it clears if that lasts); `due`. */
  clock: "off" | "moot" | "idle" | "running" | "back" | "due";
  minutes: number;
  /** First active bin where the clock runs, and the bins of rise to it. */
  clockBin: number;
  clockRise: number;
  /** `running`: what is left to watch (the whole of it for a clock about
   * to start). */
  remainingMs?: number;
  /** Time the stored clock has counted (undefined: no clock yet). */
  watchedMs?: number;
};
/** When the next move of this rule comes, with the price at `activeId`:
 * the same functions the follower decides with (followBuildBin for the
 * percent and the "only up" check, followClockOut for the time trigger).
 * For a choice not yet a rule, pass the rule it would become: the
 * position's top, `anchor` at the price of now, and no clock. */
export function followNext(
  rule: FollowNextRule,
  activeId: number,
  binStep: number,
): FollowNext {
  const gap = followTriggerOf(rule).gap;
  const shaped = { ...rule, gap };
  const minutes = followOutMinutes(rule);
  const moveBin = followBuildBin(shaped, binStep);
  const clockBin = rule.maxBin + followClockBins(gap);
  const farming = activeId <= rule.maxBin;
  const base = {
    farming,
    distance: activeId - rule.maxBin,
    gap,
    moveBin,
    riseBins: moveBin - activeId,
    minutes,
    clockBin,
    clockRise: clockBin - activeId,
  };
  if (!minutes) return { ...base, clock: "off" };
  if (farming) return { ...base, clock: "idle" };
  const watchedMs = followWatchedMs(rule);
  const started = watchedMs !== undefined;
  if (!followClockOut(shaped, activeId))
    return started
      ? { ...base, clock: "back", watchedMs }
      : { ...base, clock: clockBin >= moveBin ? "moot" : "idle" };
  const remainingMs = Math.max(0, minutes * 60_000 - (watchedMs ?? 0));
  return {
    ...base,
    clock: started && remainingMs <= 0 ? "due" : "running",
    remainingMs,
    ...(started ? { watchedMs } : {}),
  };
}
const minutesLeft = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));
/** "2 min" / "menos de 1 min": time the clock has counted. */
const counted = (ms: number) =>
  ms < 60_000 ? "menos de 1 min" : `${Math.floor(ms / 60_000)} min`;
/** "vem com 1 bin de alta (≈1%) ou em 2 min com o preço onde está" /
 * "vem agora, na próxima leitura". */
function nextPhrase(
  next: FollowNext,
  binStep: number,
  where = "com o preço onde está",
) {
  if (next.riseBins <= 0 || next.clock === "due")
    return "vem agora, na próxima leitura";
  const rise = `vem com ${bins(next.riseBins)} de alta${approx(next.riseBins, binStep)}`;
  return next.clock === "running"
    ? `${rise} ou em ${next.watchedMs === undefined ? "" : "~"}${minutesLeft(next.remainingMs!)} min ${where}`
    : rise;
}
/** Where a move leaves the range, when that is not where it is now. */
const destination = (next: FollowNext) =>
  next.distance === next.gap
    ? ""
    : `, e ${next.distance > next.gap ? "traz" : "leva"} a faixa para ${bins(next.gap)} abaixo do preço`;
/** The line of the clock when it is not part of the sentence above. */
function clockLine(next: FollowNext) {
  if (next.clock === "idle" && !next.farming)
    return `⏱ O relógio de ${next.minutes} min começa com o preço ${bins(followClockBins(next.gap))} acima do topo da faixa (faltam ${bins(next.clockRise)} de alta).`;
  if (next.clock === "back")
    return `⏱ Contagem de ${next.minutes} min pausada em ${counted(next.watchedMs!)}: o preço voltou para perto da faixa; zera se ele ficar ${BACK_MINUTES} min assim.`;
  if (next.clock === "running" && next.watchedMs !== undefined)
    return `⏱ Contagem de ${next.minutes} min: já contou ${counted(next.watchedMs)} com o preço ${bins(followClockBins(next.gap))} ou mais acima do topo.`;
  return undefined;
}
/** What an active, watching rule awaits right now, with the price where it
 * is. */
export function followLiveLines(
  rule: FollowNextRule,
  activeId: number,
  binStep: number,
) {
  const next = followNext(rule, activeId, binStep);
  if (next.farming || !Number.isFinite(next.riseBins)) return [];
  const clock = clockLine(next);
  return [
    `⏳ Agora: o próximo movimento ${nextPhrase(next, binStep)}${destination(next)}.`,
    ...(clock ? [clock] : []),
  ];
}
/** The same for a choice not saved yet over a rule that is on: what
 * saving it does with the price where it is. Saving starts the clock over
 * (updateRangeFollowerTrigger), so a stored one is not counted. */
export function followDraftLines(
  rule: FollowNextRule,
  draft: FollowTriggerSettings,
  activeId: number,
  binStep: number,
) {
  const next = followDraftNext(rule, draft, activeId, binStep);
  if (next.farming || !Number.isFinite(next.riseBins)) return [];
  const clock = clockLine(next);
  return [
    `➡️ Com esta escolha: o movimento ${nextPhrase(next, binStep)}${destination(next)}.`,
    ...(clock ? [clock] : []),
  ];
}
export const followDraftNext = (
  rule: FollowNextRule,
  draft: FollowTriggerSettings,
  activeId: number,
  binStep: number,
) =>
  followNext(
    {
      ...rule,
      ...draft,
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
    },
    activeId,
    binStep,
  );
/** Saving (or having) this rule builds a move at the next observation. */
export const followMovesNow = (next: FollowNext) =>
  !next.farming && (next.riseBins <= 0 || next.clock === "due");

/** What a follower turned on now will do, for the screen that offers it
 * and for every review: with the range where it is (`distance` bins from
 * its top to the price; zero or less: the price is in the range), what
 * happens FIRST when that is not what the rule does afterwards, then the
 * plan of the rule, the time trigger's note, the warning and the limits.
 * `opening`: the range does not exist yet (the review of an opening). */
export function followStartLines(
  settings: FollowTriggerSettings,
  distance: number,
  binStep: number,
  limits: FollowLimits,
  opening = false,
) {
  const plan = followPlanLines(settings, binStep, limits);
  if (!Number.isSafeInteger(distance) || distance < 1) return plan;
  // The rule as the follower arms it: anchored at the price of now.
  const next = followNext(
    { ...settings, maxBin: -distance, anchor: 0 },
    0,
    binStep,
  );
  // Already where a move would leave it: the plan is what happens.
  if (distance === settings.gap) return plan;
  const clock = clockLine(next);
  return [
    `• A faixa ${opening ? "abre" : "está"} a ${bins(distance)} do preço: o 1º movimento ${nextPhrase(next, binStep, opening ? "depois de abrir, com o preço onde está" : undefined)}${destination(next)}.`,
    ...(clock ? [clock] : []),
    "Depois disso:",
    ...plan,
  ];
}

/** Every text followWaitingText writes starts like this: what tells a
 * message that only says "waiting" (and may be rewritten as the wait
 * changes) from one that says something else (a retry, a deferral). */
export const FOLLOW_WAITING_PREFIX = "Aguardando";
export const isFollowWaitingText = (message: string | undefined) =>
  !!message &&
  (message.startsWith(`${FOLLOW_WAITING_PREFIX} alta`) ||
    message.startsWith(`${FOLLOW_WAITING_PREFIX} o preço chegar`));
/** What a watching rule is waiting for, as its stored message: the percent
 * trigger as it really is in this pool (with `binStep`; without it, only
 * the percent), the time trigger when the rule has one, and the hour of the
 * move while its clock runs. */
export function followWaitingText(rule: FollowNextRule, binStep?: number) {
  const percent = percentText(followThresholdPercent(rule));
  const minutes = followOutMinutes(rule);
  const known = binStep !== undefined && binStep > 0;
  const moveAt = known ? followMoveBin(rule, binStep) : undefined;
  const buildAt = known ? followBuildBin(rule, binStep) : undefined;
  // The percent is already passed where the range was placed: what is
  // awaited is the minimum shift, not "5%".
  const everyBin =
    moveAt !== undefined &&
    moveAt === rule.anchor + 1 &&
    rule.maxBin + 1 + followRiseBins(rule, binStep!) <= rule.anchor;
  const rise =
    buildAt !== undefined && moveAt !== undefined && buildAt > moveAt
      ? // Room above the price (headroom.ts): the new range goes past it.
        ruleHeadroom(rule)
        ? `${FOLLOW_WAITING_PREFIX} o preço chegar ao bin ${viewBin(rule, buildAt)} para refazer a faixa, com o mesmo espaço acima do preço`
        : `${FOLLOW_WAITING_PREFIX} o preço chegar ao bin ${viewBin(rule, buildAt)}: só então a faixa nova, ${bins(rule.gap)} abaixo do preço, fica com o topo pelo menos ${bins(FOLLOW_MIN_SHIFT_BINS)} acima do atual`
      : everyBin
        ? `${FOLLOW_WAITING_PREFIX} alta de 1 bin (bin ${viewBin(rule, moveAt!)}): a faixa está ${bins(rule.anchor - rule.maxBin)} abaixo do preço, e isso já passa dos ${percent} do gatilho`
        : `${FOLLOW_WAITING_PREFIX} alta de ${percent} acima da faixa`;
  if (!minutes) return `${rise}.`;
  const clockBins = followClockBins(followTriggerOf(rule).gap);
  const watched = followWatchedMs(rule);
  // The percent moves before the price can be where the clock counts: the
  // time trigger is not something this range is waiting for.
  if (
    watched === undefined &&
    buildAt !== undefined &&
    rule.maxBin + clockBins >= buildAt
  )
    return `${rise}.`;
  if (watched === undefined)
    return `${rise}. Ou move após ${minutes} min com o preço ${clockBins} bins ou mais acima do topo da faixa.`;
  if (rule.outBackSince)
    return `${rise}. Contagem de ${minutes} min pausada em ${counted(watched)}: o preço voltou para perto da faixa; zera se ele ficar ${BACK_MINUTES} min assim.`;
  // As of the last write of the clock (never an hour from before a gap:
  // every observation that resumes the count writes it again).
  const written = Date.parse(rule.outSeenAt || "");
  const left = Math.max(0, minutes * 60_000 - watched);
  return `${rise}. Preço ${clockBins} bins ou mais acima do topo: contou ${counted(watched)} de ${minutes} min${Number.isFinite(written) ? `; se seguir assim, move ${whenText(written + left, written)}` : ""}.`;
}

/** "alta de 5% ou 5 min fora": the triggers of a rule in its steady state,
 * for one line where the position is not at hand. */
export function followTriggerSummary(
  rule: Pick<RangeFollowRule, "gap"> &
    Pick<Partial<RangeFollowRule>, "thresholdPercent" | "outMinutes">,
  binStep?: number,
) {
  const settings = followTriggerOf(rule);
  const plan =
    binStep !== undefined && binStep > 0
      ? followPlan(settings, binStep)
      : undefined;
  return `${plan?.everyBin ? `alta de ${plan.riseBins} bins` : `alta de ${percentText(settings.thresholdPercent)}`}${settings.outMinutes && !plan?.timeMoot ? ` ou ${settings.outMinutes} min fora` : ""}`;
}
/** When the NEXT move of a rule comes, for one line of a position card or
 * a toast, with the price where it is: "+1 bin (≈1%) ou em ~2 min". A rule
 * without its geometry (or a pool without a bin step) gets the steady
 * summary. `maxLength` (the Telegram card, a phone line): a time clause
 * that does not fit drops the percent first, then says "após +2 bins" for
 * "a partir de +2 bins", then "após +2b", then "+3b" for the rise too: the
 * unit is never dropped. */
export function followCardSummary(
  rule: Pick<RangeFollowRule, "gap"> &
    Pick<
      Partial<RangeFollowRule>,
      | "maxBin"
      | "anchor"
      | "thresholdPercent"
      | "outMinutes"
      | "outMs"
      | "sameLandings"
      | "outBackSince"
      | "state"
      | "inRangeSince"
    >,
  activeId?: number,
  binStep?: number,
  maxLength?: number,
) {
  if (
    !Number.isSafeInteger(rule.maxBin) ||
    !Number.isSafeInteger(rule.anchor) ||
    !Number.isSafeInteger(activeId) ||
    !(binStep !== undefined && binStep > 0) ||
    (rule.state !== undefined && rule.state !== "watching")
  )
    return followTriggerSummary(rule, binStep);
  const next = followNext(rule as FollowNextRule, activeId!, binStep);
  if (next.farming || rule.inRangeSince) return "só depois de sair por cima";
  if (followMovesNow(next)) return "agora, na próxima leitura";
  const rise = `+${bins(next.riseBins)}`;
  const percent = approx(next.riseBins, binStep);
  const forms =
    next.clock === "running"
      ? [
          `${rise}${percent} ou em ~${minutesLeft(next.remainingMs!)} min`,
          `${rise} ou em ~${minutesLeft(next.remainingMs!)} min`,
        ]
      : // The clock is not counting at this price: say from where it does,
        // never "N min" as if it were running.
        next.clock === "idle" || next.clock === "back"
        ? [
            `${rise}${percent} ou ${next.minutes} min a partir de +${bins(next.clockRise)}`,
            `${rise} ou ${next.minutes} min a partir de +${bins(next.clockRise)}`,
            `${rise} ou ${next.minutes} min após +${bins(next.clockRise)}`,
            `${rise} ou ${next.minutes} min após +${next.clockRise}b`,
            `+${next.riseBins}b ou ${next.minutes} min após +${next.clockRise}b`,
          ]
        : [`${rise}${percent}`];
  if (maxLength === undefined) return forms[0];
  return forms.find((form) => form.length <= maxLength) ?? forms.at(-1)!;
}

/** What the follower of an opening will do, for its review. */
export function followOpeningLines(
  trigger: { thresholdPercent: number; outMinutes: number; glued: boolean },
  /** Bins from the top of the opening's range to the active bin. */
  openGap: number,
  binStep: number,
  limits: FollowLimits,
) {
  const opened = Number.isSafeInteger(openGap) && openGap >= 1 ? openGap : 1;
  return followStartLines(
    {
      thresholdPercent: trigger.thresholdPercent,
      outMinutes: trigger.outMinutes,
      gap: trigger.glued ? 1 : opened,
    },
    opened,
    binStep,
    limits,
    true,
  );
}
/** The choice the follower's screen of a position starts from, and what
 * "/acompanhar on" turns on: the rule's own while it is on; turning it on,
 * the percent and minutes of the rule it had (else the Ajustes defaults)
 * and the distance of defaultEnableGap. */
export function followStartSettings(
  rule:
    | (Pick<RangeFollowRule, "gap"> &
        Pick<Partial<RangeFollowRule>, "thresholdPercent" | "outMinutes">)
    | null
    | undefined,
  on: boolean,
  inRange: boolean,
  defaults: { thresholdPercent: number; outMinutes: number },
): FollowTriggerSettings {
  if (rule && on) return followTriggerOf(rule);
  return {
    thresholdPercent: rule
      ? followThresholdPercent(rule)
      : defaults.thresholdPercent,
    outMinutes: rule ? followOutMinutes(rule) : defaults.outMinutes,
    gap: defaultEnableGap(rule, inRange),
  };
}
