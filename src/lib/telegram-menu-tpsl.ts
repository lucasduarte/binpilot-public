import { isExitActive } from "./rule-state";
import { ENTRY_TPSL_NOTE, calculatedOf } from "./position-entry";
import { formatNumber } from "./display-format";
import { PROTECTIVE_MAX_SLIPPAGE_BPS } from "./protective-sale";
import {
  escapeHtml,
  exitExtras,
  exitLabel,
  exitRuleBase,
  exitUnitLabel,
  formatLocalTime,
  formatSignedPercent,
  pairName,
  pnlBothText,
  quote,
  tpslText,
  exitCostLines,
} from "./telegram-format";
import {
  stopBelowExitCost,
  takeProfitHeldLine,
  type ExitCostSummary,
} from "./realizable-pnl";
import { SL_CHIPS, TP_CHIPS } from "./telegram-prefs";
import type { InlineButton } from "./telegram-api";
import type { Position, PositionExitRule } from "./types";
import {
  TRAIL_ACTIVATION_CHIPS,
  TRAIL_GIVEBACK_CHIPS,
  TRAIL_LOCK_CHIPS,
  trailingExplained,
  trailingText,
  type TrailingChoice,
} from "./telegram-trailing";
import {
  type TimeField,
  type TrailField,
  menuData,
} from "./telegram-menu-codec";
import {
  MAX_AGE_CHIPS,
  MAX_AGE_START_HOURS,
  OUT_MINUTES_CHIPS,
  OUT_OF_RANGE_START,
  hoursText,
  spanText,
  timeExitDue,
  timeExitLines,
  timeExitsText,
  type OutOfRangeChoice,
} from "./telegram-time-exits";
import { button, check, menuButton } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import { tpslFeeText } from "./telegram-menu-prefs";

