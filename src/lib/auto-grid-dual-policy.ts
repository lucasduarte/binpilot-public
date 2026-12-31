import Decimal from "decimal.js";
import { ONE_TRANSACTION_REBALANCE_MAX_BINS } from "./compute-limit";
import {
  FOLLOW_MIN_SHIFT_BINS,
  FOLLOW_OUT_BLIND_MS,
} from "./range-follow-policy";
import {
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  autoGridHysteresis,
  autoGridHysteresisBins,
  type AutoGridDirection,
} from "./auto-grid-policy";
import { dualAutoRebalanceProblem } from "./auto-grid-dual-auto-rebalance";
import type { Quote } from "./quote";
import { usdcSolReserveLamports } from "./usdc-limits";
import type { Strategy } from "./types";

/** Auto Grid dual: one position with TWO sides, the token X (the first of the
 * pool's name) ABOVE the price and the token Y (the second: SOL, or USDC)
 * BELOW it. A strategy of its own, separate from the Auto Grid: its rules,
 * settings and decisions live in the `auto-grid-dual-*` modules and change
 * nothing the Auto Grid does. It NEVER swaps (not at the opening, not when
 * rebalancing, not when moving): each side uses only the token it is given.
 *
 * Geometry. The band is `[activeId - belowBins + 1, activeId + aboveBins]` at
 * the moment it is drawn (opening or move): the token X in the `aboveBins`
 * bins ABOVE the active bin, the token Y in the `belowBins` bins from the
 * active bin (included, as the SDK's two-sided deposit puts it) downwards.
 * Both sides share one position (up to 1,400 bins). A side wider than one
 * transaction (ONE_TRANSACTION_REBALANCE_MAX_BINS, 130 bins) is opened in
 * sequence and rebalanced in blocks (one profile over the whole band, block
 * after block); with a direction ON the whole band fits one transaction.
 *
 * Moving. The band is MOVED, never widened: the price leaves it (or passes
 * the direction's trigger) in a direction that is ON, and the whole band is
 * redrawn around the new price with the SAME percents and shape, with what
 * the position holds (no swap). Out the bottom the position holds only the
 * token X (the Y was bought): the new band's Y side stays EMPTY until the
 * price walks back, and out the top it holds only Y: the X side stays empty.
 *
 * A dual of a single token. At the opening ONE of the two amounts may be 0
 * (never both): the token X only (the bins from the active bin up hold it,
 * the Y side of the band stays empty) or the token Y only (the bins from the
 * active bin down hold it, the X side stays empty). The band is the same as
 * with two sides: BOTH percents stay above 0 and still draw the band, the
 * empty side keeps its width (as empty bins) and its percent still counts for
 * the triggers, the move and the automatic rebalance. The rule is the one
 * above, "without a swap the end that is missing stays empty": a move or a
 * rebalance redeposits only what the position holds, so an empty end stays
 * empty. When the price crosses the band the other token appears by itself:
 * a position of the token X only that the price walks up through sells its X
 * to the market and ends up all Y, and the move redraws it with the X side
 * empty; if the price falls out of the bottom nothing was sold, the position is
 * still all X and the move redraws it lower, the Y side still empty.
 *
 * Pure: no network, no store. */

/** One transaction withdraws and deposits again at most this many bins of a
 * side (compute-limit.ts). */
export const DUAL_MAX_SIDE_BINS = ONE_TRANSACTION_REBALANCE_MAX_BINS;
/** The most a position holds (the protocol's, MAX_BINS_PER_POSITION). */
export const DUAL_MAX_POSITION_BINS = 1400;
/** The price has to be this many bins outside the band for a move by leaving
 * it (the Auto Grid's 1 + FOLLOW_MIN_SHIFT_BINS), and the new band's leading
 * edge this many bins beyond the old one's (FOLLOW_MIN_SHIFT_BINS). */
export const DUAL_MIN_OUT_BINS = 1 + FOLLOW_MIN_SHIFT_BINS;
export const DUAL_MIN_SHIFT_BINS = FOLLOW_MIN_SHIFT_BINS;
/** Smallest early trigger (% of the price), as the Auto Grid's minimum move. */
export const DUAL_TRIGGER_MIN_PERCENT = 1;
export const DUAL_TRIGGER_MAX_PERCENT_UP = 500;
export const DUAL_TRIGGER_MAX_PERCENT_DOWN = 99;
/** Out the top: % above the top, or minutes above it (0 = only the percent),
 * the Auto Grid's "Refazer acima do topo". */
export const DUAL_REBUILD_PERCENT_DEFAULT = 1;
export const DUAL_REBUILD_PERCENT_MIN = 0.5;
export const DUAL_REBUILD_PERCENT_MAX = 50;
export const DUAL_REBUILD_MINUTES_DEFAULT = 3;
export const DUAL_REBUILD_MINUTES_MAX = 1440;
export const DUAL_HYSTERESIS_MAX_BINS = AUTO_GRID_HYSTERESIS_MAX_BINS;
export const DUAL_PERCENT_MAX_UP = 10_000;
/** The daily budget of a rule in SOL (fees, tips and the rent of new pool
 * accounts of its own moves and rebalances): the owner's, at the opening and
 * in Ajustar, as the Auto Grid's `limits.dailyBudgetSol` (same bounds). */
export const DUAL_DAILY_BUDGET_DEFAULT_SOL = "0.1";
export const DUAL_DAILY_BUDGET_MAX_SOL = 10;
/** How long a preview of the opening stays good to open from: the engine
 * refuses an older one and the panel shows it expired (engine-open-dual.ts). */
