import { compactNumber } from "./display-format";
import {
  completedHeadline,
  headlineTitle,
  movedHeadline,
  rebalancedHeadline,
  type PriceMove,
} from "./grid-notice";
import type { NotificationEvent } from "./notify";
import {
  dualShapeText,
  type AutoGridDualRule,
  type DualShape,
  type DualSide,
} from "./auto-grid-dual-policy";
import {
  dualAutoRebalanceOf,
  dualCurrentShape,
  dualRebalanceTriggerShort,
} from "./auto-grid-dual-auto-rebalance";
import {
  dualTriggerShort,
  type DualRebalanceView,
} from "./auto-grid-dual-rebalance-view";

/** The Auto Grid dual in Telegram: the pure pieces (texts, codes, the small
 * decisions) its card, its buttons and its alerts are made of. The strategy is
 * the dual's own (auto-grid-dual-*.ts); this file only SAYS it, in the short
 * phone lines the rest of the bot uses. Nothing here reads the store or the
 * chain, and nothing is imported from the bot's other screens (they import
 * this one), so it can be loaded wherever a text of the dual is needed.
 *
 * With the dual's switch off no rule is ever read (`PositionRules.duals` is
 * absent) and none of these texts is reached. */

export const DUAL_ICON = "🔀";
export const DUAL_NAME = "Auto Grid dual";
/** The strategy label of the list and the card ("🔀 Auto Grid dual"). */
export const DUAL_LABEL = `${DUAL_ICON} ${DUAL_NAME}`;

/** What the screens read: the live (not ended) rules of the dual. */
export type DualRules = { duals?: readonly AutoGridDualRule[] };
/** The live Auto Grid dual of this position, if it has one. */
export const dualRuleOf = (rules: DualRules, position: string) =>
  rules.duals?.find((rule) => rule.position === position && !rule.endedAt);

// ---- the shape of "Rebalancear agora" ---------------------------------------

/** The shapes the owner can pick for a rebalance; absent = the one the
 * position was opened with. "mix" is Bid-Ask 50% + Spot 50%. */
export type DualShapeChoice = "bidask" | "curve" | "spot" | "mix";
export const DUAL_SHAPE_CHOICES: readonly DualShapeChoice[] = [
  "bidask",
  "curve",
  "spot",
  "mix",
];
/** One letter in the callback data of each choice; "o" is the opening's. */
export const DUAL_SHAPE_CODES: Record<string, DualShapeChoice | "opening"> = {
  o: "opening",
  b: "bidask",
  c: "curve",
  s: "spot",
  m: "mix",
};
export const dualShapeCode = (choice?: DualShapeChoice) =>
  choice === undefined
    ? "o"
    : (Object.entries(DUAL_SHAPE_CODES).find(([, v]) => v === choice)?.[0] ??
      "o");
export const dualShapeOfChoice = (choice: DualShapeChoice): DualShape =>
  choice === "mix" ? { kind: "mix", bidaskPercent: 50 } : { kind: choice };
/** True when this choice is the very shape the rule has NOW (the current one:
 * the opening's until a "Rebalancear agora" or an adjustment sets another). */
export const dualShapeIsRule = (
  choice: DualShapeChoice,
  rule: Pick<AutoGridDualRule, "settings" | "currentShape">,
) => {
  const shape = dualCurrentShape(rule);
  return (
    shape.kind === choice &&
    (shape.kind !== "mix" || shape.bidaskPercent === 50)
  );
};
/** "Bid-Ask", "Curve", "Spot" or "Bid-Ask 50% + Spot 50%" of a choice. */
export const dualChoiceText = (choice: DualShapeChoice) =>
  dualShapeText(dualShapeOfChoice(choice));

// ---- the state of the follower, in one phone line ---------------------------

// The words of the follower's own pause messages (auto-grid-dual-follower.ts
// DUAL_BUDGET_EXHAUSTED and DUAL_PAUSED_BY_PAUSE; a test keeps them in step).
// Not imported: that module is the engine's, heavy, and loaded only when the
// strategy is on.
const BUDGET_WORDS = /^Orçamento diário do Auto Grid dual insuficiente/;
const PAUSE_WORDS = /pausa global das automações/i;
/** The global pause's own two sentences (DUAL_PAUSED_BY_PAUSE). */
const PAUSE_SENTENCES =
  /^Pausado pela pausa global das automações\. Desative a pausa e retome esta automação quando quiser\./;
