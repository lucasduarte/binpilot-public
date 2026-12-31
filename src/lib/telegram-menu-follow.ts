import { formatNumber } from "./display-format";
import { countOf } from "./plural";
import { defaultFollowLimits, followLimitsSchema } from "./range-follow-budget";
import {
  FOLLOW_MINUTES_CHOICES,
  FOLLOW_PERCENT_CHOICES,
  followGapNote,
  followDraftLines,
  followDraftNext,
  followLiveLines,
  followMovesNow,
  followPlanLines,
  followStartLines,
  followTriggerOf,
  percentText,
  type FollowTriggerSettings,
} from "./range-follow-trigger";
import { isFollowActive } from "./rule-state";
import { escapeHtml, pairName, quote } from "./telegram-format";
import type { InlineButton } from "./telegram-api";
import type { FollowLimits, Position, RangeFollowRule } from "./types";
import { menuData, parseFollowDraft } from "./telegram-menu-codec";
import { button, check, menuButton } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import { menuOnly } from "./telegram-menu-reshape";

/** "5%" / "2,5%" chip labels and the like. */
const minutesLabel = (minutes: number) => (minutes ? `${minutes} min` : "off");
/** Distances the follower's screen offers: right under the price, the one
 * the position's rule keeps, the one the price has from the range now, and
 * the one chosen (typed) when it is none of those. */
export function followGapChoices(
  position: Pick<Position, "activeId" | "maxBin">,
  rule: Pick<RangeFollowRule, "gap"> | undefined,
  chosen: number,
) {
  const now = position.activeId - position.maxBin;
  const choices: { gap: number; label: string }[] = [
    { gap: 1, label: "📎 Colada (1 bin)" },
  ];
  const add = (gap: number | undefined, label: (gap: number) => string) => {
    if (
      gap !== undefined &&
      Number.isSafeInteger(gap) &&
      gap > 1 &&
      parseFollowDraft(`500_0_${gap}`) &&
      !choices.some((choice) => choice.gap === gap)
    )
      choices.push({ gap, label: label(gap) });
  };
  add(rule?.gap, (gap) => `${gap} bins (da regra)`);
  add(now, (gap) => `${gap} bins (de agora)`);
  add(chosen, (gap) => `${gap} bins`);
  return choices;
}
/** The limits "Ligar" turns a follower on with: the ones the rule already
 * has (set in the panel: budget, deadline, the guards, Modo expander), so
 * turning it on again from the bot never swaps them for the defaults. A
 * rule without them, or an Auto Grid's (its limits are not a follower's),
 * gets the defaults; stored ones the engine would refuse now get them too,
 * and `refused` says so (the review tells the owner). */
export function followLimitsToEnable(
  rule?: Pick<RangeFollowRule, "limits" | "grid">,
): { limits: FollowLimits; refused?: true } {
  if (!rule?.limits || rule.grid) return { limits: defaultFollowLimits };
  const parsed = followLimitsSchema.safeParse(rule.limits);
  return parsed.success
    ? { limits: parsed.data }
    : { limits: defaultFollowLimits, refused: true };
}
/** The follower's opt-in guards, one review line; undefined: none set. */
export function followGuardsLine(limits: FollowLimits) {
  const parts = [
    limits.expanderMaxBins
      ? `expander até ${limits.expanderMaxBins} bins${limits.expanderAtMax === "stop" ? " e para" : ""}`
      : "",
    limits.dwellSeconds ? `espera ${limits.dwellSeconds} s` : "",
    limits.maxMovesPerPool24h
      ? `até ${limits.maxMovesPerPool24h}/pool em 24 h`
      : "",
    limits.costGateHours
      ? `custo ≤ ${formatNumber(limits.costGateHours)} h de taxas`
      : "",
    limits.maxPriceSol ? `preço máx. ${limits.maxPriceSol} SOL` : "",
  ].filter(Boolean);
  return parts.length ? `🧷 ${parts.join(" · ")}` : undefined;
}
/** Said on the review when the rule's stored limits no longer pass. */
export const FOLLOW_LIMITS_REFUSED =
  "⚠️ Os limites salvos desta regra não valem mais: liga com os limites padrão (ajuste no painel)";