export const DUAL_OPEN_PREVIEW_MAX_AGE_MS = 120_000;
/** Why a daily budget typed or sent is not usable (pt-BR), or undefined. A
 * decimal string with a dot, above 0 and at most DUAL_DAILY_BUDGET_MAX_SOL. */
export function dualDailyBudgetProblem(value: unknown): string | undefined {
  const ok =
    typeof value === "string" &&
    value.length <= 40 &&
    /^\d+(\.\d{1,9})?$/.test(value) &&
    new Decimal(value).gt(0) &&
    new Decimal(value).lte(DUAL_DAILY_BUDGET_MAX_SOL);
  return ok
    ? undefined
    : `Orçamento diário do Auto Grid dual: um valor em SOL maior que 0 e até ${DUAL_DAILY_BUDGET_MAX_SOL}, com até 9 casas.`;
}

/** The shape of both sides (one shape for the two): the Bid-Ask, Curve or Spot
 * of the SDK, or Bid-Ask + Spot, where `bidaskPercent` of each token goes in
 * the Bid-Ask and the rest in the Spot (the repo's "Bid-Ask + Spot" is 50/50). */
export type DualShape =
  | { kind: "bidask" }
  | { kind: "curve" }
  | { kind: "spot" }
  | { kind: "mix"; bidaskPercent: number };
export const DUAL_SHAPE_KINDS = ["bidask", "curve", "spot", "mix"] as const;
export const DUAL_SHAPE_DEFAULT: DualShape = { kind: "bidask" };

export type DualDirectionSettings = {
  /** Follow the price when it leaves (or passes the trigger) this way. */
  follow: boolean;
  /** Early trigger: % of the price the price moves from the band's reference
   * (the active bin of the last opening or move) in this direction. */
  triggerPercent: number;
};
export type AutoGridDualSettings = {
  /** Width of the token X side, % above the price. */
  abovePercent: number;
  /** Width of the token Y side, % below the price. */
  belowPercent: number;
  shape: DualShape;
  up: DualDirectionSettings;
  down: DualDirectionSettings;
  /** Out the top, % above the top that moves the band, or... */
  rebuildAbovePercent: number;
  /** ...minutes above it (0 = off). */
  rebuildAboveMinutes: number;
  /** Bins; absent or 0 = off. After a move one way, the opposite trigger
   * needs this many bins more (the Auto Grid's histerese). */
  hysteresisBins?: number;
  /** The automatic rebalance INSIDE the band (auto-grid-dual-auto-rebalance.ts),
   * independent of the directions that move the band: one trigger, in % of the
   * price, for the fall and the rise from the reference. Absent = off (a rule
   * stored before it existed never starts rebalancing by itself). */
  autoRebalance?: { enabled: boolean; triggerPercent: number };
};
export const DUAL_DEFAULTS: AutoGridDualSettings = {
  abovePercent: 20,
  belowPercent: 15,
  shape: DUAL_SHAPE_DEFAULT,
  up: { follow: true, triggerPercent: 10 },
  down: { follow: true, triggerPercent: 10 },
  rebuildAbovePercent: DUAL_REBUILD_PERCENT_DEFAULT,
  rebuildAboveMinutes: DUAL_REBUILD_MINUTES_DEFAULT,
};

const ratio = (binStep: number) =>
  new Decimal(1).plus(new Decimal(binStep).div(10_000));
const EPSILON = 1e-9;

export type DualSide = "up" | "down";
const sideName = { up: "acima", down: "abaixo" } as const;

/** Bins of a side from its percent: n = ln(1 ± p) / ln(1 + binStep / 10000),
 * ROUNDED UP (the band always covers at least the percent asked; the grid of
 * bins gives up to one bin more) and never fewer than one. `up` is the token
 * X side (price × (1 + p)), `down` the token Y side (price × (1 − p), so p is
 * below 100%). */
export function dualWidthBins(
  percent: number,
  binStep: number,
  side: DualSide,
): number {
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    throw new Error("O passo da pool é desconhecido.");
  if (!(percent > 0) || (side === "down" && percent >= 100))
    throw new Error(
      side === "up"
        ? "A % acima do preço deve ser maior que 0."
        : "A % abaixo do preço deve ser maior que 0 e menor que 100.",
    );
  const factor =
    side === "up"
      ? new Decimal(1).plus(new Decimal(percent).div(100))
      : new Decimal(1).minus(new Decimal(percent).div(100));
  const n = factor.ln().abs().div(ratio(binStep).ln()).toNumber();
  return Math.max(1, Math.ceil(n - EPSILON));
}

/** The widest percent a side of `bins` bins covers in this bin step, to two
 * decimals and rounded DOWN, so that `dualWidthBins` of it is at most `bins`.
 * Above: price × r^bins − 1 (never past the percent the settings accept);
 * below: 1 − r^−bins. */
export function dualMaxPercentForBins(
  bins: number,
  binStep: number,
  side: DualSide,
) {
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    throw new Error("O passo da pool é desconhecido.");
  if (!(bins >= 1)) return 0;
  const r = ratio(binStep);
  const exact =
    side === "up" ? r.pow(bins).minus(1) : new Decimal(1).minus(r.pow(-bins));
  const cap = side === "up" ? DUAL_PERCENT_MAX_UP : 99.99;
  let percent = Math.min(
    exact.mul(100).mul(100).floor().div(100).toNumber(),
    cap,
  );
  // Rounding guard: the number returned must itself fit.
  while (percent > 0 && dualWidthBins(percent, binStep, side) > bins)
    percent = new Decimal(percent).minus(0.01).toNumber();
  return Math.max(0, percent);
}

