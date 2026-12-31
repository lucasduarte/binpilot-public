import { usdPrice } from "./card-format";
import {
  valueScaleLabel,
  valueScaleText,
  type TokenValue,
} from "./market-cap-scale";
import { entryLine } from "./position-entry";
import { formatNumber } from "./display-format";
import { uiText } from "./i18n";
import type { AtomicZapFallbackCode } from "./atomic-zap-fallback";
import type { ExitCostSummary } from "./realizable-pnl";
import { positionCapital } from "./position-capital";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { feesAboveOn } from "./fees-above-policy";
import { feesInRangeOf } from "./fees-in-range";
import {
  autoGridBlocksText,
  autoGridTriggerMarkers,
  autoGridTriggerShort,
} from "./auto-grid-policy";
import { moveText, moveToBin } from "./range-out";
import { tpLadderOn } from "./tp-ladder";
import { edgeFlipOn } from "./edge-flip";
import { isExitActive, isFollowActive } from "./rule-state";
import { exitProtectsNothing } from "./usdc-exit-rules";
import { ageShort } from "./telegram-time-exits";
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
  breakEvenForms,
  marketCapRange,
  nowForms,
  rangeLine,
  rangeMoveLine,
  rangeStatus,
} from "./telegram-format-range";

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

/** A stop loss is in effect on the position: its TP/SL is on, protects it
 * (not the legacy rule of a dollar pool) and has a stop loss, by percent or
 * at a level. A take profit alone, the trailing and the exits by time are
 * not one. */
export const stopLossOn = (
  position: Pick<Position, "address" | "pool">,
  exits: readonly PositionExitRule[],
) =>
  exits.some(
    (rule) =>
      rule.position === position.address &&
      exitOn(rule) &&
      !exitProtectsNothing(rule, position.pool) &&
      (rule.config.stopLossPercent !== undefined ||
        rule.config.levels?.stopLossBin !== undefined),
  );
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
/** A phone line: the card's lines fit in it (counted in UTF-16 units, so
 * an emoji counts 2, about its width). */
export const CARD_LINE_MAX = 40;
/** What the links of the card's last line take of it: "GMGN · Solscan". */
export const CARD_LINKS_WIDTH = "GMGN · Solscan".length;
/** `prefix` and the parts joined by " · ", in one phone line: each part
 * with several forms (longest first) takes a shorter one, the longest
 * part first, until the line fits; when even the shortest do not, the last parts give way
 * to "…" (and the rest take their longest forms again). Measured in the
 * language it is sent in: the English may be the wider one. */