/** The follower of one position: what it is doing, what the choice on the
 * screen does in this pool (real bins), and the chips to change it. Every
 * button carries the whole choice the card shows (`draft`): nothing is
 * saved, or turned on, that its own card does not say. */
export function followScreen(input: {
  position: Position;
  rule?: RangeFollowRule;
  ref: string;
  draft: FollowTriggerSettings;
  /** The limits the rule has (on) or will be given (turning it on). */
  limits: FollowLimits;
  /** The chips are open (a chip tap keeps them open): without it the screen
   * says what the rule does and offers to switch it. */
  adjust?: boolean;
}): Screen {
  const { position, rule, ref, draft } = input;
  const on = isFollowActive(rule);
  const binStep = position.pool.binStep;
  const stored = rule ? followTriggerOf(rule) : undefined;
  const dirty =
    !stored ||
    stored.thresholdPercent !== draft.thresholdPercent ||
    stored.outMinutes !== draft.outMinutes ||
    stored.gap !== draft.gap;
  const done = rule ? (rule.moves || 0) - (rule.movesAtActivation || 0) : 0;
  const watching = on && rule!.state === "watching" && !rule!.inRangeSince;
  // A choice not saved yet: what the card says about "now" is what THAT
  // choice does with the price where it is, never what the stored rule
  // awaits.
  const unsaved = on && dirty;
  const movesNow =
    unsaved &&
    watching &&
    followMovesNow(followDraftNext(rule!, draft, position.activeId, binStep));
  const status = !on
    ? rule && rule.state === "paused" && rule.message
      ? [`⏸ Desligado: ${rule.message}`]
      : ["⏸ Desligado"]
    : [
        `✅ Ligado · ${done} de ${countOf(input.limits.maxMoves, "movimento feito", "movimentos feitos")}`,
        ...(rule!.state !== "watching"
          ? [rule!.message]
          : rule!.inRangeSince
            ? [
                "🌾 Na faixa: farmando. Volta a acompanhar quando o preço sair por cima.",
              ]
            : unsaved
              ? []
              : [
                  ...(rule!.deferredReason ? [rule!.deferredReason] : []),
                  ...followLiveLines(rule!, position.activeId, binStep),
                ]),
      ];
  const note =
    on && !dirty && stored ? followGapNote(stored.gap, binStep) : undefined;
  const with_ = (change: Partial<FollowTriggerSettings>) => ({
    ...draft,
    ...change,
  });
  const percentChips = [
    ...FOLLOW_PERCENT_CHOICES,
    ...(FOLLOW_PERCENT_CHOICES.some((v) => v === draft.thresholdPercent)
      ? []
      : [draft.thresholdPercent]),
  ];
  const minuteChips = [
    0,
    ...FOLLOW_MINUTES_CHOICES,
    ...(draft.outMinutes &&
    !FOLLOW_MINUTES_CHOICES.some((v) => v === draft.outMinutes)
      ? [draft.outMinutes]
      : []),
  ];
  const plan = followPlanLines(draft, binStep, input.limits);
  const startLines = followStartLines(
    draft,
    position.activeId - position.maxBin,
    binStep,
    input.limits,
  );
  if (!input.adjust)
    return {
      text: [
        `<b>📈 Acompanhar</b> · ${escapeHtml(pairName(position.pool))}`,
        quote(
          [
            ...status,
            on ? plan[0] : startLines[0],
            // The time note and a warning are never left for the chips.
            ...plan.slice(0, -1).filter((line) => !line.startsWith("•")),
            plan.at(-1)!,
          ].map(escapeHtml),
        ),
      ].join("\n"),
      // Opened from the first row of "🤖 Automações": its first row only
      // opens the chips or goes back (a second tap meant for "📈 Acompanhar"
      // lands there), and stopping is on the second.
      keyboard: [
        [
          button("✏️ Ajustar", menuData.followSet(ref, draft)),
          button("⬅ Posição", menuData.position(ref)),
        ],
        [
          on
            ? button("⏸ Desligar", menuData.followStop(ref))
            : button(
                `▶️ Ligar (${[
                  percentText(draft.thresholdPercent),
                  ...(draft.outMinutes ? [minutesLabel(draft.outMinutes)] : []),
                  draft.gap === 1 ? "colada" : `${draft.gap} bins`,
                ].join(" · ")})`,
                menuData.followSave(ref, draft),
              ),
        ],
      ],
    };
  return {
    text: [
      `<b>📈 Acompanhar</b> · ${escapeHtml(pairName(position.pool))}`,
      quote(
        [
          ...status,
          ...(on
            ? [
                dirty ? "✏️ Novo, ainda não salvo:" : "Regra de agora:",
                ...plan.slice(0, -1),
                ...(note ? [`↕️ ${note} Toque em Colada para mudar.`] : []),
                ...(unsaved && watching
                  ? followDraftLines(rule!, draft, position.activeId, binStep)
                  : []),
                plan.at(-1)!,
              ]
            : [
                "Ao ligar:",
                // With the range where it is now: what comes first, then
                // what the rule does.
                ...startLines,
              ]),
        ].map(escapeHtml),
      ),
      on
        ? dirty
          ? movesNow
            ? "<i>⚠️ Com esta escolha a faixa move já: Salvar dispara o movimento na próxima leitura.</i>"
            : "<i>Toque em Salvar para valer. A regra segue ligada, sem pausa.</i>"
          : "<i>Escolha a alta, o tempo fora da faixa e a distância; depois Salvar.</i>"
        : "<i>Escolha e toque em Ligar: abre a revisão, nada muda antes de você confirmar.</i>",
    ].join("\n"),
    // Opened from the first row of the short screen: its first row holds
    // chips (they only redraw), and stopping is on the last, beside the way
    // back.
    keyboard: [
      percentChips.map((value, i) =>
        button(
          check(
            draft.thresholdPercent === value,
            `${i ? "" : "📏 "}${percentText(value)}`,
          ),
          menuData.followSet(ref, with_({ thresholdPercent: value })),
        ),
      ),
      minuteChips.map((value, i) =>
        button(
          check(
            draft.outMinutes === value,
            `${i ? "" : "⏱ "}${minutesLabel(value)}`,
          ),
          menuData.followSet(ref, with_({ outMinutes: value })),
        ),
      ),
      followGapChoices(position, rule, draft.gap).map((choice) =>
        button(
          check(draft.gap === choice.gap, choice.label),
          menuData.followSet(ref, with_({ gap: choice.gap })),
        ),
      ),
      [
        button("✏️ %", menuData.followType(ref, "p", draft)),
        button("✏️ min", menuData.followType(ref, "t", draft)),
        button("✏️ bins", menuData.followType(ref, "g", draft)),
      ],
      ...(on
        ? dirty
          ? [
              [
                button(
                  movesNow ? "✅ Salvar e mover agora" : "✅ Salvar",
                  menuData.followSave(ref, draft),
                ),
              ],
            ]
          : []
        : [[button("▶️ Ligar", menuData.followSave(ref, draft))]]),
      [
        ...(on ? [button("⏸ Desligar", menuData.followStop(ref))] : []),
        button("⬅ Posição", menuData.position(ref)),
      ],
    ],
  };
}
/** Acompanhar off while "on" would be refused (price below the range, or
 * token X above it), so it asks first. */
