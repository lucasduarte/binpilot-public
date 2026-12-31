"use client";
import { useCommand, type CommandAnswer } from "./use-command";
import { uiText, uiLocale } from "@/lib/i18n";
import { HelpLine } from "./help-line";
import { ENTRY_TPSL_NOTE } from "@/lib/position-entry";
import { EXIT_ACTIVE_STATES, isExitActive } from "@/lib/rule-state";
import { numberFormat } from "@/lib/display-format";

import { useId, useState } from "react";
import Decimal from "decimal.js";
import {
  exitDistanceMeasure,
  exitDistances,
  exitDistanceMessage,
} from "@/lib/exit-distance";
import { stopBelowExitCost, takeProfitHeldLine } from "@/lib/realizable-pnl";
import {
  ArrowSquareOut,
  Check,
  Pause,
  Play,
  Power,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "@phosphor-icons/react";
import type { ExitTriggerConfig, PositionExitRule } from "@/lib/types";
import { useDrawerEditing } from "./position-drawer";
import {
  closedEditor,
  closeEditor,
  editDraft,
  observeFresh,
  openEditor,
  reloadEditor,
} from "@/lib/draft-editor";
import { decimalAmount } from "@/lib/decimal-input";
import {
  levelValueText,
  resolveLevels,
  savedLevelValue,
  type LevelContext,
} from "@/lib/exit-levels";
import {
  levelTriggerDistance,
  percentTriggerDistance,
} from "@/lib/exit-trigger-distance";
import {
  marketCapToken,
  poolValueScale,
  valueScaleText,
} from "@/lib/market-cap-scale";
import { pricedInDollars, tokenIsInverted } from "@/lib/token-side";
import { useAgedMarketCap, useTokenMarketCap } from "./use-token-market-cap";
import { useValueScale } from "./value-scale";
import {
  defaultExitTriggerLimits,
  exitTriggerConfigSchema,
  FEE_DECAY_DEFAULT_FRACTION_PERCENT,
  FEE_DECAY_DEFAULT_READINGS,
  FEE_DECAY_MIN_READINGS,
  FEE_DECAY_MIN_SPAN_MS,
  feeDecayReadings,
  feeDecaySpanMs,
  LEVEL_PERSIST_MS,
  trailingFloor,
} from "@/lib/position-exit-policy";

/** PROTECTIVE_MAX_SLIPPAGE_BPS of protective-sale.ts, kept local: that
 * module reaches @solana/web3.js, which the page loads only on demand. */
export const SALE_CEILING_DEFAULT_BPS = 9900;
export interface ExitTriggerDraft {
  unit: "sol" | "usd";
  tpEnabled: boolean;
  tpPercent: string;
  slEnabled: boolean;
  slPercent: string;
  slippagePercent: string;
  priorityFeeSol: string;
  maxPriceImpactPercent: string;
  /** Ceiling of the sale's slippage ladder (%). Empty = the default (99%). */
  saleCeilingPercent?: string;
  trailingEnabled?: boolean;
  trailingActivation?: string;
  trailingGiveback?: string;
  trailingMinLock?: string;
  oorEnabled?: boolean;
  oorMinutes?: string;
  oorDownsideOnly?: boolean;
  maxAgeEnabled?: boolean;
  maxAgeHours?: string;
  /** Fee-decay exit (off by default): fraction of the entry fee pace (%)
   * and readings in a row. Empty = the defaults (50%, 2). */
  feeDecayEnabled?: boolean;
  feeDecayFraction?: string;
  feeDecayReadings?: string;
  /** Judge TP, SL and trailing by the realizable value (off by default). */
  realizablePnl?: boolean;
  /** With the option on: minutes without a valid realizable value after
   * which the take profit fires by the reference. Empty = only warn. */
  tpFallbackMinutes?: string;
  /** The owner confirmed a stop loss at or under the exit cost. */
  stopBelowCostConfirmed?: boolean;
  /** Take profit and stop loss at a level of the token's price (market
   * cap, or US$ on a dollar pool), as typed ("2M"). */
  levelTpEnabled?: boolean;
  levelTpValue?: string;
  levelSlEnabled?: boolean;
  levelSlValue?: string;
  /** The levels the rule has: a value left as saved keeps its bin. */
  levelsSaved?: ExitTriggerConfig["levels"];
  /** The owner typed in that field: its text is the level. Untouched, a
   * saved side keeps its saved bin, whatever the scale now. */
  levelTpTouched?: boolean;
  levelSlTouched?: boolean;
  /** The unit the field showed when it was typed in. */
  levelTpUnit?: LevelContext["scale"];
  levelSlUnit?: LevelContext["scale"];
}
/** "0.0012" typed as a price in US$ is no market cap: with the MC | US$
 * switch changed since, the text is not read in the other unit. */
export const LEVEL_UNIT_CHANGED =
  "A unidade mudou depois que você digitou. Volte à unidade anterior ou digite o nível de novo.";
const levelUnitChanged = (
  enabled: boolean | undefined,
  touched: boolean | undefined,
  typed: LevelContext["scale"] | undefined,
  level: LevelContext | undefined,
) => !!enabled && !!touched && !!typed && !!level && typed !== level.scale;
/** What is known of the exit cost when a rule is edited: the cost the
 * monitor measured (PnL points) or, without one, the pool fee (%). */
export type ExitCostHint = {
  exitCostPercent?: number;
  poolFeePercent?: number;
};
/** The stop loss of a draft that the exit cost alone already crosses (rule
 * by the realizable value): it needs the owner's explicit confirmation. */
export function draftStopBelowCost(
  draft: ExitTriggerDraft,
  cost: ExitCostHint = {},
) {
  if (!draft.slEnabled || !draft.realizablePnl) return undefined;
  let stop: number;
  try {
    stop = new Decimal(decimalAmount(draft.slPercent)).toNumber();
  } catch {
    return undefined;
  }
  return stopBelowExitCost({
    realizablePnl: true,
    stopLossPercent: stop,
    costPercent: cost.exitCostPercent,
    poolFeePercent: cost.poolFeePercent,
  });
}
type Limits = Pick<
  ExitTriggerConfig,
  "slippageBps" | "priorityFeeLamports" | "maxPriceImpactBps"
>;
export type ExitTriggerCommand = "save" | "pause" | "resume" | "disable";

export function createExitTriggerDraft(
  config?: ExitTriggerConfig,
): ExitTriggerDraft {
  return {
    unit: config?.unit ?? "sol",
    tpEnabled: config?.takeProfitPercent !== undefined,
    tpPercent: config?.takeProfitPercent?.toString() ?? "",
    slEnabled: config?.stopLossPercent !== undefined,
    slPercent: config?.stopLossPercent?.toString() ?? "",
    slippagePercent: config
      ? new Decimal(config.slippageBps).div(100).toFixed()
      : "",
    priorityFeeSol: config
      ? new Decimal(config.priorityFeeLamports).div(1e9).toFixed()
      : "",
    maxPriceImpactPercent: config
      ? new Decimal(config.maxPriceImpactBps).div(100).toFixed()
      : "",
    saleCeilingPercent:
      config?.protectiveMaxSlippageBps !== undefined
        ? new Decimal(config.protectiveMaxSlippageBps).div(100).toFixed()
        : "",
    trailingEnabled: config?.trailing !== undefined,
    trailingActivation: config?.trailing?.activationPercent.toString() ?? "",
    trailingGiveback: config?.trailing?.givebackPercent.toString() ?? "",
    trailingMinLock: config?.trailing?.minLockPercent?.toString() ?? "",
    oorEnabled: config?.outOfRange !== undefined,
    oorMinutes: config?.outOfRange?.minutes.toString() ?? "",
    oorDownsideOnly: config?.outOfRange?.downsideOnly ?? true,
    maxAgeEnabled: config?.maxAgeHours !== undefined,
    maxAgeHours: config?.maxAgeHours?.toString() ?? "",
    feeDecayEnabled: config?.feeDecay !== undefined,
    feeDecayFraction: config?.feeDecay?.fractionPercent.toString() ?? "",
    // A rule saved with 1 (allowed before) opens at the minimum.
    feeDecayReadings: config?.feeDecay
      ? feeDecayReadings(config.feeDecay).toString()
      : "",
    realizablePnl: !!config?.realizablePnl,
    tpFallbackMinutes: config?.takeProfitFallbackMinutes?.toString() ?? "",
    stopBelowCostConfirmed: !!config?.stopBelowCostConfirmed,
    levelTpEnabled: config?.levels?.takeProfitBin !== undefined,
    levelTpValue:
      config?.levels?.takeProfitValue !== undefined
        ? levelValueText(config.levels.takeProfitValue)
        : "",
    levelSlEnabled: config?.levels?.stopLossBin !== undefined,
    levelSlValue:
      config?.levels?.stopLossValue !== undefined
        ? levelValueText(config.levels.stopLossValue)
        : "",
    levelsSaved: config?.levels,
  };
}
/** Whether any automatic exit is switched on in the draft. */
export function exitDraftEnabled(draft: ExitTriggerDraft) {
  return (
    draft.tpEnabled ||
    draft.slEnabled ||
    !!draft.trailingEnabled ||
    !!draft.oorEnabled ||
    !!draft.maxAgeEnabled ||
    !!draft.feeDecayEnabled ||
    !!draft.levelTpEnabled ||
    !!draft.levelSlEnabled
  );
}
/** What a limit's field comes to, in its unit. Undefined: not a number. */
const limitValue = (
  text: string | undefined,
  factor: number,
  blank: number,
) => {
  if (!text?.trim()) return blank;
  try {
    return new Decimal(decimalAmount(text)).mul(factor).toNumber();
  } catch {
    return undefined;
  }
};
const trimmed = (text: string | undefined) => (text ?? "").trim();
/** The limits of a draft that differ from their defaults, in short words:
 * the line outside "Limites", so nothing there changes unseen. `defaults`:
 * what an emptied field means here, when not the engine's (the opening
 * inherits the panel's slippage). */
export function exitLimitNotes(
  draft: ExitTriggerDraft,
  {
    defaults,
    dollar = false,
  }: {
    defaults?: Partial<Limits>;
    dollar?: boolean;
  } = {},
) {
  const base = { ...defaultExitTriggerLimits, ...defaults };
  const notes: string[] = [];
  if (
    limitValue(draft.slippagePercent, 100, base.slippageBps) !==
    base.slippageBps
  )
    notes.push(`tolerância ${trimmed(draft.slippagePercent)}%`);
  if (
    limitValue(draft.priorityFeeSol, 1e9, base.priorityFeeLamports) !==
    base.priorityFeeLamports
  )
    notes.push(`taxa de prioridade ${trimmed(draft.priorityFeeSol)} SOL`);
  if (
    limitValue(draft.maxPriceImpactPercent, 100, base.maxPriceImpactBps) !==
    base.maxPriceImpactBps
  )
    notes.push(`impacto ${trimmed(draft.maxPriceImpactPercent)}%`);
  if (
    limitValue(draft.saleCeilingPercent, 100, SALE_CEILING_DEFAULT_BPS) !==
    SALE_CEILING_DEFAULT_BPS
  )
    notes.push(`teto da venda ${trimmed(draft.saleCeilingPercent)}%`);
  if (!dollar) {
    if (draft.unit !== "sol") notes.push("PnL em USD");
    if (draft.realizablePnl) {
      notes.push("PnL pelo valor realizável");
      if (draft.tpEnabled && trimmed(draft.tpFallbackMinutes))
        notes.push(
          `take profit pela referência em ${trimmed(draft.tpFallbackMinutes)} min`,
        );
    }
  }
  return notes;
}
/** The one line of the opening's TP/SL: what is on, or that nothing is, with
 * the slippage the rule will really have (`blankSlippageBps`: what an empty
 * field gives). */
export function exitDraftSummary(
  draft: ExitTriggerDraft,
  blankSlippageBps?: number,
) {
  if (!exitDraftEnabled(draft)) return "Desligado";
  const more = [
    draft.trailingEnabled,
    draft.oorEnabled,
    draft.maxAgeEnabled,
    draft.feeDecayEnabled,
  ].filter(Boolean).length;
  return [
    draft.tpEnabled ? `TP +${draft.tpPercent.trim() || "—"}%` : "",
    draft.slEnabled ? `SL −${draft.slPercent.trim() || "—"}%` : "",
    draft.levelTpEnabled ? `TP em ${draft.levelTpValue?.trim() || "—"}` : "",
    draft.levelSlEnabled ? `SL em ${draft.levelSlValue?.trim() || "—"}` : "",
    more ? `+${more} ${more === 1 ? "saída" : "saídas"}` : "",
    blankSlippageBps === undefined
      ? ""
      : `tolerância ${trimmed(draft.slippagePercent) || new Decimal(blankSlippageBps).div(100).toFixed()}%`,
  ]
    .filter(Boolean)
    .join(" · ");
}
function advancedExits(draft: ExitTriggerDraft) {
  const result: Pick<
    ExitTriggerConfig,
    "trailing" | "outOfRange" | "maxAgeHours" | "feeDecay"
  > = {};
  if (draft.trailingEnabled) {
    const activation = decimal(
      draft.trailingActivation || "",
      "a ativação do trailing",
    ).toNumber();
    const giveback = decimal(
      draft.trailingGiveback || "",
      "quanto do pico o trailing pode devolver",
    ).toNumber();
    const minLock = draft.trailingMinLock?.trim()
      ? decimal(draft.trailingMinLock, "o lucro mínimo travado").toNumber()
      : undefined;
    if (!(activation > 0) || activation > 1e6)
      throw new Error(
        "A ativação do trailing deve ser maior que 0% e até 1,000,000%.",
      );
    if (!(giveback > 0) || giveback >= 100)
      throw new Error(
        "A devolução do trailing deve ser maior que 0% e menor que 100% do pico.",
      );
    if (minLock !== undefined && (!(minLock >= 0) || minLock >= activation))
      throw new Error(
        "O lucro mínimo travado deve ser de 0% até um valor menor que a ativação do trailing.",
      );
    result.trailing = {
      activationPercent: activation,
      givebackPercent: giveback,
      ...(minLock !== undefined ? { minLockPercent: minLock } : {}),
    };
  }
  if (draft.oorEnabled) {
    const minutes = decimal(
      draft.oorMinutes || "",
      "os minutos fora da faixa",
    ).toNumber();
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080)
      throw new Error(
        "Informe de 1 a 10,080 minutos inteiros fora da faixa (até 7 dias).",
      );
    result.outOfRange = { minutes, downsideOnly: !!draft.oorDownsideOnly };
  }
  if (draft.maxAgeEnabled) {
    const hours = decimal(draft.maxAgeHours || "", "a idade máxima").toNumber();
    if (!(hours > 0) || hours > 8760)
      throw new Error(
        "A idade máxima deve ser maior que 0 e até 8,760 horas (1 ano).",
      );
    result.maxAgeHours = hours;
  }
  if (draft.feeDecayEnabled) {
    const fraction = draft.feeDecayFraction?.trim()
      ? decimal(
          draft.feeDecayFraction,
          "a fração da taxa de entrada",
        ).toNumber()
      : FEE_DECAY_DEFAULT_FRACTION_PERCENT;
    if (!(fraction >= 1) || fraction > 99)
      throw new Error("A fração da taxa de entrada deve ficar entre 1% e 99%.");
    const readings = draft.feeDecayReadings?.trim()
      ? decimal(draft.feeDecayReadings, "as leituras seguidas").toNumber()
      : FEE_DECAY_DEFAULT_READINGS;
    if (
      !Number.isInteger(readings) ||
      readings < FEE_DECAY_MIN_READINGS ||
      readings > 10
    )
      throw new Error(
        `Informe de ${FEE_DECAY_MIN_READINGS} a 10 leituras seguidas (número inteiro).`,
      );
    result.feeDecay = { fractionPercent: fraction, readings };
  }
  return result;
}

