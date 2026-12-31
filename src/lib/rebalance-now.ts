import Decimal from "decimal.js";
import {
  autoGridBlockRetryText,
  autoGridDecision,
  autoGridDirectionAfter,
  autoGridTriggerFor,
  autoGridTriggerMoves,
  episodeProgress,
  gridName,
  type AutoGridEpisode,
  type AutoGridState,
} from "./auto-grid-policy";
import { beforeAfter, type BeforeAfter } from "./before-after";
import { binPrice } from "./math";
import { QUOTE_NAME, fmtUsdProse, ruleQuote } from "./quote";
import { followMoveHoldUntil } from "./range-follow-policy";
import { realRange, viewBin } from "./grid-mirror";
import type { RangeFollowRule } from "./types";

/** Who asks, as the operation history and the logs name it. */
export type RebalanceNowActor = "manual_panel" | "manual_bot";

/** The token sitting in this many bins right above the price is what the
 * preview compares before and after (the Bid-Ask weights the far end). */
export const REBALANCE_NOW_NEAR_BINS = 6;
/** A confirm needs a preview at most this old (the price is checked again
 * anyway: this keeps a forgotten dialog from confirming old numbers). */
export const REBALANCE_NOW_PREVIEW_MAX_AGE_MS = 10 * 60_000;
/** A request not taken by the follower's job in this time is dropped. */
export const REBALANCE_NOW_WAIT_MS = 60_000;
/** How long a confirmed request stays armed on the job while it waits for
 * its observation (it ends with the first observation that takes it). */
export const REBALANCE_NOW_TTL_MS = 3 * 60_000;
/** The preview the owner confirmed is stale when the price moved more than
 * this since (% of the price, at least one bin): the preview is shown again
 * instead of rebalancing at a price the owner never saw. */
export const REBALANCE_NOW_MAX_DRIFT_PERCENT = 1;

/** Bins the active bin may move between the preview and the confirm. */
export function rebalanceNowMaxDriftBins(binStep: number) {
  if (!(binStep > 0)) return 1;
  return Math.max(
    1,
    Math.floor(
      Math.log(1 + REBALANCE_NOW_MAX_DRIFT_PERCENT / 100) /
        Math.log(1 + binStep / 10_000) +
        1e-9,
    ),
  );
}

/** Under the floor the whole position is the token side: there is nothing to
 * cut, so the two-step form does not exist (the caller keeps the refusal of
 * the single transaction). */
export const SIDES_BELOW_RANGE_MESSAGE =
  "A redistribuição em duas etapas não se aplica com o preço abaixo da faixa: a posição inteira é um lado só.";

/** Under the floor the whole position is token, and the redistribution may
 * leave at most this share of it (basis points) as leftover in the wallet
 * (the units the shape cannot place): 0.1%. A bigger leftover means the shape
 * did not take the position as it is, and nothing is sent. */
export const BELOW_FLOOR_LEFTOVER_MAX_BPS = 10;
export const BELOW_FLOOR_LEFTOVER_MESSAGE =
  "A redistribuição abaixo do piso deixaria mais de 0.1% do token fora da posição (sobra na carteira). Nada foi enviado.";
/** The leftover of the reshape (raw units of the token) is above the ceiling
 * for the amount it was asked to place. */
export const belowFloorLeftoverTooBig = (
  remainderXRaw: string,
  amountXRaw: string,
) =>
  BigInt(remainderXRaw) * 10_000n >
  BigInt(amountXRaw) * BigInt(BELOW_FLOOR_LEFTOVER_MAX_BPS);

/** The follower's own redistribution under the floor already ran (or was
 * judged unneeded) for this range: written on the rule when its operation is
 * linked, keyed by the range's floor. The price coming back into the range
 * does not clear it: only a real movement that landed (a rebalance by the
 * trigger or by the owner inside the range, a rebuilt range) or a change of
 * the Auto Grid's settings does. One attempt, whatever happens to it. */