const WORLD_WORDS = /^Pools em dólar \(USDC\) desligadas/;
/** Why a paused rule is paused, in a few words (from the message the follower
 * and the control write). */
export function dualPauseReason(message: string | undefined) {
  const text = message ?? "";
  if (BUDGET_WORDS.test(text)) return "orçamento do dia";
  if (PAUSE_WORDS.test(text)) return "pausa global";
  if (WORLD_WORDS.test(text)) return "pools em dólar desligadas";
  if (/falhas seguidas/.test(text)) return "falhas seguidas";
  if (/envios pagos seguidos/.test(text)) return "envios que não entraram";
  if (/entrou só em parte/.test(text)) return "abertura incompleta";
  if (/não cabe/.test(text)) return "não cabe numa transação";
  if (/liquidez mínima/.test(text)) return "liquidez mínima por bin";
  if (/pelo dono/.test(text)) return "por você";
  return "veja a mensagem";
}
export function dualStateText(
  rule: Pick<
    AutoGridDualRule,
    | "state"
    | "pendingKind"
    | "halfRebalance"
    | "failures"
    | "refusedSends"
    | "mark"
    | "message"
    | "requested"
  >,
) {
  switch (rule.state) {
    case "arming":
      return "⏳ abrindo: esperando o depósito";
    case "moving":
      return `${
        rule.pendingKind === "rebalance"
          ? "🔄 rebalanceando…"
          : "🔄 movendo a faixa…"
      }${rule.requested?.pause ? " (pausa ao terminar)" : ""}`;
    case "paused":
      return `⏸ pausado: ${dualPauseReason(rule.message)}`;
    case "ended":
      return "⏹ encerrado";
    default:
      if (rule.halfRebalance) return "🔧 refazendo o que falta";
      if (rule.failures) return "⚠️ falhou, tento de novo sozinho";
      if (rule.refusedSends) return "🔁 preço andou, tento de novo";
      if (rule.mark) return "👁 vigiando (parado até mudança real)";
      return "👁 vigiando";
  }
}

// ---- amounts ------------------------------------------------------------------

/** A token amount for a phone line: "1.2M", "345", "0.0123"; "0" when empty.
 * Dot decimals, as every number of the bot. */
export function dualAmountText(value: string | number | undefined) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1000) return compactNumber(n);
  if (n >= 1) return String(Number(n.toFixed(2)));
  return String(Number(n.toPrecision(3)));
}
/** A side of the card: the amount, or "vazio" when the position holds none of
 * that token (a dual of a single token, or one that sold a whole side): never
 * a bare "0". */
export function dualSideAmountText(value: string | number | undefined) {
  const text = dualAmountText(value);
  return text === "0" ? "vazio" : text;
}
/** The percent of a width/trigger as typed: "15", "7.5". */
export const dualPercentText = (value: number) =>
  String(Number(value.toFixed(2)));

// ---- the alerts ---------------------------------------------------------------

export type DualAlert = {
  title: string;
  details: string[];
  level: "info" | "warning";
  /** The short Telegram line (notify.ts `headline`). */
  headline?: NotificationEvent["headline"];
};
/** A DualAlert said only by its short line (the title is the same words with
 * the strategy's name, for the other channels). */
const shortAlert = (
  headline: NonNullable<DualAlert["headline"]>,
  level: DualAlert["level"] = "info",
): DualAlert => ({
  title: headlineTitle(DUAL_NAME, headline),
  details: [],
  level,
  headline,
});
/** Out of the band on a side whose direction is off: the one redistribution
 * in the same band. */
const DUAL_OUT_OF_BAND_HEADLINE = {
  emoji: "↩️",
  text: ": fora da faixa, redistribuiu (sem swap)",
};
/** What is known of a landed rebalance (its number, who asked, the band, the
 * active bin, the direction and the price). Each piece only when known; the
 * notice says only the short line (the rest is in the panel and the card). */
