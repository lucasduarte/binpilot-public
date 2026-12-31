import { gridSolSide } from "./grid-mirror";
import Decimal from "decimal.js";
import {
  AUTO_GRID_DEFAULTS,
  autoGridShapeMark,
  autoGridShapeLabel,
  type AutoGridShape,
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  AUTO_GRID_PRICE_TRIGGER_DEFAULT,
  autoGridActivationWidthProblem,
  autoGridCostEstimateText,
  autoGridDefaultTrigger,
  autoGridEqualBinsText,
  autoGridHysteresisBins,
  autoGridRebuildText,
  autoGridSettingsProblem,
  autoGridTriggerCaveat,
  autoGridTriggerChoices,
  autoGridTriggerLabel,
  autoGridTriggerSummary,
  autoGridBlockCount,
  autoGridBlocksMark,
  autoGridWide,
  autoGridWideWarning,
  autoGridWidthOfRange,
  initialGridState,
  type AutoGridSettings,
  type AutoGridState,
} from "./auto-grid-policy";
import { QUOTE_NAME, USDC_MINT, quoteStrictOfPool, type Quote } from "./quote";
import { followDecision, holdsTokenX } from "./range-follow-policy";
import { SOL } from "./tokens";
import type { RangeFollowRule } from "./types";

/** What the owner picks: the width is the range's own (autoGridWidthOfRange),
 * the rest has the opening's choices, defaults and checks. */
export type AutoGridActivationChoice = Pick<
  AutoGridSettings,
  "triggerPercent" | "rebuildAbovePercent" | "rebuildAboveMinutes"
> & {
  /** Histerese in bins; 0 or absent = off. */
  hysteresisBins?: number;
  /** The grid's shape (auto-grid-policy.ts autoGridStrategy); absent =
   * Bid-Ask. */
  shape?: AutoGridShape;
};
/** A choice with every number set (the screens' drafts); the shape stays
 * optional (absent = Bid-Ask). */
export type AutoGridActivationDraft = Required<
  Omit<AutoGridActivationChoice, "shape">
> &
  Pick<AutoGridActivationChoice, "shape">;

/** Where the price is against the range: above the top (the position is all
 * quote), inside it, or below the floor (all token). */
export type AutoGridActivationSide = "above" | "in" | "below";
export const autoGridActivationSide = (range: {
  minBin: number;
  maxBin: number;
  activeId: number;
}): AutoGridActivationSide =>
  range.activeId > range.maxBin
    ? "above"
    : range.activeId < range.minBin
      ? "below"
      : "in";

/** The choice the screens start with for a range of this width: the trigger
 * an opening of that width would get (autoGridDefaultTrigger), the rebuild of
 * a new grid (1% or 3 min), no histerese and the Bid-Ask (no shape). */
export function autoGridActivationDefaults(
  widthPercent: number,
  binStep: number,
): AutoGridActivationDraft {
  return {
    triggerPercent:
      autoGridDefaultTrigger(widthPercent, binStep) ??
      AUTO_GRID_PRICE_TRIGGER_DEFAULT,
    rebuildAbovePercent: AUTO_GRID_DEFAULTS.rebuildAbovePercent,
    rebuildAboveMinutes: AUTO_GRID_DEFAULTS.rebuildAboveMinutes,
    hysteresisBins: 0,
  };
}

/** The settings the rule stores: always the price trigger, never the sale
 * below cost, a histerese only when on (0 is stored as absent). */
export function autoGridActivationSettings(
  choice: AutoGridActivationChoice,
  widthPercent: number,
): AutoGridSettings {
  const hysteresisBins = autoGridHysteresisBins(choice);
  return {
    widthPercent,
    triggerPercent: choice.triggerPercent,
    triggerMode: "price",
    rebuildAbovePercent: choice.rebuildAbovePercent,
    rebuildAboveMinutes: choice.rebuildAboveMinutes,
    noSellBelowCost: false,
    ...(hysteresisBins ? { hysteresisBins } : {}),
    ...autoGridShapeMark(choice.shape ?? "bidask"),
  };
}

/** Why this choice is refused for a range of `widthPercent` in this bin step
 * (pt-BR), or undefined: the opening's own checks (autoGridSettingsProblem:
 * the trigger of the width, the small trigger of the pool, the rebuild), and
 * a histerese of 0 to AUTO_GRID_HYSTERESIS_MAX_BINS bins. */