export const belowFloorExitDone = (
  rule: Pick<RangeFollowRule, "minBin" | "belowFloorDone">,
) => rule.belowFloorDone?.minBin === rule.minBin;

/** Why the follower's own redistribution under the floor does not go now
 * (pt-BR), or undefined when it is due: the price under the floor, the exit
 * not handled yet, some liquidity and nothing but token in the position. */
export function belowFloorExitRefusal(
  rule: Pick<RangeFollowRule, "minBin" | "maxBin" | "grid" | "belowFloorDone"> &
    Partial<Pick<RangeFollowRule, "quote" | "mintX" | "mintY">>,
  read: { activeId: number; amountX: string; amountY: string },
): string | undefined {
  if (read.activeId >= rule.minBin) return "O preço está dentro da faixa.";
  if (belowFloorExitDone(rule))
    return "A posição já foi redistribuída abaixo do piso; só um movimento real (rebalanceamento, faixa refeita ou ajuste do Auto Grid) rearma a redistribuição automática.";
  return rebalanceNowPriceRefusal(rule, read);
}

type RuleView = Pick<
  RangeFollowRule,
  "state" | "pendingOperation" | "endedAt" | "grid" | "solSide"
>;

/** "2 de 3 blocos" (auto-grid-episode.ts episodeProgressText). */
const episodeProgressText = (episode: AutoGridEpisode) => {
  const { done, total } = episodeProgress(episode);
  return `${done} de ${total} bloco${total === 1 ? "" : "s"}`;
};

export const REBALANCE_NOW_NOT_GRID =
  "Esta posição não tem Auto Grid: o rebalancear agora é só do Auto Grid.";

/** Why the rule cannot take the request now (pt-BR), or undefined. Only an
 * active, idle rule does: paused or ended ones, and one with an operation in
 * flight, refuse. */
export function rebalanceNowRuleRefusal(
  rule: RuleView | null | undefined,
): string | undefined {
  if (!rule?.grid || rule.endedAt) return REBALANCE_NOW_NOT_GRID;
  const name = gridName(rule.grid);
  // A wide grid's rebalance in blocks under way (auto-grid-blocks.ts): it
  // finishes first, whatever the state between two blocks.
  if (rule.grid.episode)
    return `Há um rebalanceamento em blocos em andamento nesta posição (${episodeProgressText(rule.grid.episode)}). Tente de novo quando o ${name} terminar.`;
  if (rule.state === "moving" || rule.pendingOperation)
    return `Há um rebalanceamento ou refazer a faixa em andamento nesta posição. Tente de novo quando o ${name} terminar.`;
  if (rule.state === "paused" || rule.state === "stopped")
    return `O ${name} está pausado. Retome antes de rebalancear.`;
  if (rule.state === "arming")
    return `A abertura do ${name} ainda não foi confirmada. Espere a posição entrar para rebalancear.`;
  if (rule.state !== "watching")
    return `O ${name} não está ativo agora. Retome antes de rebalancear.`;
  return undefined;
}

/** Why the price or the liquidity does not allow it (pt-BR), or undefined:
 * the rebalance keeps the range, so the price has to be inside it, or below
 * its floor with nothing but token in the position (then it is the same
 * range with the token spread again by the grid's shape: no swap, nothing
 * bought or sold). Above the top the rule rebuilds the range itself. */
