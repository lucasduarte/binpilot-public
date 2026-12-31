import Decimal from "decimal.js";
import {
  ONE_TRANSACTION_REBALANCE_MAX_BINS,
  blockCount,
  blockWindows,
} from "./compute-limit";
import {
  FOLLOW_MAX_TOLERANCE_BINS,
  FOLLOW_MIN_SHIFT_BINS,
  GRID_UNLANDED_PAUSE_AT,
  followBuildBin,
  followClockBins,
  followMoveBin,
} from "./range-follow-policy";
import {
  HEADROOM_MAX_PERCENT,
  headroomBins,
  headroomPercent,
} from "./headroom";
import { QUOTE_DECIMALS, QUOTE_NAME, type Quote } from "./quote";
import type { Strategy } from "./types";
import {
  AUTO_GRID_FOLLOW_LIMITS,
  FOLLOW_FEE_ATTEMPTS,
  estimateFollowMoveCostLamports,
} from "./range-follow-budget";
import {
  BLOCK_EPISODE_MAX_ATTEMPTS,
  blockEpisodeMaxSends,
  episodeBudgetLamports,
  episodeCapReason,
  episodeHasTransit,
  episodeNextStep,
  episodeProgress,
  episodeResumed,
  episodeTransitText,
  type BlockEpisode,
} from "./block-episode";

export const AUTO_GRID_MAX_BINS = ONE_TRANSACTION_REBALANCE_MAX_BINS;
export const AUTO_GRID_BLOCK_BINS = ONE_TRANSACTION_REBALANCE_MAX_BINS;
export const AUTO_GRID_POSITION_MAX_BINS = 1400;
/** A range rebalanced in blocks (wider than one transaction). */
export const autoGridWide = (bins: number) => bins > AUTO_GRID_MAX_BINS;
/** The mark a grid opened or switched on over a range of `bins` gets: in
 * blocks when wider than one transaction (AutoGridState.inBlocks). */
export const autoGridBlocksMark = (bins: number): { inBlocks?: true } =>
  autoGridWide(bins) ? { inBlocks: true } : {};
/** This rule's rebalance goes in blocks: marked so and wider than one
 * transaction. */
export const autoGridInBlocks = (rule: {
  minBin: number;
  maxBin: number;
  grid?: Pick<AutoGridState, "inBlocks"> | null;
}) => !!rule.grid?.inBlocks && autoGridWide(rule.maxBin - rule.minBin + 1);
/** How many blocks (transactions) one rebalance of a range of `bins` takes:
 * 1 up to AUTO_GRID_BLOCK_BINS (the single transaction of always). A rebuild
 * above the top may take one more (autoGridBlockWindows of the bins it
 * leaves and the bins it takes). */
export const autoGridBlockCount = (bins: number) =>
  blockCount(bins, AUTO_GRID_BLOCK_BINS);
/** The blocks of a range: `autoGridBlockCount` contiguous windows, bottom
 * first, as even as they can be (131 bins: 66 and 65; 260: two of 130). */
export const autoGridBlockWindows = (range: {
  minBin: number;
  maxBin: number;
}): { minBin: number; maxBin: number }[] =>
  blockWindows(range, AUTO_GRID_BLOCK_BINS);
/** Width of the range below the top (%), chosen at the opening. */
export const AUTO_GRID_WIDTH_DEFAULT = 50;
/** The usual minimum width (%). In a thin pool (a small bin step) the one
 * transaction cannot hold it: `autoGridWidthMin(binStep)` is then the widest
 * range that fits, down to the hard floor below. */
export const AUTO_GRID_WIDTH_MIN = 5;
/** Hard floor of a NARROWED range (below AUTO_GRID_WIDTH_MIN): at least 1%
 * and at least 8 bins. Narrower than that, the rebalance trigger (1% minimum
 * move) and the rebuild have no room to work: refused, never opened. */
export const AUTO_GRID_WIDTH_FLOOR = 1;
export const AUTO_GRID_NARROW_MIN_BINS = 8;
export const AUTO_GRID_WIDTH_MAX = 90;
/** Rebalance trigger, LEGACY "edge" mode (rules opened before the price
 * trigger; `settings.triggerMode` absent): % of the way from the last
 * rebalance to the edge of the range in the direction of the move (3.3),
 * multiples of 10. Kept exactly as it was for the rules that still have it;
 * no new position gets it. */
export const AUTO_GRID_TRIGGERS = [10, 20, 30, 40, 50, 60, 70, 80, 90] as const;
/** Rebalance trigger, "price" mode (3.3): X% of the PRICE. The grid
 * rebalances when the price falls X% from the reference (the active bin of
 * the last rebalance, opening or rebuild), or rises X/2 % from it, but never
 * less than AUTO_GRID_MIN_MOVE_PERCENT (1%): the 1% and 2% triggers fall 1%/2%
 * and RISE 1%, the 3% one rises 1.5%. 1-4% are the "small" triggers
 * (AUTO_GRID_SMALL_TRIGGERS). */
export const AUTO_GRID_PRICE_TRIGGERS = [
  1, 2, 3, 4, 5, 10, 15, 20, 30, 40, 50,
] as const;
export const AUTO_GRID_SMALL_TRIGGERS = [1, 2, 3, 4] as const;
/** The least a SMALL trigger (1-4%) may be in a pool, in bins: the shorter of
 * its two sides (the fall, and the rise X/2 with the 1% floor) as the engine
 * rounds them to whole bins (autoGridTriggerBins). Four bins is the widest
 * drift an automatic move tolerates between its plan and its landing
 * (FOLLOW_MAX_TOLERANCE_BINS) and the bins above the top a rebuild needs
 * (AUTO_GRID_REBUILD_MIN_OUT_BINS): a trigger shorter than what a move may
 * drift would fire on the noise of its own landing. This is a heuristic (the
 * tolerance of follow moves, and a grid reshape pinned to the active bin),
 * not a hard limit of the engine. The 5%+ triggers keep
 * the rule they always had (no minimum): they are not judged here. */
export const AUTO_GRID_TRIGGER_MIN_BINS = FOLLOW_MAX_TOLERANCE_BINS;
export const AUTO_GRID_PRICE_TRIGGER_DEFAULT = 10;
export const AUTO_GRID_REBUILD_PERCENT_DEFAULT = 1;
export const AUTO_GRID_REBUILD_PERCENT_MIN = 0.5;
export const AUTO_GRID_REBUILD_PERCENT_MAX = 50;
export const AUTO_GRID_REBUILD_MINUTES_DEFAULT = 3;
export const AUTO_GRID_REBUILD_MINUTES_MAX = 1440;
/** Minimum move of the price for a rebalance (% of the price): near the
 * floor the distance shrinks and the trigger would fire without end. */
export const AUTO_GRID_MIN_MOVE_PERCENT = 1;
export const AUTO_GRID_REBUILD_MIN_OUT_BINS = 1 + FOLLOW_MIN_SHIFT_BINS;
export const AUTO_GRID_CLOCK_MIN_OUT_BINS = 1 + FOLLOW_MIN_SHIFT_BINS;

export type AutoGridSettings = {
  widthPercent: number;
  /** What it means depends on `triggerMode`: "price" = X% of the price (fall
   * X%, rise X/2%, AUTO_GRID_PRICE_TRIGGERS); absent = the legacy share of the
   * distance to the edge (AUTO_GRID_TRIGGERS). */
  triggerPercent: number;
  /** Explicit marker of the price trigger. Absent = "edge", the meaning the
   * rules opened before it have: they keep it, to the bin, until the owner
   * changes their trigger in "Ajustar" (which then writes "price"). */
  triggerMode?: "price";
  rebuildAbovePercent: number;
  /** 0 = only the percent rule. */
  rebuildAboveMinutes: number;
  /** 3.6: the sale starts at the larger of the price and the average cost.
   * Off by default. */
  noSellBelowCost: boolean;
  accumulate?: true;
  /** Histerese (opt-in; absent or 0 = off): after a rebalance in one
   * direction, the next in-range rebalance in the OPPOSITE direction needs
   * the price this many bins beyond its normal trigger
   * (autoGridEffectiveTrigger). Same direction: unchanged. */
  hysteresisBins?: number;
  shape?: "bidask-spot";
  /** Room above the price (headroom.ts; absent = none, the top glued under
   * the price as in every older rule): the range goes on this
   * many percent above the price at the opening and at every rebuild. Those
   * bins are born empty; the rebalances spread the token up to them. */
  abovePercent?: number;
};

/** The shapes an Auto Grid can have, as the operation's `strategy`. */
export const AUTO_GRID_SHAPES = ["bidask", "bidask-spot"] as const;
export type AutoGridShape = (typeof AUTO_GRID_SHAPES)[number];
/** The strategy of this grid's deposits: Bid-Ask unless it was set to
 * Bid-Ask + Spot (anything else read is Bid-Ask, the shape of always). */
export const autoGridStrategy = (
  settings: { shape?: AutoGridShape } | null | undefined,
): AutoGridShape =>
  settings?.shape === "bidask-spot" ? "bidask-spot" : "bidask";
/** The settings' `shape` for a strategy: Bid-Ask is stored as absent, so a
 * grid that never changed it stays byte for byte what it was. */
export const autoGridShapeMark = (
  shape: AutoGridShape,
): Pick<AutoGridSettings, "shape"> =>
  shape === "bidask-spot" ? { shape: "bidask-spot" } : {};
/** The settings with the shape `shape` (Bid-Ask drops the field). */
export function withAutoGridShape<T extends Pick<AutoGridSettings, "shape">>(
  settings: T,
  shape: AutoGridShape,
): T {
  const { shape: _old, ...rest } = settings;
  void _old;
  return { ...rest, ...autoGridShapeMark(shape) } as T;
}
/** The shape's name as the owner reads it. */
export const AUTO_GRID_SHAPE_LABELS: Record<AutoGridShape, string> = {
  bidask: "Bid-Ask",
  "bidask-spot": "Bid-Ask + Spot",
};
export const autoGridShapeLabel = (
  settings: { shape?: AutoGridShape } | null | undefined,
) => AUTO_GRID_SHAPE_LABELS[autoGridStrategy(settings)];
/** What each shape does, for the choice's note (pt-BR). */
export const AUTO_GRID_SHAPE_NOTES: Record<AutoGridShape, string> = {
  bidask:
    "Mais liquidez longe do preço: compra mais fundo na queda e vende mais alto na volta.",
  "bidask-spot":
    "Metade de cada ativo em Bid-Ask e metade em Spot, na mesma faixa: mais liquidez perto do preço do que o Bid-Ask puro e menos nas pontas. Mesmo custo por rebalanceamento.",
};
/** The strategy of a follower's deposits (its moves, a grid's rebuild): a
 * live Auto Grid's is its shape, read from its settings (Ajustar changes
 * them; `strategy` is kept equal to it), any other rule's its own. */
export const followStrategy = (rule: {
  strategy: Strategy;
  grid?: {
    settings: Pick<AutoGridSettings, "shape">;
    endedAt?: string;
  } | null;
}): Strategy =>
  rule.grid && !rule.grid.endedAt
    ? autoGridStrategy(rule.grid.settings)
    : rule.strategy;

/** Widest hysteresis margin (bins) an owner can set. */
export const AUTO_GRID_HYSTERESIS_MAX_BINS = 100;
/** The margin of these settings: 0 for anything unusable (off). */
export const autoGridHysteresisBins = (
  settings: Pick<Partial<AutoGridSettings>, "hysteresisBins">,
) =>
  typeof settings.hysteresisBins === "number" &&
  Number.isSafeInteger(settings.hysteresisBins) &&
  settings.hysteresisBins > 0 &&
  settings.hysteresisBins <= AUTO_GRID_HYSTERESIS_MAX_BINS
    ? settings.hysteresisBins
    : 0;

export const isLegacyAccumulate = (
  grid: { settings: Pick<AutoGridSettings, "accumulate"> } | null | undefined,
) => grid?.settings.accumulate === true;

export const gridNoticeFlags = (
  grid: { settings: Pick<AutoGridSettings, "accumulate"> } | null | undefined,
): { autoGrid: true } | Record<string, never> =>
  !grid ? {} : { autoGrid: true };

export const gridName = (
  _grid?: { settings: Pick<AutoGridSettings, "accumulate"> } | null,
) => "Auto Grid" as const;