function decimal(value: string, label: string) {
  if (!value.trim()) throw new Error(`Informe ${label}.`);
  try {
    return new Decimal(decimalAmount(value));
  } catch {
    throw new Error(`Informe ${label} com um número válido, como 0.5.`);
  }
}
function units(value: string, label: string, factor: number, fallback: number) {
  if (!value.trim()) return fallback;
  const result = decimal(value, label).mul(factor);
  if (!result.isInteger())
    throw new Error(`${label} tem casas decimais demais.`);
  return result.toNumber();
}

const SALE_CEILING_RANGE = `O teto da venda deve ficar entre a tolerância de preço da regra e ${SALE_CEILING_DEFAULT_BPS / 100}%.`;
/** Empty disabled fields are ignored. Editable text is never coerced to zero. */
export function exitTriggerDraftConfig(
  draft: ExitTriggerDraft,
  defaults: Partial<Limits> = {},
  cost: ExitCostHint = {},
  /** The token's value now at the active bin: turns typed levels into
   * bins. Absent (an opening): only levels left as saved can be kept. */
  level?: LevelContext,
): ExitTriggerConfig | undefined {
  if (!exitDraftEnabled(draft)) return undefined;
  const saved = draft.levelsSaved;
  if (
    levelUnitChanged(
      draft.levelTpEnabled,
      draft.levelTpTouched,
      draft.levelTpUnit,
      level,
    ) ||
    levelUnitChanged(
      draft.levelSlEnabled,
      draft.levelSlTouched,
      draft.levelSlUnit,
      level,
    )
  )
    throw new Error(LEVEL_UNIT_CHANGED);
  const levels = resolveLevels({
    takeProfit: draft.levelTpEnabled ? (draft.levelTpValue ?? "") : undefined,
    stopLoss: draft.levelSlEnabled ? (draft.levelSlValue ?? "") : undefined,
    // A saved side the owner did not type in stays exactly as saved.
    keep: {
      takeProfit:
        !!draft.levelTpEnabled &&
        !draft.levelTpTouched &&
        saved?.takeProfitBin !== undefined &&
        saved.takeProfitValue !== undefined,
      stopLoss:
        !!draft.levelSlEnabled &&
        !draft.levelSlTouched &&
        saved?.stopLossBin !== undefined &&
        saved.stopLossValue !== undefined,
    },
    saved,
    ctx: level,
  });
  const limits = { ...defaultExitTriggerLimits, ...defaults };
  const takeProfitPercent = draft.tpEnabled
    ? decimal(draft.tpPercent, "o take profit").toNumber()
    : undefined;
  const stopLossPercent = draft.slEnabled
    ? decimal(draft.slPercent, "o stop loss").toNumber()
    : undefined;
  if (
    takeProfitPercent !== undefined &&
    (!Number.isFinite(takeProfitPercent) ||
      takeProfitPercent <= 0 ||
      takeProfitPercent > 1e6)
  )
    throw new Error("O take profit deve ser maior que 0% e até 1,000,000%.");
  if (
    stopLossPercent !== undefined &&
    (!Number.isFinite(stopLossPercent) ||
      stopLossPercent <= 0 ||
      stopLossPercent > 100)
  )
    throw new Error(
      "O stop loss deve ser maior que 0% e até 100%. Digite o percentual sem sinal negativo.",
    );
  let takeProfitFallbackMinutes: number | undefined;
  if (
    draft.realizablePnl &&
    draft.tpEnabled &&
    draft.tpFallbackMinutes?.trim()
  ) {
    takeProfitFallbackMinutes = decimal(
      draft.tpFallbackMinutes,
      "o prazo do take profit",
    ).toNumber();
    if (
      !Number.isInteger(takeProfitFallbackMinutes) ||
      takeProfitFallbackMinutes < 1 ||
      takeProfitFallbackMinutes > 1440
    )
      throw new Error(
        "O prazo para o take profit cair no preço de referência deve ser de 1 a 1,440 minutos inteiros (ou vazio, para disparar pelo preço de referência quando a cotação de venda faltar por 1 min).",
      );
  }
  const belowCost = draftStopBelowCost(draft, cost);
  if (belowCost && !draft.stopBelowCostConfirmed)
    throw new Error(
      `O stop loss de ${draft.slPercent.trim()}% é menor ou igual ao custo de saída ${belowCost.measured ? "medido" : "estimado pela taxa da pool"} (~${shortPercent(belowCost.costPercent)}%): pelo valor realizável ele dispararia logo na abertura. Aumente o stop ou marque a confirmação.`,
    );
  const slippageBps = units(
    draft.slippagePercent,
    "A tolerância de preço",
    100,
    limits.slippageBps,
  );
  // Empty = no field in the rule: the default ceiling, as before it existed.
  const protectiveMaxSlippageBps = draft.saleCeilingPercent?.trim()
    ? units(draft.saleCeilingPercent, "O teto da venda", 100, 0)
    : undefined;
  // Below the rule's own slippage the ladder would have a single step.
  if (
    protectiveMaxSlippageBps !== undefined &&
    (protectiveMaxSlippageBps < slippageBps ||
      protectiveMaxSlippageBps > SALE_CEILING_DEFAULT_BPS)
  )
    throw new Error(SALE_CEILING_RANGE);
  const value = {
    unit: draft.unit,
    takeProfitPercent,
    stopLossPercent,
    ...advancedExits(draft),
    ...(levels ? { levels } : {}),
    ...(draft.realizablePnl ? { realizablePnl: true } : {}),
    ...(takeProfitFallbackMinutes !== undefined
      ? { takeProfitFallbackMinutes }
      : {}),
    ...(belowCost && draft.stopBelowCostConfirmed
      ? { stopBelowCostConfirmed: true }
      : {}),
    slippageBps,
    ...(protectiveMaxSlippageBps !== undefined
      ? { protectiveMaxSlippageBps }
      : {}),
    priorityFeeLamports: units(
      draft.priorityFeeSol,
      "A taxa de prioridade",
      1e9,
      limits.priorityFeeLamports,
    ),
    maxPriceImpactBps: units(
      draft.maxPriceImpactPercent,
      "O impacto máximo",
      100,
      limits.maxPriceImpactBps,
    ),
  };
  const parsed = exitTriggerConfigSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    throw new Error(
      field === "slippageBps"
        ? "A tolerância de preço deve ficar entre 0.01% e 5%."
        : field === "priorityFeeLamports"
          ? "A taxa de prioridade deve ficar entre 0 e 0.001 SOL."
          : field === "maxPriceImpactBps"
            ? "O impacto máximo deve ficar entre 0% e 100%."
            : field === "protectiveMaxSlippageBps"
              ? SALE_CEILING_RANGE
              : "Selecione SOL ou USD e revise os percentuais.",
    );
  }
  return parsed.data;
}

