import { usdPrice } from "./card-format";
import {
  valueScaleLabel,
  valueScaleText,
  type TokenValue,
} from "./market-cap-scale";
import { entryLine } from "./position-entry";
import { compactUsd, formatNumber } from "./display-format";
import type { AtomicZapFallbackCode } from "./atomic-zap-fallback";
import type { ExitCostSummary } from "./realizable-pnl";
import { positionSplit } from "./position-monitor";
import { positionCapital } from "./position-capital";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { feesAboveOn } from "./fees-above-policy";
import { tpLadderOn } from "./tp-ladder";
import { edgeFlipOn } from "./edge-flip";
import { pricedInDollars, tokenIsInverted, tokenPrice } from "./token-side";
import { isExitActive, isFollowActive } from "./rule-state";
import { exitProtectsNothing } from "./usdc-exit-rules";
import { followCardSummary } from "./range-follow-trigger";
import {
  DUAL_AUTO_OUTCOME_FORMS,
  DUAL_LABEL,
  dualAutoParts,
  dualNextTriggerLine,
  dualOneSideCardLine,
  dualCurrentShapeForms,
  dualPercentText,
  dualRuleOf,
  dualSideAmountText,
  dualStateText,
  type DualRules,
} from "./telegram-dual";
import { dualOpenedChangePercent } from "./auto-grid-dual-opened";
import { poolPriceNote } from "./pool-price";
import { trailingShortText, trailingText } from "./telegram-trailing";
import type {
  ExitTriggerConfig,
  FeesAboveRule,
  Operation,
  Position,
  PositionExitRule,
  RangeFollowRule,
} from "./types";
import {
  STRATEGY_LABELS,
  escapeHtml,
  formatLocalStamp,
  formatPrice,
  formatSignedPercent,
  formatSolAmount,
  pairName,
  pnlText,
  positionDollarResult,
  quote,
} from "./telegram-format-basics";
import {
  FALLBACK_SHORT,
  marketCapLine,
  marketCapRange,
  rangeDetailLine,
  rangeLine,
  rangeStatus,
} from "./telegram-format-range";
import { numberLabel } from "./telegram-format-totals";

/** A Zap Out plan's exit: "⚛️ Saída atômica · 1 transação", or
 * "⚙️ Saída em etapas · posição na faixa" (why it fell back); undefined when
 * the plan does not say. */
export function zapExitMode(op: Pick<Operation, "input" | "details">) {
  if (!op.input.zapOut) return undefined;
  if (op.details?.atomicZap === true)
    return op.details.atomicZapRoute === "meteora"
      ? "⚛️ Saída atômica · 1 transação · via pool Meteora"
      : "⚛️ Saída atômica · 1 transação";
  const code = op.details?.atomicZapFallbackCode;
  if (typeof code !== "string" || !Object.hasOwn(FALLBACK_SHORT, code))
    return op.details?.atomicZap === false ? "⚙️ Saída em etapas" : undefined;
  return `⚙️ Saída em etapas · ${FALLBACK_SHORT[code as AtomicZapFallbackCode]}`;
}

export const followOn = isFollowActive;
const exitOn = isExitActive;
/** On and farming: in range (or holding token X), it moves again only once
 * the price exits above. */
export const isFollowFarming = (rule?: RangeFollowRule) =>
  followOn(rule) && rule!.state === "watching" && !!rule!.inRangeSince;
/** "on", "on 🌾" (farming) or "off". */
export const followState = (rule?: RangeFollowRule) =>
  !followOn(rule) ? "off" : isFollowFarming(rule) ? "on 🌾" : "on";
/** The rule a TP/SL change from Telegram builds on (the panel's config). */
export const exitRuleBase = (rule?: PositionExitRule) =>
  rule && !rule.endedAt && rule.state !== "completed" ? rule : undefined;
export const exitUnitLabel = (config?: Pick<ExitTriggerConfig, "unit">) =>
  config?.unit === "usd" ? "$" : "SOL";