/** A rule that is an Auto Grid still running on its position, in
 * any state (armed with its opening, watching, moving, paused): neither
 * archived with its closed position nor ended by its owner. While one lives
 * its token is never sold outside the strategy (auto-grid/README.md 3.7). */
export const gridLive = (rule: {
  grid?: { endedAt?: string } | null;
  endedAt?: string;
}) => !!rule.grid && !rule.endedAt && !rule.grid.endedAt;

/** The trigger mode of these settings: "price" only when marked, else the
 * legacy "edge". */
export const autoGridTriggerMode = (
  settings: Partial<Pick<AutoGridSettings, "triggerMode" | "triggerPercent">>,
): "price" | "edge" => (settings.triggerMode === "price" ? "price" : "edge");

/** The allowed trigger values of a mode. */
export const autoGridTriggerOptions = (
  mode: "price" | "edge",
): readonly number[] =>
  mode === "price" ? AUTO_GRID_PRICE_TRIGGERS : AUTO_GRID_TRIGGERS;

/** Whether `triggerPercent` is a value of the settings' own mode. */
export const autoGridTriggerValid = (
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
) =>
  autoGridTriggerOptions(autoGridTriggerMode(settings)).includes(
    settings.triggerPercent,
  );

const isSmallTrigger = (triggerPercent: number) =>
  (AUTO_GRID_SMALL_TRIGGERS as readonly number[]).includes(triggerPercent);

/** Whether a price trigger is usable with this width: a small one (1-4%) on
 * any range at least as wide as the trigger (never wider than the range: the
 * price would leave it before the trigger), any other (5% and up) on a range
 * of AUTO_GRID_WIDTH_MIN or more. A trigger deeper than a normal range stays
 * a caveat, autoGridTriggerCaveat. The legacy edge mode has no such rule. The
 * pool's bin step is judged apart (autoGridTriggerFitsPool). */
export const autoGridTriggerFitsWidth = (
  settings: Pick<
    AutoGridSettings,
    "triggerPercent" | "triggerMode" | "widthPercent"
  >,
) => {
  if (autoGridTriggerMode(settings) !== "price") return true;
  if (isSmallTrigger(settings.triggerPercent))
    return settings.triggerPercent <= settings.widthPercent;
  return settings.widthPercent >= AUTO_GRID_WIDTH_MIN;
};

/** How many bins each side of a price trigger is in a pool, as the engine
 * fires it (autoGridPriceTrigger: the fall rounded down, the rise up, at
 * least one bin): `fall` and `rise` (X/2, never under the 1% minimum move),
 * and `min` of the two. 1% in a 4 bps pool is 25 bins each way; at 100 bps it
 * is 2 down and 1 up. Undefined for an unknown bin step. */
export function autoGridTriggerBins(binStep: number, triggerPercent: number) {
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return undefined;
  const wide = { minBin: -1_000_000, maxBin: 1_000_000 };
  const t = autoGridPriceTrigger(wide, 0, binStep, triggerPercent);
  const fall = -(t.downBin ?? -1);
  const rise = t.upBin ?? 1;
  return { fall, rise, min: Math.min(fall, rise) };
}

/** Whether the pool's bins hold this price trigger: a small one (1-4%) needs
 * at least AUTO_GRID_TRIGGER_MIN_BINS bins on its shorter side (a heuristic: the
 * tolerance of follow moves and a grid reshape pinned to the active bin need
 * room, not a hard engine limit); the 5% and up triggers are not judged (their rule never had a minimum). An unknown bin
 * step judges nothing here (autoGridSettingsProblem refuses it on its own). */
export function autoGridTriggerFitsPool(
  triggerPercent: number,
  binStep: number,
) {
  if (!isSmallTrigger(triggerPercent)) return true;
  const bins = autoGridTriggerBins(binStep, triggerPercent);
  return !bins || bins.min >= AUTO_GRID_TRIGGER_MIN_BINS;
}

/** The smallest small trigger (1-4%) a pool accepts (the first of the list
 * that autoGridTriggerFitsPool allows): 1% in a 30 bps pool or finer, 3% at
 * 40, 4% at 50. Undefined when NO small trigger fits (80 bps and up: the pool
 * keeps its 5% and up triggers, never judged) or for an unknown bin step. */
export function autoGridMinTrigger(binStep: number) {
  if (!autoGridTriggerBins(binStep, 1)) return undefined;
  return AUTO_GRID_SMALL_TRIGGERS.find((t) =>
    autoGridTriggerFitsPool(t, binStep),
  );
}

/** True when the bin step is known and not even the 4% trigger has
 * AUTO_GRID_TRIGGER_MIN_BINS bins on its shorter side: such a pool offers no
 * small trigger at all. */
export const autoGridNoSmallTrigger = (binStep: number) =>
  autoGridTriggerBins(binStep, 1) !== undefined &&
  autoGridMinTrigger(binStep) === undefined;

/** The note for a small trigger whose fall and rise are the same number of
 * bins (1% in a 15 bps pool: 7 and 7): after the first fall the rise trigger
 * sits one bin above the top of the range, which does not exist, so the price
 * coming back up to the opening level does not rebalance; only the rebuild
 * above the top does. Undefined for any other trigger. */
export function autoGridEqualBinsText(triggerPercent: number, binStep: number) {
  if (!isSmallTrigger(triggerPercent)) return undefined;
  const bins = autoGridTriggerBins(binStep, triggerPercent);
  if (!bins || bins.fall !== bins.rise) return undefined;
  return `Neste passo (${binStep}) o gatilho de ${percentText(triggerPercent)}% vale ${binsText(bins.fall)} para cair e ${binsText(bins.rise)} para subir: a subida só refaz acima do topo (o preço voltando ao nível da abertura não rebalanceia antes disso).`;
}

/** Why this pool does not hold a small trigger (pt-BR), with the smallest it
 * does, or undefined when it holds it. */
export function autoGridTriggerPoolText(
  triggerPercent: number,
  binStep: number,
) {
  if (autoGridTriggerFitsPool(triggerPercent, binStep)) return undefined;
  const bins = autoGridTriggerBins(binStep, triggerPercent)!;
  const smallest = autoGridMinTrigger(binStep);
  return `Neste passo (${binStep}) o gatilho de ${percentText(triggerPercent)}% vale só ${binsText(bins.min)} (cai ${bins.fall}, sobe ${bins.rise}): o mínimo é ${AUTO_GRID_TRIGGER_MIN_BINS} bins. ${smallest !== undefined ? `O menor gatilho aceito nesta pool é ${smallest}%.` : "Nenhum gatilho de 1% a 4% cabe nesta pool: use 5% ou mais."}`;
}

/** The price triggers offered for this width: all of them on a range of
 * AUTO_GRID_WIDTH_MIN or more; on a narrower one only the small ones that are
 * at most the width. With the pool's `binStep`, the small ones its bins cannot
 * hold are left out (autoGridTriggerFitsPool). */
export const autoGridTriggerChoices = (
  widthPercent: number,
  binStep?: number,
): readonly number[] =>
  (widthPercent >= AUTO_GRID_WIDTH_MIN
    ? AUTO_GRID_PRICE_TRIGGERS
    : AUTO_GRID_SMALL_TRIGGERS.filter((t) => t <= widthPercent)
  ).filter((t) => binStep === undefined || autoGridTriggerFitsPool(t, binStep));

/** The trigger a new opening starts with for this width: the usual default
 * (10%) on a normal range, the largest trigger that is at most the width on a
 * narrow one (undefined: no trigger fits, a width below 1%). */
export const autoGridDefaultTrigger = (
  widthPercent: number,
  binStep?: number,
) => {
  if (widthPercent >= AUTO_GRID_WIDTH_MIN)
    return AUTO_GRID_PRICE_TRIGGER_DEFAULT;
  // A trigger equal to the width fires only at the floor bin itself, so a
  // narrow opening starts one notch below it when there is one.
  const choices = autoGridTriggerChoices(widthPercent, binStep);
  return choices.filter((t) => t < widthPercent).at(-1) ?? choices.at(-1);
};

const binsText = (n: number) => `${n} bin${n === 1 ? "" : "s"}`;
const percentText = (value: number) => String(value);

/** The rise that fires the price trigger, as a % of the price: half of the
 * trigger, but never less than the minimum move (autoGridPriceTrigger applies
 * that floor too): a 1% trigger rises 1%, not 0.5%. */
export const autoGridRisePercent = (triggerPercent: number) =>
  Math.max(triggerPercent / 2, AUTO_GRID_MIN_MOVE_PERCENT);

/** What the trigger means, for the owner (pt-BR): "cai 10% / sobe 5% do
 * último rebalanceamento" (price) or "40% da distância até a borda (modelo
 * antigo)" (legacy). */
export function autoGridTriggerLabel(
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
) {
  return autoGridTriggerMode(settings) === "price"
    ? `cai ${percentText(settings.triggerPercent)}% / sobe ${percentText(autoGridRisePercent(settings.triggerPercent))}% do último rebalanceamento`
    : `${settings.triggerPercent}% da distância até a borda (modelo antigo)`;
}

/** The trigger on the Telegram card, short: "cai 10% / sobe 5%". */
export const autoGridTriggerShort = (
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
) =>
  autoGridTriggerMode(settings) === "price"
    ? `cai ${percentText(settings.triggerPercent)}% / sobe ${percentText(autoGridRisePercent(settings.triggerPercent))}%`
    : `gatilho ${settings.triggerPercent}% até a borda`;

/** "gatilho em preço: cai 10% / sobe 5% do último rebalanceamento (rebalanceia
 * a −10,2% / +5,1% do preço)": the trigger line of the cards, in its mode.
 * `summary`: autoGridTriggerSummary of the running rule, when known. */
export function autoGridTriggerText(
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
  summary?: string,
) {
  const head =
    autoGridTriggerMode(settings) === "price"
      ? `gatilho em preço: ${autoGridTriggerLabel(settings)}`
      : `gatilho ${autoGridTriggerLabel(settings)}`;
  return `${head}${summary ? ` (rebalanceia a ${summary} do preço)` : ""}`;
}

/** A price trigger whose fall is deeper than the width of the range never
 * fires on the way down (the target is under the floor, where the range does
 * not go): the grid then only buys and holds. Not a refusal (the owner may
 * want it), a line for the opening screens; undefined when it can fire. */
export function autoGridTriggerCaveat(
  settings: Pick<
    AutoGridSettings,
    "triggerPercent" | "triggerMode" | "widthPercent"
  >,
) {
  if (
    autoGridTriggerMode(settings) === "price" &&
    settings.widthPercent < AUTO_GRID_WIDTH_MIN &&
    settings.triggerPercent === settings.widthPercent
  )
    return `Com a faixa de ${settings.widthPercent}%, a queda de ${settings.triggerPercent}% coincide com o piso: o gatilho de queda só dispara no último bin da faixa. Se o preço pular esse bin, o grid segura o token até subir. Um gatilho menor rebalanceia antes.`;
  return autoGridTriggerMode(settings) === "price" &&
    settings.triggerPercent > settings.widthPercent
    ? `Com a faixa de ${settings.widthPercent}%, a queda de ${settings.triggerPercent}% fica abaixo do piso: o gatilho de queda nunca dispara (o grid compra até o piso e segura o token). Para rebalancear na queda, use um gatilho de até ${settings.widthPercent}%.`
    : undefined;
}

export const AUTO_GRID_SMALL_TRIGGER_SPACING_MS = 10 * 60_000;
/** These settings are a small price trigger (1-4%). */
export const autoGridSmallTrigger = (
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
) =>
  autoGridTriggerMode(settings) === "price" &&
  isSmallTrigger(settings.triggerPercent);
/** Until when the follower holds its own next in-range rebalance after the
 * last one landed (AUTO_GRID_SMALL_TRIGGER_SPACING_MS); undefined: nothing
 * holds it (5% and up, or no rebalance yet). */
export function autoGridSpacingUntil(
  grid: Pick<AutoGridState, "settings" | "lastRebalanceAt">,
) {
  if (!autoGridSmallTrigger(grid.settings)) return undefined;
  const last = Date.parse(grid.lastRebalanceAt ?? "");
  return Number.isFinite(last)
    ? last + AUTO_GRID_SMALL_TRIGGER_SPACING_MS
    : undefined;
}
/** A SOL amount for the owner, rounded up to 2 significant digits
 * ("0,00017"). */