export function exitTriggerDraftError(
  draft: ExitTriggerDraft,
  defaults: Partial<Limits> = {},
  cost: ExitCostHint = {},
  level?: LevelContext,
) {
  try {
    exitTriggerDraftConfig(draft, defaults, cost, level);
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? error.message
      : "Revise os limites da saída automática.";
  }
}

/** How far a trigger is now (exit-trigger-distance.ts), under its field. */
function TriggerDistance({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <small
      className={`exit-trigger-distance${text.startsWith("Já atingido") ? " is-reached" : ""}`}
      aria-live="polite"
    >
      {uiText(text)}
    </small>
  );
}

/** One tap for a level counted from the token's value now. */
function LevelChips({
  steps,
  label,
  pick,
}: {
  steps: readonly { text: string; times: number }[];
  /** What the taps fill, for a screen reader. */
  label: string;
  pick: (times: number) => void;
}) {
  return (
    <div className="exit-level-chips" role="group" aria-label={uiText(label)}>
      {steps.map(({ text, times }) => (
        <button key={text} type="button" onClick={() => pick(times)}>
          {text}
        </button>
      ))}
    </div>
  );
}
const TP_LEVEL_STEPS = [
  { text: "+50%", times: 1.5 },
  { text: "2×", times: 2 },
] as const;
const SL_LEVEL_STEPS = [{ text: "−50%", times: 0.5 }] as const;

/** Take profit and stop loss at a level of the token's price: what the
 * owner reads on the card (market cap, or US$ on a dollar pool). */
function LevelFields({
  id,
  value,
  change,
  patch,
  level,
}: {
  id: string;
  value: ExitTriggerDraft;
  change: <K extends keyof ExitTriggerDraft>(
    key: K,
    entry: ExitTriggerDraft[K],
  ) => void;
  patch: (entries: Partial<ExitTriggerDraft>) => void;
  level?: LevelContext;
}) {
  // A side left as saved shows the saved bin read in this scale (the
  // MC | US$ switch may have changed since it was saved); the save keeps
  // that bin (exitTriggerDraftConfig). A typed side is what was typed.
  const saved = value.levelsSaved;
  const shown = (
    kind: "take-profit" | "stop-loss",
    text: string | undefined,
    touched: boolean | undefined,
  ) => {
    if (touched || !saved || !level || (saved.scale ?? "mc") === level.scale)
      return text ?? "";
    const now = savedLevelValue(saved, kind, level);
    return now !== undefined ? levelValueText(now) : (text ?? "");
  };
  const scale = level?.scale ?? value.levelsSaved?.scale ?? "mc";
  const name = scale === "usd" ? "preço USD" : "market cap";
  const now = level ? valueScaleText(level.valueNow, scale) : undefined;
  const example = scale === "usd" ? "Ex.: 0.0025" : "Ex.: 2M";
  return (
    <div className="exit-trigger-thresholds exit-level-thresholds">
      <div
        className={`exit-trigger-threshold${value.levelTpEnabled ? " enabled" : ""}`}
      >
        <label className="exit-trigger-toggle">
          <input
            type="checkbox"
            checked={!!value.levelTpEnabled}
            onChange={(event) => change("levelTpEnabled", event.target.checked)}
          />
          <span>{uiText(`Take profit por ${name}`)}</span>
        </label>
        <label htmlFor={`${id}-level-tp`}>
          {uiText("Vende em ou acima de")}
        </label>
        <input
          id={`${id}-level-tp`}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder={uiText(example)}
          value={shown("take-profit", value.levelTpValue, value.levelTpTouched)}
          disabled={!value.levelTpEnabled}
          onChange={(event) =>
            patch({
              levelTpValue: event.target.value,
              levelTpTouched: true,
              levelTpUnit: scale,
            })
          }
        />
        {level && (
          <LevelChips
            steps={TP_LEVEL_STEPS}
            label={`Take profit a partir do ${name} de agora`}
            pick={(times) =>
              patch({
                levelTpEnabled: true,
                levelTpValue: levelValueText(level.valueNow * times),
                levelTpTouched: true,
                levelTpUnit: level.scale,
              })
            }
          />
        )}
        {value.levelTpEnabled && (
          <TriggerDistance
            text={
              levelUnitChanged(
                true,
                value.levelTpTouched,
                value.levelTpUnit,
                level,
              )
                ? LEVEL_UNIT_CHANGED
                : levelTriggerDistance(
                    "take-profit",
                    shown(
                      "take-profit",
                      value.levelTpValue,
                      value.levelTpTouched,
                    ),
                    level,
                    !!saved && !value.levelTpTouched,
                  )
            }
          />
        )}
      </div>
      <div
        className={`exit-trigger-threshold${value.levelSlEnabled ? " enabled" : ""}`}
      >
        <label className="exit-trigger-toggle">
          <input
            type="checkbox"
            checked={!!value.levelSlEnabled}
            onChange={(event) => change("levelSlEnabled", event.target.checked)}
          />
          <span>{uiText(`Stop loss por ${name}`)}</span>
        </label>
        <label htmlFor={`${id}-level-sl`}>
          {uiText("Vende em ou abaixo de")}
        </label>
        <input
          id={`${id}-level-sl`}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder={
            scale === "usd" ? uiText("Ex.: 0.0012") : uiText("Ex.: 400K")
          }
          value={shown("stop-loss", value.levelSlValue, value.levelSlTouched)}
          disabled={!value.levelSlEnabled}
          onChange={(event) =>
            patch({
              levelSlValue: event.target.value,
              levelSlTouched: true,
              levelSlUnit: scale,
            })
          }
        />
        {level && (
          <LevelChips
            steps={SL_LEVEL_STEPS}
            label={`Stop loss a partir do ${name} de agora`}
            pick={(times) =>
              patch({
                levelSlEnabled: true,
                levelSlValue: levelValueText(level.valueNow * times),
                levelSlTouched: true,
                levelSlUnit: level.scale,
              })
            }
          />
        )}
        {value.levelSlEnabled && (
          <TriggerDistance
            text={
              levelUnitChanged(
                true,
                value.levelSlTouched,
                value.levelSlUnit,
                level,
              )
                ? LEVEL_UNIT_CHANGED
                : levelTriggerDistance(
                    "stop-loss",
                    shown(
                      "stop-loss",
                      value.levelSlValue,
                      value.levelSlTouched,
                    ),
                    level,
                    !!saved && !value.levelSlTouched,
                  )
            }
          />
        )}
      </div>
      <small className="exit-level-note">
        {now ? uiText(`Agora: ${now}. `) : ""}
        {uiText(
          "O nível vira um ponto de preço da pool (como as bordas da faixa) e só vende depois de 30 s nele.",
        )}
      </small>
    </div>
  );
}