/** "+30% / −15%"; undefined when the rule has neither TP nor SL. */
export function tpslText(config: ExitTriggerConfig) {
  const { takeProfitPercent: tp, stopLossPercent: sl } = config;
  if (tp === undefined && sl === undefined) return undefined;
  return `${tp !== undefined ? formatSignedPercent(tp) : "—"} / ${sl !== undefined ? formatSignedPercent(-sl) : "—"}`;
}
/** Review lines of the estimated exit cost: what leaving now would cost
 * against the reference value, both PnLs side by side, and a warning when
 * the cost alone takes more than half of the stop loss. `null` = the quote
 * did not arrive; `undefined` = nothing to show. */
export function exitCostLines(
  cost: ExitCostSummary | null | undefined,
  rule: { realizablePnl?: boolean; stopLossPercent?: number } = {},
) {
  if (cost === undefined) return [];
  if (cost === null)
    return ["💸 Custo de saída agora: indisponível (sem cotação de venda)."];
  const points = (value: number) =>
    formatNumber(Math.abs(value), { maximumFractionDigits: 1 });
  const lines = [
    `💸 Custo de saída agora: ~${formatSolAmount(Math.max(0, cost.costSol))}${cost.costPercent !== undefined ? ` (${points(Math.max(0, cost.costPercent))}% do aporte)` : ""}`,
  ];
  if (
    cost.referencePercent !== undefined &&
    cost.realizablePercent !== undefined
  )
    lines.push(
      `PnL referência ${formatSignedPercent(cost.referencePercent)} · realizável ${formatSignedPercent(cost.realizablePercent)}`,
    );
  if (
    cost.costPercent !== undefined &&
    rule.stopLossPercent !== undefined &&
    cost.costPercent > rule.stopLossPercent / 2
  )
    lines.push(
      rule.realizablePnl
        ? `⚠️ O custo de saída passa de metade do SL de ${points(rule.stopLossPercent)}%: pelo valor realizável o stop pode disparar logo.`
        : `⚠️ O custo de saída passa de metade do SL de ${points(rule.stopLossPercent)}%: quando o stop disparar, a perda real será maior que ele.`,
    );
  return lines;
}
const plain = (value: number) =>
  formatNumber(value, { maximumFractionDigits: 2 });
/** The rule's other exits, short: "trailing +20% (devolve 30%)", "fora da
 * faixa 30 min", "48 h" (the trailing, minutes out of range, max age). */
export function exitExtras(config: ExitTriggerConfig) {
  const { trailing, outOfRange, maxAgeHours, feeDecay, levels } = config;
  const scale = levels?.scale ?? "mc";
  const levelText = (word: string, value: number | undefined) =>
    `${word} em ${valueScaleLabel(scale)} ${valueScaleText(value, scale)}`;
  return [
    ...(levels?.takeProfitBin !== undefined
      ? [levelText("TP", levels.takeProfitValue)]
      : []),
    ...(levels?.stopLossBin !== undefined
      ? [levelText("SL", levels.stopLossValue)]
      : []),
    ...(trailing ? [trailingText(trailing)] : []),
    ...(outOfRange
      ? [
          `fora da faixa ${outOfRange.minutes} min${outOfRange.downsideOnly ? " (só abaixo)" : ""}`,
        ]
      : []),
    ...(maxAgeHours !== undefined ? [`${plain(maxAgeHours)} h`] : []),
    ...(feeDecay ? [`fees < ${plain(feeDecay.fractionPercent)}%`] : []),
  ];
}
export function exitLabel(rule?: PositionExitRule) {
  if (rule && !rule.endedAt && rule.state === "paused") return "pausado";
  if (!exitOn(rule)) return "off";
  // A rule with only trailing / out-of-range / age exits says which; the
  // trailing is always said (it closes the position like the TP and the
  // SL do); one judged by the realizable PnL says so.
  const { config } = rule!;
  const pair = tpslText(config);
  return `${
    pair !== undefined
      ? `${pair}${config.trailing ? ` · ${trailingText(config.trailing)}` : ""}`
      : exitExtras(config).join(" · ") || "—"
  }${config.realizablePnl ? " · realizável" : ""}`;
}