export function autoGridActivationChoiceProblem(
  choice: AutoGridActivationChoice,
  widthPercent: number,
  binStep: number,
): string | undefined {
  const h = choice.hysteresisBins ?? 0;
  if (!Number.isInteger(h) || h < 0 || h > AUTO_GRID_HYSTERESIS_MAX_BINS)
    return `Histerese: de 0 a ${AUTO_GRID_HYSTERESIS_MAX_BINS} bins (0 desliga).`;
  return autoGridSettingsProblem(
    autoGridActivationSettings(choice, widthPercent),
    binStep,
  );
}

/** The value of `amountX` atomic units of token X at the active bin, in the
 * quote's atomic units (the price of a bin is r^id in atomic units, as
 * followExitAmountY counts it), rounded down. */
export function valueAtActiveBin(
  amountX: string,
  activeId: number,
  binStep: number,
) {
  const step = new Decimal(1).plus(new Decimal(binStep).div(10_000));
  return new Decimal(amountX || "0")
    .mul(step.pow(activeId))
    .toFixed(0, Decimal.ROUND_DOWN);
}

/** Where the rule armed now starts, for each side of the price:
 * - above the top: exactly where a grid opened on this range would be once
 *   the price rose above it (the reference and the anchor one bin over the
 *   top, the top one bin under the price after a rebuild), so the rebuild
 *   comes at the percent or the minutes as always, at the first look if the
 *   price is already past it;
 * - inside: the reference is the price now, so nothing moves until the
 *   trigger;
 * - below the floor: the floor is the reference (a price outside the range is
 *   none), and the follower's one redistribution under the floor applies.
 * The follower's baseline is the one of a follower armed there
 * (range-follow armedBaseline): the quote above the range, else what the
 * liquidity becomes above it, with its time in the range starting now. The
 * book starts with the amounts read and the token valued at the active bin,
 * no opening cost; the cycle with the whole position at that value. */
export function autoGridActivationBaseline(input: {
  snapshot: {
    activeId: number;
    binStep: number;
    minBin: number;
    maxBin: number;
    amountX: string;
    amountY: string;
  };
  /** What the liquidity becomes above the range (followExitAmountY). */
  exitAmountY: string;
  settings: AutoGridSettings;
  decimalsX: number;
  at: string;
}) {
  const { snapshot: s, settings, at } = input;
  const side = autoGridActivationSide(s);
  const above = side === "above" && !holdsTokenX(s.amountX);
  const anchor = above ? s.maxBin + 1 : s.activeId;
  const lastBin =
    side === "above" ? s.maxBin + 1 : side === "below" ? s.minBin : s.activeId;
  const tokens = holdsTokenX(s.amountX) ? s.amountX : "0";
  const cost = valueAtActiveBin(tokens, s.activeId, s.binStep);
  const start = new Decimal(s.amountY || "0").plus(cost).toFixed(0);
  const base = initialGridState(settings, lastBin, tokens, s.amountY, at);
  const grid: AutoGridState = {
    ...base,
    book: { ...base.book, cost },
    cycle: { startedAt: at, startSol: start },
    decimalsX: input.decimalsX,
    activatedAt: at,
    // Switched on wider than one transaction: its rebalance goes in blocks.
    ...autoGridBlocksMark(s.maxBin - s.minBin + 1),
  };
  return {
    side,
    width: s.maxBin - s.minBin + 1,
    gap: 1,
    anchor,
    minBin: s.minBin,
    maxBin: s.maxBin,
    amountY: above ? s.amountY : input.exitAmountY,
    inRangeSince: above ? undefined : at,
    grid,
  };
}

// ---- refusals the screens can tell before asking the engine ---------------
export const ACTIVATION_GRID_LIVE =
  "Esta posição já está em Auto Grid. Ajuste, pause ou retome pelo controle dele.";
export const ACTIVATION_DUAL =
  "Posição em Auto Grid dual: o Auto Grid dual move a faixa dela. Encerre-o antes de ativar o Auto Grid.";
export const ACTIVATION_WORLD =
  "O Auto Grid exige uma pool com SOL (TOKEN-SOL ou SOL-TOKEN) ou TOKEN-USDC.";
export const ACTIVATION_USDC_OFF =
  "As pools em dólar (USDC) estão desligadas. Ligue-as nas configurações para usar esta função.";
export const ACTIVATION_USDC_GRID_OFF =
  "O Auto Grid das pools em dólar (USDC) está desligado. Ligue-o nas configurações para usar esta função.";