/** The token's value now at the active bin of a position, in the scale
 * the card reads (market cap, or US$ on a dollar pool), for the levels of
 * the TP/SL. Undefined while that value is unknown. */
export function useLevelContext(position?: {
  activeId: number;
  pool: {
    x: { mint: string };
    y: { mint: string };
    binStep: number;
    price: number;
  };
}): LevelContext | undefined {
  const [chosenScale] = useValueScale();
  const pool = position?.pool;
  const scale = pool ? poolValueScale(pool, chosenScale) : "mc";
  const token = pool ? marketCapToken(pool) : undefined;
  const read = useTokenMarketCap(
    token?.mint,
    scale === "usd" ? "usdPrice" : "marketCap",
  );
  const old = useAgedMarketCap(
    token?.mint,
    scale === "usd" ? "usdPrice" : "marketCap",
  );
  if (!position || !pool) return undefined;
  // An old cap beside today's bin would put the level somewhere else: the
  // fields go back to percentages until it is read again.
  if (token && old !== undefined) return undefined;
  // A major pair priced in dollars (SOL-USDC): its price is the value.
  const valueNow = token
    ? read
    : pricedInDollars(pool)
      ? pool.price
      : undefined;
  if (valueNow === undefined || !(valueNow > 0)) return undefined;
  return {
    activeId: position.activeId,
    binStep: pool.binStep,
    inverted: tokenIsInverted(pool),
    valueNow,
    scale,
  };
}

/** The configuration a new TP/SL starts from: the engine's limits, with
 * the priority fee the bot's Ajustes give new rules (when known). */
export const newExitConfig = (
  priorityFeeLamports?: number,
): ExitTriggerConfig => ({
  unit: "sol",
  ...defaultExitTriggerLimits,
  ...(priorityFeeLamports !== undefined ? { priorityFeeLamports } : {}),
});
export const priorityPlaceholder = (lamports: number) =>
  `Padrão ${new Decimal(lamports).div(1e9).toFixed()} SOL`;