export type PositionRules = {
  followers: RangeFollowRule[];
  exits: PositionExitRule[];
  /** "Taxas ao sair por cima" (absent: not read). */
  feesAbove?: FeesAboveRule[];
  /** The Auto Grid dual's live rules (telegram-dual.ts). Absent unless the
   * strategy is on and the wallet has one: with it absent every screen is
   * what it always was. */
  duals?: DualRules["duals"];
};
/** "💸 Taxas ao sair por cima" is on for this position. */
export const feesAboveActive = (position: Position, rules: PositionRules) =>
  feesAboveOn(rules.feesAbove ?? [], position.address);
/** "90% SOL": how much of the liquidity is in the first token of the pair at
 * the pool price (SOL first; the rest is the other token). Absent without
 * liquidity or price. */
function firstSideShare(position: Position) {
  const split = positionSplit(position);
  if (!split) return undefined;
  const { pool } = position;
  const names = pairName(pool).split("/");
  const [x, y] = names.length === 2 ? names : [pool.x.symbol, pool.y.symbol];
  const [side] = split;
  return `${side.text} ${side.token === "x" ? x : y}`;
}
/** A phone line: the card's lines fit in it (counted in UTF-16 units, so
 * an emoji counts 2, about its width). */
export const CARD_LINE_MAX = 40;
/** What the links of the card's last line take of it: "GMGN · Solscan". */
export const CARD_LINKS_WIDTH = "GMGN · Solscan".length;
/** `prefix` and the parts joined by " · ", in one phone line: each part
 * with several forms (longest first) takes a shorter one, the longest
 * part first, until the line fits; when even the shortest do not, the last parts give way
 * to "…" (and the rest take their longest forms again). */
export function fitLine(
  prefix: string,
  parts: string[][],
  max = CARD_LINE_MAX,
) {
  let text = "";
  for (let n = parts.length; n >= 1; n--) {
    const pick = parts.map(() => 0);
    const join = () =>
      `${prefix}${parts
        .slice(0, n)
        .map((forms, i) => forms[pick[i]])
        .join(" · ")}${n < parts.length ? " · …" : ""}`;
    // The longest part that has a shorter form gives way first.
    while (join().length > max) {
      let at = -1;
      for (let i = 0; i < n; i++)
        if (
          pick[i] < parts[i].length - 1 &&
          (at < 0 || parts[i][pick[i]].length > parts[at][pick[at]].length)
        )
          at = i;
      if (at < 0) break;
      pick[at]++;
    }
    text = join();
    if (text.length <= max) return text;
  }
  while (text.length > max) text = `${[...text].slice(0, -2).join("")}…`;
  return text;
}
/** TP/SL in the automations line: what it is set to, down to "on". */
function exitForms(position: Position, rules: PositionRules) {
  const exit = rules.exits.find((r) => r.position === position.address);
  // On, but armed in SOL before the dollar world: on a dollar position it
  // never fires and its exit is refused (usdc-exit-rules.ts).
  if (exit && exitProtectsNothing(exit, position.pool))
    return ["TP/SL não protege"];
  const label = exitLabel(exit);
  if (label === "off" || label === "pausado") return [`TP/SL ${label}`];
  const { trailing } = exit!.config;
  const pair = tpslText(exit!.config);
  return [
    `TP/SL ${label}`,
    ...(pair !== undefined
      ? [`TP/SL ${pair}`, `TP ${pair.replace(/[% ]/g, "")}`]
      : trailing
        ? [`TP/SL ${trailingShortText(trailing)}`, trailingShortText(trailing)]
        : []),
    "TP/SL on",
  ];
}
/** The follower in the automations line: when it moves, down to "on". */
function moveForms(position: Position, rules: PositionRules) {
  const follow = rules.followers.find((r) => r.position === position.address);
  if (!followOn(follow))
    return follow && !follow.endedAt && follow.state === "paused"
      ? ["Move pausado", "Move ⏸"]
      : ["Move off"];
  const next = followCardSummary(
    follow!,
    position.activeId,
    position.pool.binStep,
    CARD_LINE_MAX,
  );
  const rise = next.replace(/ \(≈[^)]*\)/, "");
  return [
    `Move ${next}`,
    `Move ${rise}`,
    `Move ${rise.replace(/ bins?/g, "b")}`,
    "Move on",
  ];
}
/** The TP em escada or the troca de forma na borda of this position, in the
 * follower's place of the automations line: neither runs with it (the engine
 * refuses the pair both ways), so the line keeps its three parts. A ladder
 * that stopped sells nothing until it is armed again: it says so. */