export function rebalanceNowPriceRefusal(
  rule: Pick<RangeFollowRule, "minBin" | "maxBin" | "grid"> &
    Partial<Pick<RangeFollowRule, "quote" | "mintX" | "mintY" | "solSide">>,
  read: { activeId: number; amountX: string; amountY: string },
): string | undefined {
  const name = gridName(rule.grid);
  if (
    !new Decimal(read.amountX || "0").gt(0) &&
    !new Decimal(read.amountY || "0").gt(0)
  )
    return `A posição está sem liquidez: não há o que o ${name} rebalancear.`;
  // Below the floor the quote side of the position (token Y) is empty by
  // construction; some in it means a composition this rebalance cannot place
  // without a swap, and it is never forced.
  if (read.activeId < rule.minBin && new Decimal(read.amountY || "0").gt(0))
    return `O preço está abaixo do piso da faixa (bin ${viewBin(rule, rule.minBin)}), mas a posição ainda tem ${QUOTE_NAME[ruleQuote(rule)]}: o rebalanceamento sem swap só redistribui posição que está toda em token. Nada foi enviado.`;
  if (read.activeId > rule.maxBin) {
    const settings = rule.grid?.settings;
    const when = settings
      ? `${String(settings.rebuildAbovePercent)}% acima do topo${settings.rebuildAboveMinutes ? ` ou ${settings.rebuildAboveMinutes} min` : ""}`
      : "acima do topo";
    return `O preço está acima do topo da faixa (bin ${viewBin(rule, rule.maxBin)}). Acima do topo o ${name} refaz a faixa no preço (${when}) em vez de rebalancear; ele faz isso sozinho.`;
  }
  return undefined;
}

/** The hold an explicit request still waits for: the follower's interval
 * after a transaction of this position reached the chain (a minute after a
 * landed move, the few seconds after a send the program refused). The
 * engine's own backoffs (a failed build, a build the price outran, failing
 * reads) space its automatic retries, not what the owner asks for: they
 * never hold it. Work in flight is refused apart (rebalanceNowRuleRefusal). */
export function rebalanceNowHoldRefusal(
  rule: Pick<RangeFollowRule, "lastMoveAt" | "refusedAt" | "refusedSends">,
  now: number,
): string | undefined {
  const until = followMoveHoldUntil(rule) ?? 0;
  if (until <= now) return undefined;
  const seconds = Math.ceil((until - now) / 1000);
  return `Espere ${seconds} s: o motor deixa um intervalo depois de uma transação desta posição antes de enviar outra.`;
}

/** The owner confirmed a preview at `previewActive` and the price is now at
 * `activeId`: a message when it moved more than the preview can stand. */
export function rebalanceNowDriftRefusal(
  previewActive: number,
  activeId: number,
  binStep: number,
): string | undefined {
  const moved = Math.abs(activeId - previewActive);
  const max = rebalanceNowMaxDriftBins(binStep);
  return moved > max
    ? `O preço andou ${moved} bins desde a prévia (limite ${max}). Nada foi enviado; abra a prévia de novo.`
    : undefined;
}

/** The decision the follower takes for an explicit request: the rebalance,
 * whatever the trigger says, while the price is in the range; outside it the
 * normal decision (a rebuild above the top, nothing below the floor). */
export const rebalanceNowDecision = (
  rule: Pick<RangeFollowRule, "minBin" | "maxBin" | "grid">,
  activeId: number,
  binStep: number,
  now: number,
  rebalanceNow: boolean,
) =>
  autoGridDecision(
    {
      ...rule.grid!.settings,
      minBin: rule.minBin,
      maxBin: rule.maxBin,
      lastBin: rule.grid!.lastBin,
      lastDirection: rule.grid!.lastDirection,
    },
    activeId,
    binStep,
    now,
    { rebalanceNow },
  );

export type RebalancePreviewBin = {
  binId: number;
  beforeXRaw: string;
  beforeYRaw: string;
  afterXRaw: string;
  afterYRaw: string;
};

export type RebalanceTriggerView = {
  /** "−3,7% / +3,8%" as the cards say it; undefined when it cannot be told. */
  text?: string;
  downBin?: number;
  downPercent?: number;
  upBin?: number;
  upPercent?: number;
};