export function followOffScreen(input: { pair: string; ref: string }): Screen {
  return {
    text: [
      `<b>📈 Acompanhar off · ${escapeHtml(input.pair)}</b>`,
      "⚠️ Só religa com o preço na faixa, ou acima dela só em SOL.",
    ].join("\n"),
    keyboard: [
      [
        button("✅ Desligar", menuData.followOff(input.ref)),
        button("⬅ Posição", menuData.position(input.ref)),
      ],
    ],
  };
}
/** Rules still paused after the global resume: "⏸ 3 pausadas: 2 TP/SL ·
 * 1 acompanhar" with "▶️ Retomar as 3"; nothing when none. */
export function pausedRules(input: { exits: number; followers: number }) {
  const total = input.exits + input.followers;
  if (!total) return undefined;
  const parts = [
    ...(input.exits ? [`${input.exits} TP/SL`] : []),
    ...(input.followers ? [`${input.followers} acompanhar`] : []),
  ];
  return {
    line: `⏸ ${total} ${total === 1 ? "pausada" : "pausadas"}: ${parts.join(" · ")}`,
    keyboard: [
      [
        button(
          total === 1 ? "▶️ Retomar" : `▶️ Retomar as ${total}`,
          menuData.resumeRules(),
        ),
      ],
      [menuButton()],
    ],
  };
}