function ladderForms(position: Position, rules: PositionRules) {
  const follow = rules.followers.find((r) => r.position === position.address);
  if (followOn(follow)) return undefined;
  const fees = rules.feesAbove?.find((r) => r.position === position.address);
  if (!fees) return undefined;
  if (tpLadderOn(fees))
    return [fees.ladder?.review ? "Escada parada" : "Escada on"];
  return edgeFlipOn(fees) ? ["Borda on"] : undefined;
}
/** The card's automations, always one phone line, on or off, so switching
 * one never moves a button under the owner's thumb: "🤖 TP/SL off · Taxas
 * off · Move off" ("Escada on" or "Borda on" in place of the Move). The
 * details are on each automation's screen. `follower` false: its lines are
 * the Auto Grid dual's, no "Move". */
export function automationsLine(
  position: Position,
  rules: PositionRules,
  follower = true,
) {
  // The dollar world has no "Taxas ao sair por cima" (auto-grid-guard.ts).
  const dollar = worldOf(position) === "USDC";
  return fitLine("🤖 ", [
    exitForms(position, rules),
    ...(dollar
      ? []
      : [[`Taxas ${feesAboveActive(position, rules) ? "on" : "off"}`]]),
    ...(follower
      ? [ladderForms(position, rules) ?? moveForms(position, rules)]
      : []),
  ]);
}
const MOVE_PREFIX = "📈 move: ";
/** What `moveLine` says without an active follower: the line is always
 * there (like the rules line), so switching the follower on or off never
 * adds or removes a line of the card. */
export const MOVE_OFF_LINE = `${MOVE_PREFIX}acompanhamento desligado`;
export const MOVE_PAUSED_LINE = `${MOVE_PREFIX}acompanhamento pausado`;
/** "📈 move: +1 bin (≈1%) ou em ~2 min": what makes the follower move, in
 * this pool's terms, and the minutes left while the time trigger's clock
 * runs; short enough for a phone line. Always a line, with the follower
 * off or paused too. */
export function moveLine(position: Position, rules: PositionRules) {
  const follow = rules.followers.find((r) => r.position === position.address);
  if (!followOn(follow))
    return follow && !follow.endedAt && follow.state === "paused"
      ? MOVE_PAUSED_LINE
      : MOVE_OFF_LINE;
  return `${MOVE_PREFIX}${followCardSummary(follow!, position.activeId, position.pool.binStep, CARD_LINE_MAX - MOVE_PREFIX.length)}`;
}
/** The card of an Auto Grid dual position, in place of the follower's move
 * line: its name and current shape, the two sides (what the position holds of
 * each token now), where it opened and how far the price is from there, each
 * direction (on or off, with its trigger), the automatic rebalance (on or off,
 * with its trigger) and what the follower is doing. One phone line each, the
 * same lines whatever the state, so a state change never moves the buttons
 * under them. One line comes only with its data, never invented: the
 * opening's (a rule that does not know where it opened has none, for good).
 * The last automatic look says "—" before the first one, so the card keeps its
 * height when it comes. The band itself is the card's range line (min–max
 * price). */