export type RebalancePreview = {
  /** Dollar world ONLY (absent for SOL): `solAmount` and the "sol" figures
   * of `near` are then USDC, and the texts say US$. The field names stay. */
  quote?: "USDC";
  name: "Auto Grid";
  /** "x": a SOL-TOKEN grid. The bins here are in the rule's mirrored view
   * (grid-mirror.ts); the texts show the pool's real ones. */
  solSide?: "x";
  /** The grid is in Bid-Ask + Spot (absent: Bid-Ask). */
  shape?: "bidask-spot";
  /** The price is under the floor: the rebalance keeps the same range and
   * only spreads the token again (no quote in the position, nothing to buy);
   * the trigger's reference does not move. */
  belowFloor?: true;
  symbolX: string;
  position: string;
  activeBin: number;
  minBin: number;
  maxBin: number;
  binStep: number;
  /** The reference bin of the trigger: from the last rebalance to the price
   * of now. */
  referenceFrom: number;
  referenceTo: number;
  /** The grid's rebalance count when the preview was made. */
  rebalances: number;
  /** What the position holds (the same before and after: no swap). */
  tokenAmount: string;
  solAmount: string;
  /** Share of the position's value that is token, at the price now (%). */
  tokenValuePercent: number;
  near: {
    bins: number;
    tokenBefore: string;
    tokenAfter: string;
    /** % of all the token. */
    tokenBeforePercent: number;
    tokenAfterPercent: number;
    solBefore: string;
    solAfter: string;
    solBeforePercent: number;
    solAfterPercent: number;
  };
  /** Token in all the bins above the price, before and after. */
  aboveBefore: string;
  aboveAfter: string;
  triggerBefore: RebalanceTriggerView;
  triggerAfter: RebalanceTriggerView;
  /** The trigger already asks for this rebalance (it would leave by itself). */
  triggerAsks: boolean;
  /** The range does not fit one transaction: the rebalance goes as its two
   * sides (the token's and the quote's), one transaction each, and one may
   * land without the other. Absent: one transaction. */
  sides?: true;
  /** The range is wider than one transaction: the rebalance goes in this
   * many blocks, one transaction each (auto-grid-blocks.ts); if one fails
   * the follower finishes it by itself. Absent: one transaction (or sides). */
  blocks?: number;
  cost: {
    /** Network, priority fee and tip of the transaction (lamports). */
    feesLamports: string;
    /** Rent of accounts the rebalance creates (SOL), 0 when none. */
    rentSol: number;
    /** What the daily budget reserves for it (lamports); absent if unknown. */
    reservedLamports?: string;
  };
  /** The bins now and after, for the drawing (shares, no amounts), low to
   * high in the token's price. Absent when they cannot be drawn. */
  drawing?: BeforeAfter;
  builtAt: string;
};

const sumRaw = (
  bins: RebalancePreviewBin[],
  field: keyof RebalancePreviewBin,
) => bins.reduce((n, bin) => n.plus(String(bin[field])), new Decimal(0));
const units = (raw: Decimal, decimals: number) =>
  raw.div(new Decimal(10).pow(decimals));
const pct = (part: Decimal, whole: Decimal) =>
  whole.gt(0) ? part.div(whole).mul(100).toDecimalPlaces(1).toNumber() : 0;

const triggerView = (
  rule: Pick<RangeFollowRule, "minBin" | "maxBin">,
  grid: AutoGridState,
  lastBin: number,
  binStep: number,
  lastDirection: AutoGridState["lastDirection"],
): RebalanceTriggerView => {
  const t = autoGridTriggerFor(
    rule,
    lastBin,
    binStep,
    grid.settings,
    lastDirection,
  );
  const m = autoGridTriggerMoves(t, lastBin, binStep);
  const pctText = (v: number, sign: string) => `${sign}${v.toFixed(1)}%`;
  const parts = [
    m.downPercent !== undefined ? pctText(m.downPercent, "−") : undefined,
    m.upPercent !== undefined ? pctText(m.upPercent, "+") : undefined,
  ].filter(Boolean);
  return {
    ...(parts.length ? { text: parts.join(" / ") } : {}),
    ...(t.downBin !== undefined ? { downBin: t.downBin } : {}),
    ...(m.downPercent !== undefined ? { downPercent: m.downPercent } : {}),
    ...(t.upBin !== undefined ? { upBin: t.upBin } : {}),
    ...(m.upPercent !== undefined ? { upPercent: m.upPercent } : {}),
  };
};