// ---- results -------------------------------------------------------------------
/** What a closed position still offers: its PnL card and "🔁 Abrir de novo"
 * (the review of the same opening, never a send). */
export const closedButtons = (ref: string): InlineButton[] => [
  button("🖼 Card PnL", menuData.card(ref, true)),
  button("🔁 Abrir de novo", menuData.fresh(menuData.reopen(ref))),
];
/** Buttons after a result, by what happened. */
export function resultKeyboard(input: {
  outcome: "opened" | "closed" | "changed" | "failed" | "running" | "partial";
  /** New or existing position ref. */
  ref?: string;
  /** Operation/command ref (status, retry). */
  opRef?: string;
  /** Slippage retry target (bps), when the failure was slippage. */
  slippageBps?: number;
  dollar?: boolean;
}): InlineButton[][] {
  const { ref, opRef } = input;
  switch (input.outcome) {
    case "opened":
      return ref
        ? [
            [
              button("📍 Posição", menuData.position(ref)),
              ...(input.dollar ? [] : [button("🎯 TP/SL", menuData.tpsl(ref))]),
            ],
            [menuButton()],
          ]
        : menuOnly();
    case "closed":
      return [
        ...(ref && !input.dollar ? [closedButtons(ref)] : []),
        [menuButton()],
      ];
    case "changed":
      return ref
        ? [[button("📍 Posição", menuData.position(ref)), menuButton()]]
        : menuOnly();
    case "failed":
      return [
        [
          ...(opRef
            ? [button("🔁 Tentar de novo", menuData.retry(opRef))]
            : []),
          ...(opRef && input.slippageBps
            ? [
                button(
                  `🔁 Tolerância ${formatNumber(input.slippageBps / 100)}%`,
                  menuData.slippage(opRef),
                ),
              ]
            : []),
        ],
        [menuButton()],
      ].filter((row) => row.length);
    case "running":
      return opRef
        ? [[button("🔄 Ver status", menuData.opStatus(opRef))]]
        : menuOnly();
    case "partial":
      return [[button("⏳ Operações", menuData.ops()), menuButton()]];
  }
}
/** A review that expired: its title, "⌛ Expirou" and a way to redo it. */
export function expiredScreen(input: {
  head: string;
  /** Command ref for "🔁 Revisar de novo". */
  redo?: string;
  ref?: string;
}): Screen {
  return {
    text: `${input.head}\n⌛ Expirou`,
    keyboard: [
      [
        ...(input.redo
          ? [button("🔁 Revisar de novo", menuData.retry(input.redo))]
          : []),
        input.ref
          ? button("⬅ Posição", menuData.position(input.ref))
          : menuButton(),
      ],
    ],
  };
}