export type DualRebalanceFacts = {
  /** The rebalances of the rule counting this one. */
  number?: number;
  /** The owner's "Rebalancear agora". */
  manual?: boolean;
  minBin?: number;
  maxBin?: number;
  /** The active bin it was rebalanced at. */
  activeBin?: number;
  /** Where the price went from the last reference (none: the same bin, or
   * out of the band, where the reference does not change). */
  direction?: DualSide;
  fromBin?: number;
  /** "4.21 USDC": the pool's price at the rebalance. */
  priceText?: string;
  /** The short line's way, price and percent (grid-notice.ts). */
  move?: PriceMove;
  /** The one redistribution out of the band (the reference stays). */
  outOfBand?: boolean;
  /** It finished a rebalance that had landed one side only. */
  completesHalf?: boolean;
};
/** The short line of a landed rebalance (automatic or not). */
const rebalanceHeadline = (facts: DualRebalanceFacts = {}) =>
  facts.completesHalf
    ? completedHeadline(facts.move ?? {})
    : facts.outOfBand
      ? DUAL_OUT_OF_BAND_HEADLINE
      : rebalancedHeadline(facts.move ?? {}, facts.manual);
/** The move (or rebalance) the follower just completed, in one short line:
 * "⏫ PAIR moveu a faixa para cima · preço …", "📉 PAIR rebalanceou para
 * baixo · preço … (−5,1%)". */
export function dualMovedAlert(
  kind: "up" | "down" | "rebalance",
  facts?: DualRebalanceFacts,
): DualAlert {
  return shortAlert(
    kind === "rebalance"
      ? rebalanceHeadline(facts)
      : movedHeadline(kind, facts?.move ?? {}),
  );
}
/** One side of a rebalance entered and the other did not: the follower redoes
 * what is missing by itself, at the price of each attempt, until it is whole
 * (nothing to do, and no "Resolver pendência"). Told once per episode; the
 * landing that completes it is told too. */
export function dualHalfAlert(
  retrySeconds: number,
  /** A Pausar or an Ajustar the owner asked meanwhile, applied now: the
   * half is finished when he resumes, or not by itself. */
  asked?: "pause" | "let-go",
): DualAlert {
  return shortAlert(
    {
      emoji: "⏳",
      text:
        asked === "pause"
          ? ": rebalanceou pela metade; pauso como você pediu e termino quando retomar"
          : asked === "let-go"
            ? ": rebalanceou pela metade; como você pediu, não termino sozinho"
            : `: rebalanceou pela metade, termino sozinho em ${Math.max(1, Math.round(retrySeconds))} s`,
    },
    "warning",
  );
}
const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
/** The rule paused itself (budget, failures, a move that does not fit...). */
export function dualPausedAlert(
  message: string,
  /** The numbers the follower adds (what the budget lacked, the widest
   * trigger that fits...), said as they come. */
  more: string[] = [],
): DualAlert {
  const reason = dualPauseReason(message);
  // What the global pause's message says after its own words (a half kept
  // for Retomar).
  const afterPause = message.replace(PAUSE_SENTENCES, "").trim();
  const body = BUDGET_WORDS.test(message)
    ? `Gastei o orçamento diário de taxas. Nada foi movido.${more.length ? "" : " Para aumentá-lo: Ajustar, no card da posição no painel."}`
    : PAUSE_WORDS.test(message)
      ? `A pausa global das automações está ligada. Nada foi movido.${afterPause && afterPause !== message ? ` ${cut(afterPause, 160)}` : ""}`
      : cut(message, 220);
  return {
    title: `${DUAL_NAME} pausado: ${reason}`,
    details: [
      body,
      ...more.map((line) => cut(line, 400)),
      "Para continuar: ▶️ Retomar em 🤖 Automações, no cartão da posição.",
    ],
    level: "warning",
  };
}
/** The price left the band on a side whose direction is OFF: nothing moves. */
export function dualDirectionOffAlert(
  side: DualSide,
  since: string,
): DualAlert {
  const way = side === "up" ? "cima" : "baixo";
  return {
    title: `${DUAL_NAME}: preço saiu da faixa por ${way}`,
    details: [
      `Acompanhar para ${way} está desligado: não movo a faixa (desde ${since}).`,
      "Se ligar agora, a faixa fica parada até a próxima mudança real (rebalanceamento, Ajustar ou Retomar).",
    ],
    level: "warning",
  };
}

/** The price is out of the band of a PAUSED dual (the plain notice of the
 * range, with the dual's name): nothing will move it until it is resumed. */
export const DUAL_PAUSED_OUT_TITLE = `${DUAL_NAME} pausado: preço fora da faixa`;

// ---- "Rebalancear agora": the review ------------------------------------------