const solWords = (lamports: number | bigint) =>
  new Decimal(lamports.toString())
    .div(1e9)
    .toSignificantDigits(2, Decimal.ROUND_UP)
    .toFixed();
/** The opening review's estimate of what the chosen trigger costs (pt-BR):
 * one rebalance's network fees (a transaction at this priority fee, plus the
 * transport's tip when it is known and not zero), and for a small trigger
 * the most its spacing lets the trigger rebalance a day, at one transaction
 * each (two transactions, refused sends and the rebalances the spacing does
 * not hold cost on top: said so); for the others, what each rebalance asks
 * of the price (how many a day depends on the market). Never a promise: the
 * price decides how many there are. */
export function autoGridCostEstimateText(
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode">,
  priorityFeeLamports: number,
  /** A range wider than one transaction: the blocks of each rebalance
   * (autoGridBlockCount), each one a transaction. 1: the text of always. */
  blocks = 1,
  /** The transport's tip on each transaction (transaction-delivery
   * estimatedTipLamports, what the budget reserves). 0: none (the RPC): the
   * text of always. null: not known (the opening's form, before the engine
   * plans it): said so. */
  tipLamports: number | null = 0,
) {
  const tip = Math.max(0, Math.ceil(tipLamports || 0));
  const each =
    (5000 + Math.max(0, Math.ceil(priorityFeeLamports || 0)) + tip) *
    Math.max(1, Math.floor(blocks) || 1);
  const sol = solWords;
  const fees =
    tipLamports === null
      ? "de taxas, sem a gorjeta do transporte (se houver)"
      : tip > 0
        ? "de taxas e gorjeta do envio"
        : "de taxas";
  const budget = `O orçamento do Auto Grid é ${AUTO_GRID_FOLLOW_LIMITS.dailyBudgetSol} SOL por dia; se acabar, ele pausa.`;
  if (autoGridSmallTrigger(settings)) {
    const perDay = Math.floor(86_400_000 / AUTO_GRID_SMALL_TRIGGER_SPACING_MS);
    return blocks > 1
      ? `Custo: cada rebalanceamento sai em ${blocks} transações e paga ~${sol(each)} SOL ${fees}. Com gatilho de 1% a 4% ele espera ${AUTO_GRID_SMALL_TRIGGER_SPACING_MS / 60_000} min entre os rebalanceamentos do gatilho: até ${perDay} por dia, ~${sol(each * perDay)} SOL/dia (envios recusados e os seus pedidos custam à parte). ${budget}`
      : `Custo: cada rebalanceamento paga ~${sol(each)} SOL ${fees}. Com gatilho de 1% a 4% ele espera ${AUTO_GRID_SMALL_TRIGGER_SPACING_MS / 60_000} min entre os rebalanceamentos do gatilho: até ${perDay} por dia, ~${sol(each * perDay)} SOL/dia se cada um for uma transação (em duas transações, envios recusados e os seus pedidos custam à parte). ${budget}`;
  }
  const move =
    autoGridTriggerMode(settings) === "price"
      ? `cada um pede o preço cair ${percentText(settings.triggerPercent)}% ou subir ${percentText(autoGridRisePercent(settings.triggerPercent))}%`
      : "cada um pede o preço andar até o gatilho";
  return `Custo: cada rebalanceamento ${blocks > 1 ? `sai em ${blocks} transações e paga` : "paga"} ~${sol(each)} SOL ${fees}. Quantos por dia depende do mercado: ${move}. ${budget}`;
}

/** What a rebalance of a wide grid in `blocks` blocks must find free in the
 * day's budget before its first block goes out (range-follow.ts
 * startGridEpisode): every block and one more round of them, each block the
 * reservation of its send with its renewals (FOLLOW_FEE_ATTEMPTS) at this
 * priority fee and transport tip. The rent of new pool accounts comes on
 * top. */
export const autoGridEpisodeReserveLamports = (
  blocks: number,
  priorityFeeLamports: number,
  tipLamports: number,
) =>
  episodeBudgetLamports(
    blocks,
    estimateFollowMoveCostLamports({ priorityFeeLamports, tipLamports }) *
      BigInt(FOLLOW_FEE_ATTEMPTS),
  );
const budgetLamports = (dailyBudgetSol: string) =>
  BigInt(new Decimal(dailyBudgetSol).mul(1e9).floor().toFixed(0));
/** How many rebalances in `blocks` blocks the day's budget lets start: the
 * first one needs the reserve free (autoGridEpisodeReserveLamports), each
 * later one the reserve on top of what the ones before it spent (one
 * transaction a block, nothing refused, no rent: a ceiling). 0: not even
 * the first. */
export function autoGridEpisodesPerDay(
  blocks: number,
  priorityFeeLamports: number,
  tipLamports: number,
  dailyBudgetSol = AUTO_GRID_FOLLOW_LIMITS.dailyBudgetSol,
) {
  const cap = budgetLamports(dailyBudgetSol);
  const reserve = autoGridEpisodeReserveLamports(
    blocks,
    priorityFeeLamports,
    tipLamports,
  );
  if (reserve > cap) return 0;
  const spent = estimateFollowMoveCostLamports({
    priorityFeeLamports,
    tipLamports,
    transactions: Math.max(1, blocks),
  });
  return Number((cap - reserve) / spent) + 1;
}
/** The warning (pt-BR) when one rebalance in `blocks` blocks alone needs
 * more than half of the day's budget free before it starts (its reserve,
 * with the transport's tip): how much, and how many fit a day before a
 * trigger pauses the grid until the turn of the day. The opening, the
 * activation and the budget's pause say it. Undefined when it needs half
 * or less. */
export function autoGridEpisodeBudgetWarning(
  blocks: number,
  priorityFeeLamports: number,
  tipLamports: number,
  dailyBudgetSol = AUTO_GRID_FOLLOW_LIMITS.dailyBudgetSol,
) {
  const cap = budgetLamports(dailyBudgetSol);
  const reserve = autoGridEpisodeReserveLamports(
    blocks,
    priorityFeeLamports,
    tipLamports,
  );
  if (reserve * 2n <= cap) return undefined;
  const fits = autoGridEpisodesPerDay(
    blocks,
    priorityFeeLamports,
    tipLamports,
    dailyBudgetSol,
  );
  const tip = Math.max(0, Math.ceil(tipLamports || 0));
  const why =
    tip > 0
      ? `com a gorjeta do envio de ~${solWords(tip)} SOL por transação`
      : `com a prioridade de ~${solWords(Math.max(0, Math.ceil(priorityFeeLamports || 0)))} SOL por transação`;
  return `Orçamento: cada rebalanceamento em ${blocks} blocos só começa com ~${solWords(reserve)} SOL livres dos ${dailyBudgetSol} SOL do dia (cada bloco e mais uma rodada, ${why}). ${
    fits === 0
      ? "Nenhum cabe: o primeiro gatilho já pausa o Auto Grid."
      : `Cabe${fits === 1 ? " 1" : `m ~${fits}`} por dia; depois disso o gatilho pausa o Auto Grid até a virada do dia (meia-noite de Brasília).`
  }`;
}
/** The transport's tip an opening's review counts on each of the grid's
 * sends (Operation.details.autoGridTipLamports, what the engine reserved
 * when it planned the opening); 0 when absent (an older plan) or invalid. */
export function autoGridOpeningTip(details: Record<string, unknown>) {
  const tip = Number(details.autoGridTipLamports);
  return Number.isFinite(tip) && tip > 0 ? tip : 0;
}
/** The budget's warning of a wide grid's opening review
 * (autoGridEpisodeBudgetWarning) at its priority fee and the tip stored
 * when it was planned; undefined for a grid of one transaction, or when one
 * rebalance needs half the day's budget or less. */
export function autoGridOpeningBudgetWarning(op: {
  input: { priorityFeeLamports: number };
  details: Record<string, unknown>;
}) {
  const bins = Number(op.details.autoGridBins);
  if (!Number.isSafeInteger(bins) || !autoGridWide(bins)) return undefined;
  return autoGridEpisodeBudgetWarning(
    autoGridBlockCount(bins),
    op.input.priorityFeeLamports,
    autoGridOpeningTip(op.details),
  );
}
/** What the caps of a rebalance in `blocks` blocks do when a block fails
 * (pt-BR, the bot speaking): it tries again by itself up to its caps (plans,
 * paid sends, the hour; block-episode.ts) and the grid's brake of paid sends
 * that do not land (GRID_UNLANDED_PAUSE_AT); past them it pauses and tells
 * what is in the wallet (Retomar finishes), or, with nothing there, ends
 * incomplete and goes on watching. */
export const autoGridBlockRetryText = (blocks: number) =>
  `até ${BLOCK_EPISODE_MAX_ATTEMPTS} tentativas, ${blockEpisodeMaxSends(Math.max(1, blocks))} envios pagos ou 1 hora (${GRID_UNLANDED_PAUSE_AT} envios seguidos sem entrar também pausam)`;

/** The warning of an Auto Grid wider than one transaction (pt-BR), at its
 * opening and its activation: how many blocks each rebalance takes, what it
 * costs (autoGridCostEstimateText of those blocks), exactly what its caps
 * do when a block fails or the price leaves the range before the last one,
 * and the budget's warning when one rebalance needs most of the day's
 * budget (autoGridEpisodeBudgetWarning). Undefined up to AUTO_GRID_MAX_BINS
 * (one transaction, as always). */
export function autoGridWideWarning(
  bins: number,
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode"> &
    Partial<Pick<AutoGridSettings, "rebuildAboveMinutes">>,
  priorityFeeLamports: number,
  /** The transport's tip on each transaction (0: none; null: not known,
   * autoGridCostEstimateText). */
  tipLamports: number | null = 0,
) {
  if (!autoGridWide(bins)) return undefined;
  const blocks = autoGridBlockCount(bins);
  const budget = autoGridEpisodeBudgetWarning(
    blocks,
    priorityFeeLamports,
    tipLamports ?? 0,
  );
  return `Faixa larga (${bins} bins): cada rebalanceamento sai em ${blocks} blocos, uma transação cada (refazer a faixa acima do topo pode levar ${blocks + 1}). Entre um bloco e outro o que um devolve fica na carteira até o próximo usar; nada da sua carteira é usado. Se um bloco falhar, o bot tenta de novo sozinho, ${autoGridBlockRetryText(blocks)}; se não terminar com algo na carteira, pausa e avisa quanto (Retomar termina). Se o preço sair da faixa antes do último bloco e não voltar em ${autoGridEpisodeOutWaitMs(settings) / 60_000} min, o rebalanceamento termina com o que dá e o que não cabe fica na carteira (o token na lista 🔒). ${autoGridCostEstimateText(settings, priorityFeeLamports, blocks, tipLamports)}${budget ? ` ${budget}` : ""}`;
}

/** The card's word on a wide grid (pt-BR): "3 blocos por rebalanceamento",
 * or, while one runs, "rebalanceando em blocos: 2 de 3", and on a grid
 * paused in the middle of one "pausado no meio dos blocos: 2 de 3" with what
 * of it is in the wallet. Undefined for a grid of one transaction with
 * nothing in blocks. `short`: the Telegram card's few characters ("3
 * blocos", "blocos 2/3", "⏸ blocos 2/3"). `veil`: how the screen hides an
 * amount (its privacy mode). */
export function autoGridBlocksText(
  rule: {
    minBin: number;
    maxBin: number;
    state?: string;
    quote?: Quote;
    grid?: Pick<AutoGridState, "episode" | "inBlocks"> | null;
  },
  short = false,
  veil: (text: string) => string = (text) => text,
) {
  const episode = rule.grid?.episode;
  if (episode) {
    const { done, total } = episodeProgress(episode);
    if (rule.state === "paused") {
      if (short) return `⏸ blocos ${done}/${total}`;
      const transit = autoGridEpisodeTransitText(rule);
      return `pausado no meio dos blocos: ${done} de ${total}${transit ? ` · na carteira, do rebalanceamento: ${veil(transit)}` : ""}`;
    }
    return short
      ? `blocos ${done}/${total}`
      : `${episode.kind === "rebuild" ? "refazendo a faixa" : "rebalanceando"} em blocos: ${done} de ${total}`;
  }
  if (!autoGridInBlocks(rule)) return undefined;
  const blocks = autoGridBlockCount(rule.maxBin - rule.minBin + 1);
  return short ? `${blocks} blocos` : `${blocks} blocos por rebalanceamento`;
}