/** The widest percent of each side when NO direction follows, in this bin
 * step: the two sides share one position (DUAL_MAX_POSITION_BINS bins in all,
 * the active bin counted below). A side wider than one transaction (130
 * bins) is opened in sequence (auto-grid-dual-opening.ts) and rebalanced in
 * blocks (auto-grid-dual-follower.ts dualRebalanceMode). `given`: the other
 * side's percent, for the most this side may take next to it (absent: the
 * other side at its least, one bin). With a direction ON the move redraws
 * the whole band in one transaction, and the WHOLE band is what has to fit
 * 130 bins: `dualMaxFollowWidths`. */
export function dualMaxWidths(
  binStep: number,
  given: { abovePercent?: number; belowPercent?: number } = {},
) {
  const other = (percent: number | undefined, side: "up" | "down") => {
    if (
      percent === undefined ||
      !Number.isFinite(percent) ||
      !(percent > 0) ||
      (side === "down" && percent >= 100) ||
      (side === "up" && percent > DUAL_PERCENT_MAX_UP)
    )
      return 1;
    return Math.max(1, dualWidthBins(percent, binStep, side));
  };
  return {
    bins: DUAL_MAX_POSITION_BINS,
    abovePercent: dualMaxPercentForBins(
      Math.max(0, DUAL_MAX_POSITION_BINS - other(given.belowPercent, "down")),
      binStep,
      "up",
    ),
    belowPercent: dualMaxPercentForBins(
      Math.max(0, DUAL_MAX_POSITION_BINS - other(given.abovePercent, "up")),
      binStep,
      "down",
    ),
  };
}

/** With a direction ON the move withdraws and deposits the whole band in ONE
 * transaction, which holds ONE_TRANSACTION_REBALANCE_MAX_BINS (130) bins in
 * all, above plus below. `evenAbovePercent` / `evenBelowPercent`: the widths
 * when the 130 bins are shared in halves (65 each); `abovePercent` is the most
 * above for the given `belowPercent` and `belowPercent` the most below for the
 * given `abovePercent` (when given). */
export function dualMaxFollowWidths(
  binStep: number,
  given: { abovePercent?: number; belowPercent?: number } = {},
) {
  const half = Math.floor(DUAL_MAX_SIDE_BINS / 2);
  const out: {
    totalBins: number;
    evenAbovePercent: number;
    evenBelowPercent: number;
    abovePercent?: number;
    belowPercent?: number;
  } = {
    totalBins: DUAL_MAX_SIDE_BINS,
    evenAbovePercent: dualMaxPercentForBins(half, binStep, "up"),
    evenBelowPercent: dualMaxPercentForBins(half, binStep, "down"),
  };
  if (given.belowPercent && given.belowPercent > 0 && given.belowPercent < 100)
    out.abovePercent = dualMaxPercentForBins(
      DUAL_MAX_SIDE_BINS - dualWidthBins(given.belowPercent, binStep, "down"),
      binStep,
      "up",
    );
  if (given.abovePercent && given.abovePercent > 0)
    out.belowPercent = dualMaxPercentForBins(
      DUAL_MAX_SIDE_BINS - dualWidthBins(given.abovePercent, binStep, "up"),
      binStep,
      "down",
    );
  return out;
}

const pct = (n: number) => new Decimal(n).toFixed(2).replace(/\.?0+$/, "");
/** "1400 bins somando os dois lados neste passo (20): no máximo 1540% acima
 * e 93,9% abaixo" (each with the other side at its least). */
export function dualMaxWidthsText(binStep: number) {
  const max = dualMaxWidths(binStep);
  return `${DUAL_MAX_POSITION_BINS} bins somando os dois lados neste passo (${binStep}): no máximo ${pct(max.abovePercent)}% acima e ${pct(max.belowPercent)}% abaixo (um lado mais largo deixa menos para o outro)`;
}

/** The two sides in bins, or why they are refused (pt-BR). */
export function dualSideBins(
  settings: Pick<AutoGridDualSettings, "abovePercent" | "belowPercent">,
  binStep: number,
):
  | { ok: true; aboveBins: number; belowBins: number }
  | { ok: false; problem: string } {
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    return { ok: false, problem: "O passo da pool é desconhecido." };
  const { abovePercent, belowPercent } = settings;
  if (!Number.isFinite(abovePercent) || !(abovePercent > 0))
    return { ok: false, problem: "A % acima do preço deve ser maior que 0." };
  if (
    !Number.isFinite(belowPercent) ||
    !(belowPercent > 0) ||
    belowPercent >= 100
  )
    return {
      ok: false,
      problem: "A % abaixo do preço deve ser maior que 0 e menor que 100.",
    };
  if (abovePercent > DUAL_PERCENT_MAX_UP)
    return {
      ok: false,
      problem: `A % acima do preço vai até ${DUAL_PERCENT_MAX_UP}%.`,
    };
  const aboveBins = dualWidthBins(abovePercent, binStep, "up");
  const belowBins = dualWidthBins(belowPercent, binStep, "down");
  // No side of its own limit: a side wider than one transaction opens in
  // sequence and is rebalanced in blocks. Both share one position.
  if (aboveBins + belowBins > DUAL_MAX_POSITION_BINS) {
    const max = dualMaxWidths(binStep, settings);
    return {
      ok: false,
      problem: `Esta faixa não cabe numa posição: ${pct(abovePercent)}% acima são ${aboveBins} bins e ${pct(belowPercent)}% abaixo são ${belowBins}, ${aboveBins + belowBins} no total, e uma posição tem até ${DUAL_MAX_POSITION_BINS} bins. Neste passo da pool (${binStep}): com ${pct(belowPercent)}% abaixo o máximo é ${pct(max.abovePercent)}% acima; com ${pct(abovePercent)}% acima o máximo é ${pct(max.belowPercent)}% abaixo. Nada foi aberto.`,
    };
  }
  return { ok: true, aboveBins, belowBins };
}