export const ACTIVATION_USDC_STRATEGY =
  "Esta estratégia não está liberada para as pools em dólar (USDC). Ajuste as estratégias liberadas nas configurações.";
export const ACTIVATION_EMPTY =
  "A posição está sem liquidez: não há o que o Auto Grid redistribuir.";
export const ACTIVATION_TPSL =
  "Esta posição tem TP/SL. Desligue o TP/SL antes de ativar o Auto Grid: nele sair é só sacar (sem TP/SL nem Zap Out).";
export const ACTIVATION_FEES_ABOVE =
  "Esta posição tem “Taxas ao sair por cima” ligada. Desligue antes de ativar o Auto Grid: ele não vende o token nem as taxas sozinho.";
export const ACTIVATION_FEES_IN_RANGE =
  "Esta posição tem “Coletar na faixa” ligada. Desligue antes de ativar o Auto Grid: ele não vende o token nem as taxas sozinho.";
export const ACTIVATION_TP_LADDER =
  "Esta posição tem “TP em escada” ligado. Desligue antes de ativar o Auto Grid: a escada retiraria parte da liquidez dele.";
export const ACTIVATION_EDGE_FLIP =
  "Esta posição tem “Troca de forma na borda” ligada. Desligue antes de ativar o Auto Grid: as duas redistribuiriam a mesma liquidez.";
export const ACTIVATION_REWARDS =
  "A posição tem recompensas de farm pendentes: colete-as antes de ativar o Auto Grid (ele não as coleta sozinho).";
export const ACTIVATION_PENDING =
  "Conclua ou cancele a operação pendente desta posição antes de ativar o Auto Grid.";
export const ACTIVATION_FOLLOWER_MOVING =
  "O acompanhamento desta posição está movendo a faixa agora. Espere terminar e tente de novo.";
export const ACTIVATION_RANGE_CHANGED =
  "A faixa da posição mudou desde a prévia. Nada foi ativado: veja a prévia de novo.";
export const ACTIVATION_CHANGED =
  "A regra desta posição mudou durante a ativação. Nada foi ativado: veja a prévia de novo.";
export const ACTIVATION_STOPPING =
  "O engine está encerrando. Nada foi ativado: tente de novo em alguns segundos.";
export const ACTIVATION_PLANNED =
  "Há uma operação revisada nesta posição que o Auto Grid não permite (Zap Out, reshape, mover a faixa ou saída de TP/SL). Cancele-a ou espere expirar antes de ativar o Auto Grid.";
export const ACTIVATION_RESHAPE_EPISODE =
  "Há uma redistribuição em blocos desta posição que ainda não terminou: retome-a (Retomar o resto) ou cancele-a antes de ativar o Auto Grid. Com o Auto Grid ligado, ela não poderia mais ser retomada.";
/** The preview the activation confirms is at most this old. */
export const AUTO_GRID_ACTIVATION_PREVIEW_MAX_AGE_MS = 2 * 60_000;
export const ACTIVATION_STALE =
  "A prévia tem mais de 2 minutos: o preço pode ter mudado. Nada foi ativado: revise de novo.";
export const ACTIVATION_OUTCOME_CHANGED =
  "O preço mudou desde a prévia e o primeiro movimento do Auto Grid não seria o que ela mostrou. Nada foi ativado: revise de novo.";
export const ACTIVATION_HOOK =
  "Um token desta pool tem transfer hook (lista de tokens liberados): o Auto Grid só liga nele por uma abertura nova, com o aviso de risco.";

export function autoGridActivationWorld(pool: {
  mintX: string;
  mintY: string;
  symbolX?: string;
}): { quote: Quote } | { refusal: string } {
  if (pool.mintY === SOL && pool.mintX !== SOL) return { quote: "SOL" };
  // SOL-TOKEN: the grid is mirrored there (grid-mirror.ts).
  if (gridSolSide(pool)) return { quote: "SOL" };
  if (
    pool.mintY === USDC_MINT &&
    quoteStrictOfPool({
      mintX: pool.mintX,
      mintY: pool.mintY,
      ...(pool.symbolX ? { symbolX: pool.symbolX } : {}),
    }) === "USDC"
  )
    return { quote: "USDC" };
  return { refusal: ACTIVATION_WORLD };
}

/** What the panel and the bot can tell without the engine (the same words
 * the engine refuses with): another Auto Grid or a dual on the position, the
 * pool's world (and the dollar world's switches), the range's width, no
 * liquidity, and a TP/SL or a fee rule that an Auto Grid does not allow.
 * Undefined: the engine decides the rest (vault, global pause, pending
 * operations, rewards, the token) on its preview. */