/** The rebuild above the top (3.4) as the engine really does it in a pool of
 * this bin step. */
export type AutoGridRebuild = {
  /** Bins from the top of the range to the active bin when the percent
   * rebuilds: the owner's percent, or the minimum shift when it is further. */
  outBins: number;
  /** How far above the top the price is at `outBins` (%). */
  percent: number;
  /** The minimum shift (FOLLOW_MIN_SHIFT_BINS), not the percent, sets
   * `outBins`: in this pool the percent alone would come sooner. */
  byMinimum: boolean;
  /** Bins above the top from which the minutes' clock counts. */
  clockOutBins: number;
  /** The minutes can rebuild before the percent: they are on and their clock
   * starts below `outBins`. */
  byMinutes: boolean;
};

/** Where the rebuild comes in this bin step, undefined when the step is
 * unknown. The rebuild is the follower's move: followDecision and
 * followOutClock decide it on the rule armOpeningFollower writes for a grid
 * (the rebuild's percent and minutes, the top one bin under the price, the
 * anchor at the price). Their first bins are followBuildBin and
 * followClockBins, read here on that rule with the top at bin 0: the screens
 * say what the engine does, never a formula of their own. */
export function autoGridRebuild(
  settings: Pick<
    AutoGridSettings,
    "rebuildAbovePercent" | "rebuildAboveMinutes"
  >,
  binStep: number,
): AutoGridRebuild | undefined {
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return undefined;
  // autoGridRange and every rebuild: the top one bin under the price.
  const rule = {
    maxBin: 0,
    gap: 1,
    anchor: 1,
    thresholdPercent: settings.rebuildAbovePercent,
  };
  const outBins = followBuildBin(rule, binStep) - rule.maxBin;
  const clockOutBins = followClockBins(rule.gap);
  return {
    outBins,
    // The top's price is the upper edge of maxBin (the next bin's price).
    percent: ratio(binStep)
      .pow(outBins - 1)
      .minus(1)
      .mul(100)
      .toNumber(),
    byMinimum: outBins > followMoveBin(rule, binStep) - rule.maxBin,
    clockOutBins,
    byMinutes: settings.rebuildAboveMinutes > 0 && clockOutBins < outBins,
  };
}

/** The rebuild in this pool when the engine does it later than the settings
 * read (pt-BR), or undefined when they hold as they are: "refaz a faixa quando
 * o preço passar 3,0% acima do topo (mínimo de 4 bins neste pool: o 1% e os
 * 3 min não chegam antes)" at bin step 100. */
export function autoGridRebuildEffective(
  settings: Pick<
    AutoGridSettings,
    "rebuildAbovePercent" | "rebuildAboveMinutes"
  >,
  binStep: number | undefined,
) {
  const rebuild =
    binStep === undefined ? undefined : autoGridRebuild(settings, binStep);
  if (!rebuild) return undefined;
  const percent = `${percentText(settings.rebuildAbovePercent)}%`;
  const minutes = settings.rebuildAboveMinutes;
  if (rebuild.byMinimum)
    return `refaz a faixa quando o preço passar ${new Decimal(rebuild.percent).toFixed(1)}% acima do topo (mínimo de ${rebuild.outBins} bins neste pool: ${minutes ? `o ${percent} e os ${minutes} min não chegam antes` : `o ${percent} não chega antes`})`;
  if (minutes && !rebuild.byMinutes)
    return `refaz a faixa acima do topo a ${percent} (os ${minutes} min não chegam antes neste pool: o relógio só conta com o preço ${rebuild.clockOutBins} bins acima do topo)`;
  return undefined;
}

/** "refaz a faixa acima do topo a 1% ou 3 min": the rebuild of the review,
 * the opening notice and the card, the effective one in this pool when it
 * differs (autoGridRebuildEffective). Without a bin step, the settings. */
export function autoGridRebuildText(
  settings: Pick<
    AutoGridSettings,
    "rebuildAbovePercent" | "rebuildAboveMinutes"
  >,
  binStep?: number,
) {
  return (
    autoGridRebuildEffective(settings, binStep) ??
    `refaz a faixa acima do topo a ${percentText(settings.rebuildAbovePercent)}%${
      settings.rebuildAboveMinutes
        ? ` ou ${settings.rebuildAboveMinutes} min`
        : ""
    }`
  );
}

export const AUTO_GRID_DEFAULTS: AutoGridSettings = {
  widthPercent: AUTO_GRID_WIDTH_DEFAULT,
  triggerPercent: AUTO_GRID_PRICE_TRIGGER_DEFAULT,
  triggerMode: "price",
  rebuildAbovePercent: AUTO_GRID_REBUILD_PERCENT_DEFAULT,
  rebuildAboveMinutes: AUTO_GRID_REBUILD_MINUTES_DEFAULT,
  noSellBelowCost: false,
};

const ratio = (binStep: number) =>
  new Decimal(1).plus(new Decimal(binStep).div(10_000));

/** Bins of a range `widthPercent` below its top in this bin step. */
export function autoGridBins(widthPercent: number, binStep: number) {
  if (!(widthPercent > 0 && widthPercent < 100) || !(binStep > 0))
    throw new Error("Largura ou passo do Auto Grid inválido.");
  return Math.ceil(
    Math.log(1 / (1 - widthPercent / 100)) / Math.log(1 + binStep / 10_000),
  );
}

/** Bins of the whole range of these settings in this bin step: its width
 * below the price and, with room above (headroom.ts), the bin of the price
 * and the empty ones over it. What one transaction, one position and the
 * blocks are judged by. */
export const autoGridTotalBins = (
  settings: Pick<AutoGridSettings, "widthPercent" | "abovePercent">,
  binStep: number,
) => {
  const above = headroomBins(headroomPercent(settings), binStep);
  return autoGridBins(settings.widthPercent, binStep) + (above ? above + 1 : 0);
};

/** The room above the price of these settings, to follow their width in a
 * sentence (pt-BR): " e 20% acima", or nothing. */
export const autoGridAboveText = (
  settings: Pick<AutoGridSettings, "abovePercent">,
) =>
  headroomPercent(settings) ? ` e ${headroomPercent(settings)}% acima` : "";

/** The widest whole-percent width that fits in one transaction in this bin
 * step (any integer from the floor to AUTO_GRID_WIDTH_MAX); undefined when
 * not even the hard floor fits. */
function widestFittingWidth(binStep: number) {
  if (!(Number.isSafeInteger(binStep) && binStep > 0)) return undefined;
  for (let width = AUTO_GRID_WIDTH_MAX; width >= AUTO_GRID_WIDTH_FLOOR; width--)
    if (autoGridBins(width, binStep) <= AUTO_GRID_MAX_BINS) return width;
  return undefined;
}

/** The narrowest width an opening accepts in this bin step: the usual
 * AUTO_GRID_WIDTH_MIN (5%) when it fits one transaction, else (a thin pool,
 * steps 1 and 2) the widest range that does, as long as it keeps the hard
 * floor (at least 1% and at least AUTO_GRID_NARROW_MIN_BINS bins). Undefined:
 * not even that fits, the pool is refused. Whole percents only. */
export function autoGridWidthMin(binStep: number): number | undefined {
  const widest = widestFittingWidth(binStep);
  if (widest === undefined) return undefined;
  if (widest >= AUTO_GRID_WIDTH_MIN) return AUTO_GRID_WIDTH_MIN;
  return widest >= AUTO_GRID_WIDTH_FLOOR &&
    autoGridBins(widest, binStep) >= AUTO_GRID_NARROW_MIN_BINS
    ? widest
    : undefined;
}

export function autoGridMaxWidth(binStep: number) {
  const min = autoGridWidthMin(binStep);
  if (min === undefined) return undefined;
  if (min < AUTO_GRID_WIDTH_MIN) return min;
  for (let width = AUTO_GRID_WIDTH_MAX; width >= min; width -= 5)
    if (autoGridBins(width, binStep) <= AUTO_GRID_MAX_BINS) return width;
  return undefined;
}

/** The widest range an opening accepts in this bin step since grids wider
 * than one transaction rebalance in blocks (AUTO_GRID_BLOCK_BINS): the widest
 * one position holds (AUTO_GRID_POSITION_MAX_BINS), never deeper than
 * AUTO_GRID_WIDTH_MAX, in the steps the opening's width takes (5% from 5%
 * up, whole percents in a pool whose minimum is narrower). Examples: step 1
 * → 13, 2 → 24, 5 → 50, 10 → 75, 20 → 90. Undefined when not even the
 * narrowest accepted range exists (autoGridWidthMin). A width up to
 * autoGridMaxWidth still rebalances in one transaction. */
export function autoGridWidestWidth(binStep: number) {
  const min = autoGridWidthMin(binStep);
  if (min === undefined) return undefined;
  const step = min < AUTO_GRID_WIDTH_MIN ? 1 : 5;
  for (let width = AUTO_GRID_WIDTH_MAX; width >= min; width--)
    if (
      (width - min) % step === 0 &&
      autoGridBins(width, binStep) <= AUTO_GRID_POSITION_MAX_BINS
    )
      return width;
  return min;
}

/** Why the pool's step admits no Auto Grid at all (pt-BR). */
export function autoGridNoFitText(binStep: number) {
  return `Neste passo (${binStep}) nem a menor faixa aceita (pelo menos ${AUTO_GRID_WIDTH_FLOOR}% e ${AUTO_GRID_NARROW_MIN_BINS} bins) cabe numa transação (${AUTO_GRID_MAX_BINS} bins): o Auto Grid não serve nesta pool.`;
}

/** The whole-percent width a range of `bins` bins covers below its top in
 * this bin step: the inverse of autoGridBins, rounded down (so autoGridBins
 * of it never exceeds `bins`). What an Auto Grid switched on over a position
 * that already exists stores as its width; its rebuilds keep the range's own
 * bins (the rule's `width`). Undefined for an unusable range or step. */
export function autoGridWidthOfRange(bins: number, binStep: number) {
  if (
    !(Number.isSafeInteger(bins) && bins > 0) ||
    !(Number.isSafeInteger(binStep) && binStep > 0)
  )
    return undefined;
  return Math.floor(
    new Decimal(1).minus(ratio(binStep).pow(-bins)).mul(100).toNumber() + 1e-9,
  );
}

/** Why the range of a position that already exists cannot become an Auto
 * Grid in this bin step (pt-BR), or undefined. The one place of the limit,
 * for the engine (range-follow enableAutoGrid) and every preview: wider than
 * one position holds (AUTO_GRID_POSITION_MAX_BINS; a range wider than one
 * transaction rebalances in blocks, autoGridWide), narrower than an opening
 * of this pool may be (autoGridWidthMin, and AUTO_GRID_NARROW_MIN_BINS when
 * the pool narrows it), or deeper below its top than AUTO_GRID_WIDTH_MAX. */
export function autoGridActivationWidthProblem(
  bins: number,
  binStep: number,
): string | undefined {
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    return "O passo da pool é desconhecido.";
  if (!(Number.isSafeInteger(bins) && bins > 0))
    return "A faixa da posição é inválida.";
  if (bins > AUTO_GRID_POSITION_MAX_BINS)
    return `A faixa desta posição tem ${bins} bins e uma posição cabe até ${AUTO_GRID_POSITION_MAX_BINS}.`;
  const min = autoGridWidthMin(binStep);
  if (min === undefined) return autoGridNoFitText(binStep);
  const minBins = Math.max(
    autoGridBins(min, binStep),
    min < AUTO_GRID_WIDTH_MIN ? AUTO_GRID_NARROW_MIN_BINS : 1,
  );
  const width = autoGridWidthOfRange(bins, binStep)!;
  if (bins < minBins)
    return `A faixa desta posição tem ${bins} ${bins === 1 ? "bin" : "bins"} (${width}% abaixo do topo); neste passo (${binStep}) o Auto Grid precisa de pelo menos ${min}% (${minBins} bins).`;
  // Against the bins of the deepest opening, never the rounded-down width
  // (a range just under 91% would round to 90%).
  const deepest = autoGridBins(AUTO_GRID_WIDTH_MAX, binStep);
  if (bins > deepest)
    return `A faixa desta posição cobre ${width}% abaixo do topo (${bins} bins); o Auto Grid vai até ${AUTO_GRID_WIDTH_MAX}% (${deepest} bins neste passo).`;
  return undefined;
}