/** Token X is the token and Y the quote in the rule's view (grid-mirror.ts):
 * its bins already run in the token's price. */
function drawingOf(
  bins: RebalancePreviewBin[],
  active: number,
  binStep: number,
): BeforeAfter | undefined {
  try {
    return beforeAfter({
      bins: bins.map((b) => ({
        bin: b.binId,
        before: { quote: BigInt(b.beforeYRaw), token: BigInt(b.beforeXRaw) },
        after: { quote: BigInt(b.afterYRaw), token: BigInt(b.afterXRaw) },
      })),
      active,
      binStep,
    });
  } catch {
    // An amount that is not a whole number: no drawing, the texts stay.
    return undefined;
  }
}

/** The preview of the rebalance, from the bins the build read and planned
 * (position-reshape.ts `preview`: before and after per bin) and the rule. */
export function rebalancePreviewOf(input: {
  rule: Pick<RangeFollowRule, "minBin" | "maxBin" | "position"> &
    Partial<Pick<RangeFollowRule, "quote" | "mintX" | "mintY" | "solSide">> & {
      grid: AutoGridState;
    };
  bins: RebalancePreviewBin[];
  activeBin: number;
  binStep: number;
  decimalsX: number;
  decimalsY: number;
  symbolX: string;
  cost: RebalancePreview["cost"];
  /** The build went as the two sides (reshapeMode "sides"). */
  sides?: boolean;
  /** A wide grid: the blocks of its plan. */
  blocks?: number;
  now?: number;
  builtAt?: string;
}): RebalancePreview {
  const { rule, bins, activeBin, binStep, decimalsX, decimalsY } = input;
  const grid = rule.grid;
  const totalX = sumRaw(bins, "beforeXRaw");
  const totalY = sumRaw(bins, "beforeYRaw");
  const above = (from: number, to: number) =>
    bins.filter((b) => b.binId >= from && b.binId <= to);
  const belowFloor = activeBin < rule.minBin;
  // Under the floor the bins closest to the price are the first ones of the
  // range.
  const nearFrom = belowFloor ? rule.minBin : activeBin + 1;
  const nearUp = above(nearFrom, nearFrom + REBALANCE_NOW_NEAR_BINS - 1);
  const nearDown = above(activeBin - REBALANCE_NOW_NEAR_BINS, activeBin - 1);
  const allUp = above(activeBin + 1, Infinity);
  const xBeforeNear = sumRaw(nearUp, "beforeXRaw");
  const xAfterNear = sumRaw(nearUp, "afterXRaw");
  const yBeforeNear = sumRaw(nearDown, "beforeYRaw");
  const yAfterNear = sumRaw(nearDown, "afterYRaw");
  const price = new Decimal(binPrice(activeBin, binStep, decimalsX, decimalsY));
  const tokenUnits = units(totalX, decimalsX);
  const solUnits = units(totalY, decimalsY);
  const tokenValue = tokenUnits.mul(price);
  const whole = tokenValue.plus(solUnits);
  const view = { minBin: rule.minBin, maxBin: rule.maxBin };
  const decision = rebalanceNowDecision(
    { ...view, grid },
    activeBin,
    binStep,
    input.now ?? Date.now(),
    false,
  );
  const text = (value: Decimal, decimals: number) =>
    units(value, decimals).toSignificantDigits(6).toFixed();
  const drawing = drawingOf(bins, activeBin, binStep);
  return {
    ...(ruleQuote(rule) === "USDC" ? { quote: "USDC" as const } : {}),
    name: gridName(grid),
    ...(rule.solSide ? { solSide: rule.solSide } : {}),
    ...(grid.settings.shape ? { shape: grid.settings.shape } : {}),
    ...(belowFloor ? { belowFloor: true as const } : {}),
    symbolX: input.symbolX,
    position: rule.position,
    activeBin,
    minBin: rule.minBin,
    maxBin: rule.maxBin,
    binStep,
    referenceFrom: grid.lastBin,
    // Under the floor the reference stays where it was.
    referenceTo: belowFloor ? grid.lastBin : activeBin,
    rebalances: grid.rebalances,
    tokenAmount: tokenUnits.toSignificantDigits(6).toFixed(),
    solAmount: solUnits.toDecimalPlaces(6).toFixed(),
    tokenValuePercent: pct(tokenValue, whole),
    near: {
      bins: REBALANCE_NOW_NEAR_BINS,
      tokenBefore: text(xBeforeNear, decimalsX),
      tokenAfter: text(xAfterNear, decimalsX),
      tokenBeforePercent: pct(xBeforeNear, totalX),
      tokenAfterPercent: pct(xAfterNear, totalX),
      solBefore: text(yBeforeNear, decimalsY),
      solAfter: text(yAfterNear, decimalsY),
      solBeforePercent: pct(yBeforeNear, totalY),
      solAfterPercent: pct(yAfterNear, totalY),
    },
    aboveBefore: text(sumRaw(allUp, "beforeXRaw"), decimalsX),
    aboveAfter: text(sumRaw(allUp, "afterXRaw"), decimalsX),
    triggerBefore: triggerView(
      view,
      grid,
      grid.lastBin,
      binStep,
      grid.lastDirection,
    ),
    triggerAfter: belowFloor
      ? triggerView(view, grid, grid.lastBin, binStep, grid.lastDirection)
      : triggerView(
          view,
          grid,
          activeBin,
          binStep,
          autoGridDirectionAfter(
            grid.settings,
            grid.lastBin,
            activeBin,
            grid.lastDirection,
          ),
        ),
    triggerAsks: decision.kind === "rebalance",
    ...(input.sides ? { sides: true as const } : {}),
    ...(input.blocks && input.blocks > 1 ? { blocks: input.blocks } : {}),
    cost: input.cost,
    ...(drawing ? { drawing } : {}),
    builtAt: input.builtAt ?? new Date().toISOString(),
  };
}