export type DualPreviewFacts = {
  shapeText: string;
  /** The current shape, when the one picked differs from it: the rebalance
   * makes the picked one the current one. */
  currentShapeText?: string;
  mode: "full" | "sides" | "blocks";
  blocks?: number;
  value?: string;
  /** What the position holds now: token X and the quote, before. */
  holds: { x: string; y: string; symbolX: string; symbolY: string };
  costSol: string;
  rentSol?: string;
  /** What the rebalance reserves of the daily budget, in SOL. */
  reservedSol?: string;
  /** The world's name: "SOL" or "dólar (USDC)". */
  world: string;
  /** The token near the price, before → after ("NEAR 12% → 30%"; each token
   * the position holds). */
  near?: string;
  /** The next trigger of the automatic rebalance after this one ("↓ bin 90 ·
   * ↑ bin 110"), or the words of it being off; and whether the trigger
   * already asks for this rebalance. */
  triggerAfter?: string;
  triggerAsks?: boolean;
};
/** The lines of the review of "Rebalancear agora" (plain text, the review
 * escapes them): what it does, with which shape, what it costs. */
export function dualPreviewLines(facts: DualPreviewFacts) {
  const { holds } = facts;
  const holdsText =
    holds.x === "0" && holds.y !== "0"
      ? `só ${holds.y} ${holds.symbolY} (${holds.symbolX} vazio)`
      : holds.y === "0" && holds.x !== "0"
        ? `só ${holds.x} ${holds.symbolX} (${holds.symbolY} vazio)`
        : `${holds.x} ${holds.symbolX} + ${holds.y} ${holds.symbolY}`;
  return [
    `Mundo: ${facts.world}${facts.value ? ` · valor ${facts.value}` : ""}`,
    `Tira os tokens e põe de novo na mesma faixa, sem swap, com o que a posição tem agora: ${holdsText}.`,
    `Forma: ${facts.shapeText}${facts.currentShapeText ? ` (vira a forma atual; era ${facts.currentShapeText})` : " (a forma atual)"}.`,
    facts.mode === "sides"
      ? "Duas transações, uma por lado (cortado no preço de agora)."
      : facts.mode === "blocks"
        ? `Em ${facts.blocks ?? "vários"} blocos, um depois do outro (uma rampa só na faixa inteira; a faixa passa do que cabe numa transação).`
        : "Uma transação.",
    ...(facts.near ? [`📍 Token perto do preço: ${facts.near}`] : []),
    ...(facts.triggerAfter
      ? [
          `🎯 Gatilho depois: ${facts.triggerAfter}${facts.triggerAsks ? " (o gatilho já pede este)" : ""}`,
        ]
      : []),
    `Custo: ${facts.costSol} SOL de taxas${facts.rentSol ? ` + ${facts.rentSol} SOL de contas novas` : ""}${facts.reservedSol ? ` · reserva até ${facts.reservedSol} SOL do orçamento diário` : ""}.`,
  ];
}

/** The trigger and the token near the price of the engine's preview, in the
 * review's facts (the Auto Grid's "🎯 Gatilho depois" and "📍 Token perto do
 * preço"). Nothing the preview does not carry. */
export function dualReviewTriggerFacts(
  preview: Pick<DualRebalanceView, "trigger" | "near">,
  symbols: { x: string; y: string },
): Pick<DualPreviewFacts, "near" | "triggerAfter" | "triggerAsks"> {
  const near = preview.near;
  const pct = (n?: number) => `${dualPercentText(n ?? 0)}%`;
  const nearParts = near
    ? [
        near.xBeforePercent !== undefined || near.xAfterPercent !== undefined
          ? `${symbols.x} ${pct(near.xBeforePercent)} → ${pct(near.xAfterPercent)}`
          : undefined,
        near.yBeforePercent !== undefined || near.yAfterPercent !== undefined
          ? `${symbols.y} ${pct(near.yBeforePercent)} → ${pct(near.yAfterPercent)}`
          : undefined,
      ].filter((p): p is string => !!p)
    : [];
  const t = preview.trigger;
  return {
    ...(nearParts.length ? { near: nearParts.join(" · ") } : {}),
    ...(t
      ? t.enabled
        ? { triggerAfter: dualTriggerShort(t.after), triggerAsks: t.asks }
        : { triggerAfter: "rebalanceamento automático desligado" }
      : {}),
  };
}

// ---- the automatic rebalance: the card's pieces ----------------------------------

/** "forma atual: Bid-Ask" in the card's forms, longest first (a mix has a short
 * "Bid-Ask/Spot 50/50"). The shape the automatic rebalance redeposits in. */