/** What an opening asked for (a link, a note, a preset) fitted to this bin
 * step: the width raised to autoGridWidthMin or cut to autoGridMaxWidth (the
 * widest range that fits one transaction: the defaults and the links stay
 * there; a wider range, rebalanced in blocks, is only an explicit choice of
 * the owner, autoGridWidestWidth), and a price trigger that is not
 * usable with that width replaced by autoGridDefaultTrigger(width) (the
 * largest trigger that is at most a narrow range, the usual default on a
 * normal one), and a small one the pool's bins cannot hold (shorter than
 * AUTO_GRID_TRIGGER_MIN_BINS) by the smallest the pool accepts. `askedWidth`/`askedTrigger` are set only when something
 * changed, so the screens can say it. `problem`: even the narrowest accepted
 * range does not fit (or the bin step is unknown): refused, and why. */
export function autoGridFit(
  binStep: number,
  asked: Partial<
    Pick<AutoGridSettings, "widthPercent" | "triggerPercent" | "triggerMode">
  > = {},
):
  | {
      ok: true;
      widthPercent: number;
      triggerPercent: number;
      min: number;
      max: number;
      bins: number;
      askedWidth?: number;
      askedTrigger?: number;
    }
  | { ok: false; problem: string } {
  const min = autoGridWidthMin(binStep);
  const max = autoGridMaxWidth(binStep);
  if (min === undefined || max === undefined)
    return {
      ok: false,
      problem:
        Number.isSafeInteger(binStep) && binStep > 0
          ? autoGridNoFitText(binStep)
          : "O passo da pool é desconhecido.",
    };
  const wanted = asked.widthPercent ?? AUTO_GRID_DEFAULTS.widthPercent;
  const widthPercent = Math.min(Math.max(Math.round(wanted), min), max);
  const wantedTrigger =
    asked.triggerPercent ?? AUTO_GRID_DEFAULTS.triggerPercent;
  const fitsWidth = autoGridTriggerFitsWidth({
    triggerPercent: wantedTrigger,
    triggerMode: "price",
    widthPercent,
  });
  // A small trigger the pool's bins cannot hold becomes the smallest the pool
  // accepts (the nearest to what was asked); one the width cannot hold, the
  // usual default of that width.
  const poolMin = autoGridMinTrigger(binStep);
  const triggerPercent = !fitsWidth
    ? (autoGridDefaultTrigger(widthPercent, binStep) ?? wantedTrigger)
    : autoGridTriggerFitsPool(wantedTrigger, binStep)
      ? wantedTrigger
      : poolMin !== undefined &&
          autoGridTriggerFitsWidth({
            triggerPercent: poolMin,
            triggerMode: "price",
            widthPercent,
          })
        ? poolMin
        : (autoGridDefaultTrigger(widthPercent, binStep) ?? wantedTrigger);
  return {
    ok: true,
    widthPercent,
    triggerPercent,
    min,
    max,
    bins: autoGridBins(widthPercent, binStep),
    ...(asked.widthPercent !== undefined && asked.widthPercent !== widthPercent
      ? { askedWidth: asked.widthPercent }
      : {}),
    ...(asked.triggerPercent !== undefined &&
    asked.triggerPercent !== triggerPercent
      ? { askedTrigger: asked.triggerPercent }
      : {}),
  };
}

export function autoGridFitNote(
  binStep: number,
  fit: Extract<ReturnType<typeof autoGridFit>, { ok: true }>,
  source = "a nota/simulação",
) {
  const parts: string[] = [];
  if (fit.askedWidth !== undefined) {
    parts.push(
      fit.askedWidth > fit.widthPercent
        ? `Neste passo (${binStep}) a faixa máxima numa transação é ${fit.max}% (${autoGridBins(fit.max, binStep)} bins; cabem ${AUTO_GRID_MAX_BINS}); ${source} foi feita para ${fit.askedWidth}%. Abri com ${fit.widthPercent}%: confira (mais larga só escolhendo, e rebalanceia em blocos).`
        : `Neste passo (${binStep}) a faixa mínima é ${fit.min}%; ${source} foi feita para ${fit.askedWidth}%. Abri com ${fit.widthPercent}%: confira.`,
    );
  }
  if (fit.askedTrigger !== undefined) {
    const fitsWidth = autoGridTriggerFitsWidth({
      triggerPercent: fit.askedTrigger,
      triggerMode: "price",
      widthPercent: fit.widthPercent,
    });
    parts.push(
      fitsWidth
        ? `O gatilho de ${fit.askedTrigger}% é curto demais neste passo (${binStep}): vale só ${binsText(autoGridTriggerBins(binStep, fit.askedTrigger)?.min ?? 0)} e o mínimo é ${AUTO_GRID_TRIGGER_MIN_BINS}. ${autoGridMinTrigger(binStep) === fit.triggerPercent ? `Usei ${fit.triggerPercent}%, o menor aceito aqui.` : `Nenhum gatilho de 1% a 4% cabe aqui; usei ${fit.triggerPercent}%, o padrão desta faixa.`}`
        : `O gatilho de ${fit.askedTrigger}% não serve numa faixa de ${fit.widthPercent}%${
            fit.widthPercent < AUTO_GRID_WIDTH_MIN
              ? " (o preço sairia da faixa antes dele)"
              : ""
          }: usei ${fit.triggerPercent}%.`,
    );
  }
  return parts.length ? parts.join(" ") : undefined;
}

/** Why these settings are refused for this bin step (pt-BR), or undefined. */
export function autoGridSettingsProblem(
  s: AutoGridSettings,
  binStep: number,
): string | undefined {
  if (
    !Number.isInteger(s.widthPercent) ||
    s.widthPercent < AUTO_GRID_WIDTH_FLOOR ||
    s.widthPercent > AUTO_GRID_WIDTH_MAX
  )
    return `A largura do Auto Grid vai de ${AUTO_GRID_WIDTH_FLOOR}% a ${AUTO_GRID_WIDTH_MAX}%, em números inteiros.`;
  if (!autoGridTriggerValid(s))
    return autoGridTriggerMode(s) === "price"
      ? `O gatilho do Auto Grid vai de ${AUTO_GRID_PRICE_TRIGGERS[0]}% a ${AUTO_GRID_PRICE_TRIGGERS.at(-1)}% do preço: ${AUTO_GRID_PRICE_TRIGGERS.join(", ")}.`
      : "O gatilho do Auto Grid vai de 10% a 90%, de 10 em 10.";
  if (!autoGridTriggerFitsWidth(s))
    return `Com a faixa de ${s.widthPercent}%, o gatilho vai de ${AUTO_GRID_WIDTH_FLOOR}% a ${s.widthPercent}% (no máximo a largura da faixa): o preço sairia da faixa antes de um gatilho de ${s.triggerPercent}%.`;
  if (
    !Number.isFinite(s.rebuildAbovePercent) ||
    s.rebuildAbovePercent < AUTO_GRID_REBUILD_PERCENT_MIN ||
    s.rebuildAbovePercent > AUTO_GRID_REBUILD_PERCENT_MAX
  )
    return `Refazer a faixa: de ${AUTO_GRID_REBUILD_PERCENT_MIN}% a ${AUTO_GRID_REBUILD_PERCENT_MAX}% acima do topo.`;
  if (
    !Number.isInteger(s.rebuildAboveMinutes) ||
    s.rebuildAboveMinutes < 0 ||
    s.rebuildAboveMinutes > AUTO_GRID_REBUILD_MINUTES_MAX
  )
    return `Refazer a faixa: de 0 a ${AUTO_GRID_REBUILD_MINUTES_MAX} minutos acima do topo (0 desliga).`;
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    return "O passo da pool é desconhecido.";
  const min = autoGridWidthMin(binStep);
  if (min === undefined) return autoGridNoFitText(binStep);
  if (s.widthPercent < min)
    return `Neste passo (${binStep}) a faixa vai de ${min}% a ${autoGridWidestWidth(binStep)}%: ${s.widthPercent}% é estreita demais.`;
  // Past one transaction the rebalance goes in blocks (autoGridWide): any
  // width one position holds.
  const below = autoGridBins(s.widthPercent, binStep);
  if (
    s.abovePercent !== undefined &&
    s.abovePercent !== 0 &&
    !headroomPercent(s)
  )
    return `O espaço acima do preço vai de 1% a ${HEADROOM_MAX_PERCENT}%, em números inteiros (0 = sem espaço).`;
  const bins = autoGridTotalBins(s, binStep);
  if (bins > AUTO_GRID_POSITION_MAX_BINS && bins > below)
    return `A faixa de ${s.widthPercent}% abaixo e ${s.abovePercent}% acima do preço precisa de ${bins} bins neste passo (${binStep}); uma posição cabe até ${AUTO_GRID_POSITION_MAX_BINS}: diminua um dos dois lados.`;
  if (bins > AUTO_GRID_POSITION_MAX_BINS) {
    const max = autoGridWidestWidth(binStep);
    return `A faixa de ${s.widthPercent}% precisa de ${bins} bins neste passo (${binStep}); uma posição cabe até ${AUTO_GRID_POSITION_MAX_BINS}: use até ${max}%.`;
  }
  // Last: the width of the pool comes first, then whether its bins hold a
  // small trigger.
  return autoGridTriggerMode(s) === "price"
    ? autoGridTriggerPoolText(s.triggerPercent, binStep)
    : undefined;
}

/** The range an Auto Grid opens or is rebuilt to: the top one bin under the
 * active bin, `widthPercent` below it. With `abovePercent` (headroom.ts) the
 * floor is the same and the top goes that far above the price. */
export function autoGridRange(
  widthPercent: number,
  binStep: number,
  activeId: number,
  abovePercent = 0,
) {
  const above = headroomBins(abovePercent, binStep);
  const maxBin = above ? activeId + above : activeId - 1,
    minBin = activeId - autoGridBins(widthPercent, binStep),
    width = maxBin - minBin + 1;
  if (minBin < -443636 || maxBin > 443636)
    throw new Error("A faixa do Auto Grid ultrapassa os limites do protocolo.");
  return { minBin, maxBin, width };
}

export type AutoGridTrigger = {
  /** The rebalance fires at or below this bin (on the way down); absent at
   * or below the floor: nothing more to buy there. */
  downBin?: number;
  /** … or at or above this bin (on the way up). */
  upBin?: number;
};

/** The bins of the trigger (3.3) from the last rebalance. The price of the
 * floor is the lower edge of `minBin`; the price of the top is the upper
 * edge of `maxBin` (the price of the next bin). Example: range 0.50–1.00,
 * last 0.65, trigger 30% → 0.605 down, 0.755 up; then the minimum move
 * (1% of the price) is applied, and the result is rounded outwards to whole
 * bins (a bin is the smallest step the price can take). */
export function autoGridTrigger(
  range: { minBin: number; maxBin: number },
  lastBin: number,
  binStep: number,
  triggerPercent: number,
  minMovePercent = AUTO_GRID_MIN_MOVE_PERCENT,
): AutoGridTrigger {
  const r = ratio(binStep);
  const t = new Decimal(triggerPercent).div(100);
  const move = new Decimal(minMovePercent).div(100);
  const ln = (x: Decimal) => x.ln().div(r.ln());
  const out: AutoGridTrigger = {};
  if (lastBin > range.minBin) {
    // Relative to the last rebalance price (1): floor F = r^(min - last).
    const floor = r.pow(range.minBin - lastBin);
    const target = Decimal.min(
      new Decimal(1).minus(t.mul(new Decimal(1).minus(floor))),
      new Decimal(1).minus(move),
    );
    // Largest bin at or below the target (never above the last bin).
    out.downBin = Math.min(
      lastBin - 1,
      lastBin + Math.floor(ln(target).toNumber() + 1e-9),
    );
  }
  const top = r.pow(range.maxBin + 1 - lastBin);
  if (top.gt(1)) {
    const target = Decimal.max(
      new Decimal(1).plus(t.mul(top.minus(1))),
      new Decimal(1).plus(move),
    );
    out.upBin = Math.max(
      lastBin + 1,
      lastBin + Math.ceil(ln(target).toNumber() - 1e-9),
    );
  }
  return out;
}