/** With any direction ON the whole band has to fit one transaction (the move
 * redraws it all at once): its TOTAL width is at most 130 bins. Refused with
 * the maximum, in pt-BR; undefined when it fits or nothing follows. */
export function dualFollowWidthProblem(
  settings: Pick<
    AutoGridDualSettings,
    "abovePercent" | "belowPercent" | "up" | "down"
  >,
  binStep: number,
): string | undefined {
  if (!settings.up?.follow && !settings.down?.follow) return undefined;
  const bins = dualSideBins(settings, binStep);
  if (!bins.ok) return bins.problem;
  const total = bins.aboveBins + bins.belowBins;
  if (total <= DUAL_MAX_SIDE_BINS) return undefined;
  const max = dualMaxFollowWidths(binStep, settings);
  return `Com o acompanhamento ligado, o mover refaz a faixa inteira numa transação, que cabe até ${DUAL_MAX_SIDE_BINS} bins no total (acima + abaixo), e esta faixa tem ${total}. Neste passo (${binStep}): com ${pct(settings.belowPercent)}% abaixo o máximo é ${pct(max.abovePercent ?? 0)}% acima; com ${pct(settings.abovePercent)}% acima o máximo é ${pct(max.belowPercent ?? 0)}% abaixo; ou ${pct(max.evenAbovePercent)}% acima e ${pct(max.evenBelowPercent)}% abaixo (metade dos bins para cada lado). Reduza a faixa, ou desligue o acompanhamento nas duas direções (aí os dois lados somam até ${DUAL_MAX_POSITION_BINS} bins; um lado mais largo que uma transação abre em sequência e rebalanceia em blocos). Nada foi feito.`;
}

/** The band drawn around `activeId`: the token Y side `[activeId - belowBins
 * + 1, activeId]` and the token X side `[activeId + 1, activeId + aboveBins]`. */
export function dualRange(
  settings: Pick<AutoGridDualSettings, "abovePercent" | "belowPercent">,
  binStep: number,
  activeId: number,
) {
  const bins = dualSideBins(settings, binStep);
  if (!bins.ok) throw new Error(bins.problem);
  const minBin = activeId - bins.belowBins + 1;
  const maxBin = activeId + bins.aboveBins;
  if (minBin < -443636 || maxBin > 443636)
    throw new Error(
      "A faixa do Auto Grid dual ultrapassa os limites do protocolo.",
    );
  return {
    minBin,
    maxBin,
    aboveBins: bins.aboveBins,
    belowBins: bins.belowBins,
    width: bins.aboveBins + bins.belowBins,
  };
}

/** Why these settings are refused for this pool (pt-BR), or undefined. */
export function dualSettingsProblem(
  s: AutoGridDualSettings,
  binStep: number,
): string | undefined {
  const bins = dualSideBins(s, binStep);
  if (!bins.ok) return bins.problem;
  const follow = dualFollowWidthProblem(s, binStep);
  if (follow) return follow;
  const shape = dualShapeProblem(s.shape);
  if (shape) return shape;
  for (const side of ["up", "down"] as const) {
    const d = s[side];
    if (typeof d?.follow !== "boolean")
      return `Acompanhar para ${sideName[side]}: ligado ou desligado.`;
    const max =
      side === "up"
        ? DUAL_TRIGGER_MAX_PERCENT_UP
        : DUAL_TRIGGER_MAX_PERCENT_DOWN;
    if (
      !Number.isFinite(d.triggerPercent) ||
      d.triggerPercent < DUAL_TRIGGER_MIN_PERCENT ||
      d.triggerPercent > max
    )
      return `O gatilho para ${sideName[side]} vai de ${DUAL_TRIGGER_MIN_PERCENT}% a ${max}% do preço.`;
  }
  if (
    !Number.isFinite(s.rebuildAbovePercent) ||
    s.rebuildAbovePercent < DUAL_REBUILD_PERCENT_MIN ||
    s.rebuildAbovePercent > DUAL_REBUILD_PERCENT_MAX
  )
    return `Mover ao sair por cima: de ${DUAL_REBUILD_PERCENT_MIN}% a ${DUAL_REBUILD_PERCENT_MAX}% acima do topo.`;
  if (
    !Number.isInteger(s.rebuildAboveMinutes) ||
    s.rebuildAboveMinutes < 0 ||
    s.rebuildAboveMinutes > DUAL_REBUILD_MINUTES_MAX
  )
    return `Mover ao sair por cima: de 0 a ${DUAL_REBUILD_MINUTES_MAX} minutos acima do topo (0 desliga).`;
  if (
    s.hysteresisBins !== undefined &&
    (!Number.isInteger(s.hysteresisBins) ||
      s.hysteresisBins < 0 ||
      s.hysteresisBins > DUAL_HYSTERESIS_MAX_BINS)
  )
    return `Histerese: de 0 a ${DUAL_HYSTERESIS_MAX_BINS} bins (0 desliga).`;
  return dualAutoRebalanceProblem(s, binStep);
}

