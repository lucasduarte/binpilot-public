import Decimal from "decimal.js";
import {
  AUTO_GRID_MIN_MOVE_PERCENT,
  AUTO_GRID_TRIGGER_MIN_BINS,
  AUTO_GRID_WIDTH_MIN,
  autoGridDirectionAfter,
  autoGridHysteresis,
  autoGridHysteresisBins,
  type AutoGridDirection,
} from "./auto-grid-policy";
import type { ReshapePreviewBin } from "./position-reshape";
import type {
  AutoGridDualRule,
  AutoGridDualSettings,
  DualShape,
  DualSide,
  DualView,
} from "./auto-grid-dual-policy";

/** The AUTOMATIC rebalance of the Auto Grid dual, INSIDE the band: what the
 * Auto Grid does when its trigger hits ("Redistribuir ... mantendo a faixa e o
 * endereço da posição"), in the dual's own code and fields. It is independent
 * of the directions that move the band ("Acompanhar para cima/baixo"): the
 * rebalance acts only with the price inside the band; outside it the move is
 * the one that acts (when its direction is ON), otherwise nothing is done.
 *
 * - One trigger for both ways, in % of the price: the price walks X% from the
 *   reference (`referenceBin`: the active bin of the last opening, move or
 *   rebalance, the Auto Grid's `lastBin`) down OR up, and the band is
 *   rebalanced. Afterwards the reference is the new price, so the price coming
 *   back and leaving again does not repeat the rebalance until it has walked X%
 *   from the new reference.
 * - Action: withdraw 100% and redeposit in the SAME band (same bins, same
 *   position address) in the CURRENT shape, with what the position holds, no
 *   swap. One transaction up to 130 bins, two independent ones (`sides`, one
 *   per side) for a wider band whose sides fit one each, and blocks (one
 *   profile over the whole band, block after block) otherwise.
 * - A position that is already in the shape (nothing relevant would move) is
 *   not sent and counts as handled.
 *
 * Pure: no network, no store. */

export type DualAutoRebalance = { enabled: boolean; triggerPercent: number };
export const DUAL_AUTO_REBALANCE_DEFAULT: DualAutoRebalance = {
  enabled: true,
  triggerPercent: 10,
};
/** The least trigger is the Auto Grid's minimum move; the most is below 100%
 * (a fall of 100% does not exist). */
export const DUAL_AUTO_TRIGGER_MIN_PERCENT = AUTO_GRID_MIN_MOVE_PERCENT;
export const DUAL_AUTO_TRIGGER_MAX_PERCENT = 99;
/** A rebalance that would move less than this share of a token (basis points:
 * 0.5%) between bins is not worth a transaction. */
export const DUAL_ALREADY_SHAPED_BPS = 50;

const EPSILON = 1e-9;
const ratio = (binStep: number) =>
  new Decimal(1).plus(new Decimal(binStep).div(10_000));
const pct = (n: number) => new Decimal(n).toFixed(2).replace(/\.?0+$/, "");

/** The setting of a rule, `enabled: false` when it has none. */
export const dualAutoRebalanceOf = (
  settings: Pick<AutoGridDualSettings, "autoRebalance">,
): DualAutoRebalance =>
  settings.autoRebalance ?? {
    enabled: false,
    triggerPercent: DUAL_AUTO_REBALANCE_DEFAULT.triggerPercent,
  };
export const dualAutoRebalanceOn = (
  settings: Pick<AutoGridDualSettings, "autoRebalance">,
) => settings.autoRebalance?.enabled === true;

/** The shape the automatic rebalance redeposits in: the rule's current shape,
 * the settings' (the opening's) until one was set. */
export const dualCurrentShape = (
  rule: Pick<AutoGridDualRule, "currentShape" | "settings">,
): DualShape => rule.currentShape ?? rule.settings.shape;

/** "Rebalanceamento automático ligado · gatilho 10%". */
export const dualAutoRebalanceText = (
  settings: Pick<AutoGridDualSettings, "autoRebalance">,
) =>
  dualAutoRebalanceOn(settings)
    ? `Rebalanceamento automático ligado · gatilho ${pct(settings.autoRebalance!.triggerPercent)}%`
    : "Rebalanceamento automático desligado";