/** The trigger bins of the price mode (3.3) from the last rebalance: the
 * price falls `triggerPercent`% from the reference or rises half of it. The
 * reference is the price of the last rebalance (the active bin `lastBin`).
 * Example: rebalanced at 0.90, trigger 10% → down at 0.81, up at 0.945; after
 * rebalancing at 0.81 → 0.729 and 0.8505. Rounded so that it never fires
 * before the owner's number: the fall to the bin at or BELOW the target, the
 * rise to the bin at or ABOVE it. The minimum move of the edge mode (1%) still
 * holds as a floor of both. A direction the range cannot reach has no bin:
 * below the floor there is nothing to buy (the range never moves down), and a
 * rise past the top is the rebuild's (3.4), not a rebalance. */
export function autoGridPriceTrigger(
  range: { minBin: number; maxBin: number },
  lastBin: number,
  binStep: number,
  triggerPercent: number,
  minMovePercent = AUTO_GRID_MIN_MOVE_PERCENT,
): AutoGridTrigger {
  const r = ratio(binStep);
  const fall = new Decimal(triggerPercent).div(100);
  const move = new Decimal(minMovePercent).div(100);
  const ln = (x: Decimal) => x.ln().div(r.ln()).toNumber();
  const out: AutoGridTrigger = {};
  const down = Math.min(
    lastBin - 1,
    lastBin +
      Math.floor(
        ln(
          Decimal.min(new Decimal(1).minus(fall), new Decimal(1).minus(move)),
        ) + 1e-9,
      ),
  );
  if (down >= range.minBin) out.downBin = down;
  const up = Math.max(
    lastBin + 1,
    lastBin +
      Math.ceil(
        ln(
          Decimal.max(
            new Decimal(1).plus(fall.div(2)),
            new Decimal(1).plus(move),
          ),
        ) - 1e-9,
      ),
  );
  if (up <= range.maxBin) out.upBin = up;
  return out;
}

/** The trigger bins of these settings, in their own mode, with the
 * hysteresis (autoGridHysteresis) when the settings have one and the
 * direction of the last rebalance is known. */
export function autoGridTriggerFor(
  range: { minBin: number; maxBin: number },
  lastBin: number,
  binStep: number,
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode"> &
    Pick<Partial<AutoGridSettings>, "hysteresisBins">,
  lastDirection?: AutoGridDirection,
): AutoGridTrigger {
  return autoGridHysteresis(
    autoGridTriggerMode(settings) === "price"
      ? autoGridPriceTrigger(range, lastBin, binStep, settings.triggerPercent)
      : autoGridTrigger(range, lastBin, binStep, settings.triggerPercent),
    range,
    settings,
    lastDirection,
  );
}

export type AutoGridDirection = "up" | "down";
/** Histerese: after a rebalance "down", the next "up" needs the price
 * `hysteresisBins` bins above its normal trigger bin, and after one "up"
 * the next "down" that many bins below it. The trigger in the same
 * direction as the last rebalance is untouched, and with the margin off (0)
 * or the direction unknown nothing changes. The margin only delays the
 * opposite trigger, it never removes it: a bin it would push out of the
 * range stays at the range's edge (the floor, or the top). Dropped, a down
 * trigger after a rebalance "up" let the price cross the whole bid side,
 * buying token all the way to the floor with no redistribution. A
 * direction the plain trigger cannot reach (no bin) stays without one. */
export function autoGridHysteresis(
  trigger: AutoGridTrigger,
  range: { minBin: number; maxBin: number },
  settings: Pick<Partial<AutoGridSettings>, "hysteresisBins">,
  lastDirection: AutoGridDirection | undefined,
): AutoGridTrigger {
  const margin = autoGridHysteresisBins(settings);
  if (!margin || !lastDirection) return trigger;
  if (lastDirection === "down" && trigger.upBin !== undefined)
    return {
      ...trigger,
      upBin: Math.max(
        trigger.upBin,
        Math.min(trigger.upBin + margin, range.maxBin),
      ),
    };
  if (lastDirection === "up" && trigger.downBin !== undefined)
    return {
      ...trigger,
      downBin: Math.min(
        trigger.downBin,
        Math.max(trigger.downBin - margin, range.minBin),
      ),
    };
  return trigger;
}
/** The direction a rebalance landed at `toBin` records, from the reference
 * `fromBin` (the last rebalance's bin): only while the settings have a
 * hysteresis (otherwise nothing is stored, as before it existed); a
 * rebalance at the same bin keeps the direction there was. */
export function autoGridDirectionAfter(
  settings: Pick<Partial<AutoGridSettings>, "hysteresisBins">,
  fromBin: number,
  toBin: number,
  previous: AutoGridDirection | undefined,
): AutoGridDirection | undefined {
  if (!autoGridHysteresisBins(settings)) return undefined;
  return toBin > fromBin ? "up" : toBin < fromBin ? "down" : previous;
}

/** The trigger bins as price moves from the price of the last rebalance:
 * `downPercent` (positive: the price falls this much) and `upPercent`. */
export function autoGridTriggerMoves(
  trigger: AutoGridTrigger,
  lastBin: number,
  binStep: number,
) {
  const r = ratio(binStep);
  return {
    downPercent:
      trigger.downBin !== undefined
        ? new Decimal(1)
            .minus(r.pow(trigger.downBin - lastBin))
            .mul(100)
            .toNumber()
        : undefined,
    upPercent:
      trigger.upBin !== undefined
        ? r
            .pow(trigger.upBin - lastBin)
            .minus(1)
            .mul(100)
            .toNumber()
        : undefined,
  };
}

/** "−3,7% / +3,8%": the trigger of a running grid as price moves from its
 * last rebalance, for the cards; undefined when it cannot be told. */
export function autoGridTriggerSummary(
  rule: {
    minBin: number;
    maxBin: number;
    grid?: {
      lastBin: number;
      lastDirection?: AutoGridDirection;
      settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode"> &
        Pick<Partial<AutoGridSettings>, "hysteresisBins">;
    };
  },
  binStep?: number,
) {
  const grid = rule.grid;
  if (!grid || !binStep || !Number.isFinite(grid.lastBin)) return undefined;
  const t = autoGridTriggerFor(
    rule,
    grid.lastBin,
    binStep,
    grid.settings,
    grid.lastDirection,
  );
  const m = autoGridTriggerMoves(t, grid.lastBin, binStep);
  const pct = (v: number, sign: string) => `${sign}${v.toFixed(1)}%`;
  const parts = [
    m.downPercent !== undefined ? pct(m.downPercent, "−") : undefined,
    m.upPercent !== undefined ? pct(m.upPercent, "+") : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" / ") : undefined;
}

/** One trigger of a running grid: its bin, how far the price moves from the
 * last rebalance to reach it, and the same move as a price ratio. */
export type AutoGridTriggerSide = {
  bin: number;
  /** Positive percent: the fall (down) or the rise (up) to this bin. */
  percent: number;
  /** Price at this bin over the price at the last-rebalance bin (< 1 on the
   * way down, > 1 on the way up): times a price or a market cap, it gives the
   * level of the trigger. */
  ratio: number;
};

/** Where the next rebalance fires, for the chart and the cards. */
export type AutoGridTriggerMarkers = {
  /** The bin of the last rebalance (the reference of the percentages). */
  lastBin: number;
  /** Which trigger the rule has (the texts name it). */
  mode: "price" | "edge";
  /** The rule's trigger setting (see AutoGridSettings.triggerPercent). */
  triggerPercent: number;
  /** The bin on the way down; absent when the range has no fall trigger. */
  down?: AutoGridTriggerSide;
  /** … on the way up. */
  up?: AutoGridTriggerSide;
};

/** The two trigger bins of a running grid rule (watching or moving), in its
 * own mode, with the market-price move to each; undefined when the rule has
 * no grid, is not running, or the step is unknown. Reuses the same functions
 * as the rule's watching message and the card's summary. */
export function autoGridTriggerMarkers(
  rule: {
    state?: string;
    /** "x": a SOL-TOKEN grid, whose rule is in the mirrored view
     * (grid-mirror.ts); the markers come out in real bins (the chart's). */
    solSide?: "x";
    minBin: number;
    maxBin: number;
    grid?: {
      lastBin: number;
      lastDirection?: AutoGridDirection;
      settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode"> &
        Pick<Partial<AutoGridSettings>, "hysteresisBins">;
    };
  },
  binStep?: number,
): AutoGridTriggerMarkers | undefined {
  const grid = rule.grid;
  if (!grid || !binStep || !Number.isFinite(grid.lastBin)) return undefined;
  if (rule.state !== "watching" && rule.state !== "moving") return undefined;
  const t = autoGridTriggerFor(
    rule,
    grid.lastBin,
    binStep,
    grid.settings,
    grid.lastDirection,
  );
  const m = autoGridTriggerMoves(t, grid.lastBin, binStep);
  const out: AutoGridTriggerMarkers = {
    lastBin: grid.lastBin,
    mode: autoGridTriggerMode(grid.settings),
    triggerPercent: grid.settings.triggerPercent,
  };
  const side = (bin: number, percent: number): AutoGridTriggerSide => ({
    bin,
    percent,
    ratio: ratio(binStep)
      .pow(bin - grid.lastBin)
      .toNumber(),
  });
  if (t.downBin !== undefined && m.downPercent !== undefined)
    out.down = side(t.downBin, m.downPercent);
  if (t.upBin !== undefined && m.upPercent !== undefined)
    out.up = side(t.upBin, m.upPercent);
  // "down" is still the token falling, "ratio" its price's: only the bins
  // are mirrored back to the pool's own.
  if (rule.solSide === "x") {
    out.lastBin = 0 - out.lastBin;
    if (out.down) out.down = { ...out.down, bin: 0 - out.down.bin };
    if (out.up) out.up = { ...out.up, bin: 0 - out.up.bin };
  }
  return out;
}

export type AutoGridDecision =
  /** Inside the range and the trigger hit: redistribute in place. `manual`:
   * the owner asked for it ("Rebalancear agora") and the trigger did not.
   * `belowFloor`: the price is under the floor (only with `manual`): the same
   * range, only the token spread again, nothing to buy. */
  | {
      kind: "rebalance";
      direction: "down" | "up";
      manual?: true;
      belowFloor?: true;
    }
  /** Above the top long or far enough: rebuild the range at the price. */
  | { kind: "rebuild"; reason: "percent" | "time" }
  /** Above the top, not yet: the minutes clock runs from `since`. */
  | { kind: "above"; since: number }
  /** Nothing to do (inside the range below the trigger, or below the
   * floor holding the token). */
  | { kind: "wait" };

export type AutoGridView = {
  minBin: number;
  maxBin: number;
  /** Active bin at the last rebalance (or at the opening/rebuild). */
  lastBin: number;
  /** Direction of the last in-range rebalance (AutoGridState), for the
   * hysteresis; absent: unknown or the hysteresis off. */
  lastDirection?: AutoGridDirection;
  /** When the price was first seen above the top by the minimum shift in the
   * current episode (ms); cleared when it is seen back. */
  aboveSince?: number;
};

/** What the watcher does now, from the active bin. Rebalances happen with
 * the price inside the range (the reshape keeps the range) and, only when the
 * caller asks for it, under the floor (`belowFloorExit` or the owner's
 * request: the same range, only the token spread again; nothing to buy). */