export function dualCardLines(
  position: Position,
  rule: NonNullable<ReturnType<typeof dualRuleOf>>,
) {
  const { pool } = position;
  const names = pairName(pool).split("/");
  const [x, y] = names.length === 2 ? names : [pool.x.symbol, pool.y.symbol];
  const name = (symbol: string) => escapeHtml([...symbol].slice(0, 8).join(""));
  const { settings } = rule;
  // One phone line: the move out of the top says less (then goes) before
  // the line wraps.
  const direction = (
    arrow: string,
    label: string,
    side: "up" | "down",
    extra: string[],
  ) => {
    const way = settings[side];
    return way.follow
      ? fitLine(`${arrow} ${label} `, [
          [
            `on · ${side === "up" ? "+" : "−"}${dualPercentText(way.triggerPercent)}%`,
          ],
          ...(extra.length ? [extra] : []),
        ])
      : `${arrow} ${label} off`;
  };
  const topPercent = settings.rebuildAbovePercent
    ? `${DUAL_OUT_TOP} ${dualPercentText(settings.rebuildAbovePercent)}%`
    : "";
  const top = settings.rebuildAbovePercent
    ? [
        ...(settings.rebuildAboveMinutes
          ? [`${topPercent}/${settings.rebuildAboveMinutes} min`]
          : []),
        topPercent,
        DUAL_OUT_TOP,
      ]
    : settings.rebuildAboveMinutes
      ? [`${DUAL_OUT_TOP} ${settings.rebuildAboveMinutes} min`, DUAL_OUT_TOP]
      : [];
  const opened = dualOpenedLine(position, rule);
  const next = dualNextTriggerLine(rule, position.pool.binStep);
  const last = rule.lastAuto;
  const lastAt = last ? Date.parse(last.at) : NaN;
  const lastForms = last ? DUAL_AUTO_OUTCOME_FORMS[last.outcome] : undefined;
  return [
    escapeHtml(fitLine(`${DUAL_LABEL} · `, [dualCurrentShapeForms(rule)])),
    `⬆ ${name(x)} ${dualSideAmountText(position.amountX)} · ⬇ ${name(y)} ${dualSideAmountText(position.amountY)}`,
    ...(opened ? [escapeHtml(opened)] : []),
    direction("⬆️", "Cima", "up", top),
    direction("⬇️", "Baixo", "down", []),
    escapeHtml(fitLine("🔁 ", dualAutoParts(rule))),
    escapeHtml(next),
    // A dual opened with one side empty: always this line (the card keeps
    // its lines), the warning while the automatic rebalance is ON.
    ...(rule.openedEmptySide ? [escapeHtml(dualOneSideCardLine(rule))] : []),
    escapeHtml(
      lastForms && Number.isFinite(lastAt)
        ? fitLine("↻ ", [[`Auto ${formatLocalStamp(lastAt)}`], lastForms])
        : "↻ Auto —",
    ),
    escapeHtml(dualStateText(rule)),
  ];
}
/** "📍 Abertura 0.0045 · agora +12.5% acima": where the position opened (the
 * rule's fixed mark) and how far the price is from there (the bins between the
 * opening and the active bin, this pool's step). Each part only with its
 * data; none: no line. */
function dualOpenedLine(
  position: Position,
  rule: NonNullable<ReturnType<typeof dualRuleOf>>,
) {
  const price = rule.openedPrice;
  const change = dualOpenedChangePercent(
    rule.openedBin,
    position.activeId,
    position.pool.binStep,
  );
  const priceText =
    price !== undefined && Number.isFinite(price) && price > 0
      ? (worldOf(position) === "USDC" ? usdPrice : formatPrice)(price)
      : undefined;
  const changeForms =
    change === undefined
      ? undefined
      : Math.abs(change) < 0.05
        ? ["agora igual", "igual"]
        : (() => {
            const text = `${change > 0 ? "+" : "−"}${Number(Math.abs(change).toFixed(1))}%`;
            const way = change > 0 ? "acima" : "abaixo";
            return [`agora ${text} ${way}`, `${text} ${way}`, text];
          })();
  const parts = [
    ...(priceText ? [[`Abertura ${priceText}`]] : []),
    ...(changeForms ? [changeForms] : []),
  ];
  return parts.length
    ? fitLine(priceText ? "📍 " : "📍 Abertura: ", parts)
    : undefined;
}
const DUAL_OUT_TOP = "topo";
/** Rule icons for the compact list: 🎯 TP/SL (not one that protects nothing,
 * as its card says), 📈 range follow, 💸 fees collected and sold when the
 * price exits above. */
