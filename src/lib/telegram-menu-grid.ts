import { feesInRangeOf } from "./fees-in-range";
import { tpLadderOn } from "./tp-ladder";
import { edgeFlipOn } from "./edge-flip";
import {
  AUTO_GRID_SHAPES,
  AUTO_GRID_SHAPE_LABELS,
  autoGridHysteresisBins,
  autoGridShapeLabel,
  autoGridStrategy,
  autoGridRebuildText,
  autoGridTriggerLabel,
  autoGridWidthOfRange,
} from "./auto-grid-policy";
import {
  autoGridActivationBlocked,
  autoGridActivationChoiceProblem,
  autoGridActivationDefaults,
  autoGridActivationSettings,
  autoGridActivationTriggerChoices,
  type AutoGridActivationPreview,
} from "./auto-grid-activation";
import { percentText } from "./range-follow-trigger";
import {
  escapeHtml,
  pairName,
  quote,
  type PositionRules,
} from "./telegram-format";
import { dualRuleOf } from "./telegram-dual";
import type { Position } from "./types";
import { type GridOnDraft, menuData } from "./telegram-menu-codec";
import { button, check, menuButton } from "./telegram-menu-common";
import { textScreen } from "./telegram-menu-home";
import type { Screen } from "./telegram-menu";
import { positionBack } from "./telegram-menu-reshape";

// ---- "🔁 Ativar Auto Grid" (auto-grid-activation.ts) ---------------------
/** Its chips besides the trigger (whose values are the opening's for the
 * width of the range): the rebuild above the top (%, minutes) and the
 * histerese (bins). The defaults (1%, 3 min, off) are among them. */
export const GRID_ON_REBUILD_PERCENT_CHOICES = [0.5, 1, 2, 3, 5] as const;
export const GRID_ON_MINUTE_CHOICES = [0, 3, 5, 15] as const;
export const GRID_ON_HYSTERESIS_CHOICES = [0, 2, 5, 10] as const;
/** The dollar world's switches are the engine's to judge (its preview says
 * them); a dollar position has no "🤖 Automações" here anyway. */
const GRID_ON_USDC = { enabled: true, grid: true, strategies: ["autogrid"] };
const gridOf = (position: Position, rules: PositionRules) =>
  rules.followers.some(
    (r) => r.position === position.address && !!r.grid && !r.endedAt,
  );
/** The button is drawn only for a position whose pool and range can be an
 * Auto Grid and that has none (nor a dual): what the rules of the position
 * refuse (a TP/SL, a fee rule) is said on its screen and in the review, so
 * switching one of them never adds or removes the button. */
export const gridOnOffered = (position: Position, rules: PositionRules) =>
  !autoGridActivationBlocked({
    position,
    grid: gridOf(position, rules),
    dual: !!dualRuleOf(rules, position.address),
    usdc: GRID_ON_USDC,
  });
/** What the rules of this position refuse, as the engine says it. */
const gridOnBlocked = (position: Position, rules: PositionRules) =>
  autoGridActivationBlocked({
    position,
    grid: gridOf(position, rules),
    dual: !!dualRuleOf(rules, position.address),
    exit: rules.exits.some(
      (r) =>
        r.position === position.address &&
        !r.endedAt &&
        r.state !== "disabled" &&
        r.state !== "completed",
    ),
    feesAbove: (rules.feesAbove ?? []).some(
      (r) => r.position === position.address && !r.endedAt && r.enabled,
    ),
    feesInRange: !!feesInRangeOf(rules.feesAbove ?? [], position.address),
    tpLadder: (rules.feesAbove ?? []).some(
      (r) => r.position === position.address && tpLadderOn(r),
    ),
    edgeFlip: (rules.feesAbove ?? []).some(
      (r) => r.position === position.address && edgeFlipOn(r),
    ),
    usdc: GRID_ON_USDC,
  });
/** "🔁 Ativar Auto Grid": the choice for this position, on chips (the
 * opening's triggers for the width of its range, the rebuild, the
 * histerese, the shape), with what it keeps and what refuses it. Nothing is read from
 * the chain or written; "🔎 Revisar" asks the engine's preview. Opened from
 * the second row of "🤖 Automações": its second row holds chips (they only
 * redraw), and "🔎 Revisar" is the second from the bottom, so a second tap
 * meant for the opener, counted from either end, never asks anything that
 * changes. */