export function ExitTriggerFields({
  value,
  onChange,
  disabled = false,
  cost,
  priorityFeePlaceholder = "Herdar limite da operação",
  dollar = false,
  limitDefaults,
  slippagePlaceholder = "Herdar limite da operação",
  level,
  pnlNow,
}: {
  /** The token's value now at the active bin (an open position): shows the
   * take profit and stop loss by level. */
  level?: LevelContext;
  /** The PnL in percent the rule reads now (an open position): each
   * percent field says how far its trigger is. */
  pnlNow?: number;
  value: ExitTriggerDraft;
  onChange: (draft: ExitTriggerDraft) => void;
  disabled?: boolean;
  /** Exit cost known for this position or pool (stop loss warning). */
  cost?: ExitCostHint;
  /** What an empty priority fee field means. */
  priorityFeePlaceholder?: string;
  dollar?: boolean;
  /** Where these limits differ from the engine's (the fee a new rule gets,
   * the panel's slippage in the opening). */
  limitDefaults?: Partial<Limits>;
  /** What an empty slippage field means. */
  slippagePlaceholder?: string;
}) {
  const id = useId();
  const belowCost = draftStopBelowCost(value, cost);
  const limitNotes = exitLimitNotes(value, {
    defaults: limitDefaults,
    dollar,
  });
  const enabled = exitDraftEnabled(value);
  const advancedActive =
    !!value.trailingEnabled ||
    !!value.oorEnabled ||
    !!value.maxAgeEnabled ||
    !!value.feeDecayEnabled;
  const [advanced, setAdvanced] = useState(advancedActive);
  const showAdvanced = advanced || advancedActive;
  const change = <K extends keyof ExitTriggerDraft>(
    key: K,
    entry: ExitTriggerDraft[K],
  ) => onChange({ ...value, [key]: entry });
  const patch = (entries: Partial<ExitTriggerDraft>) =>
    onChange({ ...value, ...entries });
  return (
    <fieldset className="exit-trigger-fields" disabled={disabled}>
      <legend>{uiText("Saída automática · TP/SL")}</legend>
      <div className="exit-trigger-thresholds">
        <div
          className={`exit-trigger-threshold${value.tpEnabled ? " enabled" : ""}`}
        >
          <label className="exit-trigger-toggle">
            <input
              type="checkbox"
              checked={value.tpEnabled}
              onChange={(event) => change("tpEnabled", event.target.checked)}
            />
            <span>{uiText("Take profit")}</span>
          </label>
          <label htmlFor={`${id}-tp`}>
            {uiText("Lucro sobre o colocado (+%)")}
          </label>
          <input
            id={`${id}-tp`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder={uiText("Ex.: 20.5")}
            value={value.tpPercent}
            disabled={!value.tpEnabled}
            onChange={(event) => change("tpPercent", event.target.value)}
          />
          {value.tpEnabled && (
            <TriggerDistance
              text={percentTriggerDistance(
                "take-profit",
                value.tpPercent,
                pnlNow,
              )}
            />
          )}
        </div>
        <div
          className={`exit-trigger-threshold${value.slEnabled ? " enabled" : ""}`}
        >
          <label className="exit-trigger-toggle">
            <input
              type="checkbox"
              checked={value.slEnabled}
              onChange={(event) => change("slEnabled", event.target.checked)}
            />
            <span>{uiText("Stop loss")}</span>
          </label>
          <label htmlFor={`${id}-sl`}>
            {uiText("Perda sobre o colocado (−%)")}
          </label>
          <input
            id={`${id}-sl`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder={uiText("Ex.: 5.5")}
            value={value.slPercent}
            disabled={!value.slEnabled}
            onChange={(event) => change("slPercent", event.target.value)}
          />
          {value.slEnabled && (
            <TriggerDistance
              text={percentTriggerDistance(
                "stop-loss",
                value.slPercent,
                pnlNow,
              )}
            />
          )}
        </div>
      </div>
      {(level || value.levelTpEnabled || value.levelSlEnabled) && (
        <LevelFields
          id={id}
          value={value}
          change={change}
          patch={patch}
          level={level}
        />
      )}
      <button
        type="button"
        className="text-button exit-advanced-toggle"
        aria-expanded={showAdvanced}
        onClick={() => setAdvanced(!showAdvanced)}
        disabled={advancedActive}
      >
        {showAdvanced
          ? uiText("Saídas adicionais")
          : uiText(
              "Mais saídas: trailing, fora da faixa, idade máxima, taxas esfriando",
            )}
      </button>
      {showAdvanced && (
        <div className="exit-advanced">
          <div
            className={`exit-trigger-threshold${value.trailingEnabled ? " enabled" : ""}`}
          >
            <label className="exit-trigger-toggle">
              <input
                type="checkbox"
                checked={!!value.trailingEnabled}
                onChange={(event) =>
                  change("trailingEnabled", event.target.checked)
                }
              />
              <span>{uiText("Trailing take profit")}</span>
            </label>
            <div className="exit-advanced-grid">
              <label htmlFor={`${id}-trail-on`}>
                {uiText("Arma com lucro de (+%)")}
                <input
                  id={`${id}-trail-on`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText("Ex.: 10")}
                  value={value.trailingActivation ?? ""}
                  disabled={!value.trailingEnabled}
                  onChange={(event) =>
                    change("trailingActivation", event.target.value)
                  }
                />
              </label>
              <label htmlFor={`${id}-trail-back`}>
                {uiText("Devolve do pico (%)")}
                <input
                  id={`${id}-trail-back`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText("Ex.: 30")}
                  value={value.trailingGiveback ?? ""}
                  disabled={!value.trailingEnabled}
                  onChange={(event) =>
                    change("trailingGiveback", event.target.value)
                  }
                />
              </label>
              <label htmlFor={`${id}-trail-lock`}>
                {uiText("Lucro mínimo travado (+%)")}
                <input
                  id={`${id}-trail-lock`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText("Opcional")}
                  value={value.trailingMinLock ?? ""}
                  disabled={!value.trailingEnabled}
                  onChange={(event) =>
                    change("trailingMinLock", event.target.value)
                  }
                />
              </label>
            </div>
            <small>
              {uiText("Ex.: pico +20%, devolução 25% → sai em +15%.")}
            </small>
          </div>
          <div
            className={`exit-trigger-threshold${value.oorEnabled ? " enabled" : ""}`}
          >
            <label className="exit-trigger-toggle">
              <input
                type="checkbox"
                checked={!!value.oorEnabled}
                onChange={(event) => change("oorEnabled", event.target.checked)}
              />
              <span>{uiText("Sair fora da faixa")}</span>
            </label>
            <div className="exit-advanced-grid">
              <label htmlFor={`${id}-oor`}>
                {uiText("Minutos fora da faixa")}
                <input
                  id={`${id}-oor`}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={uiText("Ex.: 30")}
                  value={value.oorMinutes ?? ""}
                  disabled={!value.oorEnabled}
                  onChange={(event) => change("oorMinutes", event.target.value)}
                />
              </label>
              <label className="exit-trigger-toggle exit-advanced-check">
                <input
                  type="checkbox"
                  checked={!!value.oorDownsideOnly}
                  disabled={!value.oorEnabled}
                  onChange={(event) =>
                    change("oorDownsideOnly", event.target.checked)
                  }
                />
                <span>{uiText("Só abaixo da faixa")}</span>
              </label>
            </div>
          </div>
          <div
            className={`exit-trigger-threshold${value.maxAgeEnabled ? " enabled" : ""}`}
          >
            <label className="exit-trigger-toggle">
              <input
                type="checkbox"
                checked={!!value.maxAgeEnabled}
                onChange={(event) =>
                  change("maxAgeEnabled", event.target.checked)
                }
              />
              <span>{uiText("Idade máxima")}</span>
            </label>
            <div className="exit-advanced-grid">
              <label htmlFor={`${id}-age`}>
                {uiText("Encerrar após (horas)")}
                <input
                  id={`${id}-age`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText("Ex.: 72")}
                  value={value.maxAgeHours ?? ""}
                  disabled={!value.maxAgeEnabled}
                  onChange={(event) =>
                    change("maxAgeHours", event.target.value)
                  }
                />
              </label>
            </div>
          </div>
          <div
            className={`exit-trigger-threshold${value.feeDecayEnabled ? " enabled" : ""}`}
          >
            <label className="exit-trigger-toggle">
              <input
                type="checkbox"
                checked={!!value.feeDecayEnabled}
                onChange={(event) =>
                  change("feeDecayEnabled", event.target.checked)
                }
              />
              <span>{uiText("Sair quando as taxas esfriarem")}</span>
            </label>
            <div className="exit-advanced-grid">
              <label htmlFor={`${id}-fee-frac`}>
                {uiText("Fração da taxa de entrada (%)")}
                <input
                  id={`${id}-fee-frac`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText(
                    `${FEE_DECAY_DEFAULT_FRACTION_PERCENT} (padrão)`,
                  )}
                  value={value.feeDecayFraction ?? ""}
                  disabled={!value.feeDecayEnabled}
                  onChange={(event) =>
                    change("feeDecayFraction", event.target.value)
                  }
                />
              </label>
              <label htmlFor={`${id}-fee-reads`}>
                {uiText("Leituras seguidas")}
                <input
                  id={`${id}-fee-reads`}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={uiText(`${FEE_DECAY_DEFAULT_READINGS} (padrão)`)}
                  value={value.feeDecayReadings ?? ""}
                  disabled={!value.feeDecayEnabled}
                  onChange={(event) =>
                    change("feeDecayReadings", event.target.value)
                  }
                />
              </label>
            </div>
            <HelpLine line="Sai quando as taxas da pool caem e ficam baixas por um tempo.">
              {uiText(
                "Compara as taxas da pool na última hora (taxas/TVL, % ao dia) com a taxa gravada ao ligar a opção. Sai quando ficam abaixo dessa fração da taxa de entrada e também abaixo do normal da própria pool nas últimas 24 h (a metade mais calma do dia), em leituras seguidas (uma a cada 5 min, no mínimo",
              )}{" "}
              {uiText(FEE_DECAY_MIN_READINGS)}
              {uiText(") que cubram pelo menos")}{" "}
              {uiText(FEE_DECAY_MIN_SPAN_MS / 60_000)}{" "}
              {uiText(
                "min: uma única hora calma não basta. Um pico que só volta ao normal não dispara a saída. Sem dados da pool, nada dispara.",
              )}
            </HelpLine>
          </div>
        </div>
      )}
      {enabled && (
        <>
          {belowCost && (
            <div className="exit-trigger-error" role="alert">
              <p>
                {uiText("O stop loss de")} {uiText(value.slPercent.trim())}
                {uiText("% é menor ou igual ao custo de saída")}{" "}
                {belowCost.measured
                  ? uiText("medido")
                  : uiText("estimado (taxa da pool mais 1 ponto)")}{" "}
                {uiText("de ~")}
                {uiText(shortPercent(belowCost.costPercent))}
                {uiText(
                  "%. Pelo valor realizável ele dispararia logo depois da abertura, sem o preço cair.",
                )}
              </p>
              <label className="exit-trigger-toggle">
                <input
                  type="checkbox"
                  checked={!!value.stopBelowCostConfirmed}
                  onChange={(event) =>
                    change("stopBelowCostConfirmed", event.target.checked)
                  }
                />
                <span>
                  {uiText(
                    "Confirmo: quero esse stop mesmo abaixo do custo de saída",
                  )}
                </span>
              </label>
            </div>
          )}
          {limitNotes.length > 0 && (
            <p className="exit-trigger-note" role="note">
              {uiText("Limites fora do padrão:")}{" "}
              {uiText(limitNotes.join(" · "))}.
            </p>
          )}
          <details className="review-details exit-limits">
            <summary>{uiText("Limites")}</summary>
            {dollar ? (
              <p className="exit-trigger-note">
                {uiText(
                  "PnL medido em dólar (USD), pelo preço de referência. O PnL pelo valor realizável não vale nas pools em dólar.",
                )}
              </p>
            ) : (
              <>
                <label className="field-label">
                  {uiText("Medir o PnL da posição em")}
                  <select
                    value={value.unit}
                    onChange={(event) =>
                      change(
                        "unit",
                        event.target.value as ExitTriggerDraft["unit"],
                      )
                    }
                  >
                    <option value="sol">{uiText("SOL")}</option>
                    <option value="usd">{uiText("USD")}</option>
                  </select>
                </label>
                <label className="exit-trigger-toggle">
                  <input
                    type="checkbox"
                    checked={!!value.realizablePnl}
                    onChange={(event) =>
                      change("realizablePnl", event.target.checked)
                    }
                  />
                  <span>{uiText("PnL pelo valor realizável")}</span>
                </label>
              </>
            )}
            <HelpLine
              hidden={dollar}
              line={
                value.realizablePnl
                  ? "Os limites usam o que entraria na carteira ao sair agora."
                  : "Desligado: os limites usam o preço de referência."
              }
            >
              {value.realizablePnl
                ? uiText(
                    `Take profit, stop loss e trailing são avaliados pelo que entraria na carteira ao sair agora: cotação de venda dos tokens (taxa da pool e impacto) menos os custos de rede. Perto de um limite o sistema cota a venda na Jupiter. Stop loss e trailing disparam pela primeira medida que cruzar (referência ou realizável), então nunca disparam depois do que disparariam com a opção desligada; o take profit dispara pelo valor realizável e, ${takeProfitFallbackNote(formMinutes(value.tpFallbackMinutes))}.`,
                  )
                : uiText(
                    "Desligado: os limites são avaliados pelo preço de referência. A venda costuma render menos (taxa da pool e impacto), então o resultado pode ficar abaixo do take profit e além do stop loss configurados.",
                  )}
            </HelpLine>
            {value.realizablePnl && value.tpEnabled && (
              <label className="field-label">
                {uiText(
                  "Take profit sem valor realizável válido: cair no preço de referência depois de (min)",
                )}
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={uiText("Vazio: 1 min sem cotação de venda")}
                  value={value.tpFallbackMinutes ?? ""}
                  onChange={(event) =>
                    change("tpFallbackMinutes", event.target.value)
                  }
                />
              </label>
            )}
            <div className="exit-trigger-limits">
              <label>
                {uiText("Tolerância de preço (%)")}
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText(slippagePlaceholder)}
                  value={value.slippagePercent}
                  onChange={(event) =>
                    change("slippagePercent", event.target.value)
                  }
                />
              </label>
              <label>
                {uiText("Taxa de prioridade máx. (SOL)")}
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={uiText(priorityFeePlaceholder)}
                  value={value.priorityFeeSol}
                  onChange={(event) =>
                    change("priorityFeeSol", event.target.value)
                  }
                />
              </label>
              <label>
                {uiText("Impacto máximo (%)")}
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="3"
                  value={value.maxPriceImpactPercent}
                  onChange={(event) =>
                    change("maxPriceImpactPercent", event.target.value)
                  }
                />
              </label>
            </div>
            <label className="field-label">
              {uiText("Teto da tolerância na venda (%)")}
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder={uiText(
                  `${SALE_CEILING_DEFAULT_BPS / 100} (padrão)`,
                )}
                value={value.saleCeilingPercent ?? ""}
                onChange={(event) =>
                  change("saleCeilingPercent", event.target.value)
                }
              />
            </label>
            <HelpLine line="Teto da venda: até onde a tolerância de preço pode subir na saída.">
              {uiText(
                "Teto da venda: se o mercado recusar a tolerância de preço, a venda da saída sobe por degraus até este teto. Vazio usa",
              )}{" "}
              {uiText(SALE_CEILING_DEFAULT_BPS / 100)}
              {uiText(
                "% (vende a qualquer preço). Um teto menor limita o quanto a venda pode perder, mas se o mercado não aceitar esse limite a venda pausa e o token fica na carteira.",
              )}
            </HelpLine>
          </details>
          <p className="exit-trigger-note">
            {uiText("Ao atingir um limite, encerra a posição e converte para")}{" "}
            {dollar ? uiText("USDC") : uiText("SOL")}{" "}
            {uiText(
              "pela Jupiter. Requer cofre desbloqueado; o resultado da saída pode variar.",
            )}
          </p>
        </>
      )}
    </fieldset>
  );
}

const percent = (value: number) => new Decimal(value).toFixed();
const shortPercent = (value: number) =>
  numberFormat({ maximumFractionDigits: 2 }).format(value);
/** Live readings (floor, peak) share one precision so they read alike:
 * whole numbers stay whole, otherwise both get two decimals. */
const livePercents = (...values: number[]) => {
  const digits = values.some((v) => Math.round(v * 100) % 100 !== 0) ? 2 : 0;
  const format = numberFormat({
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return values.map((value) => format.format(value));
};
function AdvancedExitChips({ config }: { config: ExitTriggerConfig }) {
  const levels = config.levels;
  const scale = levels?.scale ?? "mc";
  const label = scale === "usd" ? "preço" : "MC";
  return (
    <>
      {levels?.takeProfitBin !== undefined && (
        <span>
          {uiText("TP em")} {uiText(label)}{" "}
          {levels.takeProfitValue !== undefined
            ? uiText(valueScaleText(levels.takeProfitValue, scale))
            : "—"}
        </span>
      )}
      {levels?.stopLossBin !== undefined && (
        <span>
          {uiText("SL em")} {uiText(label)}{" "}
          {levels.stopLossValue !== undefined
            ? uiText(valueScaleText(levels.stopLossValue, scale))
            : "—"}
        </span>
      )}
      {config.trailing && (
        <span>
          {uiText("Trailing +")}
          {percent(config.trailing.activationPercent)}
          {uiText("% · devolve")} {percent(config.trailing.givebackPercent)}%
          {config.trailing.minLockPercent !== undefined
            ? uiText(` · trava +${percent(config.trailing.minLockPercent)}%`)
            : ""}
        </span>
      )}
      {config.outOfRange && (
        <span>
          {uiText("Fora da faixa")} {uiText(config.outOfRange.minutes)}{" "}
          {uiText("min")}
          {config.outOfRange.downsideOnly ? uiText(" · só abaixo") : ""}
        </span>
      )}
      {config.maxAgeHours !== undefined && (
        <span>
          {uiText("Idade máx.")} {percent(config.maxAgeHours)} {uiText("h")}
        </span>
      )}
      {config.feeDecay && (
        <span>
          {uiText("Taxas esfriando <")}{" "}
          {percent(config.feeDecay.fractionPercent)}% ·{" "}
          {uiText(feeDecayReadings(config.feeDecay))}{" "}
          {uiText("leituras · mín.")} {uiText(FEE_DECAY_MIN_SPAN_MS / 60_000)}{" "}
          {uiText("min")}
        </span>
      )}
    </>
  );
}
const duration = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
};
/** Live trailing floor and out-of-range timer from the monitor's last read. */
export function ExitGuards({
  rule,
  hidden = false,
  now = Date.now(),
}: {
  rule: PositionExitRule;
  hidden?: boolean;
  now?: number;
}) {
  const trailing = rule.config.trailing;
  const oor = rule.config.outOfRange;
  const floor = trailingFloor(trailing, rule.peakPercent);
  const since = Date.parse(rule.outOfRangeSince || "");
  const counting =
    !!oor &&
    Number.isFinite(since) &&
    (!oor.downsideOnly || rule.outOfRangeSide === "below");
  const feeDecay = rule.config.feeDecay;
  const levels = rule.config.levels;
  const levelSince = Date.parse(rule.levelSince || "");
  if (!trailing && !oor && !feeDecay && !levels) return null;
  const mask = (text: string) => (hidden ? "••••" : text);
  return (
    <div
      className="exit-guards"
      aria-label={uiText("Estado das saídas adicionais")}
    >
      {trailing && (
        <div>
          <span>{uiText("Trailing")}</span>
          <strong>
            {floor !== undefined && rule.peakPercent !== undefined
              ? uiText(
                  mask(
                    `Piso +${livePercents(floor, rule.peakPercent)[0]}% · pico +${livePercents(floor, rule.peakPercent)[1]}%`,
                  ),
                )
              : uiText(`Arma em +${shortPercent(trailing.activationPercent)}%`)}
          </strong>
        </div>
      )}
      {oor && (
        <div>
          <span>{uiText("Fora da faixa")}</span>
          <strong>
            {counting
              ? uiText(
                  `Há ${duration(now - since)} · saída em ${duration(since + oor.minutes * 60_000 - now)}`,
                )
              : rule.outOfRangeSide === "above" && oor.downsideOnly
                ? uiText("Acima da faixa · não conta")
                : rule.lastInRange === false
                  ? uiText("Aguardando leitura")
                  : uiText("Na faixa")}
          </strong>
        </div>
      )}
      {feeDecay && (
        <div>
          <span>{uiText("Taxas esfriando")}</span>
          <strong>{uiText(feeDecayStatus(rule, now))}</strong>
        </div>
      )}
      {levels && (
        <div>
          <span>{uiText("TP/SL por nível")}</span>
          <strong>
            {rule.levelKind && Number.isFinite(levelSince)
              ? uiText(
                  `${rule.levelKind === "level-take-profit" ? "TP" : "SL"} no nível há ${Math.max(0, Math.round((now - levelSince) / 1000))} s · vende aos ${LEVEL_PERSIST_MS / 1000} s`,
                )
              : uiText("Preço fora dos níveis")}
          </strong>
        </div>
      )}
    </div>
  );
}
/** The fee-decay exit's live line: the last hour's pace against the entry
 * baseline and the pool's 24 h normal (% per day), the count and, once it
 * started, the time it covers against the hour it needs. A missing value
 * is "dados indisponíveis", never 0. */
export function feeDecayStatus(rule: PositionExitRule, now = Date.now()) {
  const config = rule.config.feeDecay;
  if (!config) return "";
  const reading = rule.feeDecayReading;
  const baseline = rule.feeDecayBaseline?.percent;
  const known = (value: number | undefined): value is number =>
    typeof value === "number" && Number.isFinite(value);
  const at = Date.parse(reading?.at || "");
  if (!reading || !Number.isFinite(at)) return "Aguardando leitura da pool";
  const rate = reading.ratePercent;
  const normal = reading.normalPercent;
  if (!known(rate) || !known(normal) || !known(baseline))
    return `Dados indisponíveis${known(baseline) ? ` · entrada ${feeRate(baseline)}` : ""}`;
  const count = rule.feeDecayStreak?.count ?? 0;
  const stale = now - at > 15 * 60_000 ? " · leitura antiga" : "";
  const needed = feeDecayReadings(config);
  const span = FEE_DECAY_MIN_SPAN_MS / 60_000;
  const covered =
    count > 0
      ? ` · ${Math.min(span, Math.floor(feeDecaySpanMs(rule.feeDecayStreak) / 60_000))}/${span} min`
      : "";
  return `1 h ${feeRate(rate)} · entrada ${feeRate(baseline)} · 24 h ${feeRate(normal)} · ${Math.min(count, needed)}/${needed}${covered}${stale}`;
}
/** Fee pace (fees/TVL, % per day), dot decimals. */
const feeRate = (value: number) =>
  `${numberFormat({ maximumFractionDigits: value >= 10 ? 1 : 2 }).format(value)}%/dia`;
export function ExitTriggerReview({
  config,
  dollar = false,
}: {
  config?: ExitTriggerConfig;
  dollar?: boolean;
}) {
  if (!config) return null;
  return (
    <section
      className="exit-trigger-review"
      aria-label={uiText("Autorização de saída automática")}
    >
      <strong>
        {uiText("Saída automática pelo PnL em")} {config.unit.toUpperCase()}
      </strong>
      <div className="exit-trigger-summary">
        {config.takeProfitPercent !== undefined && (
          <span>
            {uiText("Take profit +")}
            {percent(config.takeProfitPercent)}%
          </span>
        )}
        {config.stopLossPercent !== undefined && (
          <span>
            {uiText("Stop loss −")}
            {percent(config.stopLossPercent)}%
          </span>
        )}
        <AdvancedExitChips config={config} />
        {config.realizablePnl && (
          <span>{uiText("PnL pelo valor realizável")}</span>
        )}
      </div>
      <p>
        {uiText(
          "Autoriza encerrar esta posição e converter os ativos recebidos em",
        )}{" "}
        {dollar ? uiText("USDC") : uiText("SOL")}{" "}
        {uiText("pela Jupiter ao atingir qualquer limite.")}
      </p>
      <small>
        {uiText("Tolerância até")} {percent(config.slippageBps / 100)}
        {uiText("% · taxa de prioridade até")}{" "}
        {new Decimal(config.priorityFeeLamports).div(1e9).toFixed()}{" "}
        {uiText("SOL · impacto até")} {percent(config.maxPriceImpactBps / 100)}%
        {config.protectiveMaxSlippageBps !== undefined &&
          config.protectiveMaxSlippageBps !== SALE_CEILING_DEFAULT_BPS &&
          uiText(
            ` · teto da venda ${percent(config.protectiveMaxSlippageBps / 100)}%`,
          )}
      </small>
    </section>
  );
}

/** A whole number of minutes typed in the form, when it is one. */
const formMinutes = (text: string | undefined) => {
  const minutes = Number((text ?? "").trim());
  return (text ?? "").trim() && Number.isInteger(minutes) && minutes > 0
    ? minutes
    : undefined;
};
/** When a take profit without a valid realizable value falls back to the
 * reference: the rule's own deadline, or the quote missing for a minute. */
export const takeProfitFallbackNote = (deadline: number | undefined) =>
  deadline !== undefined
    ? `com ${deadline} min sem valor realizável válido (prazo da regra), pelo preço de referência`
    : "se a cotação de venda pedida ficar sem resposta por 1 min (duas tentativas ou mais; adiamento da cota não conta), pelo preço de referência, a menos que um custo medido nos últimos 5 min estime o realizável abaixo do alvo";
/** Which PnL the monitor's last reading reported, with what the take
 * profit does meanwhile under this rule's deadline (or the lack of one). */
export const pnlBasisLabel = (
  basis: NonNullable<PositionExitRule["lastPnlBasis"]>,
  deadline: number | undefined,
) =>
  basis === "reference"
    ? `pelo preço de referência (valor realizável indisponível: o take profit espera a cotação de venda; ${deadline !== undefined ? `com ${deadline} min sem valor realizável válido, dispara pelo preço de referência` : "com 1 min de cotação pedida sem resposta, dispara pelo preço de referência"})`
    : pnlBasisLabels[basis];
/** Which PnL the monitor's last reading reported (rules by realizable value). */
export const pnlBasisLabels: Record<
  NonNullable<PositionExitRule["lastPnlBasis"]>,
  string
> = {
  reference: "pelo preço de referência (valor realizável indisponível)",
  realizable: "pelo valor realizável (cotação de venda)",
  estimated: "valor realizável estimado pelo último custo de saída medido",
};
export const exitStatusLabels: Record<PositionExitRule["state"], string> = {
  arming: "Aguardando abertura",
  watching: "Monitorando",
  exiting: "Executando saída",
  paused: "Pausada",
  completed: "Concluída",
  disabled: "Desativada",
};

export function PositionExitControl({
  rule,
  busy = false,
  disabled = false,
  hidden = false,
  poolFeePercent,
  newRuleFeeLamports,
  onCommand,
  onOpenOperation,
  dollar = false,
  entrySet = false,
  levelPosition,
  pnlNow,
}: {
  /** The open position, for the take profit and stop loss by level. */
  levelPosition?: Parameters<typeof useLevelContext>[0];
  /** The position's PnL in percent now, in the rule's unit: until the rule
   * has read its own, the distance of the percent triggers from it. */
  pnlNow?: number;
  /** A dollar-world position: US$ PnL by the reference price, exit into USDC. */
  dollar?: boolean;
  /** The position has an "Entrada" (position-entry.ts): the form says the
   * rule still measures the calculated base. */
  entrySet?: boolean;
  rule?: PositionExitRule;
  /** The priority fee a new TP/SL is born with (the bot's Ajustes, as the
   * engine reports it); absent: the engine's default. */
  newRuleFeeLamports?: number;
  poolFeePercent?: number;
  busy?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  onCommand: (
    command: ExitTriggerCommand,
    config?: ExitTriggerConfig,
  ) => Promise<CommandAnswer>;
  onOpenOperation?: (id: string) => void;
}) {
  const newConfig = dollar
    ? { ...newExitConfig(newRuleFeeLamports), unit: "usd" as const }
    : newExitConfig(newRuleFeeLamports);
  // The editor over the rule's config (draft-editor.ts, like the Auto Grid's
  // Ajustar and the Acompanhar editor): closed, it follows the rule as it is
  // now; open, the owner's draft is kept and `stale` says the rule changed
  // elsewhere meanwhile (Telegram, the Ajustes' priority fee). "Salvar"
  // sends the whole draft, so it waits for "Recarregar" rather than put back
  // what was changed there (a stop loss tightened from 20% to 10%).
  const fresh = createExitTriggerDraft(rule?.config ?? newConfig);
  const level = useLevelContext(levelPosition);
  const [stored, setStored] = useState(() => closedEditor(fresh));
  const form = observeFresh(stored, fresh);
  if (form !== stored) setStored(form);
  const { editing, draft } = form;
  // The rule switched off, paused or fired elsewhere is a change too:
  // "Salvar" would arm it again (configure writes "watching"). Arming →
  // watching is the same rule going live, not a change.
  const lifecycle = rule?.state === "arming" ? "watching" : rule?.state;
  const [openedOn, setOpenedOn] = useState(lifecycle);
  // Only a rule that exists can be undone by a stale draft (a new one's
  // default fee changing is not a change of the owner's rule).
  const stale = !!rule && (form.stale || (editing && openedOn !== lifecycle));
  const setDraft = (next: ExitTriggerDraft) =>
    setStored((state) => editDraft(state, next));
  // The form holds a draft: a row click of the table keeps this drawer.
  useDrawerEditing(editing);
  const { acting, failure, run } = useCommand();
  // What is wrong with the form itself, before anything is asked.
  const [error, setError] = useState("");
  const pending = !!rule?.pendingOperation;
  const running = isExitActive(rule);
  const locked = busy || disabled || !!acting;
  const cost: ExitCostHint = {
    exitCostPercent: rule?.exitCost?.percent,
    poolFeePercent,
  };
  const heldLine =
    rule?.state === "watching"
      ? takeProfitHeldLine(rule, Date.now())
      : undefined;
  async function command(action: ExitTriggerCommand) {
    if (locked || (action === "save" && stale)) return;
    setError("");
    try {
      const config =
        action === "save"
          ? exitTriggerDraftConfig(
              draft,
              // An emptied fee field of a new rule: the same default.
              rule || newRuleFeeLamports === undefined
                ? {}
                : { priorityFeeLamports: newRuleFeeLamports },
              cost,
              level,
            )
          : undefined;
      if (action === "save" && !config)
        throw new Error(
          "Ative ao menos uma saída: take profit, stop loss, trailing, fora da faixa, idade máxima ou taxas esfriando.",
        );
      if (await run(action, () => onCommand(action, config)))
        setStored(closeEditor);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Não foi possível atualizar a saída automática.",
      );
    }
  }
  return (
    <section
      className="exit-trigger-control"
      aria-label={uiText("Gerenciar take profit e stop loss")}
      aria-busy={busy || !!acting}
    >
      <div className="exit-trigger-heading">
        <div>
          <strong className="automation-title">
            <ShieldCheck size={18} aria-hidden="true" />{" "}
            {uiText("Saída automática · TP/SL")}
          </strong>
          <span
            className={`exit-trigger-state ${running && !rule?.runtimeWaiting ? "active" : ""}`}
          >
            {rule?.runtimeWaiting
              ? uiText("Aguardando cofre · retomada automática")
              : rule?.state === "watching" &&
                  !exitDistances(rule, Date.now()).fresh
                ? uiText("Aguardando PnL válido")
                : rule
                  ? uiText(exitStatusLabels[rule.state])
                  : uiText("Desativada")}
          </span>
          {entrySet && (
            <small className="exit-trigger-base">
              {uiText(ENTRY_TPSL_NOTE)}
            </small>
          )}
        </div>
        <div className="exit-trigger-actions">
          {!editing && rule?.state !== "completed" && (
            <button
              type="button"
              className="button small action-violet"
              disabled={locked || pending || rule?.state === "exiting"}
              onClick={() => {
                setStored(openEditor(fresh));
                setOpenedOn(lifecycle);
                setError("");
              }}
            >
              <SlidersHorizontal size={16} aria-hidden="true" />
              {rule ? uiText("Editar TP/SL") : uiText("Configurar TP/SL")}
            </button>
          )}
          {!editing && running && (
            <button
              type="button"
              className="button small action-amber"
              disabled={locked}
              onClick={() => void command("pause")}
            >
              <Pause size={16} aria-hidden="true" />
              <span>
                {acting === "pause" ? uiText("Pausando…") : uiText("Pausar")}
              </span>
            </button>
          )}
          {!editing &&
            (rule?.state === "paused" ||
              (rule?.state === "disabled" && pending)) && (
              <button
                type="button"
                className="button small action-green"
                disabled={locked}
                onClick={() => void command("resume")}
              >
                <Play size={16} aria-hidden="true" />
                {acting === "resume"
                  ? uiText("Retomando…")
                  : rule?.state === "disabled"
                    ? uiText("Reautorizar saída pendente")
                    : uiText("Retomar")}
              </button>
            )}
          {!editing &&
            rule &&
            !["disabled", "completed"].includes(rule.state) && (
              <button
                type="button"
                className="text-button"
                disabled={locked}
                onClick={() => void command("disable")}
              >
                <Power size={16} aria-hidden="true" />
                <span>
                  {acting === "disable"
                    ? uiText("Desligando…")
                    : uiText("Desligar TP/SL")}
                </span>
              </button>
            )}
        </div>
      </div>
      {!editing && rule && (
        <>
          <div className="exit-trigger-summary">
            <span>
              {uiText("PnL em")} {rule.config.unit.toUpperCase()}
            </span>
            {rule.config.takeProfitPercent !== undefined && (
              <span>
                {uiText("TP +")}
                {percent(rule.config.takeProfitPercent)}%
              </span>
            )}
            {rule.config.stopLossPercent !== undefined && (
              <span>
                {uiText("SL −")}
                {percent(rule.config.stopLossPercent)}%
              </span>
            )}
            <AdvancedExitChips config={rule.config} />
            {rule.config.realizablePnl && (
              <span>{uiText("PnL realizável")}</span>
            )}
            <span>
              {uiText("Saída →")} {dollar ? uiText("USDC") : uiText("SOL")}
            </span>
          </div>
          {rule.state !== "completed" && rule.state !== "disabled" && (
            <>
              <ExitDistance rule={rule} hidden={hidden} />
              {EXIT_ACTIVE_STATES.includes(rule.state) && (
                <ExitGuards rule={rule} hidden={hidden} />
              )}
            </>
          )}
          {rule.lastPnlPercent !== undefined &&
            Number.isFinite(rule.lastPnlPercent) && (
              <details className="exit-trigger-note">
                <summary>{uiText("Última leitura do PnL")}</summary>
                {uiText("Último PnL:")}{" "}
                <strong>
                  {hidden
                    ? "••••••"
                    : uiText(
                        `${rule.lastPnlPercent >= 0 ? "+" : ""}${percent(rule.lastPnlPercent)}%`,
                      )}
                </strong>
                {!hidden && rule.config.realizablePnl && (
                  <>
                    {" "}
                    ·{" "}
                    {uiText(
                      pnlBasisLabel(
                        rule.lastPnlBasis ?? "reference",
                        rule.config.takeProfitFallbackMinutes,
                      ),
                    )}
                    {rule.lastPnlBasis !== "reference" &&
                      rule.lastReferencePercent !== undefined &&
                      Number.isFinite(rule.lastReferencePercent) &&
                      uiText(
                        ` · pelo preço de referência ${rule.lastReferencePercent >= 0 ? "+" : ""}${shortPercent(rule.lastReferencePercent)}%`,
                      )}
                    {rule.exitCost &&
                      uiText(
                        ` · custo de saída medido ${shortPercent(rule.exitCost.percent)}% (${numberFormat({ maximumFractionDigits: 4 }).format(rule.exitCost.sol)} SOL) às ${new Date(rule.exitCost.at).toLocaleTimeString(uiLocale())}`,
                      )}
                  </>
                )}
              </details>
            )}
          {!hidden && heldLine && (
            <p className="exit-trigger-error" role="status">
              {uiText(heldLine)}
            </p>
          )}
          {!hidden &&
            rule.message &&
            (rule.state !== "watching" || rule.pendingOperation) && (
              <p className="exit-trigger-note" role="status">
                {uiText(rule.message)}
              </p>
            )}
          {rule.pendingOperation && onOpenOperation && (
            <button
              type="button"
              className="text-button"
              onClick={() => onOpenOperation(rule.pendingOperation!)}
            >
              <ArrowSquareOut size={16} aria-hidden="true" />{" "}
              {uiText("Ver operação de saída")}
            </button>
          )}
        </>
      )}
      {editing && (
        <>
          {stale && (
            <p className="exit-trigger-error" role="alert">
              {uiText(
                "O TP/SL mudou em outro lugar (Telegram ou Ajustes) desde que você abriu. Salvar agora desfaria essa mudança.",
              )}{" "}
              <button
                type="button"
                className="button small"
                onClick={() => {
                  setStored(reloadEditor);
                  setOpenedOn(lifecycle);
                }}
              >
                {uiText("Recarregar")}
              </button>
            </p>
          )}
          <ExitTriggerFields
            value={draft}
            onChange={setDraft}
            disabled={locked || pending}
            cost={cost}
            dollar={dollar}
            level={level}
            pnlNow={
              hidden
                ? undefined
                : rule?.lastPnlPercent !== undefined &&
                    Number.isFinite(rule.lastPnlPercent)
                  ? rule.lastPnlPercent
                  : pnlNow
            }
            limitDefaults={
              newRuleFeeLamports !== undefined
                ? { priorityFeeLamports: newRuleFeeLamports }
                : undefined
            }
            {...(!rule && newRuleFeeLamports !== undefined
              ? {
                  priorityFeePlaceholder:
                    priorityPlaceholder(newRuleFeeLamports),
                }
              : {})}
          />
          <div className="exit-trigger-actions">
            <button
              type="button"
              className="button small"
              disabled={locked}
              onClick={() => {
                setStored(closeEditor);
                setError("");
              }}
            >
              <X size={16} aria-hidden="true" /> {uiText("Cancelar")}
            </button>
            <button
              type="button"
              className="button small action-green"
              disabled={locked || pending || stale}
              title={
                stale
                  ? uiText("Recarregue: a regra mudou desde que você abriu.")
                  : undefined
              }
              onClick={() => void command("save")}
            >
              <Check size={16} aria-hidden="true" />
              {acting === "save"
                ? uiText("Salvando…")
                : rule && rule.state !== "disabled"
                  ? uiText("Salvar e ativar")
                  : uiText("Ativar TP/SL")}
            </button>
          </div>
        </>
      )}
      {(error || failure) && (
        <p className="exit-trigger-error" role="alert">
          {uiText(error || failure)}
        </p>
      )}
    </section>
  );
}

export function ExitDistance({
  rule,
  hidden = false,
  now = Date.now(),
}: {
  rule: PositionExitRule;
  hidden?: boolean;
  now?: number;
}) {
  const distance = exitDistances(rule, now);
  const format = (value: number | undefined) =>
    hidden
      ? "••••"
      : value === undefined
        ? "—"
        : value === 0
          ? "Limite atingido"
          : value < 0.01
            ? "<0.01%"
            : `${numberFormat({ maximumFractionDigits: 2 }).format(value)}%`;
  const pnl = distance.pnl;
  const pnlText = hidden
    ? "••••"
    : pnl === undefined
      ? "—"
      : `${pnl > 0 ? "+" : ""}${numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(pnl)}%`;
  return (
    <div
      className="exit-distance"
      aria-label={uiText(
        `Distância dos limites pelo PnL em ${rule.config.unit.toUpperCase()}`,
      )}
    >
      <div
        className={`exit-distance-pnl ${!hidden && pnl ? (pnl < 0 ? "negative" : "positive") : ""}`.trim()}
      >
        <span>{uiText("PnL atual")}</span>
        <strong>{uiText(pnlText)}</strong>
      </div>
      {rule.config.takeProfitPercent !== undefined && (
        <div className="exit-distance-tp">
          <span>{uiText("Até o take profit")}</span>
          <strong>{format(distance.takeProfit)}</strong>
        </div>
      )}
      {rule.config.stopLossPercent !== undefined && (
        <div className="exit-distance-sl">
          <span>{uiText("Até o stop loss")}</span>
          <strong>{format(distance.stopLoss)}</strong>
        </div>
      )}
      <small>
        {hidden
          ? uiText("Distâncias ocultas")
          : distance.fresh
            ? uiText(
                `PnL em ${rule.config.unit.toUpperCase()}${exitDistanceMeasure(rule) ? ` ${exitDistanceMeasure(rule)}` : ""} · leitura ${new Date(distance.checkedAt!).toLocaleTimeString(uiLocale())}`,
              )
            : uiText(exitDistanceMessage(rule, now))}
      </small>
    </div>
  );
}