export function ruleIcons(position: Position, rules: PositionRules) {
  const follow = rules.followers.find((r) => r.position === position.address);
  const exit = rules.exits.find((r) => r.position === position.address);
  const protects = exitOn(exit) && !exitProtectsNothing(exit!, position.pool);
  return `${protects ? "🎯" : ""}${followOn(follow) ? "📈" : ""}${feesAboveActive(position, rules) ? "💸" : ""}`;
}
const solPtBr = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const solPt = (value: number) =>
  `${value < 0 ? "−" : ""}${solPtBr.format(Math.abs(value))} SOL`;
/** "💰 $550,51 (na pool 540,52 + taxas 9,99) · 0,1% MET": "Meu capital"
 * (position-capital.ts, the panel's figure), so value − placed = the PnL
 * below; the breakdown says how much is in the pool and how much already
 * went to the wallet (fees collected, withdrawals: "fora" when not only
 * fees). Without the PnL base: the pool value. "≈ preço da pool": Jupiter
 * had no recent price for the token, so the value comes from the pool's
 * active bin (pool-price.ts). */
function worthLine(position: Position, split = true) {
  const dollar = worldOf(position) === "USDC";
  const capitalOf = (unit: "usd" | "sol") => {
    // A position read without its raw amounts still draws its card.
    try {
      return positionCapital(position, unit);
    } catch {
      return undefined;
    }
  };
  const found = capitalOf(dollar ? "usd" : "sol");
  const capital = found?.complete ? found : undefined;
  const money = dollar ? usdText : solPt;
  const bare = (value: number) =>
    dollar ? usdText(value).replace("$", "") : solPtBr.format(value);
  const total = capital
    ? capital.total
    : dollar
      ? position.valueUsd
      : position.valueSol;
  const worth =
    total === undefined || !Number.isFinite(total) ? "—" : money(total);
  const pool = capital?.pool;
  const rest = capital && pool !== undefined ? capital.total - pool : 0;
  const shown = pool !== undefined && bare(rest) !== bare(0);
  // Fees are never negative: a negative remainder is something else (a
  // value read ahead of its PnL), never shown as "taxas".
  const label =
    rest >= 0 &&
    (capital?.other === undefined ||
      Math.abs(capital.other) < Math.max(Math.abs(rest) * 0.01, 1e-9))
      ? "taxas"
      : "fora";
  // The dollar figure beside a SOL capital is the same capital in dollars,
  // or none: an incomplete one (no fees known) would understate it.
  const usdCapital = capital && !dollar ? capitalOf("usd") : undefined;
  const usd = capital
    ? usdCapital?.complete
      ? usdCapital.total
      : undefined
    : dollar
      ? undefined
      : position.valueUsd;
  // "+ taxas 0,02" or "− fora 0,01": the sign is the operator, never "+ −".
  const op = rest < 0 ? "−" : "+";
  const part = bare(Math.abs(rest));
  const breakdown = shown
    ? [
        `${worth} (na pool ${bare(pool!)} ${op} ${label} ${part})`,
        `${worth} (pool ${bare(pool!)} ${op} ${label} ${part})`,
        `${worth} (pool ${bare(pool!)} ${op} ${part})`,
      ]
    : [];
  const share = split ? firstSideShare(position) : undefined;
  const line = (withShare: boolean) =>
    fitLine("💰 ", [
      [
        ...breakdown,
        ...(usd !== undefined ? [`${worth} (${compactUsd(usd)})`] : []),
        worth,
      ],
      ...(poolPriceNote(position) ? [["≈ preço da pool", "≈ pool"]] : []),
      ...(withShare && share
        ? [[escapeHtml(share.replace(/(\d)\.(\d)/g, "$1,$2"))]]
        : []),
    ]);
  // The breakdown (value − placed = PnL at a glance) comes before the share.
  const full = line(true);
  if (!breakdown.length || full.includes(` ${op} `)) return full;
  const bareLine = line(false);
  return bareLine.includes(` ${op} `) ? bareLine : full;
}
function resultLine(position: Position) {
  const pnl = pnlText(position);
  const fees =
    worldOf(position) === "USDC"
      ? usdText(position.feesUsd)
      : formatSolAmount(position.feesSol);
  return fitLine("", [
    // Over the owner's "Entrada" (position-entry.ts): said in the label.
    position.entry?.status === "applied"
      ? [
          `📈 PnL/entrada ${pnl}`,
          `📈 ${pnl}`,
          `📈 ${pnl.replace(/ \(.*\)$/, "")}`,
        ]
      : [`📈 PnL ${pnl}`, `📈 ${pnl}`, `📈 ${pnl.replace(/ \(.*\)$/, "")}`],
    [`💸 ${fees}`],
  ]);
}
/** "💲 PnL em $ +$12.00 (+0.8%)": the same position measured in dollars.
 * Always there for a SOL pool ("—" without the figure), so the card keeps its
 * height; a dollar pool's PnL is in dollars already. */