export function autoGridDecision(
  rule: AutoGridView & AutoGridSettings,
  activeId: number,
  binStep: number,
  now: number,
  options: {
    /** "Rebalancear agora": an explicit action of the owner, carried by the
     * job that runs it and by the operation it builds, never by a stored
     * rule. Inside the range the decision is the rebalance whatever the
     * trigger says; below the floor too (the same range, the token spread
     * again: `belowFloor`); above the top it decides as always (a rebuild). */
    rebalanceNow?: boolean;
    /** The follower's own redistribution of an exit BELOW the floor (the
     * caller has already checked it is due: once per exit, only token in the
     * position): the same range, the token spread again, nothing to buy. It
     * changes nothing inside or above the range. */
    belowFloorExit?: boolean;
  } = {},
): AutoGridDecision {
  if (options.rebalanceNow === true && activeId < rule.minBin)
    return {
      kind: "rebalance",
      direction: "down",
      manual: true,
      belowFloor: true,
    };
  if (options.belowFloorExit === true && activeId < rule.minBin)
    return { kind: "rebalance", direction: "down", belowFloor: true };
  if (
    options.rebalanceNow === true &&
    activeId >= rule.minBin &&
    activeId <= rule.maxBin
  )
    return {
      kind: "rebalance",
      direction: activeId >= rule.lastBin ? "up" : "down",
      manual: true,
    };
  if (activeId > rule.maxBin) {
    if (activeId - rule.maxBin < AUTO_GRID_REBUILD_MIN_OUT_BINS)
      return { kind: "wait" };
    // The top's price is the upper edge of maxBin (the next bin's price).
    const rise = ratio(binStep).pow(activeId - (rule.maxBin + 1));
    if (rise.gte(new Decimal(100).plus(rule.rebuildAbovePercent).div(100)))
      return { kind: "rebuild", reason: "percent" };
    if (activeId - rule.maxBin < AUTO_GRID_CLOCK_MIN_OUT_BINS)
      return { kind: "wait" };
    const since = rule.aboveSince ?? now;
    if (
      rule.rebuildAboveMinutes > 0 &&
      now - since >= rule.rebuildAboveMinutes * 60_000
    )
      return { kind: "rebuild", reason: "time" };
    return { kind: "above", since };
  }
  if (activeId < rule.minBin) return { kind: "wait" };
  const t = autoGridTriggerFor(
    rule,
    rule.lastBin,
    binStep,
    rule,
    rule.lastDirection,
  );
  if (t.downBin !== undefined && activeId <= t.downBin)
    return { kind: "rebalance", direction: "down" };
  if (t.upBin !== undefined && activeId >= t.upBin)
    return { kind: "rebalance", direction: "up" };
  return { kind: "wait" };
}

/** The average cost of all the token in the position, in the pool's quote,
 * with the transaction costs (3.5), from successive observations of the
 * position. Amounts are atomic units as strings: token X and the quote's
 * (lamports for SOL, millionths for USDC). The field names are historical:
 * "sol" means "quote" (the dollar world keeps the same names). */
export type AutoGridBook = {
  /** Token in the position at the last observation. */
  tokens: string;
  /** SOL in the position at the last observation (lamports). */
  sol: string;
  /** Cost of `tokens`, lamports (purchases + transaction costs). */
  cost: string;
  /** SOL received in sales minus the cost of what was sold (lamports). */
  realized: string;
  /** Sales below the average cost: SOL received and what they lost. */
  soldBelowCost: string;
  lossBelowCost: string;
  /** All transaction costs paid (quote atomic units: lamports for SOL, the
   * USDC converted at the SOL price of each payment for the dollar world). */
  txCosts: string;
  /** Dollar world ONLY (written by `payTransactionQuote`, never by the SOL
   * path, so a SOL ledger keeps its JSON byte-identical): the same costs as
   * the raw SOL lamports that were paid, before the conversion. */
  txCostsLamports?: string;
};

export const emptyBook = (tokens = "0", sol = "0"): AutoGridBook => ({
  tokens,
  sol,
  cost: "0",
  realized: "0",
  soldBelowCost: "0",
  lossBelowCost: "0",
  txCosts: "0",
});

/** The book once a rebalance in blocks left `transit` of the position in
 * the wallet (its end, or the price leaving the range before it): a
 * withdrawal. The token goes at the book's average cost (its share of the
 * cost goes with it, so the average stays), the quote as it is; nothing is
 * realized. */
export function bookWithoutTransit(
  book: AutoGridBook,
  transit: { x: string; y: string },
): AutoGridBook {
  const tokens = new Decimal(book.tokens);
  const left = Decimal.max(0, tokens.minus(transit.x || "0"));
  return {
    ...book,
    tokens: left.toFixed(0),
    cost: tokens.gt(0)
      ? new Decimal(book.cost).mul(left).div(tokens).toFixed(0)
      : book.cost,
    sol: Decimal.max(0, new Decimal(book.sol).minus(transit.y || "0")).toFixed(
      0,
    ),
  };
}

/** The book after observing the position with `tokens`/`sol`. The pool trades
 * our bins only at their own prices: between two observations, more token and
 * less SOL is a purchase; less token and more SOL is a sale. Swaps both ways
 * between two observations net out (the observation sees only the result).
 * Anything else (both up, both down beyond rounding) is liquidity added or
 * removed outside the Auto Grid: `changed`, and the book is not touched. */
export function observeBook(
  book: AutoGridBook,
  tokens: string,
  sol: string,
  /** Atomic units read as rounding (a few per bin of the range). */
  dust = 64,
): { book: AutoGridBook; changed: boolean } {
  const t0 = new Decimal(book.tokens),
    s0 = new Decimal(book.sol);
  const t1 = new Decimal(tokens),
    s1 = new Decimal(sol);
  const dT = t1.minus(t0),
    dS = s1.minus(s0);
  if (dT.isZero() && dS.isZero()) return { book, changed: false };
  // Rounding of the share of each bin moves amounts by a few atomic units
  // (and a redistribution sends its remainder away): both a little, the
  // same way or not at all, is not a trade.
  const isDust = (x: Decimal) => x.abs().lte(dust);
  if (isDust(dT) && isDust(dS))
    return { book: { ...book, tokens, sol }, changed: false };
  // The pool trades our bins one way only: token in and SOL out is a
  // purchase, token out and SOL in a sale, however small (a high-priced
  // token moves few atomic units for a lot of SOL). Anything else (both up,
  // both down, one alone) is liquidity changed outside the Auto Grid.
  const bought = dT.gt(0) && dS.lt(0),
    soldNow = dT.lt(0) && dS.gt(0);
  if (!bought && !soldNow) return { book, changed: true };
  if (bought) {
    return {
      book: {
        ...book,
        tokens,
        sol,
        cost: new Decimal(book.cost).plus(dS.neg()).toFixed(0),
      },
      changed: false,
    };
  }
  const sold = dT.neg();
  const share = t0.gt(0) ? sold.div(t0) : new Decimal(1);
  const costOut = new Decimal(book.cost).mul(share);
  const got = Decimal.max(0, dS);
  const below = got.lt(costOut);
  return {
    book: {
      ...book,
      tokens,
      sol,
      cost: new Decimal(book.cost).minus(costOut).toFixed(0),
      realized: new Decimal(book.realized).plus(got).minus(costOut).toFixed(0),
      soldBelowCost: below
        ? new Decimal(book.soldBelowCost).plus(got).toFixed(0)
        : book.soldBelowCost,
      lossBelowCost: below
        ? new Decimal(book.lossBelowCost).plus(costOut.minus(got)).toFixed(0)
        : book.lossBelowCost,
    },
    changed: false,
  };
}

/** A transaction paid (lamports): into the average cost of the token in the
 * position (3.5), or, with no token, straight into the realized result. */
export function payTransaction(book: AutoGridBook, lamports: string) {
  const fee = new Decimal(lamports);
  if (!(fee.isFinite() && fee.gte(0)))
    throw new Error("Custo de transação inválido.");
  const withToken = new Decimal(book.tokens).gt(0);
  return {
    ...book,
    txCosts: new Decimal(book.txCosts).plus(fee).toFixed(0),
    cost: withToken ? new Decimal(book.cost).plus(fee).toFixed(0) : book.cost,
    realized: withToken
      ? book.realized
      : new Decimal(book.realized).minus(fee).toFixed(0),
  };
}

/** A network cost paid in the dollar world: `costLamports` of SOL (fees,
 * rent, priority fee, tip are SOL in both worlds) converted to USDC atomic
 * units at `solUsd`, the SOL price of THAT moment: `ceil(lamports / 1e9 ×
 * solUsd × 1e6)`, frozen (never revalued). It goes where `payTransaction`
 * puts a cost (into the average cost while the book holds token, straight
 * into the realized result otherwise) and into `txCosts`; the raw lamports
 * also go into `txCostsLamports`. Throws when `solUsd` is missing, not finite
 * or not positive: there is NO default SOL price, the caller must refuse. */
export function payTransactionQuote(
  book: AutoGridBook,
  costLamports: string,
  solUsd: number | string | undefined,
): AutoGridBook {
  const fee = new Decimal(costLamports);
  if (!(fee.isFinite() && fee.gte(0)))
    throw new Error("Custo de transação inválido.");
  const price =
    solUsd === undefined || solUsd === null || solUsd === ""
      ? undefined
      : new Decimal(solUsd);
  if (!price || !price.isFinite() || !price.gt(0))
    throw new Error(
      "Preço do SOL em dólar indisponível para converter o custo da transação.",
    );
  // lamports / 1e9 (SOL) × solUsd × 1e6 (USDC atomic) = lamports × solUsd / 1e3.
  const converted = fee
    .mul(price)
    .div(new Decimal(10).pow(9 - QUOTE_DECIMALS.USDC))
    .ceil();
  const paid = payTransaction(book, converted.toFixed(0));
  return {
    ...paid,
    txCostsLamports: new Decimal(book.txCostsLamports ?? "0")
      .plus(fee)
      .toFixed(0),
  };
}

/** `payTransaction` for either world: SOL pays the lamports as they are
 * (byte-identical to `payTransaction`, `solUsd` unused); USDC converts at
 * `solUsd` (`payTransactionQuote`). */
export function payTransactionIn(
  quote: Quote,
  book: AutoGridBook,
  costLamports: string,
  solUsd?: number | string,
): AutoGridBook {
  return quote === "USDC"
    ? payTransactionQuote(book, costLamports, solUsd)
    : payTransaction(book, costLamports);
}

/** The lowest bin the sale may start at with "não vender abaixo do custo"
 * (3.6): the bin of the average cost, or above the price. `priceOfBin`
 * converts a bin id to quote per whole token (SOL per token; USDC per token
 * in the dollar world), `decimals` is token X's and `quoteDecimals` the
 * quote's (9 SOL, 6 USDC; absent = SOL). */
export function noSellBelowCostBin(
  book: AutoGridBook,
  activeId: number,
  decimals: number,
  priceOfBin: (bin: number) => Decimal,
  quoteDecimals = QUOTE_DECIMALS.SOL,
) {
  const tokens = new Decimal(book.tokens);
  if (!tokens.gt(0)) return activeId + 1;
  const average = new Decimal(book.cost)
    .div(new Decimal(10).pow(quoteDecimals))
    .div(tokens.div(new Decimal(10).pow(decimals)));
  let bin = activeId + 1;
  // Bins are at most a few hundred apart inside one position.
  while (priceOfBin(bin).lt(average) && bin - activeId < 1400) bin++;
  return bin;
}

/** The Auto Grid mode of a range follower (RangeFollowRule.grid): the
 * follower already rebuilds the range above the top (its move, with the
 * settings' percent and minutes); the grid adds the rebalance inside the
 * range, the average cost and the cycles. */
export type AutoGridState = {
  settings: AutoGridSettings;
  /** Active bin at the last rebalance, the opening or the last rebuild. */
  lastBin: number;
  lastRebalanceAt?: string;
  lastDirection?: AutoGridDirection;
  rebalances: number;
  book: AutoGridBook;
  /** Liquidity changed outside the Auto Grid: the average cost is no longer
   * known, so the book stops (the rebalances go on). */
  bookStoppedAt?: string;
  /** When it was last paused (pauseRangeFollower): the owner's adds and
   * withdrawals after it are what its resume must not book as trades. */
  pausedAt?: string;
  /** Dollar world ONLY (written by `bookOwnerDeposit`, never by the SOL path,
   * so a SOL ledger keeps its JSON byte-identical): the owner's USDC adds
   * already counted in the cycle's starting capital and in the book, by
   * operation id (the latest ones), so a resume never counts one twice. */
  addedOps?: string[];
  cycle: AutoGridCycle;
  cycles: number;
  /** The last closed cycles, oldest first. */
  closedCycles: Required<AutoGridCycle>[];
  /** What all the closed cycles gained, from the first one (lamports). */
  cyclesGain?: string;
  /** Token X's decimals: the average cost in quote per whole token. */
  decimalsX?: number;
  /** Ended by its owner ("Encerrar"): written once, right before the rule
   * is removed, so the history clears the position's Auto Grid. */
  endedAt?: string;
  /** Switched on over a position that already existed (range-follow
   * enableAutoGrid), not by an opening: the book and the cycles start at this
   * instant, from the position's value at the price then, never from its
   * earlier history. Absent on every grid opened as one. */
  activatedAt?: string;
  inBlocks?: true;
  /** A rebalance (or a rebuild above the top) of a range wider than one
   * transaction, under way in blocks (auto-grid-blocks.ts): written before
   * each block is signed (write-ahead), cleared when it ends. While it
   * stands no trigger starts another one. Absent on every grid of
   * AUTO_GRID_MAX_BINS or fewer. */
  episode?: AutoGridEpisode;
};