export function autoGridActivationBlocked(input: {
  position: {
    minBin: number;
    maxBin: number;
    amountX?: string;
    amountY?: string;
    pool: {
      binStep: number;
      x: { mint: string; symbol?: string };
      y: { mint: string };
    };
  };
  grid?: boolean;
  dual?: boolean;
  /** A TP/SL rule that is not off (armed, paused or exiting). */
  exit?: boolean;
  feesAbove?: boolean;
  feesInRange?: boolean;
  /** The TP em escada of the position is armed (tp-ladder.ts). */
  tpLadder?: boolean;
  /** The troca de forma na borda of the position is on (edge-flip.ts). */
  edgeFlip?: boolean;
  /** The dollar world's switches as the screen knows them. */
  usdc?: { enabled: boolean; grid: boolean; strategies: readonly string[] };
}): string | undefined {
  const { position: p } = input;
  if (input.grid) return ACTIVATION_GRID_LIVE;
  if (input.dual) return ACTIVATION_DUAL;
  const world = autoGridActivationWorld({
    mintX: p.pool.x.mint,
    mintY: p.pool.y.mint,
    symbolX: p.pool.x.symbol,
  });
  if ("refusal" in world) return world.refusal;
  if (world.quote === "USDC") {
    if (!input.usdc?.enabled) return ACTIVATION_USDC_OFF;
    if (!input.usdc.grid) return ACTIVATION_USDC_GRID_OFF;
    if (!input.usdc.strategies.length) return ACTIVATION_USDC_STRATEGY;
  }
  const width = autoGridActivationWidthProblem(
    p.maxBin - p.minBin + 1,
    p.pool.binStep,
  );
  if (width) return width;
  if (
    input.position.amountX !== undefined &&
    input.position.amountY !== undefined &&
    !(Number(p.amountX) > 0) &&
    !(Number(p.amountY) > 0)
  )
    return ACTIVATION_EMPTY;
  if (input.exit) return ACTIVATION_TPSL;
  if (input.feesAbove) return ACTIVATION_FEES_ABOVE;
  if (input.feesInRange) return ACTIVATION_FEES_IN_RANGE;
  if (input.tpLadder) return ACTIVATION_TP_LADDER;
  if (input.edgeFlip) return ACTIVATION_EDGE_FLIP;
  return undefined;
}

/** What the preview tells, in the order the screens show it (pt-BR). Each
 * line has its icon for the bot; the panel shows the text alone. */
export type AutoGridActivationLine = { icon: string; text: string };

/** The facts of the position the lines depend on (a chain read for the
 * engine's preview; the card's read for the bot's settings screen). */
export type AutoGridActivationFacts = {
  minBin: number;
  maxBin: number;
  activeId: number;
  binStep: number;
  quote: Quote;
  /** Quote atomic units in the position (above the top: all of it). */
  amountY: string;
  /** A plain "Acompanhar" of this position will be replaced. */
  replacesFollower?: boolean;
  /** Bins with no liquidity above the price (autoGridActivationEmptyAbove):
   * a position opened with one token and room above. Absent: none. */
  emptyAbove?: number;
};
/** How many bins above the price hold nothing: the price inside the range
 * and no token in the position (bins above the price hold only token, so
 * none of it means they are empty: an opening of SOL only with room above,
 * headroom.ts). 0 on any other position. */
export function autoGridActivationEmptyAbove(
  range: { minBin: number; maxBin: number; activeId: number },
  holdsToken: boolean,
) {
  return !holdsToken && autoGridActivationSide(range) === "in"
    ? Math.max(0, range.maxBin - range.activeId)
    : 0;
}

/** What the grid's first look does right after the activation, with the
 * price where the facts read it: "rebuild" (above the top, already past the
 * rebuild: the follower's own decision on the rule armed there), or
 * "redistribute" (below the floor with only token: the one redistribution
 * under the floor), else "none" (nothing until the price moves). The paid
 * moves the preview warns about; the activation refuses when the price has
 * changed it since (enableAutoGrid `expected`). */