export function dualCurrentShapeForms(
  rule: Pick<AutoGridDualRule, "settings" | "currentShape">,
) {
  const shape = dualCurrentShape(rule);
  const text = dualShapeText(shape);
  const short =
    shape.kind === "mix"
      ? `Bid-Ask/Spot ${shape.bidaskPercent}/${100 - shape.bidaskPercent}`
      : text;
  return [
    ...new Set([
      `forma atual: ${text}`,
      `forma atual: ${short}`,
      `atual: ${short}`,
      short,
    ]),
  ];
}
/** The automatic rebalance in the parts of one card line, each in its forms:
 * "Rebalanceamento automático on · gatilho 10%" or "...off". */
export function dualAutoParts(rule: Pick<AutoGridDualRule, "settings">) {
  const auto = dualAutoRebalanceOf(rule.settings);
  return auto.enabled
    ? [
        [
          "Rebalanceamento automático on",
          "Rebalanceamento auto on",
          "Rebal. auto on",
        ],
        [`gatilho ${dualPercentText(auto.triggerPercent)}%`],
      ]
    : [["Rebalanceamento automático off", "Rebalanceamento auto off"]];
}
/** "🎯 Próximo: ↓ bin 90 ↑ bin 110": where the next automatic rebalance fires
 * (the Auto Grid's card "· ↓ bin N ↑ bin M"; the chart's own bins). The line
 * is always there, so a change of state or of the switch never adds or drops
 * a line: "—" while the rule is not running or the pool step is not known,
 * "— (auto off)" while the automatic rebalance is OFF. */
export function dualNextTriggerLine(
  rule: Pick<
    AutoGridDualRule,
    | "settings"
    | "state"
    | "minBin"
    | "maxBin"
    | "referenceBin"
    | "lastDirection"
  >,
  binStep: number | undefined,
): string {
  if (!dualAutoRebalanceOf(rule.settings).enabled)
    return "🎯 Próximo: — (auto off)";
  const running = rule.state === "watching" || rule.state === "moving";
  const bins = running
    ? dualRebalanceTriggerShort(rule, rule.settings, binStep)
    : undefined;
  return `🎯 Próximo: ${bins ?? "—"}`;
}

/** The card's line of a dual opened with one side empty (one phone line):
 * ON, the automatic rebalance spreads the token into that side too (e.g. a
 * sell ladder getting the token below the opening price); OFF, why it is. */
export function dualOneSideCardLine(
  rule: Pick<AutoGridDualRule, "settings" | "openedEmptySide">,
) {
  return dualAutoRebalanceOf(rule.settings).enabled
    ? "⚠️ 1 lado: auto espalha no lado vazio"
    : "1 lado: auto off (espalharia no vazio)";
}

export type DualAutoOutcome = NonNullable<
  AutoGridDualRule["lastAuto"]
>["outcome"];
/** What the last automatic look came to, in the card's forms (longest first). */
export const DUAL_AUTO_OUTCOME_FORMS: Record<DualAutoOutcome, string[]> = {
  sent: ["rebalanceou"],
  "already-shaped": ["já estava na forma", "já na forma"],
  budget: ["adiado: orçamento do dia", "adiado: orçamento"],
  "too-large": ["adiado: lado grande demais", "adiado: lado grande", "adiado"],
  leftover: ["adiado: poeira", "adiado"],
};

// ---- the automatic rebalance: the alerts ---------------------------------------

/** The follower rebalanced by itself (an automatic rebalance landed). The
 * price is the pool's at the rebalance, when it can be told. */
export function dualAutoSentAlert(
  /** The rebalance's way, price and percent, and whether it finished a half
   * one or was the redistribution out of the band. */
  facts: DualRebalanceFacts = {},
): DualAlert {
  return shortAlert(rebalanceHeadline({ ...facts, manual: false }));
}
/** The shape would leave more than 0.1% of a token outside the position (Curve
 * does), or the SDK could not build it: deferred, nothing sent, the rule keeps
 * running; another shape makes the automatic rebalance work again. */
export function dualAutoLeftoverAlert(shapeText: string): DualAlert {
  return {
    title: `${DUAL_NAME}: rebalanceamento adiado (a forma ${shapeText} deixaria mais de 0.1% do token fora)`,
    details: [
      "Use Bid-Ask, Spot ou mistura.",
      "Nada foi enviado e a regra segue ativa.",
    ],
    level: "warning",
  };
}