const comma = (value: string | number) => String(value);
/** How the rebalance goes out, for the texts: one transaction, or the two
 * sides (and what a half landing means for the owner's own request: it is
 * not redone by itself). */
const howSent = (p: Pick<RebalancePreview, "sides" | "quote" | "blocks">) =>
  p.blocks
    ? `em ${p.blocks} blocos (uma transação cada), porque a faixa não cabe em uma; se um bloco falhar, o bot tenta de novo sozinho, ${autoGridBlockRetryText(p.blocks)}, e se não terminar com algo na carteira pausa e avisa quanto`
    : p.sides
      ? `em duas transações (o lado do token e o lado do ${QUOTE_NAME[p.quote ?? "SOL"]}), porque a faixa não cabe em uma`
      : "numa só transação";
const halfNote =
  "Se só uma das duas entrar, a liquidez fica toda na pool e você pede de novo para terminar.";
const solText = (lamports: string) =>
  `${new Decimal(lamports).div(1e9).toDecimalPlaces(5, Decimal.ROUND_UP).toFixed()}`;

/** What the owner reads before confirming (pt-BR, plain lines; the panel's
 * dialog and the bot's review card show the same ones). */
/** The bot's review of "Rebalancear agora": what happens, the token near the
 * price, the next trigger and the cost. The panel's dialog keeps the whole
 * explanation (`rebalancePreviewLines`). */