export type AutoGridActivationFirstMove = "none" | "rebuild" | "redistribute";
export function autoGridActivationFirstMove(
  facts: Pick<
    AutoGridActivationFacts,
    "minBin" | "maxBin" | "activeId" | "binStep" | "amountY"
  >,
  choice: Pick<AutoGridActivationChoice, "rebuildAbovePercent">,
): AutoGridActivationFirstMove {
  const side = autoGridActivationSide(facts);
  if (side === "below")
    return new Decimal(facts.amountY || "0").gt(0) ? "none" : "redistribute";
  if (side === "in") return "none";
  return followDecision(
    {
      minBin: facts.minBin,
      maxBin: facts.maxBin,
      anchor: facts.maxBin + 1,
      gap: 1,
      amountY: facts.amountY,
      thresholdPercent: choice.rebuildAbovePercent,
    } as RangeFollowRule,
    {
      activeId: facts.activeId,
      binStep: facts.binStep,
      minBin: facts.minBin,
      maxBin: facts.maxBin,
      amountX: "0",
      amountY: facts.amountY,
      hasEarnings: false,
      hasRewards: false,
    },
  ) === "move"
    ? "rebuild"
    : "none";
}
/** What the activation is confirmed on (the preview's): the range, the side
 * of the price, the first look's move for the choice sent, and when the
 * preview was read (ms). */
export type AutoGridActivationExpected = {
  minBin: number;
  maxBin: number;
  side: AutoGridActivationSide;
  firstMove: AutoGridActivationFirstMove;
  at: number;
};

/** The lines of the preview: the range kept and its width, the trigger, the
 * rebuild and the histerese chosen, what the first look of the grid does on
 * this side of the price, that the shape stays until then, the "Acompanhar"
 * replaced, the opening review's cost estimate, the 🔒 list and the book
 * that starts now. Undefined width: the range cannot be one (the refusal
 * says why) and only the facts are told. */
export function autoGridActivationLines(
  facts: AutoGridActivationFacts,
  choice: AutoGridActivationChoice,
  priorityFeeLamports: number,
  /** The transport's tip on each transaction as the engine reserves it
   * (the preview's `tipLamports`); 0: none or unknown. */
  tipLamports = 0,
): AutoGridActivationLine[] {
  const bins = facts.maxBin - facts.minBin + 1;
  const widthPercent = autoGridWidthOfRange(bins, facts.binStep);
  const quote = QUOTE_NAME[facts.quote];
  const lines: AutoGridActivationLine[] = [];
  if (widthPercent === undefined) return lines;
  const settings = autoGridActivationSettings(choice, widthPercent);
  // How its first move goes out: one transaction, or its blocks.
  const sent = autoGridWide(bins)
    ? `em ${autoGridBlockCount(bins)} blocos ou mais, uma transação cada, paga as taxas`
    : "uma transação, paga as taxas";
  lines.push({
    icon: "📏",
    text: `Faixa: ${widthPercent}% abaixo do topo · ${bins} bins. A faixa fica a mesma; quando o Auto Grid refizer a faixa acima do topo, usa estes ${bins} bins.`,
  });
  lines.push({
    icon: "🎯",
    text: `Gatilho em preço: ${autoGridTriggerLabel(settings)} · ${autoGridRebuildText(settings, facts.binStep)}.`,
  });
  const h = autoGridHysteresisBins(settings);
  lines.push({
    icon: "↔️",
    text: h
      ? `Histerese: ${h} ${h === 1 ? "bin" : "bins"} a mais para rebalancear no sentido contrário do último.`
      : "Histerese: desligada.",
  });
  const caveat = autoGridTriggerCaveat(settings);
  if (caveat) lines.push({ icon: "⚠️", text: caveat });
  const equal = autoGridEqualBinsText(settings.triggerPercent, facts.binStep);
  if (equal) lines.push({ icon: "⚠️", text: equal });
  const side = autoGridActivationSide(facts);
  if (side === "above") {
    // The follower's own decision on the rule armed there (the rebuild is
    // its move): a price already past the rebuild moves at the first look.
    const rebuildsNow =
      autoGridActivationFirstMove(facts, choice) === "rebuild";
    lines.push(
      rebuildsNow
        ? {
            icon: "⚠️",
            text: `O preço já passou do ponto de refazer a faixa: logo depois de ativar, o Auto Grid refaz a faixa no preço com todo o ${quote}, em ${autoGridShapeLabel(settings)} (${sent}).`,
          }
        : {
            icon: "⬆️",
            text: `Preço acima do topo, tudo em ${quote}: nada muda agora. O Auto Grid ${autoGridRebuildText(settings, facts.binStep)}; se o preço voltar para a faixa, rebalanceia pelo gatilho.`,
          },
    );
  } else if (side === "in") {
    const summary = autoGridTriggerSummary(
      {
        minBin: facts.minBin,
        maxBin: facts.maxBin,
        grid: { lastBin: facts.activeId, settings },
      },
      facts.binStep,
    );
    lines.push({
      icon: "🌾",
      text: `Preço dentro da faixa: nada muda agora. O primeiro rebalanceamento sai quando o preço andar ${summary ?? "até o gatilho"} a partir de agora, e monta o ${autoGridShapeLabel(settings)}.`,
    });
    // A position opened with room above the price: the grid activated here
    // has no such room on its rule (only an opening writes it), and its
    // rebuild puts every bin under the price. Said before it is activated.
    if (facts.emptyAbove)
      lines.push({
        icon: "⚠️",
        text: `Bins vazios acima do preço: ${facts.emptyAbove} (posição aberta só em ${quote}, com espaço acima). O Auto Grid ativado aqui não mantém esse espaço: quando refizer a faixa acima do topo, os ${bins} bins ficam todos abaixo do preço, com o ${quote} mais espalhado do que hoje.`,
      });
  } else
    lines.push({
      icon: "⚠️",
      text: `Preço abaixo do piso, tudo em token: logo depois de ativar, o Auto Grid redistribui o token na mesma faixa em ${autoGridShapeLabel(settings)}, sem swap, uma vez (${sent}). Depois espera o preço voltar à faixa.`,
    });
  lines.push({
    icon: "🧩",
    text: `Ativar não envia nenhuma transação: a forma atual da posição fica como está até o primeiro movimento do Auto Grid, que monta o ${autoGridShapeLabel(settings)}${settings.shape ? " (metade de cada ativo em Bid-Ask, metade em Spot, na mesma faixa)" : ""}.`,
  });
  if (facts.replacesFollower)
    lines.push({
      icon: "🔁",
      text: "O 📈 Acompanhar desta posição é substituído pelo Auto Grid (uma regra por posição).",
    });
  // Wider than one transaction: its rebalance goes in blocks (the warning
  // carries the cost of all of them); otherwise the cost of always.
  const wide = autoGridWideWarning(
    bins,
    settings,
    priorityFeeLamports,
    tipLamports,
  );
  lines.push(
    wide
      ? { icon: "🧱", text: wide }
      : {
          icon: "💸",
          text: autoGridCostEstimateText(
            settings,
            priorityFeeLamports,
            1,
            tipLamports,
          ),
        },
  );
  lines.push({
    icon: "🔒",
    text: "O token entra na lista 🔒 Não vender. Sem TP/SL nem Zap Out: sair é só sacar.",
  });
  lines.push({
    icon: "📒",
    text: `Custo médio, realizado e ciclos contam desde a ativação, com a posição valendo o que vale no preço de agora: nada do que ela fez antes entra.`,
  });
  return lines;
}