export function fitLine(
  prefix: string,
  parts: string[][],
  max = CARD_LINE_MAX,
) {
  const width = (line: string) => uiText(line).length;
  let text = "";
  for (let n = parts.length; n >= 1; n--) {
    const pick = parts.map(() => 0);
    const join = () =>
      `${prefix}${parts
        .slice(0, n)
        .map((forms, i) => forms[pick[i]])
        .join(" · ")}${n < parts.length ? " · …" : ""}`;
    // The longest part that has a shorter form gives way first.
    while (width(join()) > max) {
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
    if (width(text) <= max) return text;
  }
  while (width(text) > max) text = `${[...text].slice(0, -2).join("")}…`;
  return text;
}
/** TP/SL in the strategy line: what it is set to, down to "on"; undefined
 * when there is none. */
function exitForms(
  position: Position,
  rules: PositionRules,
): string[] | undefined {
  const exit = rules.exits.find((r) => r.position === position.address);
  // On, but armed in SOL before the dollar world: on a dollar position it
  // never fires and its exit is refused (usdc-exit-rules.ts).
  if (exit && exitProtectsNothing(exit, position.pool))
    return ["TP/SL não protege"];
  const label = exitLabel(exit);
  if (label === "off") return undefined;
  if (label === "pausado") return ["TP/SL pausado", "🎯 ⏸"];
  const { trailing, takeProfitPercent: tp, stopLossPercent: sl } = exit!.config;
  const trail = trailing ? " + trailing" : "";
  if (tp !== undefined && sl !== undefined) {
    const [up, down] = [formatSignedPercent(tp), formatSignedPercent(-sl)];
    const bare = `${up}/${down}`.replaceAll("%", "");
    return [`TP ${up} / SL ${down}${trail}`, `TP/SL ${bare}${trail}`].concat(
      trailing ? [`🎯 ${bare} + trail`] : [`🎯 ${bare}`],
    );
  }
  if (tp !== undefined || sl !== undefined) {
    const one =
      tp !== undefined
        ? `TP ${formatSignedPercent(tp)}`
        : `SL ${formatSignedPercent(-sl!)}`;
    return [
      `${one}${trail}`,
      `🎯 ${one.slice(3).replace("%", "")}${trailing ? " + trail" : ""}`,
    ];
  }
  return [
    /^(?:TP|SL) /.test(label) ? label : `TP/SL ${label}`,
    ...(trailing
      ? [`TP/SL ${trailingShortText(trailing)}`, trailingShortText(trailing)]
      : []),
    "TP/SL on",
    "🎯 on",
  ];
}
/** The follower in the strategy line: when it moves, down to "on";
 * undefined when it is off. */
function moveForms(
  position: Position,
  rules: PositionRules,
): string[] | undefined {
  const follow = rules.followers.find((r) => r.position === position.address);
  if (!followOn(follow))
    return follow && !follow.endedAt && follow.state === "paused"
      ? ["Acompanhar pausado", "📈 ⏸"]
      : undefined;
  const next = (max: number) =>
    followCardSummary(follow!, position.activeId, position.pool.binStep, max);
  // Beside the shape there is room for about 24 characters.
  const short = next(24);
  return [
    `Acompanhar ${next(CARD_LINE_MAX)}`,
    `Acompanhar ${short}`,
    `📈 ${short}`,
    `📈 ${short.replace(/ \(≈[^)]*\)/, "")}`,
    "Acompanhar on",
    "📈 on",
  ];
}
/** The TP em escada or the troca de forma na borda of this position, in the
 * follower's place of the strategy line: neither runs with it (the engine
 * refuses the pair both ways). A ladder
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
/** "🧩 Bid-Ask · sem automação", "🧩 Spot · TP +30% / SL −15%": the shape and
 * every automation that is on (a stopped or paused one says so), in one phone
 * line whatever is on, so switching one never moves a button under the
 * owner's thumb. The details are on each automation's screen. */
export function strategyLine(position: Position, rules: PositionRules) {
  const shape = position.strategy && STRATEGY_LABELS[position.strategy];
  const head = shape
    ? [shape === "Bid-Ask Spot" ? [shape, "BA-Spot"] : [shape]]
    : [];
  const exit = exitForms(position, rules);
  const move = ladderForms(position, rules) ?? moveForms(position, rules);
  const above = feesAboveActive(position, rules);
  const inRange = !!feesInRangeOf(rules.feesAbove ?? [], position.address);
  const on = [
    exit,
    move,
    above ? ["taxas ao sair por cima", "taxas ao sair", "💸 on"] : undefined,
    inRange ? ["coleta na faixa", "🪙 on"] : undefined,
  ].filter((forms) => forms !== undefined);
  const line = fitLine("🧩 ", [
    ...head,
    ...(on.length ? on : [["sem automação"]]),
  ]);
  if (!line.endsWith("…")) return line;
  // Everything on at once: the last ones share their "on", so none is
  // dropped.
  const moving = move?.at(-1) === "📈 on";
  const icons = [moving && "📈", above && "💸", inRange && "🪙"].filter(
    Boolean,
  );
  return fitLine("🧩 ", [
    ...head,
    ...(exit ? [[...exit, "🎯 on"]] : []),
    ...(move && !moving ? [move] : []),
    ...(icons.length ? [[`${icons.join("")} on`]] : []),
  ]);
}
/** "🧩 Auto Grid · age em −4.2% ou +3.1%": an Auto Grid's line in place of
 * the strategy's. The moves are from the price now to the bins where the next
 * rebalance fires (the panel's markers); without them (paused, or a rule that
 * does not know its last bin) the settings, "cai 5% / sobe 2.5%". A grid
 * wider than one transaction says its blocks, or the progress of the ones
 * under way, on the same line (before the trigger, so a short line never
 * drops where a rebalance stopped). */
export function gridLine(position: Position, rule: RangeFollowRule) {
  const { settings } = rule.grid!;
  const paused = rule.state === "paused";
  const markers = autoGridTriggerMarkers(rule, position.pool.binStep);
  const at = (side?: { bin: number }) =>
    side ? moveToBin(position, side.bin) : undefined;
  const [down, up] = [at(markers?.down), at(markers?.up)];
  const reached =
    (down !== undefined && down >= 0) || (up !== undefined && up <= 0);
  const moves = [down, up].flatMap((move) =>
    move === undefined ? [] : [moveText(move)],
  );
  const trigger = reached
    ? ["gatilho atingido"]
    : moves.length === 1
      ? [`age se ${down === undefined ? "subir" : "cair"} ${moves[0].slice(1)}`]
      : moves.length
        ? [`age em ${moves.join(" ou ")}`, moves.join(" / ")]
        : [autoGridTriggerShort(settings)];
  const blocks = autoGridBlocksText(rule, true);
  return fitLine("🧩 ", [
    paused ? ["Auto Grid pausado", "Auto Grid ⏸"] : ["Auto Grid"],
    ...(blocks && rule.grid!.episode ? [[blocks]] : []),
    trigger,
    ...(blocks && !rule.grid!.episode ? [[blocks]] : []),
    ...(settings.shape ? [["BA-Spot"]] : []),
  ]);
}
/** The rules an Auto Grid dual may still have from before it, on or off:
 * "🤖 TP/SL off · Taxas off". */
export const dualRulesLine = (position: Position, rules: PositionRules) =>
  fitLine("🤖 ", [
    exitForms(position, rules) ?? ["TP/SL off"],
    [`Taxas ${feesAboveActive(position, rules) ? "on" : "off"}`],
  ]);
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
/** "26.60 SOL", "0.5512 SOL": two decimals from 1 SOL up, four below. */
const solShort = (value: number) =>
  Math.abs(value) >= 1
    ? `${value < 0 ? "−" : ""}${formatNumber(Math.abs(value), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SOL`
    : formatSolAmount(value);
/** "$4,871", "$25.40": no cents from a hundred dollars up. */
const usdShort = (value: number | undefined) => noCents(usdText(value));
/** The dollars of a text without their cents, from a hundred up. */
const noCents = (text: string) =>
  text.replace(
    /\$((?:\d{3}|\d[\d,]{4,})\.\d+)/g,
    (_, amount: string) =>
      `$${formatNumber(Number(amount.replaceAll(",", "")), { maximumFractionDigits: 0 })}`,
  );
/** "💰 26.60 SOL · 💸 taxas 0.84 SOL": "Meu capital" (position-capital.ts,
 * the panel's figure), so value − placed = the result above, and the fees
 * still to collect. What already left the position for the wallet (collected
 * fees, withdrawals) is said beside it: the pool does not hold it. Without
 * the PnL base: the pool value. "≈ preço da pool": Jupiter had no recent
 * price for the token, so the value comes from the pool's active bin
 * (pool-price.ts). */
function worthLine(position: Position) {
  const dollar = worldOf(position) === "USDC";
  const found = (() => {
    // A position read without its raw amounts still draws its card.
    try {
      return positionCapital(position, dollar ? "usd" : "sol");
    } catch {
      return undefined;
    }
  })();
  const capital = found?.complete ? found : undefined;
  const money = dollar ? usdShort : solShort;
  const total = capital
    ? capital.total
    : dollar
      ? position.valueUsd
      : position.valueSol;
  const worth =
    total === undefined || !Number.isFinite(total) ? "—" : money(total);
  const left =
    capital && capital.pool !== undefined
      ? capital.total - capital.pool - (capital.pending ?? 0)
      : 0;
  // Under half a percent it is the price of the day, not a withdrawal; a
  // negative remainder is a value read ahead of its PnL.
  const out =
    capital && left > Math.abs(capital.total) * 0.005
      ? money(left).replace(/ SOL$/, "")
      : "";
  const fees = dollar
    ? usdShort(position.feesUsd)
    : position.feesSol === undefined || !Number.isFinite(position.feesSol)
      ? "—"
      : solShort(position.feesSol);
  // The words give way before a figure does.
  const notes = poolPriceNote(position)
    ? [" · ≈ preço da pool", " · ≈ pool"]
    : [""];
  const forms = [
    ...(out
      ? [
          `${worth} (${out} na carteira) · 💸 taxas ${fees}`,
          `${worth} (${out} fora) · 💸 taxas ${fees}`,
          `${worth} (${out} fora) · 💸 ${fees}`,
        ]
      : []),
    `${worth} · 💸 taxas ${fees}`,
    `${worth} · 💸 ${fees}`,
    worth,
  ].flatMap((form) => notes.map((note) => `💰 ${form}${note}`));
  return firstForm(forms, CARD_LINE_MAX);
}
/** Why there is no result, in two words: right after an opening, an addition
 * or a reshape Meteora is still to list it, and a price can be missing. Any
 * other reason stays in the panel. */
function missingPnlWhy(position: Position) {
  const reason = position.pnl?.reason ?? "";
  return /Meteora/.test(reason)
    ? " · aguardando a Meteora"
    : /preço confiável/.test(reason)
      ? " · sem preço agora"
      : "";
}
/** The result, first and in bold: "+1.20 SOL (+4.7%)" and, under it, the
 * same position in dollars ("em dólar +$96 (+5.8%)"): the owner's rule is
 * both, always. A dollar pool has only one, and the second line says what
 * the price has to do. Always two lines. */
function resultLines(position: Position, now?: number) {
  // Over the owner's "Entrada" (position-entry.ts): said beside it.
  const over = position.entry?.status === "applied" ? " sobre a entrada" : "";
  const text = noCents(pnlText(position));
  const plain =
    text === "—"
      ? `<b>PnL —</b>${missingPnlWhy(position)}`
      : `<b>${escapeHtml(text)}</b>${over}`;
  // For how long it has been open, beside its result ("+1.20 SOL (+4.7%) ·
  // aberta há 2 d 3 h"): the form that fits the line, or none.
  const age = now === undefined ? "" : ageShort(position.openedAt, now);
  const shown = (line: string) => uiText(line.replace(/<[^>]+>/g, "")).length;
  const main = age
    ? ([`${plain} · aberta há ${age}`, `${plain} · ⏱ ${age}`].find(
        (line) => shown(line) <= CARD_LINE_MAX,
      ) ?? plain)
    : plain;
  if (worldOf(position) === "USDC") return [main, rangeMoveLine(position)];
  return [
    main,
    // Without a SOL figure the line above is in dollars already.
    text.includes("$")
      ? "em SOL —"
      : `em dólar ${noCents(positionDollarResult(position) ?? "—")}`,
  ];
}
/** A saved wallet's position (outside-wallet.ts): its shape alone. What runs
 * on it nobody here knows, so nothing says "sem automação". */
const outsideShapeLine = (position: Position) =>
  position.strategy ? `🧩 ${STRATEGY_LABELS[position.strategy]}` : "";
/** One position card:
 *   <b>ALFA/SOL</b> · 🟢 na faixa
 *   <blockquote><b>+1.20 SOL (+4.7%)</b>
 *   em dólar +$96 (+5.8%)
 *   💰 26.60 SOL · 💸 taxas 0.84 SOL
 *   📏 $40.6M ━━●━━━━ $44.6M
 *   Agora $41.8M · sai com −2.9% ou +6.7%
 *   ⚖️ Empata em $41.2M (−1.4%)
 *   🧩 Bid-Ask · sem automação</blockquote>
 * The result first, then what it is worth, where the price is and what runs
 * on it: always the same lines, each in one phone line, so neither the price
 * nor a switch moves a button under the owner's thumb. With `marketCapUsd`
 * (the token's, now: TokenValue) the range is in market cap or in the token's
 * price in US$. `out`: how long it has been out of the range. `now`: the
 * result's line also says for how long the position has been open ("·
 * aberta há 2 d 3 h"; "· ⏱ 2 d 3 h" when the line is short of room,
 * nothing when even that does not fit). */
export function positionBlock(
  position: Position,
  rules: PositionRules,
  options: {
    extra?: string[];
    marketCapUsd?: TokenValue;
    out?: string;
    now?: number;
  } = {},
) {
  // The value in its own scale (market cap or US$ price), only where it
  // scales this range.
  const value = marketCapRange(position, options.marketCapUsd)
    ? options.marketCapUsd
    : undefined;
  const dollar = worldOf(position) === "USDC";
  const grid = rules.followers.find(
    (r) => r.position === position.address && r.grid,
  );
  const dual = dualRuleOf(rules, position.address);
  const lines = [
    ...resultLines(position, options.now),
    worthLine(position),
    rangeLine(position, value),
    fitLine("", nowForms(position, value, dollar)),
    fitLine("⚖️ ", breakEvenForms(position, value)),
    ...(position.entry ? [`💵 ${escapeHtml(entryLine(position.entry))}`] : []),
    // An Auto Grid dual says its own lines in place of the strategy's (and,
    // in a pool with SOL, the rules it may still have from before).
    ...(dual
      ? [
          ...(dollar ? [] : [escapeHtml(dualRulesLine(position, rules))]),
          ...dualCardLines(position, dual),
        ]
      : [
          escapeHtml(
            grid
              ? gridLine(position, grid)
              : position.outside
                ? outsideShapeLine(position)
                : strategyLine(position, rules),
          ),
        ]),
  ];
  const pair = pairName(position.pool);
  return [
    `<b>${escapeHtml(pair)}</b> · ${firstForm(
      [rangeStatus(position, options.out), rangeStatus(position)],
      CARD_LINE_MAX - pair.length - 3,
    )}`,
    quote(lines),
    ...(options.extra ?? []),
  ].join("\n");
}
/** The first form that fits in `max`, or the last one. */
const firstForm = (forms: string[], max: number) =>
  forms.find((form) => form.length <= max) ?? forms[forms.length - 1];
export const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