/** The trigger bins from the reference: the fall to the bin at or BELOW
 * `ref × (1 − t)` and the rise to the bin at or ABOVE `ref × (1 + t)` (never
 * before the owner's number, as the Auto Grid's price trigger), at least one
 * bin away. */
export function dualRebalanceTriggerBins(
  referenceBin: number,
  binStep: number,
  triggerPercent: number,
) {
  const ln = (x: Decimal) => x.ln().div(ratio(binStep).ln()).toNumber();
  const t = new Decimal(
    Math.max(triggerPercent, DUAL_AUTO_TRIGGER_MIN_PERCENT),
  ).div(100);
  return {
    upBin: Math.max(
      referenceBin + 1,
      referenceBin + Math.ceil(ln(new Decimal(1).plus(t)) - EPSILON),
    ),
    downBin: Math.min(
      referenceBin - 1,
      referenceBin + Math.floor(ln(new Decimal(1).minus(t)) + EPSILON),
    ),
  };
}

/** The same with the hysteresis (the Auto Grid's own function) against the
 * band, after a rebalance or move in a direction. */
export function dualRebalanceTriggerFor(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "hysteresisBins">,
  binStep: number,
) {
  const auto = dualAutoRebalanceOf(settings);
  return autoGridHysteresis(
    dualRebalanceTriggerBins(view.referenceBin, binStep, auto.triggerPercent),
    view,
    { hysteresisBins: autoGridHysteresisBins(settings) },
    view.lastDirection,
  );
}

/** The trigger bins of the automatic rebalance (`dualRebalanceTriggerFor`,
 * the chart's own) with the real move of the price from the reference to
 * each, in % (positive both ways): what the panel and the bot say. */
export type DualTriggerView = {
  downBin?: number;
  upBin?: number;
  downPercent?: number;
  upPercent?: number;
};
export function dualRebalanceTriggerView(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "hysteresisBins">,
  binStep: number,
): DualTriggerView {
  const t = dualRebalanceTriggerFor(view, settings, binStep);
  const r = ratio(binStep);
  return {
    ...(t.downBin !== undefined
      ? {
          downBin: t.downBin,
          downPercent: new Decimal(1)
            .minus(r.pow(t.downBin - view.referenceBin))
            .mul(100)
            .toNumber(),
        }
      : {}),
    ...(t.upBin !== undefined
      ? {
          upBin: t.upBin,
          upPercent: r
            .pow(t.upBin - view.referenceBin)
            .minus(1)
            .mul(100)
            .toNumber(),
        }
      : {}),
  };
}
const oneDecimal = (n: number) => n.toFixed(1);
/** A trigger bin the automatic rebalance can act at: inside the band (out of
 * it the move acts, or the one redistribution out of the band). */
const insideBand = (
  view: Pick<DualView, "minBin" | "maxBin">,
  bin: number | undefined,
): bin is number =>
  bin !== undefined && bin >= view.minBin && bin <= view.maxBin;
/** "rebalanceia no bin 90 (−10,1%) na queda ou no bin 110 (+10,0%) na alta"
 * (the Auto Grid's "Vigiando" words): only the trigger bins inside the band,
 * where it acts, or "nenhum gatilho de rebalanceamento cabe dentro da faixa"
 * when none is. Undefined while the automatic rebalance is OFF or the pool
 * step is not known. */
export function dualRebalanceTriggerText(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "hysteresisBins">,
  binStep: number | undefined,
): string | undefined {
  if (
    !dualAutoRebalanceOn(settings) ||
    binStep === undefined ||
    !(Number.isSafeInteger(binStep) && binStep > 0) ||
    !Number.isSafeInteger(view.referenceBin)
  )
    return undefined;
  const t = dualRebalanceTriggerView(view, settings, binStep);
  const parts = [
    insideBand(view, t.downBin)
      ? `bin ${t.downBin} (−${oneDecimal(t.downPercent ?? 0)}%) na queda`
      : undefined,
    insideBand(view, t.upBin)
      ? `bin ${t.upBin} (+${oneDecimal(t.upPercent ?? 0)}%) na alta`
      : undefined,
  ].filter(Boolean);
  return parts.length
    ? `rebalanceia no ${parts.join(" ou no ")}`
    : "nenhum gatilho de rebalanceamento cabe dentro da faixa";
}
/** "↓ bin 90 ↑ bin 110": the next trigger bins in the bot's card (the Auto
 * Grid's "· ↓ bin N ↑ bin M"), only those inside the band; undefined when
 * there is none to say. */