/** What "Ativar Auto Grid" shows before it is confirmed: the range read now,
 * the choice (the defaults of this range for what is not given) and the
 * lines of autoGridActivationLines, with the refusal the activation would
 * meet now, if any. A read only: nothing is stored, kept or attached. */
export type AutoGridActivationPreview = AutoGridActivationFacts & {
  position: string;
  pool: string;
  bins: number;
  /** Absent when the range cannot be an Auto Grid (the refusal says why). */
  widthPercent?: number;
  side: AutoGridActivationSide;
  choice: AutoGridActivationDraft;
  defaults: AutoGridActivationDraft;
  triggerChoices: readonly number[];
  priorityFeeLamports: number;
  /** The transport's tip on each transaction, as the engine's budget
   * reserves it (transaction-delivery estimatedTipLamports): in the cost
   * and the budget's warning of the lines. Absent from an older engine. */
  tipLamports?: number;
  lines: AutoGridActivationLine[];
  /** What the first look does with `choice` (autoGridActivationFirstMove). */
  firstMove: AutoGridActivationFirstMove;
  /** When the position was read (ms): the activation confirms it only for
   * AUTO_GRID_ACTIVATION_PREVIEW_MAX_AGE_MS. */
  at: number;
  refusal?: string;
};
/** The trigger values the screens offer for this range (the opening's list
 * for its width, without the small ones the pool's bins cannot hold). */
export const autoGridActivationTriggerChoices = (
  bins: number,
  binStep: number,
) => {
  const width = autoGridWidthOfRange(bins, binStep);
  return width === undefined ? [] : autoGridTriggerChoices(width, binStep);
};