export type TpSlSelection = {
  takeProfitPercent?: number;
  stopLossPercent?: number;
  /** Judge by the realizable PnL. Undefined = keep what the rule has. */
  realizablePnl?: boolean;
  /** Trailing take profit: its numbers = on with them, null = off.
   * Undefined = keep what the rule has (a typed /tpsl). */
  trailing?: TrailingChoice | null;
  /** The exits by time: out of the range for N minutes, and the position's
   * maximum age. Its numbers = on with them, null = off. Undefined = keep
   * what the rule has (a typed /tpsl, the opening's TP/SL). */
  outOfRange?: OutOfRangeChoice | null;
  maxAgeHours?: number | null;
  /** The owner confirmed a stop loss at or under the exit cost. */
  stopBelowCostConfirmed?: boolean;
};
export function selectionBelowCost(input: {
  selection: TpSlSelection;
  position: Pick<Position, "pool">;
  rule?: Pick<PositionExitRule, "exitCost">;
  exitCost?: ExitCostSummary | null;
}) {
  const measured = [
    input.exitCost?.costPercent,
    input.rule?.exitCost?.percent,
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const { fee, dynamicFee } = input.position.pool;
  const fees = [fee, dynamicFee].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
  return stopBelowExitCost({
    realizablePnl: input.selection.realizablePnl,
    stopLossPercent: input.selection.stopLossPercent,
    costPercent: measured.length ? Math.max(...measured) : undefined,
    poolFeePercent: fees.length
      ? fees.reduce((sum, v) => sum + v, 0)
      : undefined,
  });
}
/** "TP +30% · SL −15%" of a selection, with its trailing when it has one
 * ("· trailing +8% (devolve 30%, trava +3%)"). */
export const selectionText = (selection: TpSlSelection) =>
  `TP ${selection.takeProfitPercent !== undefined ? formatSignedPercent(selection.takeProfitPercent) : "—"} · SL ${selection.stopLossPercent !== undefined ? formatSignedPercent(-selection.stopLossPercent) : "—"}${selection.trailing ? ` · ${trailingText(selection.trailing)}` : ""}${timeExitsText(selection) ? ` · ${timeExitsText(selection)}` : ""}`;
/** The lines that explain a selection's trailing, given the take profit
 * saved with it (which comes first from its level up). */
export const selectionTrailingLines = (selection: TpSlSelection) =>
  selection.trailing
    ? trailingExplained(selection.trailing, selection.takeProfitPercent)
    : [];
/** A selection with nothing that closes the position: not saved. */
export const selectionEmpty = (selection: TpSlSelection) =>
  selection.takeProfitPercent === undefined &&
  selection.stopLossPercent === undefined &&
  !selection.trailing &&
  !selection.outOfRange &&
  typeof selection.maxAgeHours !== "number";
export const SELECTION_EMPTY =
  "Escolha o TP, o SL, o trailing ou uma saída por tempo.";
/** A selection with one of its exits by time changed: a chip sets its
 * number (switching it on), the switch turns it off or on again from
 * `start` (what the rule had, or the usual start). */
export function timeExitWith(
  selection: TpSlSelection,
  field: TimeField,
  value: number | null,
  start: { outOfRange?: OutOfRangeChoice; maxAgeHours?: number } = {},
): TpSlSelection {
  const out = selection.outOfRange ?? undefined;
  const from = start.outOfRange ?? OUT_OF_RANGE_START;
  if (field === "o")
    return {
      ...selection,
      outOfRange:
        value === null
          ? out
            ? null
            : { ...from }
          : { ...(out ?? from), minutes: value },
    };
  if (field === "s")
    return out
      ? {
          ...selection,
          outOfRange: { ...out, downsideOnly: !out.downsideOnly },
        }
      : selection;
  return {
    ...selection,
    maxAgeHours:
      value === null
        ? typeof selection.maxAgeHours === "number"
          ? null
          : (start.maxAgeHours ?? MAX_AGE_START_HOURS)
        : value,
  };
}
/** Why saving this selection would close the position at once (an exit by
 * time already due: timeExitDue), or undefined. Each exit as the save
 * would leave it: the one stated here, else the rule's own. */
export function selectionTimeDue(input: {
  selection: TpSlSelection;
  position: Position;
  rule?: PositionExitRule;
  now: number;
}) {
  const base = exitRuleBase(input.rule)?.config;
  const { outOfRange, maxAgeHours } = input.selection;
  const out = outOfRange === undefined ? base?.outOfRange : outOfRange;
  const age = maxAgeHours === undefined ? base?.maxAgeHours : maxAgeHours;
  return timeExitDue({
    config: {
      ...(out ? { outOfRange: out } : {}),
      ...(typeof age === "number" ? { maxAgeHours: age } : {}),
    },
    rule: input.rule,
    position: input.position,
    now: input.now,
  });
}
/** The rows of the exits by time: each one's switch (with "Só abaixo"
 * beside the first while it is on) and, while on, its chips. */
export function timeExitRows(
  selection: TpSlSelection,
  data: (field: TimeField, value: number | null) => string,
): InlineButton[][] {
  const out = selection.outOfRange ?? undefined;
  const age =
    typeof selection.maxAgeHours === "number"
      ? selection.maxAgeHours
      : undefined;
  return [
    [
      button(
        `⏱ Fora da faixa: ${out ? spanText(out.minutes) : "off"}`,
        data("o", null),
      ),
      ...(out
        ? [
            button(
              `Só abaixo: ${out.downsideOnly ? "on" : "off"}`,
              data("s", null),
            ),
          ]
        : []),
    ],
    ...(out
      ? [
          OUT_MINUTES_CHIPS.map((value) =>
            button(
              check(out.minutes === value, spanText(value)),
              data("o", value),
            ),
          ),
        ]
      : []),
    [
      button(
        `⌛ Idade máx.: ${age !== undefined ? hoursText(age) : "off"}`,
        data("h", null),
      ),
    ],
    ...(age !== undefined
      ? [
          MAX_AGE_CHIPS.map((value) =>
            button(check(age === value, hoursText(value)), data("h", value)),
          ),
        ]
      : []),
  ];
}
/** The three chip rows of a trailing: when it starts, how much of the peak
 * it gives back, and the minimum profit it locks. */
export function trailingChipRows(
  trailing: TrailingChoice,
  data: (field: TrailField, value: number | null) => string,
): InlineButton[][] {
  return [
    TRAIL_ACTIVATION_CHIPS.map((value, i) =>
      button(
        check(
          trailing.activationPercent === value,
          `${i ? "" : "Liga "}+${value}%`,
        ),
        data("a", value),
      ),
    ),
    TRAIL_GIVEBACK_CHIPS.map((value, i) =>
      button(
        check(
          trailing.givebackPercent === value,
          `${i ? "" : "Devolve "}${value}%`,
        ),
        data("g", value),
      ),
    ),
    [
      ...TRAIL_LOCK_CHIPS.map((value, i) =>
        button(
          check(
            trailing.minLockPercent === value,
            `${i ? "" : "Trava "}+${value}%`,
          ),
          data("l", value),
        ),
      ),
      button(
        check(trailing.minLockPercent === undefined, "Sem trava"),
        data("l", null),
      ),
    ],
  ];
}
/** A trailing with one of its numbers replaced (null = no minimum lock). */
export function trailingWith(
  trailing: TrailingChoice,
  field: TrailField,
  value: number | null,
): TrailingChoice {
  const { minLockPercent, ...rest } = trailing;
  if (field === "l")
    return value === null ? rest : { ...rest, minLockPercent: value };
  return {
    ...trailing,
    ...(field === "a"
      ? { activationPercent: value ?? trailing.activationPercent }
      : { givebackPercent: value ?? trailing.givebackPercent }),
  };
}
export const TPSL_READ_STALE_MS = 2 * 60_000;
export function tpslScreen(input: {
  position: Position;
  rule?: PositionExitRule;
  ref: string;
  selection: TpSlSelection;
  exitCost?: ExitCostSummary | null;
  /** Salvar was tapped on a stop loss at or under the exit cost: the
   * screen asks for the confirmation. */
  confirmBelowCost?: boolean;
  /** The priority fee each exit of the saved rule pays: the rule's own, or
   * the Ajustes setting for a new rule. Absent: not shown. */
  priorityFeeLamports?: number;
  /** "✏️ Mais opções" was tapped. Anything set beyond TP and SL opens them
   * by itself: nothing is saved that the screen does not show. */
  more?: boolean;
  /** When the PnL and the exit cost were read. */
  readAt?: number;
  now?: number;
}): Screen {
  const { ref } = input;
  // Each chip redraws what was read when the screen opened: past two minutes
  // the figures say of when they are.
  const from =
    input.readAt !== undefined &&
    (input.now ?? Date.now()) - input.readAt > TPSL_READ_STALE_MS
      ? ` (de ${formatLocalTime(input.readAt)})`
      : "";
  const tp = input.selection.takeProfitPercent;
  const sl = input.selection.stopLossPercent;
  const realizable = !!input.selection.realizablePnl;
  // The bot's screen always states the trailing (its numbers, or null for
  // off). Left unstated, the rule's own is kept and listed as such.
  const stated = input.selection.trailing !== undefined;
  const trailing = input.selection.trailing ?? undefined;
  // The exits by time the same way: stated by this screen, kept otherwise.
  const { outOfRange, maxAgeHours } = input.selection;
  const now = input.now ?? Date.now();
  const timed = !!outOfRange || typeof maxAgeHours === "number";
  const belowCost = selectionBelowCost(input);
  const held =
    input.rule && isExitActive(input.rule)
      ? takeProfitHeldLine(input.rule, input.now ?? Date.now())
      : undefined;
  const points = (value: number) =>
    formatNumber(value, { maximumFractionDigits: 1 });
  // Salvar changes TP, SL and the trailing (all three are on this card);
  // the rule's unit and other exits stay (listed unless "Atual" already
  // shows them).
  const base = exitRuleBase(input.rule)?.config;
  const kept =
    base && (tpslText(base) !== undefined || !isExitActive(input.rule))
      ? exitExtras({
          ...base,
          ...(stated ? { trailing: undefined } : {}),
          ...(outOfRange !== undefined ? { outOfRange: undefined } : {}),
          ...(maxAgeHours !== undefined ? { maxAgeHours: undefined } : {}),
        })
      : [];
  // A save that would close the position on the next reading is refused
  // (the tap, and prepareTpsl behind it): said here, before the tap.
  const due = selectionTimeDue({ ...input, now });
  return {
    text: [
      `<b>🎯 TP/SL</b> · ${escapeHtml(pairName(input.position.pool))}`,
      quote([
        `Atual: ${exitLabel(input.rule)}`,
        `Novo: TP ${tp !== undefined ? formatSignedPercent(tp) : "—"} · SL ${sl !== undefined ? formatSignedPercent(-sl) : "—"}${trailing ? ` · ${trailingText(trailing)}` : stated && base?.trailing ? " · sem trailing" : ""}${outOfRange === null && base?.outOfRange ? " · sem fora da faixa" : ""}${maxAgeHours === null && base?.maxAgeHours !== undefined ? " · sem idade máx." : ""}`,
        ...selectionTrailingLines(input.selection),
        ...timeExitLines(input.selection, input.position, now),
        ...(due ? [`⛔ ${escapeHtml(due)}`] : []),
        ...(kept.length ? [`Mantém: ${kept.join(" · ")}`] : []),
        ...(input.priorityFeeLamports !== undefined
          ? [`⛽ ${tpslFeeText(input.priorityFeeLamports)}`]
          : []),
        // Set on the panel; shown only when it is not the default.
        ...(base?.protectiveMaxSlippageBps !== undefined &&
        base.protectiveMaxSlippageBps !== PROTECTIVE_MAX_SLIPPAGE_BPS
          ? [
              `🪜 Teto da venda: ${formatNumber(base.protectiveMaxSlippageBps / 100)}% de tolerância (acima disso o token fica na carteira)`,
            ]
          : []),
        // TP/SL judges by the calculated base, never by the "Entrada".
        ...(input.position.entry
          ? [
              `📈 PnL${from} (base do TP/SL, colocado calculado) ${pnlBothText(calculatedOf(input.position))}`,
              `💵 ${ENTRY_TPSL_NOTE}`,
            ]
          : [`📈 PnL${from} ${pnlBothText(input.position)}`]),
        ...exitCostLines(input.exitCost, {
          realizablePnl: realizable,
          stopLossPercent: sl,
        }),
        ...(held ? [`⏳ ${escapeHtml(held)}`] : []),
        ...(belowCost && sl !== undefined
          ? [
              `⛔ SL de ${points(sl)}% é menor ou igual ao custo de saída ${belowCost.measured ? "medido" : "estimado pela taxa da pool"} (~${points(belowCost.costPercent)}%): pelo valor realizável ele dispararia logo na abertura, sem o preço cair.`,
              input.confirmBelowCost
                ? "Toque em <b>Confirmar e salvar</b> para salvar assim mesmo, ou mude o SL."
                : "Salvar vai pedir a sua confirmação.",
            ]
          : []),
      ]),
      `<i>PnL em ${exitUnitLabel(base)}${realizable ? " pelo valor realizável (o que a venda renderia agora)" : ""}. Escolha e toque em Salvar.</i>`,
    ].join("\n"),
    keyboard: [
      TP_CHIPS.map((value, i) =>
        button(
          check(tp === value, `${i ? "" : "TP "}+${value}%`),
          menuData.tpChip(ref, value),
        ),
      ),
      [
        ...SL_CHIPS.map((value, i) =>
          button(
            check(sl === value, `${i ? "" : "SL "}−${value}%`),
            menuData.slChip(ref, value),
          ),
        ),
        button(check(sl === undefined, "Sem SL"), menuData.slChip(ref, null)),
      ],
      ...(input.more || realizable || trailing || timed
        ? [
            [
              button(
                `💸 PnL realizável: ${realizable ? "on" : "off"}`,
                menuData.tpReal(ref),
              ),
            ],
            [
              button(
                `📈 Trailing: ${trailing ? "on" : "off"}`,
                menuData.tpTrail(ref),
              ),
              ...(trailing
                ? [button("✏️ Digitar trailing", menuData.tpTrailType(ref))]
                : []),
            ],
            ...(trailing
              ? trailingChipRows(trailing, (field, value) =>
                  menuData.trailChip(ref, field, value),
                )
              : []),
            ...timeExitRows(input.selection, (field, value) =>
              menuData.timeChip(ref, field, value),
            ),
            [
              button("✏️ Digitar", menuData.tpType(ref)),
              button("🗑 Desligar", menuData.tpOff(ref)),
            ],
          ]
        : [
            [
              button("✏️ Mais opções", menuData.tpMore(ref)),
              button("🗑 Desligar", menuData.tpOff(ref)),
            ],
          ]),
      [
        button(
          belowCost && input.confirmBelowCost
            ? "⚠️ Confirmar e salvar"
            : "✅ Salvar",
          menuData.tpSave(ref),
        ),
        button("⬅ Posição", menuData.position(ref)),
      ],
    ],
  };
}
/** A rule change applied directly (no capital moves), undoable for 60 s. */
export function appliedScreen(input: {
  title: string;
  emoji: string;
  lines: string[];
  /** Undo nonce; absent = nothing to undo. */
  undo?: string;
  /** Position ref for the way back. */
  ref?: string;
  notes?: string[];
}): Screen {
  return {
    text: [
      `<b>${input.emoji} ${escapeHtml(input.title)}</b>`,
      ...input.lines.map(escapeHtml),
      ...(input.notes?.length ? [quote(input.notes.map(escapeHtml))] : []),
    ].join("\n"),
    keyboard: [
      [
        ...(input.undo
          ? [button("↩ Desfazer", menuData.undo(input.undo))]
          : []),
        input.ref
          ? button("⬅ Posição", menuData.position(input.ref))
          : menuButton(),
      ],
    ],
  };
}