export function dualRebalanceTriggerShort(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "hysteresisBins">,
  binStep: number | undefined,
): string | undefined {
  if (
    !dualAutoRebalanceOn(settings) ||
    binStep === undefined ||
    !(Number.isSafeInteger(binStep) && binStep > 0) ||
    !Number.isSafeInteger(view.referenceBin)
  )
    return undefined;
  const t = dualRebalanceTriggerFor(view, settings, binStep);
  const parts = [
    insideBand(view, t.downBin) ? `↓ bin ${t.downBin}` : undefined,
    insideBand(view, t.upBin) ? `↑ bin ${t.upBin}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

/** The notes the settings form shows ahead of time for the trigger of the
 * automatic rebalance in this pool (the Auto Grid's "o menor gatilho é X%",
 * "nenhum gatilho de 1% a 4%" and the bins of the trigger typed): pt-BR,
 * never blocking (the refusal is `dualAutoRebalanceProblem`'s). */
export function dualAutoTriggerNotes(
  triggerPercent: number | undefined,
  binStep: number,
): string[] {
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return [];
  const notes: string[] = [];
  const smallest = dualAutoMinTrigger(binStep);
  if (smallest === undefined)
    notes.push(
      `Neste passo (${binStep}) nenhum gatilho de 1% a 4% vale ${AUTO_GRID_TRIGGER_MIN_BINS} bins: use ${AUTO_GRID_WIDTH_MIN}% ou mais.`,
    );
  else if (smallest > 1)
    notes.push(
      `Neste passo (${binStep}) o menor gatilho é ${smallest}%: abaixo disso ele valeria menos de ${AUTO_GRID_TRIGGER_MIN_BINS} bins.`,
    );
  if (
    triggerPercent !== undefined &&
    Number.isFinite(triggerPercent) &&
    triggerPercent >= DUAL_AUTO_TRIGGER_MIN_PERCENT &&
    triggerPercent <= DUAL_AUTO_TRIGGER_MAX_PERCENT
  ) {
    const size = dualRebalanceTriggerSize(binStep, triggerPercent);
    if (size.min >= AUTO_GRID_TRIGGER_MIN_BINS)
      notes.push(
        size.fall === size.rise
          ? `Neste passo (${binStep}) o gatilho de ${pct(triggerPercent)}% vale ${size.fall} bins para cair e os mesmos ${size.rise} para subir.`
          : `Neste passo (${binStep}) o gatilho de ${pct(triggerPercent)}% vale ${size.fall} bins para cair e ${size.rise} para subir (o preço em % anda mais bins na queda).`,
      );
  }
  return notes;
}

/** The warning of a dual of a single token with the automatic rebalance ON
 * (pt-BR): the rebalance inside the band and the one redistribution out of
 * it spread the token over the band from the price of THEN, the side opened
 * empty included, e.g. a sell ladder of token X above the price gets token X
 * BELOW the opening price (selling below the owner's target). `empty` is the
 * side left empty ("y": only X given). */
export function dualOneSideAutoWarning(
  empty: "x" | "y",
  pool: { x: { symbol: string }; y: { symbol: string } },
): string {
  const given = empty === "y" ? pool.x.symbol : pool.y.symbol;
  const what =
    empty === "y"
      ? `uma escada de venda de ${given} acima do preço passa a ter ${given} ABAIXO do preço de abertura, ou seja, vender abaixo do seu alvo`
      : `uma escada de compra em ${given} abaixo do preço passa a ter ${given} ACIMA do preço de abertura, ou seja, comprar acima do seu alvo`;
  return `⚠️ Posição de um lado só com Rebalancear automático ligado: o rebalanceamento dentro da faixa (e a redistribuição única quando o preço sai por um lado sem acompanhar) espalha o ${given} pela faixa a partir do preço daquele momento, inclusive no lado que abriu vazio: ${what}. Na abertura de um lado só ele vem desligado; ligue só se quiser isso.`;
}

/** Said under the box while it is OFF on a dual of a single token. */
export const DUAL_ONE_SIDE_AUTO_OFF_NOTE =
  "Posição de um lado só: o Rebalancear automático vem desligado, porque ligado ele espalharia o token também pelo lado que abriu vazio (do outro lado do preço de abertura). Ligue só se quiser isso.";

/** How many bins the trigger is, each way, in this bin step. */
export function dualRebalanceTriggerSize(
  binStep: number,
  triggerPercent: number,
) {
  const t = dualRebalanceTriggerBins(0, binStep, triggerPercent);
  const fall = -t.downBin;
  const rise = t.upBin;
  return { fall, rise, min: Math.min(fall, rise) };
}

/** The smallest trigger (1-4%) a pool's bins hold, or undefined when none. */
export function dualAutoMinTrigger(binStep: number) {
  return [1, 2, 3, 4].find(
    (t) =>
      dualRebalanceTriggerSize(binStep, t).min >= AUTO_GRID_TRIGGER_MIN_BINS,
  );
}

/** Why this setting is refused (pt-BR), or undefined. Only the shape is judged
 * when it is OFF; ON, it has to be coherent with the band (the trigger no
 * wider than the narrower side: the price would leave the band first) and with
 * the pool (a trigger under 5% needs at least AUTO_GRID_TRIGGER_MIN_BINS bins
 * on its shorter way, the Auto Grid's rule for its small triggers). */
export function dualAutoRebalanceProblem(
  s: Pick<
    AutoGridDualSettings,
    "abovePercent" | "belowPercent" | "autoRebalance"
  >,
  binStep: number,
): string | undefined {
  const a = s.autoRebalance;
  if (a === undefined) return undefined;
  if (typeof a !== "object" || a === null || typeof a.enabled !== "boolean")
    return "Rebalanceamento automático: ligado ou desligado.";
  if (
    !Number.isFinite(a.triggerPercent) ||
    a.triggerPercent < DUAL_AUTO_TRIGGER_MIN_PERCENT ||
    a.triggerPercent > DUAL_AUTO_TRIGGER_MAX_PERCENT
  )
    return `O gatilho do rebalanceamento automático vai de ${DUAL_AUTO_TRIGGER_MIN_PERCENT}% a ${DUAL_AUTO_TRIGGER_MAX_PERCENT}% do preço.`;
  if (!a.enabled) return undefined;
  const narrow = Math.min(s.abovePercent, s.belowPercent);
  if (a.triggerPercent > narrow)
    return `O gatilho do rebalanceamento automático (${pct(a.triggerPercent)}%) não pode ser maior que a faixa: ${pct(s.abovePercent)}% acima e ${pct(s.belowPercent)}% abaixo (o preço sairia da faixa antes do gatilho). Use no máximo ${pct(narrow)}%, ou desligue o rebalanceamento automático.`;
  if (
    a.triggerPercent < AUTO_GRID_WIDTH_MIN &&
    Number.isSafeInteger(binStep) &&
    binStep > 0
  ) {
    const size = dualRebalanceTriggerSize(binStep, a.triggerPercent);
    if (size.min < AUTO_GRID_TRIGGER_MIN_BINS) {
      const smallest = dualAutoMinTrigger(binStep);
      return `Neste passo da pool (${binStep}) o gatilho de ${pct(a.triggerPercent)}% vale só ${size.min} bin(s) (cai ${size.fall}, sobe ${size.rise}): o mínimo é ${AUTO_GRID_TRIGGER_MIN_BINS} bins. ${smallest !== undefined ? `O menor gatilho aceito nesta pool é ${smallest}%.` : `Use ${AUTO_GRID_WIDTH_MIN}% ou mais.`}`;
    }
  }
  return undefined;
}

export type DualRebalanceDecision =
  /** Nothing to do: "off" (the automatic rebalance is OFF), "outside" (the
   * price is out of the band: the move acts, or nothing), "inside" (under the
   * trigger). */
  | { kind: "wait"; why: "off" | "outside" | "inside" }
  | { kind: "rebalance"; direction: DualSide };

/** What the automatic rebalance does at this active bin: only with the price
 * INSIDE the band and the trigger reached from the reference, in either
 * direction. */
export function dualRebalanceDecision(
  view: Pick<DualView, "minBin" | "maxBin" | "referenceBin" | "lastDirection">,
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "hysteresisBins">,
  activeId: number,
  binStep: number,
): DualRebalanceDecision {
  if (!dualAutoRebalanceOn(settings)) return { kind: "wait", why: "off" };
  if (activeId < view.minBin || activeId > view.maxBin)
    return { kind: "wait", why: "outside" };
  const trigger = dualRebalanceTriggerFor(view, settings, binStep);
  if (trigger.upBin !== undefined && activeId >= trigger.upBin)
    return { kind: "rebalance", direction: "up" };
  if (trigger.downBin !== undefined && activeId <= trigger.downBin)
    return { kind: "rebalance", direction: "down" };
  return { kind: "wait", why: "inside" };
}

/** The price is OUT of the band on a side whose direction is OFF ("Acompanhar
 * para cima/baixo" desligado) and the automatic rebalance is ON: the position
 * is redistributed ONCE in the same band, with what it holds, no swap (the
 * Auto Grid's redistribution under the floor, PR #201). The side when it is
 * due, else undefined: not out, the direction ON (the move acts), already
 * done on this band and side (`outRedistributed`, cleared only by a real
 * movement, a settings change or a resume), nothing held, the other token
 * still in it (it could only go outside the band: a swap, never forced). A
 * band wider than one transaction goes in blocks (one profile over the whole
 * band, block after block: auto-grid-dual-follower.ts dualRebalanceMode). */
export function dualOutRedistributionDue(
  rule: Pick<
    AutoGridDualRule,
    "minBin" | "maxBin" | "settings" | "outRedistributed"
  >,
  read: { activeId: number; amountX: string; amountY: string },
): DualSide | undefined {
  if (!dualAutoRebalanceOn(rule.settings)) return undefined;
  const side: DualSide | undefined =
    read.activeId < rule.minBin
      ? "down"
      : read.activeId > rule.maxBin
        ? "up"
        : undefined;
  if (!side || rule.settings[side]?.follow) return undefined;
  const done = rule.outRedistributed;
  if (
    done &&
    done.side === side &&
    done.minBin === rule.minBin &&
    done.maxBin === rule.maxBin
  )
    return undefined;
  const amount = (raw: string) => {
    try {
      return new Decimal(raw || "0");
    } catch {
      return new Decimal(0);
    }
  };
  const x = amount(read.amountX);
  const y = amount(read.amountY);
  // Below the band the position is all token X; above it, all token Y.
  const held = side === "down" ? x : y;
  const other = side === "down" ? y : x;
  if (!held.gt(0) || other.gt(0)) return undefined;
  return side;
}

/** Both the band's early trigger (a move) and the automatic rebalance are
 * reached inside the band: the one with the NEARER trigger would have fired
 * first, and the tie goes to the rebalance (it keeps the band; after it the
 * reference is the new price, so the move's trigger starts again from there). */
export function dualAutoBeforeMove(
  settings: Pick<AutoGridDualSettings, "autoRebalance" | "up" | "down">,
  move: { direction: DualSide; reason: string },
) {
  if (move.reason !== "trigger") return false;
  return (
    dualAutoRebalanceOf(settings).triggerPercent <=
    settings[move.direction].triggerPercent
  );
}

/** The lastDirection a rebalance landed at `toBin` leaves (the Auto Grid's
 * own function: only while there is a hysteresis). */
export const dualDirectionAfter = (
  settings: Pick<AutoGridDualSettings, "hysteresisBins">,
  fromBin: number,
  toBin: number,
  previous: AutoGridDirection | undefined,
) => autoGridDirectionAfter(settings, fromBin, toBin, previous);

// ---------------------------------------------------------------------------
// "Already in the shape"
// ---------------------------------------------------------------------------

export type PreviewAmounts = Pick<
  ReshapePreviewBin,
  "beforeXRaw" | "beforeYRaw" | "afterXRaw" | "afterYRaw"
>;
const movedBps = (
  bins: PreviewAmounts[],
  before: "beforeXRaw" | "beforeYRaw",
  after: "afterXRaw" | "afterYRaw",
) => {
  let total = 0n,
    moved = 0n;
  for (const bin of bins) {
    const b = BigInt(bin[before]),
      a = BigInt(bin[after]);
    total += b;
    if (b > a) moved += b - a;
  }
  return total > 0n ? Number((moved * 10_000n) / total) : 0;
};
/** The share of a token (basis points) the reshape moves between bins, the
 * larger of the two tokens (the Auto Grid measures the token it holds; the
 * dual holds both). */
export const dualReshapeMovedBps = (bins: PreviewAmounts[]) =>
  Math.max(
    movedBps(bins, "beforeXRaw", "afterXRaw"),
    movedBps(bins, "beforeYRaw", "afterYRaw"),
  );
/** Nothing relevant would move: under DUAL_ALREADY_SHAPED_BPS of each token. */
export const dualReshapeNegligible = (bins: PreviewAmounts[]) =>
  dualReshapeMovedBps(bins) < DUAL_ALREADY_SHAPED_BPS;

/** The automatic rebalance was built and the position is already in the shape:
 * no transaction exists, none is sent, and this look counts as handled. */
export class DualAlreadyShaped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DualAlreadyShaped";
  }
}
export const DUAL_ALREADY_SHAPED_TEXT =
  "A posição já está na forma atual: o rebalanceamento não moveria nada relevante (menos de 0.5% de cada token). Nada foi enviado.";

// ---------------------------------------------------------------------------
// The dust a shape leaves out of the position
// ---------------------------------------------------------------------------

/** The automatic rebalance was built and the shape would leave more than
 * 0.1% of a token (DUAL_LEFTOVER_MAX_BPS, the opening's and the move's own
 * ceiling) outside the position, in the wallet: nothing is sent. */
export class DualLeftoverTooBig extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DualLeftoverTooBig";
  }
}
export const DUAL_LEFTOVER_TEXT =
  "Esta forma deixaria mais de 0.1% de um dos tokens fora da posição (na carteira) neste rebalanceamento. Nada foi enviado. A forma Curve costuma deixar mais: use Bid-Ask, Spot ou Bid-Ask + Spot para o rebalanceamento automático.";
/** The SDK refused to build the shape at this price ("Assertion failed", seen
 * with Curve near the top of the band): nothing exists to sign. */
export const DUAL_BUILD_REFUSED_TEXT =
  "O SDK não conseguiu montar este rebalanceamento neste preço (forma Curve perto da borda da faixa). Nada foi enviado. Use Bid-Ask, Spot ou Bid-Ask + Spot para o rebalanceamento automático.";
export const dualSdkAssertion = (error: unknown) =>
  /Assertion failed/i.test(error instanceof Error ? error.message : "");

// ---------------------------------------------------------------------------
// A side that does not fit one transaction at the trigger
// ---------------------------------------------------------------------------

/** One transaction withdraws and deposits at most this many bins of a side
 * (the dual's own limit, auto-grid-dual-policy.ts DUAL_MAX_SIDE_BINS). */
const SIDE_BINS = 130;

type Band = { minBin: number; maxBin: number; referenceBin: number };
/** The two sides of a band cut at the active bin (the `sides` mode): the token
 * X side from the active bin to the top, the token Y side from the bottom to
 * the bin under it. A band of up to SIDE_BINS goes whole in one transaction
 * and has no sides. */
export function dualAutoSides(band: Band, activeId: number) {
  const width = band.maxBin - band.minBin + 1;
  if (width <= SIDE_BINS || activeId < band.minBin || activeId > band.maxBin)
    return undefined;
  return {
    xBins: band.maxBin - activeId + 1,
    yBins: activeId - band.minBin,
  };
}
const sidesFit = (band: Band, activeId: number) => {
  const sides = dualAutoSides(band, activeId);
  return !sides || (sides.xBins <= SIDE_BINS && sides.yBins <= SIDE_BINS);
};
/** Whether the trigger's two bins (the ones inside the band) leave both sides
 * within one transaction. */
function triggerFits(band: Band, binStep: number, triggerPercent: number) {
  const t = dualRebalanceTriggerBins(
    band.referenceBin,
    binStep,
    triggerPercent,
  );
  return sidesFit(band, t.upBin) && sidesFit(band, t.downBin);
}
/** The last value in [lo, hi] (hundredths of a percent) for which `ok` holds,
 * `ok` being true up to a point and false after it; undefined if not even lo. */
function lastTrue(lo: number, hi: number, ok: (hundredths: number) => boolean) {
  if (!ok(lo)) return undefined;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ok(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
/** The widest trigger (% of the price, to two decimals) whose rebalances fit,
 * among the triggers that are reached INSIDE the band (past its edges the move
 * acts, not the rebalance), or undefined when not even the smallest fits. */
export function dualAutoMaxFittingTrigger(band: Band, binStep: number) {
  const min = DUAL_AUTO_TRIGGER_MIN_PERCENT * 100;
  const inside = lastTrue(min, DUAL_AUTO_TRIGGER_MAX_PERCENT * 100, (h) => {
    const t = dualRebalanceTriggerBins(band.referenceBin, binStep, h / 100);
    return t.upBin <= band.maxBin && t.downBin >= band.minBin;
  });
  if (inside === undefined) return undefined;
  const fits = lastTrue(min, inside, (h) =>
    triggerFits(band, binStep, h / 100),
  );
  return fits === undefined ? undefined : fits / 100;
}

export type DualAutoNotice = {
  /** Non-blocking words for the owner (pt-BR), or undefined. */
  warning?: string;
  /** The widest trigger whose two sides fit one transaction each. */
  maxTriggerPercent?: number;
};
/** What the owner should know about the automatic rebalance of this band and
 * shape (a notice, never a refusal): a side that would pass one transaction
 * at the trigger he chose, with the widest trigger that fits; the Curve shape
 * that tends to leave dust out. Empty when there is nothing to say or the
 * rebalance is off. */
export function dualAutoRebalanceNotice(
  settings: Pick<AutoGridDualSettings, "autoRebalance">,
  band: Band,
  binStep: number,
  shape: DualShape,
): DualAutoNotice {
  const auto = dualAutoRebalanceOf(settings);
  if (!auto.enabled || !(Number.isSafeInteger(binStep) && binStep > 0))
    return {};
  const lines: string[] = [];
  let maxTriggerPercent: number | undefined;
  const t = dualRebalanceTriggerBins(
    band.referenceBin,
    binStep,
    auto.triggerPercent,
  );
  const over: string[] = [];
  const up = dualAutoSides(band, t.upBin);
  const down = dualAutoSides(band, t.downBin);
  if (up && (up.xBins > SIDE_BINS || up.yBins > SIDE_BINS))
    over.push(
      `na alta de ${pct(auto.triggerPercent)}% o lado ${up.yBins > SIDE_BINS ? `de baixo teria ${up.yBins}` : `de cima teria ${up.xBins}`} bins`,
    );
  if (down && (down.xBins > SIDE_BINS || down.yBins > SIDE_BINS))
    over.push(
      `na queda de ${pct(auto.triggerPercent)}% o lado ${down.xBins > SIDE_BINS ? `de cima teria ${down.xBins}` : `de baixo teria ${down.yBins}`} bins`,
    );
  if (over.length) {
    maxTriggerPercent = dualAutoMaxFittingTrigger(band, binStep);
    lines.push(
      `Faixa de ${band.maxBin - band.minBin + 1} bins: ${over.join(" e ")}, e uma transação cabe até ${SIDE_BINS} bins. Nesses preços o rebalanceamento automático vai em blocos (uma rampa só na faixa inteira, um bloco por transação, um depois do outro): mais transações e mais taxa de rede. ${maxTriggerPercent !== undefined ? `O maior gatilho que fica em duas transações nos dois sentidos é ${pct(maxTriggerPercent)}%.` : "Nenhum gatilho fica em duas transações nos dois sentidos."}`,
    );
  }
  if (shape.kind === "curve")
    lines.push(
      "A forma Curve costuma deixar mais de 0.1% de um token fora da posição (e perto da borda o SDK pode não montá-la): nesses casos o rebalanceamento automático é adiado. Prefira Bid-Ask, Spot ou Bid-Ask + Spot.",
    );
  return {
    ...(lines.length ? { warning: lines.join(" ") } : {}),
    ...(maxTriggerPercent !== undefined ? { maxTriggerPercent } : {}),
  };
}