function dollarResultLine(position: Position) {
  if (worldOf(position) === "USDC") return [];
  const text = positionDollarResult(position) ?? "—";
  return [
    fitLine("", [
      [
        `💲 PnL em $ ${text}`,
        `💲 ${text}`,
        `💲 ${text.replace(/ \(.*\)$/, "")}`,
      ],
    ]),
  ];
}
/** One position card:
 *   <b>1 · DARK/SOL</b>  🟢 na faixa
 *   <blockquote>💰 value · 📈 PnL · 📏 range · 🤖 automations</blockquote>
 * `detail` adds the market cap (or the price) and the strategy; with
 * `marketCapUsd` (the token's, now: TokenValue) the range is in market cap
 * or in the token's price in US$. Without
 * `index` the title has no number. */
export function positionBlock(
  index: number | undefined,
  position: Position,
  rules: PositionRules,
  options: {
    detail?: boolean;
    extra?: string[];
    marketCapUsd?: TokenValue;
  } = {},
) {
  const cap = marketCapRange(position, options.marketCapUsd);
  // The value in its own scale (market cap or US$ price), only where it
  // scales this range.
  const value = cap ? options.marketCapUsd : undefined;
  // "acima/abaixo" in the token's price, with or without its market cap: the
  // list's arrow (rangeButtonArrow) reads the same rule.
  const inverted = tokenIsInverted(position.pool);
  const dollar = worldOf(position) === "USDC";
  const grid = rules.followers.some(
    (r) => r.position === position.address && r.grid,
  );
  const dual = dualRuleOf(rules, position.address);
  const lines = [
    // The dual's own sides line says what each token is; no split besides.
    worthLine(position, !dual),
    resultLine(position),
    ...dollarResultLine(position),
    rangeLine(position, value),
    rangeDetailLine(position, inverted),
    ...(options.detail && position.entry
      ? [`💵 ${escapeHtml(entryLine(position.entry))}`]
      : []),
    ...(options.detail
      ? [
          fitLine("", [
            [
              marketCapLine(
                tokenPrice(position.pool, position.pool.price) ??
                  position.pool.price,
                value,
                dollar || pricedInDollars(position.pool) ? "USDC" : undefined,
              ),
            ],
            ...(position.strategy
              ? [[`🧩 ${STRATEGY_LABELS[position.strategy]}`]]
              : []),
          ]),
        ]
      : []),
    // Always there and in one phone line: switching an automation never
    // changes the height of the card (a card that moves puts another button
    // under the owner's thumb). An Auto Grid has no TP/SL and no fees-above
    // to show: only the move line. A dollar position says its TP/SL (armed
    // with the `sell` switch on), with no fees-above. An Auto Grid dual says
    // its own lines in place of the follower's (a dollar one: no TP/SL).
    ...(grid || (dollar && dual)
      ? []
      : [automationsLine(position, rules, !dual)]),
    ...(dual
      ? dualCardLines(position, dual)
      : grid
        ? [moveLine(position, rules)]
        : []),
  ];
  return [
    `<b>${index ? `${numberLabel(position, index)} · ` : ""}${escapeHtml(pairName(position.pool))}</b>  ${rangeStatus(position, inverted)}`,
    quote(lines),
    ...(options.extra ?? []),
  ].join("\n");
}
export const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