export function dualShapeProblem(shape: DualShape): string | undefined {
  if (!shape || !DUAL_SHAPE_KINDS.includes(shape.kind))
    return "Forma inválida: Bid-Ask, Curve, Spot ou Bid-Ask + Spot.";
  if (
    shape.kind === "mix" &&
    !(
      Number.isInteger(shape.bidaskPercent) &&
      shape.bidaskPercent >= 1 &&
      shape.bidaskPercent <= 99
    )
  )
    return "Bid-Ask + Spot: a % do Bid-Ask é um número inteiro de 1 a 99 (o resto vai no Spot).";
  return undefined;
}

/** The label of the shape for the operation (`strategy`): the mix is the
 * repo's "bidask-spot" (its exact split comes with the settings). */
export const dualStrategyOf = (shape: DualShape): Strategy =>
  shape.kind === "mix" ? "bidask-spot" : shape.kind;

export const dualShapeText = (shape: DualShape) =>
  shape.kind === "mix"
    ? `Bid-Ask ${shape.bidaskPercent}% + Spot ${100 - shape.bidaskPercent}%`
    : shape.kind === "bidask"
      ? "Bid-Ask"
      : shape.kind === "curve"
        ? "Curve"
        : "Spot";

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

export type DualTrigger = { downBin?: number; upBin?: number };
/** The bins of the early triggers from the reference bin: the rise to the bin
 * at or ABOVE `ref × (1 + t)` and the fall to the bin at or BELOW
 * `ref × (1 − t)` (never before the owner's number, as the Auto Grid's
 * price trigger). A direction that is OFF has no trigger. */
export function dualTriggerBins(
  referenceBin: number,
  binStep: number,
  settings: Pick<AutoGridDualSettings, "up" | "down">,
): DualTrigger {
  const ln = (x: Decimal) => x.ln().div(ratio(binStep).ln()).toNumber();
  const out: DualTrigger = {};
  if (settings.up.follow) {
    const t = new Decimal(
      Math.max(settings.up.triggerPercent, DUAL_TRIGGER_MIN_PERCENT),
    ).div(100);
    out.upBin = Math.max(
      referenceBin + 1,
      referenceBin + Math.ceil(ln(new Decimal(1).plus(t)) - EPSILON),
    );
  }
  if (settings.down.follow) {
    const t = new Decimal(
      Math.max(settings.down.triggerPercent, DUAL_TRIGGER_MIN_PERCENT),
    ).div(100);
    out.downBin = Math.min(
      referenceBin - 1,
      referenceBin + Math.floor(ln(new Decimal(1).minus(t)) + EPSILON),
    );
  }
  return out;
}

/** The trigger with the hysteresis (the Auto Grid's own function) applied
 * against the band: after a move "down" the "up" trigger is that many bins
 * further, and the reverse. */
export function dualTriggerFor(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: AutoGridDualSettings,
  binStep: number,
): DualTrigger {
  return autoGridHysteresis(
    dualTriggerBins(view.referenceBin, binStep, settings),
    view,
    { hysteresisBins: autoGridHysteresisBins(settings) },
    view.lastDirection,
  );
}

// ---------------------------------------------------------------------------
// Marks and the rule
// ---------------------------------------------------------------------------

/** "Wait for the next real movement":
 * written for a side when it must not act again on this band by the
 * price alone, i.e. when the owner turns that direction ON while the price
 * is already out that side, or when a move on that side was found to change
 * nothing. The price coming back inside and going out again does NOT clear
 * it; only a REAL movement that landed (a move or a rebalance), a change of
 * the settings or the owner resuming the rule does (`dualAfterMovement`). */
export type DualMark = {
  side: DualSide;
  minBin: number;
  maxBin: number;
  at: string;
};

export type DualRuleState =
  | "arming"
  | "watching"
  | "moving"
  | "paused"
  | "ended";

/** The rule, stored in the `auto-grid-dual` collection (auto-grid-dual-store.ts).
 * Its fields repeat the names the Auto Grid's follower uses for the same idea
 * (`lastMoveAt`, `refusedAt`, `refusedSends`, `halfRebalance`, `minBin`,
 * `maxBin`), so the shared pure helpers read it as they read that one. */