export function rebalanceReviewLines(p: RebalancePreview): string[] {
  const bin = (b: number) => viewBin(p, b);
  const trigger = (v: RebalanceTriggerView) =>
    [
      v.downBin !== undefined ? `↓ bin ${bin(v.downBin)}` : undefined,
      v.upBin !== undefined ? `↑ bin ${bin(v.upBin)}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ") || "sem gatilho";
  const { near, cost } = p;
  return [
    p.belowFloor
      ? `🔄 Preço abaixo do piso: redistribui o token dentro da faixa, sem swap, ${howSent(p)}.`
      : `🔄 Redistribui tudo no bin ${bin(p.activeBin)}, sem swap, na mesma faixa, ${howSent(p)}.${p.sides ? ` ${halfNote}` : ""}`,
    `📍 Token perto do preço: ${comma(near.tokenBeforePercent)}% → ${comma(near.tokenAfterPercent)}%`,
    `🎯 Gatilho depois: ${trigger(p.triggerAfter)}`,
    `⛽ ${comma(solText(cost.feesLamports))} SOL de taxas${
      cost.rentSol > 0
        ? ` + ${comma(new Decimal(cost.rentSol).toDecimalPlaces(5, Decimal.ROUND_UP).toFixed())} SOL de aluguel`
        : ""
    }${
      cost.reservedLamports
        ? ` · reserva até ${comma(solText(cost.reservedLamports))} SOL do orçamento diário`
        : ""
    }`,
  ];
}
export function rebalancePreviewLines(
  p: RebalancePreview,
  /** The panel's hidden-values mode: percentages only, no amounts. */
  options: { hideAmounts?: boolean } = {},
): string[] {
  // The pool's real bins (the preview is in the rule's view).
  const bin = (b: number) => viewBin(p, b);
  const span = realRange(p, p);
  const near = p.near;
  const lessNear = near.tokenAfterPercent < near.tokenBeforePercent;
  const moreNear = near.tokenAfterPercent > near.tokenBeforePercent;
  const trig = (v: RebalanceTriggerView) =>
    [
      v.downBin !== undefined
        ? `queda no bin ${bin(v.downBin)} (−${comma((v.downPercent ?? 0).toFixed(1))}%)`
        : undefined,
      v.upBin !== undefined
        ? `alta no bin ${bin(v.upBin)} (+${comma((v.upPercent ?? 0).toFixed(1))}%)`
        : undefined,
    ]
      .filter(Boolean)
      .join(" / ") || "sem gatilho";
  const cost = p.cost;
  const quote = p.quote ?? "SOL";
  const dollar = quote === "USDC";
  // The position's quote side: "1,5 SOL" as always, "$1,50" in the dollar
  // world (the fees and the rent below are SOL in both).
  const money = (value: string) =>
    dollar ? fmtUsdProse(Number(value)) : `${comma(value)} SOL`;
  const costLine = `Custo estimado: ${comma(solText(cost.feesLamports))} SOL de taxas (rede, prioridade e gorjeta)${
    cost.rentSol > 0
      ? ` + ${comma(new Decimal(cost.rentSol).toDecimalPlaces(5, Decimal.ROUND_UP).toFixed())} SOL de aluguel de contas novas da pool`
      : ""
  }${
    cost.reservedLamports
      ? `; reserva até ${comma(solText(cost.reservedLamports))} SOL do orçamento diário`
      : ""
  }.`;
  const tokenMove = lessNear
    ? `${p.shape ? "A metade em Bid-Ask pesa" : "O Bid-Ask pesa"} a ponta de longe do preço: o rebalanceamento tira token de perto do preço e o leva para o topo da faixa, então a venda logo acima do preço fica menor.`
    : moreNear
      ? "Depois do rebalanceamento há mais token perto do preço do que antes."
      : "O token perto do preço quase não muda.";
  if (p.belowFloor) {
    const floorLines = [
      `${p.name}: o preço (bin ativo ${bin(p.activeBin)}) está abaixo do piso da faixa (bin ${bin(p.minBin)}). Mesma faixa (bins ${span.minBin}–${span.maxBin}), só o token redistribuído: sem swap, sem comprar nem vender, sem mudar o piso nem o topo, no mesmo endereço, numa só transação. Todo o token continua em ofertas de venda, agora na forma do grid dentro da faixa; não há ${QUOTE_NAME[quote]} na posição.`,
      ...(options.hideAmounts
        ? [
            `Token nos ${near.bins} bins mais perto do preço (a partir do piso): antes ${comma(near.tokenBeforePercent)}% do token, depois ${comma(near.tokenAfterPercent)}%. ${tokenMove}`,
          ]
        : [
            `Agora a posição tem ${comma(p.tokenAmount)} ${p.symbolX}, todo em token. O total não muda; muda onde cada parte fica.`,
            `Token nos ${near.bins} bins mais perto do preço (a partir do piso): antes ${comma(near.tokenBefore)} ${p.symbolX} (${comma(near.tokenBeforePercent)}% do token), depois ${comma(near.tokenAfter)} ${p.symbolX} (${comma(near.tokenAfterPercent)}%). ${tokenMove}`,
          ]),
      `Referência do gatilho: continua no bin ${bin(p.referenceFrom)} (com o preço fora da faixa ela não muda). Gatilho depois disto: ${trig(p.triggerAfter)}, o mesmo de hoje.`,
      "Com o preço abaixo do piso o Auto Grid faz esta mesma redistribuição sozinho, uma vez (só um movimento real a rearma); este pedido é uma ação sua, fora da regra.",
      costLine,
    ];
    return floorLines;
  }
  return [
    `${p.name}: redistribui a posição inteira no preço de agora (bin ativo ${bin(p.activeBin)}), sem swap, na mesma faixa (bins ${span.minBin}–${span.maxBin}) e no mesmo endereço, ${howSent(p)}. Todo o ${QUOTE_NAME[quote]} vira ofertas de compra abaixo do preço e todo o token ofertas de venda acima dele.${p.sides ? ` ${halfNote}` : ""}`,
    ...(options.hideAmounts
      ? [
          `Token nos ${near.bins} bins logo acima do preço: antes ${comma(near.tokenBeforePercent)}% do token, depois ${comma(near.tokenAfterPercent)}%. ${tokenMove}`,
        ]
      : [
          `Agora a posição tem ${comma(p.tokenAmount)} ${p.symbolX} e ${money(p.solAmount)} (${comma(p.tokenValuePercent)}% do valor em token). O total não muda; muda onde cada um fica.`,
          `Token nos ${near.bins} bins logo acima do preço: antes ${comma(near.tokenBefore)} ${p.symbolX} (${comma(near.tokenBeforePercent)}% do token), depois ${comma(near.tokenAfter)} ${p.symbolX} (${comma(near.tokenAfterPercent)}%). ${tokenMove}`,
          `${QUOTE_NAME[quote]} nos ${near.bins} bins logo abaixo do preço: antes ${dollar ? money(near.solBefore) : comma(near.solBefore)} (${comma(near.solBeforePercent)}% do ${QUOTE_NAME[quote]}), depois ${dollar ? money(near.solAfter) : comma(near.solAfter)} (${comma(near.solAfterPercent)}%).`,
        ]),
    `Referência do gatilho: bin ${bin(p.referenceFrom)} → ${bin(p.referenceTo)} (o preço de agora).`,
    `Próximo gatilho depois disto: ${trig(p.triggerAfter)} do preço de agora (hoje: ${trig(p.triggerBefore)} do bin ${bin(p.referenceFrom)}).`,
    p.triggerAsks
      ? "O gatilho já pede este rebalanceamento: ele sairia sozinho."
      : "O gatilho ainda não pede este rebalanceamento: é uma ação sua, fora da regra.",
    costLine,
  ];
}