/** A rebalance of a wide grid in blocks, from its first plan to its end: the
 * shared record of an episode (block-episode.ts) and what only a grid's
 * says. */
export type AutoGridEpisode = BlockEpisode & {
  /** "rebalance": the same range, redistributed (by the trigger, the owner's
   * Rebalancear agora, the redistribution under the floor); "rebuild": the
   * range rebuilt one bin under the price, above the top. */
  kind: "rebalance" | "rebuild";
  reason: "trigger" | "manual" | "below-floor";
  /** The reference (grid.lastBin) when it started. */
  fromBin: number;
  /** The range of the position when it started, and the range it leaves. */
  fromRange: { minBin: number; maxBin: number };
  /** The owner changed the position meanwhile (an add or a withdrawal): the
   * next plan anchors again at the price of then, with what the position
   * holds now plus the transit, never the totals of before. Also after the
   * price crossed the outer bins of a block (BlockEdgeCrossed). */
  reanchor?: true;
  /** When a new plan first found the price out of the range with its token
   * (above the top) or its quote (under the floor) in the wallet beyond the
   * rounding: the episode waits for the price at most
   * autoGridEpisodeOutWaitMs from then. Gone with the next plan. */
  outSince?: string;
  /** The plan placed what it could and left this token of the transit in
   * the wallet (the price stayed out of the range): its end says so. */
  stuck?: "x" | "y";
};

export { episodeNextStep, episodeProgress };
/** Whether a new plan of the episode anchors again at the price of now:
 * only when the price moved as far as the grid's trigger from the episode's
 * anchor, or left the side of the range the plan was made for (a rebalance
 * leaving the range, a rebuild's price falling back to its range, the
 * redistribution under the floor seeing the price back in it). Otherwise the
 * new plan keeps the episode's target, anchored where it began
 * (auto-grid-blocks.ts `keep`). */
export function episodeReanchors(
  episode: Pick<AutoGridEpisode, "range" | "target">,
  settings: Pick<AutoGridSettings, "triggerPercent" | "triggerMode"> &
    Pick<Partial<AutoGridSettings>, "hysteresisBins">,
  active: number,
  binStep: number,
) {
  const { range } = episode;
  const anchor = episode.target.anchor;
  if (anchor > range.maxBin) return active <= range.maxBin;
  if (anchor < range.minBin) return active >= range.minBin;
  if (active < range.minBin || active > range.maxBin) return true;
  const t = autoGridTriggerFor(range, anchor, binStep, settings);
  return (
    (t.downBin !== undefined && active <= t.downBin) ||
    (t.upBin !== undefined && active >= t.upBin)
  );
}
/** The episode after the owner gives the grid back (Retomar, the end of a
 * manual operation), and its funds in the wallet for the owner: the shared
 * rules of an episode (block-episode.ts). */
export { episodeResumed, episodeTransitText };
/** What leaving a grid in the middle of a rebalance in blocks does to the
 * funds of it in the wallet (pt-BR), said before the owner confirms: closing
 * ("close"), closing and selling ("sell") or switching the grid off ("end")
 * never puts them back in the position nor sells them; they stay in the
 * wallet. Undefined when no episode holds any. Never a refusal.
 * `hideAmounts`: the panel's hidden-values mode, the same words with "••••"
 * in place of the amounts. */
export function autoGridTransitWarning(
  rule: {
    quote?: Quote;
    solSide?: "x";
    grid?: Pick<AutoGridState, "episode"> | null;
  },
  action: "close" | "sell" | "end",
  symbolX = "token",
  options: { hideAmounts?: boolean } = {},
) {
  const text = autoGridEpisodeTransitText(rule, { symbolX });
  if (!text) return undefined;
  const amounts = options.hideAmounts ? "••••" : text;
  const what =
    action === "end"
      ? "Desligar o Auto Grid agora não os põe de volta na posição"
      : action === "sell"
        ? "Fechar e vender não os vende nem os põe de volta"
        : "Fechar não os põe de volta nem os vende";
  return `Rebalanceamento em blocos pela metade: estão na carteira, fora da pool, ${amounts}. ${what}: ficam na carteira.`;
}
/** The funds of a grid's episode in the wallet, in the owner's words ("0,52
 * SOL e 1.234 TKN"), at the decimals it recorded when it started (or the
 * ones given, for an episode from before it kept them); undefined when it
 * holds none. */
export function autoGridEpisodeTransitText(
  rule: {
    quote?: Quote;
    solSide?: "x";
    grid?: Pick<AutoGridState, "episode"> | null;
  },
  fallback: { x?: number; y?: number; symbolX?: string } = {},
) {
  const episode = rule.grid?.episode;
  if (!episode || !episodeHasTransit(episode)) return undefined;
  const quote = rule.quote ?? "SOL";
  return episodeTransitText(
    // X the token (a SOL-TOKEN grid's funds are mirrored: grid-mirror.ts).
    rule.solSide === "x"
      ? { ...episode, transit: { x: episode.transit.y, y: episode.transit.x } }
      : episode,
    episode.token ?? {
      decimalsX: fallback.x ?? 0,
      decimalsY: fallback.y ?? QUOTE_DECIMALS[quote],
      symbolX: fallback.symbolX ?? "token",
    },
    QUOTE_NAME[quote],
  );
}
/** How long a rebalance in blocks waits, with its token above the top or its
 * quote under the floor in the wallet, for the price to come back before it
 * places what it can without them: the grid's own time above the top (its
 * rebuild minutes), 3 minutes with that rule off, never more than 30 (half
 * the episode's hour). A wick shorter than that finishes the episode with
 * everything. */
export const autoGridEpisodeOutWaitMs = (
  settings: Partial<Pick<AutoGridSettings, "rebuildAboveMinutes">>,
) =>
  Math.min(30, Math.max(1, Math.round(settings.rebuildAboveMinutes || 3))) *
  60_000;
/** The pause's own reason, without what autoGridEpisodePauseText added to
 * it: what to compare with the writer's constant (the global pause, the
 * budget's). */
export const pauseReasonOf = (message: string | undefined) =>
  (message ?? "").replace(
    / Estão na carteira, do rebalanceamento: .*\. Retomar termina o rebalanceamento primeiro \(põe isso de volta na posição\)\.$/,
    "",
  );
/** What a pause of a grid in the middle of a rebalance in blocks adds to its
 * reason (pt-BR), whoever pauses it: the episode's funds in the wallet and
 * that Retomar puts them back first. Empty when the episode holds none. */
export function autoGridEpisodePauseText(
  rule: {
    quote?: Quote;
    solSide?: "x";
    grid?: Pick<AutoGridState, "episode"> | null;
  },
  fallback: { x?: number; y?: number } = {},
) {
  const amounts = autoGridEpisodeTransitText(rule, fallback);
  return amounts
    ? ` Estão na carteira, do rebalanceamento: ${amounts}. Retomar termina o rebalanceamento primeiro (põe isso de volta na posição).`
    : "";
}
export { episodeHasTransit, episodeCapReason };

/** What all the closed cycles gained (quote atomic units, any world: the
 * cycles' start and end are in the quote's units): the running total, or, for
 * a grid from before it was kept, the sum of the cycles it still holds when
 * those are all of them; unknown otherwise. */
export function cyclesGainOf(grid: AutoGridState) {
  if (grid.cyclesGain !== undefined) return grid.cyclesGain;
  if (grid.cycles !== grid.closedCycles.length) return undefined;
  return grid.closedCycles
    .reduce(
      (sum, c) => sum.plus(new Decimal(c.endSol).minus(c.startSol)),
      new Decimal(0),
    )
    .toFixed(0);
}
export const AUTO_GRID_CYCLES_KEPT = 20;
/** How many owner adds `addedOps` remembers. */
const AUTO_GRID_ADDED_OPS_KEPT = 50;

/** Dollar world: the owner added `deposit` (USDC atomic units, only the quote)
 * to the position. It is capital placed, not a gain nor a trade: the cycle's
 * starting quote grows by it (so the cycle's result, end minus start, is
 * only what the grid made) and the book's quote in the position grows by it
 * (so the next observation sees no liquidity change and the average cost,
 * the token and the realized result stay as they were). A book already
 * stopped stays stopped. The operations are remembered (`addedOps`). */
export function bookOwnerDeposit(
  grid: AutoGridState,
  deposit: string,
  operations: string[],
): AutoGridState {
  const added = new Decimal(deposit);
  if (!added.isFinite() || added.isNegative())
    throw new Error("Depósito inválido para o livro do Auto Grid.");
  return {
    ...grid,
    book: grid.bookStoppedAt
      ? grid.book
      : {
          ...grid.book,
          sol: new Decimal(grid.book.sol).plus(added).toFixed(0),
        },
    cycle: {
      ...grid.cycle,
      startSol: new Decimal(grid.cycle.startSol).plus(added).toFixed(0),
    },
    addedOps: [...(grid.addedOps ?? []), ...operations].slice(
      -AUTO_GRID_ADDED_OPS_KEPT,
    ),
  };
}

/** The grid of a range just opened (or armed) with `amountX`/`amountY` in it
 * (atomic units) at `activeId`. */
export function initialGridState(
  settings: AutoGridSettings,
  activeId: number,
  amountX: string,
  amountY: string,
  at: string,
): AutoGridState {
  return {
    settings,
    lastBin: activeId,
    rebalances: 0,
    book: emptyBook(amountX, amountY),
    cycle: { startedAt: at, startSol: amountY },
    cycles: 0,
    closedCycles: [],
  };
}

/** A cycle: from a range (re)built with all the SOL until the price leaves it
 * above (3.5). `startSol`/`endSol` are the quote's atomic units (lamports for
 * SOL, millionths for USDC); a cycle holds no transaction costs of its own,
 * those live in the book. */
export type AutoGridCycle = {
  startedAt: string;
  startSol: string;
  endedAt?: string;
  endSol?: string;
};

/** The cycle once a rebalance in blocks left `transit` in the wallet, as the
 * book lets it go (bookWithoutTransit): its quote leaves the cycle's start,
 * and its token the quote the book says it cost (its share of the cost), so
 * the next rebuild's gain counts only what stayed in the position. */
export function cycleWithoutTransit(
  cycle: AutoGridCycle,
  book: Pick<AutoGridBook, "tokens" | "cost">,
  transit: { x: string; y: string },
): AutoGridCycle {
  const tokens = new Decimal(book.tokens || "0");
  const out = Decimal.min(tokens, new Decimal(transit.x || "0"));
  const cost = tokens.gt(0)
    ? new Decimal(book.cost || "0").mul(out).div(tokens)
    : new Decimal(0);
  const leaves = cost.plus(transit.y || "0");
  if (leaves.lte(0)) return cycle;
  return {
    ...cycle,
    startSol: Decimal.max(0, new Decimal(cycle.startSol).minus(leaves)).toFixed(
      0,
    ),
  };
}

/** The cycle closed by a rebuild: SOL at the end (the position is all SOL
 * above the top) and the next one starting with it. */
export function closeCycle(
  cycle: AutoGridCycle,
  endSol: string,
  at: string,
): { closed: Required<AutoGridCycle>; next: AutoGridCycle; gain: string } {
  const closed = { ...cycle, endedAt: at, endSol };
  return {
    closed: closed as Required<AutoGridCycle>,
    next: { startedAt: at, startSol: endSol },
    gain: new Decimal(endSol).minus(cycle.startSol).toFixed(0),
  };
}