export type AutoGridDualRule = {
  id: string;
  quote?: Exclude<Quote, "SOL">;
  network: string;
  wallet: string;
  pool: string;
  position: string;
  mintX: string;
  mintY: string;
  settings: AutoGridDualSettings;
  state: DualRuleState;
  /** The band as the position has it (bins). */
  minBin: number;
  maxBin: number;
  /** The active bin of the last opening or move: the triggers' reference. */
  referenceBin: number;
  /** Direction of the last move, for the hysteresis. */
  lastDirection?: AutoGridDirection;
  /** When the price was first seen above the top (the minutes' clock). */
  aboveSince?: number;
  /** When it was last seen there. A gap longer than DUAL_ABOVE_BLIND_MS
   * (the engine stopped, the RPC out, the vault locked) starts the clock
   * again: nobody knows where the price was meanwhile. */
  aboveSeenAt?: number;
  mark?: DualMark;
  /** The FIXED mark of the opening (auto-grid-dual-opened.ts): the active bin
   * the position was opened at, its price (the pool's, Y per X) and when.
   * Written once; no rebalance, move, adjustment or resume rewrites them.
   * Absent on a rule opened before they existed until the engine recovers
   * them from the opening operation (never invented). */
  openedBin?: number;
  openedPrice?: number;
  openedAt?: string;
  /** The side the opening left EMPTY:
   * "x" = only the token Y was given, "y" = only the token X. Fixed as the
   * mark of the opening; the screens warn with it that the automatic
   * rebalance spreads the token into the empty side too. Absent: both sides,
   * or a rule opened before it existed. */
  openedEmptySide?: "x" | "y";
  /** The shape the AUTOMATIC rebalance redeposits in: the opening's until the
   * owner rebalances by hand in another one (or adjusts it). Absent = the
   * settings' shape (`dualCurrentShape`). */
  currentShape?: DualShape;
  /** Automatic rebalances that landed, and the last automatic look's outcome
   * ("sent": a rebalance was launched; "already-shaped": nothing relevant to
   * move, nothing sent; "leftover": the shape would leave more than 0.1% of
   * a token out of the position, or the SDK could not build it, deferred).
   * "budget" and "too-large" are only read back from rules stored before
   * this: the daily budget and a side too large now pause the rule. */
  autoRebalances?: number;
  lastAuto?: {
    at: string;
    bin: number;
    /** The reference the look was made from: a new reference is a new
     * episode (one notice per episode). */
    ref?: number;
    outcome: "sent" | "already-shaped" | "budget" | "too-large" | "leftover";
  };
  /** An independent side of a rebalance or an opening that landed alone:
   * the follower finishes what is missing until it is whole (`dualHalfRedoDue`;
   * `tries` only counts the attempts). `buildRefusedSince`/`buildRefusals`:
   * the run of attempts to finish it whose plan was refused before anything
   * reached the chain (the RPC failing and a refusal by the price at a new
   * active bin, the market moving, do not count); a run that lasted
   * DUAL_HALF_STUCK_MS lets go of the half. `priceRefusedBin`: the active bin
   * of the last refusal by the price, which a repeat at it counts. */
  halfRebalance?: {
    since: string;
    tries: number;
    buildRefusedSince?: string;
    buildRefusals?: number;
    priceRefusedBin?: number;
  };
  /** The run of the rule's paid sends that did not land whole (refused or
   * failed on chain, or a rebalance in two sides of which one side landed),
   * none landing between: the Auto Grid's brake (`gridUnlandedRun`)
   * pauses the rule at GRID_UNLANDED_PAUSE_AT or after
   * GRID_UNLANDED_WINDOW_MS. A landing and the owner's Retomar clear it. */
  unlandedRun?: { since: string; last: string; count: number; half?: true };
  halfAdoptChecked?: true;
  /** What the owner asked while an operation of the rule was in flight:
   * applied once it settled, before anything else is launched (nothing in
   * flight is cancelled). `pause`: "Pausar"; `settings`: "Ajustar", validated
   * when asked (`dualSettingsPatch`, `dualRequestedPatch`). */
  requested?: { at: string; pause?: true; settings?: DualSettingsChange };
  openingOperation?: string;
  pendingOperation?: string;
  /** What the pending operation is. */
  pendingKind?: "move" | "rebalance";
  moves: number;
  rebalances: number;
  lastMoveAt?: string;
  /** The last send the price refused (6003/6004) and how many in a row. */
  refusedAt?: string;
  refusedSends?: number;
  /** Do not act before (ms), whatever the price says. */
  retryAfter?: number;
  /** Failures in a row that are not the price: the backoff grows with them
   * (to 120 s, the Auto Grid's), the rule never pauses for them. */
  failures?: number;
  /** The same move or rebalance refused in a row by the size or the compute
   * limit of one transaction: the third pauses the rule (the Auto Grid's
   * FOLLOW_TOO_LARGE_PAUSE_AT). */
  tooLargeRefusals?: number;
  /** When the last of them was Meteora's minimum liquidity (6068) instead
   * (ms): it counts apart from the size, and not after ten minutes. */
  belowMinimumAt?: number;
  /** The one redistribution in the same band with the price OUT of it on a
   * side whose direction is OFF:
   * written when its operation is linked; only a real movement that landed,
   * a change of the settings or the owner resuming rearms it. */
  outRedistributed?: DualMark;
  /** A rebalance of the rule in blocks (a band, or a side of it, wider than
   * one transaction: one profile over the whole band, block after block, by
   * the shared episode of reshape-episode.ts) that is not over: its plan
   * operation. Kept until it ends (every block landed) or is cancelled
   * (the owner, an exit of his): meanwhile nothing else of the rule is
   * launched, a stop of it (its caps, a restart) is resumed by the follower
   * (`resumes`, at most DUAL_BLOCKS_RESUME_PAUSE_AT in a row before the rule
   * pauses with what is in the wallet), and the owner's Retomar goes on with
   * it. What a block handed to the wallet is never left there. */
  blocksEpisode?: { operation: string; resumes: number };
  budgetReservations?: { operationId: string; day: string; lamports: string }[];
  dailyBudgetSol: string;
  priorityFeeLamports: number;
  slippageBps: number;
  message: string;
  endedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** A validated change of "Ajustar": only the settings the owner changed
 * (each a whole field: a direction, the automatic rebalance; a hysteresis
 * turned off is 0), the current shape he picked and the daily budget
 * (absent: as they are). Applied over the rule's settings as they are when
 * it is applied, so an older request never undoes a later switch. */
export type DualSettingsChange = {
  settings: Partial<AutoGridDualSettings>;
  currentShape?: DualShape;
  dailyBudgetSol?: string;
};

export const dualRuleId = (wallet: string, position: string) =>
  `${wallet}:${position}`;

/** What an operation of the Auto Grid dual carries (`OperationInput.
 * autoGridDual`, written by the server only; no public schema accepts it):
 * the opening with its settings, or the rule's own move or rebalance. */
export type DualOperationInput =
  | {
      kind: "open";
      settings: AutoGridDualSettings;
      /** The rule's daily budget in SOL (absent: the default). */
      dailyBudgetSol?: string;
    }
  | { kind: "move"; ruleId: string; direction: DualSide }
  | {
      kind: "rebalance";
      ruleId: string;
      /** The shape of the redeposit (the opening's by default). */
      shape: DualShape;
      /** The owner's "Rebalancear agora": the price need not ask. */
      now?: true;
      /** With `now`: the active bin of the preview the owner confirmed. The
       * build (and its rebuild before signing) refuses a price that moved
       * past the drift limit from it. */
      at?: number;
      /** The follower finishing a rebalance one side of which stayed undone. */
      finishHalf?: true;
      /** The follower's OWN automatic rebalance: built (and rebuilt before
       * signing) only while the trigger is reached at the price it is built
       * on, and only when it would move something. */
      auto?: true;
      /** With `auto`: the one redistribution with the price out of the band
       * on this side (its direction OFF), in the same band, no swap. */
      outOfBand?: DualSide;
    };

/** What `dualDecision` reads of a rule. */
export type DualView = Pick<
  AutoGridDualRule,
  | "minBin"
  | "maxBin"
  | "referenceBin"
  | "lastDirection"
  | "aboveSince"
  | "aboveSeenAt"
  | "mark"
>;
/** The clock above the top survives a gap between two sightings up to this
 * long (the Auto Grid's own, FOLLOW_OUT_BLIND_MS); the follower writes a
 * sighting at most every DUAL_ABOVE_SEEN_EVERY_MS. */
export const DUAL_ABOVE_BLIND_MS = FOLLOW_OUT_BLIND_MS;
export const DUAL_ABOVE_SEEN_EVERY_MS = 60_000;

export type DualDecision =
  /** Nothing to do. `why`: "inside" (no trigger yet), "off" (the direction
   * is OFF), "marked" (waiting for a real movement), "min-bins" (the price
   * is out by less than DUAL_MIN_OUT_BINS, or the new band would lead the old
   * by less than DUAL_MIN_SHIFT_BINS). */
  | { kind: "wait"; why: "inside" | "off" | "marked" | "min-bins" }
  /** Above the top, not yet: the minutes' clock runs from `since`. */
  | { kind: "above"; since: number }
  | {
      kind: "move";
      direction: DualSide;
      /** "trigger": the early trigger; "out": below the bottom; "percent" and
       * "time": above the top, by the percent or by the minutes. */
      reason: "trigger" | "out" | "percent" | "time";
    };

const marked = (view: DualView, side: DualSide) =>
  !!view.mark &&
  view.mark.side === side &&
  view.mark.minBin === view.minBin &&
  view.mark.maxBin === view.maxBin;

/** What the follower does now, from the active bin. Moves go to a band
 * around the new price (`dualRange`) with the same percents, in the
 * directions that are ON only; the Auto Grid's guards hold: the price at
 * least DUAL_MIN_OUT_BINS outside the band when it moves by leaving it, and
 * the new band's leading edge at least DUAL_MIN_SHIFT_BINS beyond the old
 * one's. */
export function dualDecision(
  view: DualView,
  settings: AutoGridDualSettings,
  activeId: number,
  binStep: number,
  now: number,
): DualDecision {
  const trigger = dualTriggerFor(view, settings, binStep);
  const range = dualRange(settings, binStep, activeId);
  const shiftOk = (side: DualSide) =>
    side === "up"
      ? range.maxBin - view.maxBin >= DUAL_MIN_SHIFT_BINS
      : view.minBin - range.minBin >= DUAL_MIN_SHIFT_BINS;
  if (activeId > view.maxBin) {
    if (!settings.up.follow) return { kind: "wait", why: "off" };
    if (marked(view, "up")) return { kind: "wait", why: "marked" };
    const out = activeId - view.maxBin;
    if (out < DUAL_MIN_OUT_BINS) return { kind: "wait", why: "min-bins" };
    if (!shiftOk("up")) return { kind: "wait", why: "min-bins" };
    if (trigger.upBin !== undefined && activeId >= trigger.upBin)
      return { kind: "move", direction: "up", reason: "trigger" };
    // The top's price is the upper edge of maxBin (the next bin's price).
    const rise = ratio(binStep).pow(activeId - (view.maxBin + 1));
    if (rise.gte(new Decimal(100).plus(settings.rebuildAbovePercent).div(100)))
      return { kind: "move", direction: "up", reason: "percent" };
    // The owner's minutes are minutes the price was SEEN above. After a
    // stretch nobody watched (the engine stopped for two hours, the RPC
    // out) the price may have come back and left again: the clock starts
    // over instead of moving the band on the first reading. A rule written
    // before the sightings existed keeps its clock. (A move by this clock
    // that waits to be sent is watched too: the follower keeps the
    // sighting fresh while it waits.)
    const since =
      view.aboveSince !== undefined &&
      (view.aboveSeenAt === undefined ||
        now - view.aboveSeenAt <= DUAL_ABOVE_BLIND_MS)
        ? view.aboveSince
        : now;
    if (
      settings.rebuildAboveMinutes > 0 &&
      now - since >= settings.rebuildAboveMinutes * 60_000
    )
      return { kind: "move", direction: "up", reason: "time" };
    return { kind: "above", since };
  }
  if (activeId < view.minBin) {
    if (!settings.down.follow) return { kind: "wait", why: "off" };
    if (marked(view, "down")) return { kind: "wait", why: "marked" };
    if (view.minBin - activeId < DUAL_MIN_OUT_BINS)
      return { kind: "wait", why: "min-bins" };
    if (!shiftOk("down")) return { kind: "wait", why: "min-bins" };
    return { kind: "move", direction: "down", reason: "out" };
  }
  // Inside the band: only the early triggers.
  if (trigger.upBin !== undefined && activeId >= trigger.upBin) {
    if (marked(view, "up")) return { kind: "wait", why: "marked" };
    return shiftOk("up")
      ? { kind: "move", direction: "up", reason: "trigger" }
      : { kind: "wait", why: "min-bins" };
  }
  if (trigger.downBin !== undefined && activeId <= trigger.downBin) {
    if (marked(view, "down")) return { kind: "wait", why: "marked" };
    return shiftOk("down")
      ? { kind: "move", direction: "down", reason: "trigger" }
      : { kind: "wait", why: "min-bins" };
  }
  return {
    kind: "wait",
    why:
      (activeId > view.referenceBin && !settings.up.follow) ||
      (activeId < view.referenceBin && !settings.down.follow)
        ? "off"
        : "inside",
  };
}

/** The price just left the band (or passed a trigger) in `direction` and the
 * move was found to change nothing: the side waits for a real movement. */
export const dualMarkSide = (
  rule: Pick<AutoGridDualRule, "minBin" | "maxBin">,
  side: DualSide,
  at: string,
): DualMark => ({ side, minBin: rule.minBin, maxBin: rule.maxBin, at });

/** The owner turns a direction ON or OFF (no capital moves, nothing is
 * closed). Turning it ON while the price is already out that side waits for
 * the next trigger: the side is marked (a real movement clears the mark).
 * Turning it OFF drops that side's mark and clock. */
export function dualSetDirection(
  rule: Pick<
    AutoGridDualRule,
    "settings" | "minBin" | "maxBin" | "mark" | "aboveSince"
  >,
  side: DualSide,
  follow: boolean,
  activeId: number | undefined,
  at: string,
): Pick<AutoGridDualRule, "settings" | "mark" | "aboveSince"> {
  const settings: AutoGridDualSettings = {
    ...rule.settings,
    [side]: { ...rule.settings[side], follow },
  };
  const keepMark = rule.mark && rule.mark.side !== side ? rule.mark : undefined;
  const out =
    activeId !== undefined &&
    (side === "up" ? activeId > rule.maxBin : activeId < rule.minBin);
  return {
    settings,
    mark: follow && out ? dualMarkSide(rule, side, at) : keepMark,
    aboveSince: side === "up" ? undefined : rule.aboveSince,
  };
}

/** What a real movement that landed (a move, a rebalance) clears: the marks,
 * the half rebalance, the clock, the refusals and the run of paid sends that
 * did not land. */
export const dualAfterMovement = () => ({
  mark: undefined,
  outRedistributed: undefined,
  halfRebalance: undefined,
  aboveSince: undefined,
  refusedAt: undefined,
  refusedSends: undefined,
  retryAfter: undefined,
  tooLargeRefusals: undefined,
  unlandedRun: undefined,
});

export const dualHalfRedoDue = (
  rule: Pick<AutoGridDualRule, "halfRebalance" | "minBin" | "maxBin">,
  activeId: number,
) => !!rule.halfRebalance && activeId >= rule.minBin && activeId <= rule.maxBin;

/** The rule's trigger bins and the move of the price to each, for the cards. */
export function dualTriggerSummary(
  rule: DualView & { settings: AutoGridDualSettings },
  binStep: number,
) {
  const t = dualTriggerFor(rule, rule.settings, binStep);
  const r = ratio(binStep);
  return {
    ...t,
    upPercent:
      t.upBin !== undefined
        ? r
            .pow(t.upBin - rule.referenceBin)
            .minus(1)
            .mul(100)
            .toNumber()
        : undefined,
    downPercent:
      t.downBin !== undefined
        ? new Decimal(1)
            .minus(r.pow(t.downBin - rule.referenceBin))
            .mul(100)
            .toNumber()
        : undefined,
  };
}

// ---------------------------------------------------------------------------
// SOL kept by an opening (for the panel's "máx")
// ---------------------------------------------------------------------------

/** The SOL the wallet keeps after an opening (the same reserve the engine
 * checks: usdc-limits.ts), in SOL. */
export const dualSolReserveSol = () => usdcSolReserveLamports / 1e9;

/** A conservative ESTIMATE, in SOL, of what an opening of `totalBins` bins
 * costs besides the deposit: the rent of the position and of bin arrays the
 * band may need (the position's is returned when it closes), fees and tips.
 * Only for the panel's "máx" to leave room; the engine's dry run and its own
 * check after the plan (`dualSolAfterPlanProblem`) are the authority. */
export const dualOpeningAllowanceSol = (totalBins: number) =>
  0.03 + 0.0008 * Math.max(1, Math.min(totalBins, DUAL_MAX_POSITION_BINS));