export function gridOnScreen(input: {
  position: Position;
  rules: PositionRules;
  ref: string;
  draft?: GridOnDraft;
}): Screen {
  const { position, rules, ref } = input;
  const bins = position.maxBin - position.minBin + 1;
  const binStep = position.pool.binStep;
  const width = autoGridWidthOfRange(bins, binStep) ?? 0;
  const draft = input.draft ?? autoGridActivationDefaults(width, binStep);
  const settings = autoGridActivationSettings(draft, width);
  const blocked = gridOnBlocked(position, rules);
  const problem = autoGridActivationChoiceProblem(draft, width, binStep);
  const follower = rules.followers.find(
    (r) => r.position === position.address && !r.grid && !r.endedAt,
  );
  const h = autoGridHysteresisBins(settings);
  const rebuild = autoGridRebuildText(settings, binStep);
  const triggers = autoGridActivationTriggerChoices(bins, binStep);
  const triggerChips = [
    ...triggers,
    ...(triggers.includes(draft.triggerPercent) ? [] : [draft.triggerPercent]),
  ];
  const set = (change: Partial<GridOnDraft>) =>
    menuData.gridOnSet(ref, { ...draft, ...change });
  const rows = (values: readonly number[], size: number) =>
    Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
      values.slice(i * size, i * size + size),
    );
  return {
    text: [
      `<b>🔁 Ativar Auto Grid</b> · ${escapeHtml(pairName(position.pool))}`,
      quote(
        [
          `📏 Faixa: ${width}% abaixo do topo · ${bins} bins (fica a mesma)`,
          `🎯 Gatilho em preço: ${autoGridTriggerLabel(settings)}`,
          `🔝 ${rebuild[0].toUpperCase()}${rebuild.slice(1)}`,
          `↔️ Histerese: ${h ? `${h} ${h === 1 ? "bin" : "bins"}` : "off"}`,
          `📐 Formato: ${autoGridShapeLabel(settings)}${settings.shape ? " (50/50)" : ""}`,
          "🧩 Ativar não envia nada: a forma atual fica até o primeiro movimento do Auto Grid.",
          ...(follower ? ["🔁 Substitui o 📈 Acompanhar desta posição."] : []),
          ...(blocked ? [`⚠️ ${blocked}`] : []),
          ...(problem ? [`⚠️ ${problem}`] : []),
        ].map(escapeHtml),
      ),
      "<i>Escolha e toque em 🔎 Revisar: nada muda antes de você confirmar.</i>",
    ].join("\n"),
    keyboard: [
      ...rows(triggerChips, 6).map((row, r) =>
        row.map((value, i) =>
          button(
            check(
              draft.triggerPercent === value,
              `${r || i ? "" : "🎯 "}${value}%`,
            ),
            set({ triggerPercent: value }),
          ),
        ),
      ),
      GRID_ON_REBUILD_PERCENT_CHOICES.map((value, i) =>
        button(
          check(
            draft.rebuildAbovePercent === value,
            `${i ? "" : "🔝 "}${percentText(value)}`,
          ),
          set({ rebuildAbovePercent: value }),
        ),
      ),
      GRID_ON_MINUTE_CHOICES.map((value, i) =>
        button(
          check(
            draft.rebuildAboveMinutes === value,
            `${i ? "" : "⏱ "}${value ? `${value} min` : "off"}`,
          ),
          set({ rebuildAboveMinutes: value }),
        ),
      ),
      GRID_ON_HYSTERESIS_CHOICES.map((value, i) =>
        button(
          check(
            draft.hysteresisBins === value,
            `${i ? "" : "↔️ "}${value ? `${value} bins` : "off"}`,
          ),
          set({ hysteresisBins: value }),
        ),
      ),
      AUTO_GRID_SHAPES.map((shape, i) =>
        button(
          check(
            autoGridStrategy(draft) === shape,
            `${i ? "" : "📐 "}${AUTO_GRID_SHAPE_LABELS[shape]}`,
          ),
          set({ shape: shape === "bidask-spot" ? shape : undefined }),
        ),
      ),
      [button("🔎 Revisar", menuData.gridOnReview(ref, draft))],
      [
        button("⬅ Automações", menuData.positionSection(ref, "auto")),
        menuButton(),
      ],
    ],
  };
}
/** The review of "🔁 Ativar Auto Grid": the engine's preview of the choice
 * (its lines, or its refusal) and "✅ Ativar", which carries the choice and
 * the range of this preview. "✅ Ativar" is on the last row: under "🔎
 * Revisar" (the second from the bottom of the chips' screen, below four rows
 * at least) a second tap lands on the way back, counted from either end; and
 * it waits for the screen to settle like any button that changes something
 * on its first tap (INSTANT_TAPS). With a refusal there is no "✅ Ativar". */
export function gridOnReviewScreen(input: {
  position: Position;
  ref: string;
  draft: GridOnDraft;
  preview: AutoGridActivationPreview;
}): Screen {
  const { position, ref, draft, preview } = input;
  return {
    text: [
      `<b>🔁 Ativar Auto Grid · ${escapeHtml(pairName(position.pool))}</b>`,
      ...(preview.lines.length
        ? [
            quote(
              preview.lines.map((line) =>
                escapeHtml(`${line.icon} ${line.text}`),
              ),
            ),
          ]
        : []),
      preview.refusal
        ? `❌ ${escapeHtml(preview.refusal)}`
        : "<i>Nada é enviado ao ativar. Confira e toque em ✅ Ativar.</i>",
    ].join("\n"),
    keyboard: [
      [button("✏️ Ajustar", menuData.gridOnSet(ref, draft))],
      [button("⬅ Posição", menuData.position(ref)), menuButton()],
      ...(preview.refusal
        ? []
        : [
            [
              button(
                "✅ Ativar",
                menuData.gridOnGo(ref, draft, {
                  minBin: preview.minBin,
                  maxBin: preview.maxBin,
                  side: preview.side,
                  firstMove: preview.firstMove,
                  at: preview.at,
                }),
              ),
            ],
          ]),
    ],
  };
}
/** After "✅ Ativar": what was done, and the way back (on the row under
 * "✅ Ativar", counted from the bottom). `refusal`: nothing was done, with a
 * way back to the choice. */
export function gridOnDoneScreen(input: {
  position: Position;
  ref: string;
  draft: GridOnDraft;
  refusal?: string;
}): Screen {
  const pair = escapeHtml(pairName(input.position.pool));
  return input.refusal
    ? textScreen(
        `<b>🔁 Ativar Auto Grid · ${pair}</b>\n❌ ${escapeHtml(input.refusal)}`,
        [
          [button("✏️ Ajustar", menuData.gridOnSet(input.ref, input.draft))],
          ...positionBack(input.ref),
        ],
      )
    : textScreen(
        `<b>✅ Auto Grid ativado · ${pair}</b>\nNada foi enviado: o primeiro movimento é dele, pelas regras que você viu. Custo médio, realizado e ciclos contam desde agora.`,
        positionBack(input.ref),
      );
}
