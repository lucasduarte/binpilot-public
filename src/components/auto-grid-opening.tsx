"use client";
import { uiText } from "@/lib/i18n";
import { HelpLine } from "./help-line";
import { WarnNote } from "./warn-note";
import type { Quote } from "@/lib/quote";
import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "@/lib/operation-defaults";
import type { UsdcStrategy } from "@/lib/usdc-world-constants";
import {
  AUTO_GRID_DEFAULTS,
  AUTO_GRID_MAX_BINS,
  AUTO_GRID_REBUILD_MINUTES_MAX,
  AUTO_GRID_REBUILD_PERCENT_MAX,
  AUTO_GRID_REBUILD_PERCENT_MIN,
  AUTO_GRID_PRICE_TRIGGERS,
  autoGridTotalBins,
  autoGridBlockRetryText,
  autoGridCostEstimateText,
  autoGridDefaultTrigger,
  autoGridBlockCount,
  autoGridFit,
  autoGridMinTrigger,
  autoGridNoSmallTrigger,
  autoGridEqualBinsText,
  AUTO_GRID_TRIGGER_MIN_BINS,
  autoGridRebuildEffective,
  autoGridNoFitText,
  autoGridTriggerChoices,
  autoGridWidthMin,
  autoGridWide,
  autoGridWideWarning,
  autoGridWidestWidth,
  autoGridSettingsProblem,
  autoGridTriggerCaveat,
  autoGridTriggerLabel,
  AUTO_GRID_SHAPES,
  AUTO_GRID_SHAPE_LABELS,
  AUTO_GRID_SHAPE_NOTES,
  autoGridShapeLabel,
  autoGridStrategy,
  type AutoGridSettings,
} from "@/lib/auto-grid-policy";
import { HEADROOM_MAX_PERCENT, headroomPercent } from "@/lib/headroom";

/** The settings an Auto Grid opening starts with in this bin step: the
 * plan's defaults (or a preset), the width fitted to what the pool accepts
 * (at most one transaction, at least autoGridWidthMin) and a trigger that is
 * usable with that width (a narrow range gets the largest small trigger that
 * is at most its width). Undefined: not even the narrowest range fits. */
export function autoGridOpeningDefaults(
  binStep: number,
  preset: Partial<AutoGridSettings> = {},
): AutoGridSettings | undefined {
  const fit = autoGridFit(binStep, preset);
  if (!fit.ok) return undefined;
  return {
    ...AUTO_GRID_DEFAULTS,
    ...preset,
    widthPercent: fit.widthPercent,
    triggerPercent: fit.triggerPercent,
    noSellBelowCost: false,
  };
}

/** The line of the opening: on, with what it will do, or off. */
export const autoGridSummary = (value: AutoGridSettings | null) =>
  value
    ? `Ligado · −${value.widthPercent}%${headroomPercent(value) ? ` e +${headroomPercent(value)}%` : ""} · gatilho ${value.triggerPercent}%${value.shape ? ` · ${autoGridShapeLabel(value)}` : ""}`
    : "Desligado";

/** What stops or cautions the owner about these settings, for the closed
 * line: the same words the fields show. Off, there is nothing to say. */
export function autoGridWarnings(
  value: AutoGridSettings | null,
  binStep: number,
) {
  if (!value) return [];
  const effective = autoGridRebuildEffective(value, binStep);
  const equalBins = autoGridEqualBinsText(value.triggerPercent, binStep);
  const caveat = autoGridTriggerCaveat(value);
  const bins =
    value.widthPercent > 0 && value.widthPercent < 100 && binStep > 0
      ? autoGridTotalBins(value, binStep)
      : 0;
  return [
    "Sem TP/SL e sem Zap Out: sair é só sacar. O token entra na lista “Não vender”.",
    autoGridSettingsProblem(value, binStep),
    autoGridWide(bins) &&
      `${bins} bins: cada rebalanceamento sai em ${autoGridBlockCount(bins)} blocos (uma transação cada); se um falhar, o bot tenta de novo sozinho, ${autoGridBlockRetryText(autoGridBlockCount(bins))}; se não terminar com algo na carteira, pausa e avisa quanto.`,
    equalBins,
    caveat,
    effective && `${effective[0].toUpperCase()}${effective.slice(1)}.`,
  ].filter((text): text is string => !!text);
}

/** The query keys of the two links (read once, then dropped from the
 * address). */
export const OPENING_LINK_KEYS = [
  "autogrid",
  "accumulate",
  "amount",
  "width",
  "trigger",
  "rebuild",
  "minutes",
  "quote",
  "advice",
] as const;

function linkQuote(query: URLSearchParams): "USDC" | undefined {
  return query.get("quote")?.trim().toLowerCase() === "usdc"
    ? "USDC"
    : undefined;
}

export const LINK_NOT_RECOMMENDED =
  "A nota da Classificação não recomenda entrar nesta pool: o link veio com valores padrão, não com a mão sugerida. Confira antes de enviar.";

export const LINK_ACUMULA_NOTICE =
  "Acumula virou Auto Grid: este link de Acumula abre um Auto Grid comum.";

export function linkOpeningNotice(link: {
  name: string;
  poolName: string;
  settings: AutoGridSettings;
  amount?: string;
  /** The dollar world: the amount is US$. */
  dollar?: boolean;
  notRecommended?: boolean;
  /** The link was an old `?accumulate=` one. */
  legacyAcumula?: boolean;
}) {
  const filled = link.amount
    ? `${link.dollar ? `$${link.amount}` : `${link.amount} SOL`} preenchidos (${link.notRecommended ? "valor padrão" : "a mão sugerida"}): confira e revise.`
    : `Defina quanto ${link.dollar ? "em USD" : "SOL"} e revise.`;
  return `${link.legacyAcumula ? `${LINK_ACUMULA_NOTICE} ` : ""}${link.name} em ${link.poolName}: faixa de ${link.settings.widthPercent}%, gatilho em preço (${autoGridTriggerLabel(link.settings)}). ${link.notRecommended ? `${LINK_NOT_RECOMMENDED} ` : ""}${filled}`;
}

/** What a link fills (autoGridPresetFromUrl). */
export type OpeningLinkPreset = {
  pool: string;
  settings: Partial<AutoGridSettings>;
  quote?: "USDC";
  notRecommended?: true;
  /** The SOL (or US$) of the suggested hand: only the old `?accumulate=`. */
  amount?: string;
  /** The link was an old `?accumulate=` one. */
  legacyAcumula?: true;
};

export function autoGridPresetFromUrl(
  search: string,
): OpeningLinkPreset | undefined {
  const preset = presetFromUrl(search, "autogrid");
  if (preset) return preset;
  const legacy = presetFromUrl(search, "accumulate");
  if (!legacy) return undefined;
  const raw = new URLSearchParams(search).get("amount")?.trim();
  // SOL: up to 9 decimals; the dollar world: US$ with up to 6.
  const decimals = legacy.quote === "USDC" ? 6 : 9;
  const amount =
    raw && new RegExp(`^\\d+([.,]\\d{1,${decimals}})?$`).test(raw)
      ? raw.replace(",", ".")
      : undefined;
  return {
    ...legacy,
    legacyAcumula: true as const,
    ...(amount && Number(amount) > 0 ? { amount } : {}),
  };
}

function presetFromUrl(search: string, key: "autogrid" | "accumulate") {
  const query = new URLSearchParams(search);
  const pool = query.get(key);
  if (!pool || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return undefined;
  const number = (key: string) => {
    const raw = query.get(key);
    if (raw === null || !raw.trim()) return undefined;
    const value = Number(raw.replace(",", "."));
    return Number.isFinite(value) ? value : undefined;
  };
  const settings: Partial<AutoGridSettings> = {};
  const width = number("width"),
    trigger = number("trigger"),
    rebuild = number("rebuild"),
    minutes = number("minutes");
  if (width !== undefined) settings.widthPercent = Math.round(width);
  // The link's trigger is the price trigger (X% of the price). A value the
  // price trigger does not have (an old link carried a share of the distance
  // to the edge: 60, 70...) is left to the default, never guessed.
  // The link says it is a price trigger with `tm=price`: an old link (same
  // `trigger` name, edge-distance values 10..50 that are also in the price
  // list) has no marker and its trigger is ignored.
  if (
    trigger !== undefined &&
    query.get("tm") === "price" &&
    (AUTO_GRID_PRICE_TRIGGERS as readonly number[]).includes(trigger)
  ) {
    settings.triggerPercent = trigger;
    settings.triggerMode = "price";
  }
  if (rebuild !== undefined) settings.rebuildAbovePercent = rebuild;
  if (minutes !== undefined) settings.rebuildAboveMinutes = Math.round(minutes);
  const quote = linkQuote(query);
  return {
    pool,
    settings,
    ...(quote ? { quote } : {}),
    ...(query.getAll("advice").join("&") === "0"
      ? { notRecommended: true as const }
      : {}),
  };
}

export function AutoGridOpening({
  value,
  onChange,
  binStep,
  disabled,
  quote = "SOL",
  strategies,
  priorityFeeLamports = DEFAULT_PRIORITY_FEE_LAMPORTS,
}: {
  value: AutoGridSettings | null;
  onChange: (value: AutoGridSettings | null) => void;
  binStep: number;
  disabled?: boolean;
  /** The opening's priority fee, which each rebalance pays too (the cost
   * estimate under the trigger); the default one when not given. */
  priorityFeeLamports?: number;
  quote?: Quote;
  strategies?: readonly UsdcStrategy[];
}) {
  const dollar = quote === "USDC";
  const unit = dollar ? "USDC" : "SOL";
  const released = () => !dollar || !strategies || strategies.length > 0;
  // Any width one position holds: past one transaction it rebalances in
  // blocks, and says so (autoGridWideWarning).
  const max = autoGridWidestWidth(binStep);
  const min = autoGridWidthMin(binStep);
  const problem = value ? autoGridSettingsProblem(value, binStep) : undefined;
  const bins =
    value && value.widthPercent > 0 && value.widthPercent < 100
      ? autoGridTotalBins(value, binStep)
      : undefined;
  const above = headroomPercent(value);
  const set = (patch: Partial<AutoGridSettings>) =>
    value && onChange({ ...value, ...patch });
  // A new width keeps the trigger when it still fits it; else the trigger
  // the width calls for (the largest small one on a narrow range).
  const setWidth = (widthPercent: number) => {
    if (!value) return;
    const triggerPercent = autoGridTriggerChoices(
      widthPercent,
      binStep,
    ).includes(value.triggerPercent)
      ? value.triggerPercent
      : (autoGridDefaultTrigger(widthPercent, binStep) ?? value.triggerPercent);
    onChange({ ...value, widthPercent, triggerPercent });
  };
  // Turning it on keeps nothing to carry over: the defaults of the pool.
  const turnOn = () => autoGridOpeningDefaults(binStep) ?? null;
  return (
    <div className="auto-grid-opening">
      <label className="range-follow-opt-in">
        <input
          type="checkbox"
          checked={!!value}
          disabled={disabled || !max || !released()}
          onChange={(e) => onChange(e.target.checked ? turnOn() : null)}
        />
        <span>
          <strong>{uiText("Auto Grid")}</strong>
          <small>
            {uiText("Compra o token na queda e vende na volta, sozinho.")}
          </small>
          <small>
            {max
              ? uiText(
                  `Sem TP/SL e sem Zap Out: sair é só sacar. O token entra na lista “Não vender”. Cofre desbloqueado; cada operação paga as taxas de rede${dollar ? " (em SOL)" : ""}.`,
                )
              : uiText(autoGridNoFitText(binStep))}
          </small>
        </span>
      </label>
      <HelpLine line="Como funciona">
        {uiText("Compra o token na queda e vende na volta, sozinho: todo o")}{" "}
        {unit} {uiText("num")}{" "}
        {value ? uiText(autoGridShapeLabel(value)) : uiText("Bid-Ask")}{" "}
        {uiText(
          "abaixo do preço; a cada gatilho a posição inteira é redistribuída, sem swap (o token à venda do preço ao topo, o",
        )}{" "}
        {unit}{" "}
        {uiText(
          "comprando do preço ao piso); acima do topo a faixa é refeita no preço e fecha um ciclo.",
        )}
      </HelpLine>
      {value && (
        <div className="form-grid auto-grid-fields">
          <label className="field-label">
            {uiText("Largura abaixo do preço (%)")}
            <input
              type="number"
              inputMode="numeric"
              min={min}
              max={max}
              step={min !== undefined && min < 5 ? 1 : 5}
              value={value.widthPercent}
              disabled={disabled}
              onChange={(e) => setWidth(Math.round(Number(e.target.value)))}
            />
            <small>
              {bins && !above ? uiText(`${bins} bins · `) : ""}
              {min !== undefined && max !== undefined && min < 5
                ? uiText(
                    `neste passo a faixa vai de ${min}% a ${max}% (até ${AUTO_GRID_MAX_BINS} bins rebalanceiam numa transação)`,
                  )
                : uiText(
                    `cabe até ${max}% neste passo (até ${AUTO_GRID_MAX_BINS} bins rebalanceiam numa transação)`,
                  )}
            </small>
            {bins && autoGridWide(bins) && (
              <WarnNote>
                {/* The transport is not known here: the estimate says it
                    leaves the tip out, and the review (planned by the
                    engine) carries it and the budget's warning. */}
                {uiText(
                  autoGridWideWarning(bins, value, priorityFeeLamports, null),
                )}
              </WarnNote>
            )}
          </label>
          <label className="field-label">
            {uiText("Espaço acima do preço (%)")}
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={HEADROOM_MAX_PERCENT}
              step={5}
              value={value.abovePercent ?? 0}
              disabled={disabled}
              onChange={(e) => {
                const percent = Math.round(Number(e.target.value));
                // 0 leaves the setting out: the grid of always.
                set({ abovePercent: percent || undefined });
              }}
            />
            <small>
              {uiText(
                above
                  ? `Os bins acima nascem vazios; depois de comprar na queda, o token vai do preço até ${above}% acima da entrada.${bins ? ` ${bins} bins no total.` : ""}`
                  : "0 = a faixa para logo abaixo do preço. Com espaço, o que comprar na queda é vendido até acima da entrada.",
              )}
            </small>
          </label>
          <AutoGridRuleFields
            value={value}
            onChange={set}
            binStep={binStep}
            disabled={disabled}
            priorityFeeLamports={priorityFeeLamports}
          />
        </div>
      )}
      {problem && (
        <p className="auto-grid-problem" role="alert">
          {uiText(problem)}
        </p>
      )}
    </div>
  );
}

/** The fields of an Auto Grid's rule besides its width: the trigger (its
 * notes and the cost estimate) and the rebuild above the top. The opening's
 * and "Ativar Auto Grid"'s (auto-grid-activation.tsx), so both offer the same
 * choices with the same words. */
export function AutoGridRuleFields({
  value,
  onChange: set,
  binStep,
  disabled,
  priorityFeeLamports = DEFAULT_PRIORITY_FEE_LAMPORTS,
  tipLamports = null,
}: {
  value: AutoGridSettings;
  onChange: (patch: Partial<AutoGridSettings>) => void;
  binStep: number;
  disabled?: boolean;
  priorityFeeLamports?: number;
  /** The transport's tip on each transaction, when the screen knows it
   * (the activation's preview); null: not known (the opening's form), and
   * the estimate says it leaves it out. */
  tipLamports?: number | null;
}) {
  const caveat = autoGridTriggerCaveat(value);
  const minTrigger = autoGridMinTrigger(binStep);
  const equalBins = autoGridEqualBinsText(value.triggerPercent, binStep);
  // Where the engine really rebuilds in this pool, when not where the two
  // fields read (its minimum shift sets it, or the minutes never come first).
  const effective = autoGridRebuildEffective(value, binStep);
  const rebuild = effective
    ? `${effective[0].toUpperCase()}${effective.slice(1)}`
    : undefined;
  const shape = autoGridStrategy(value);
  return (
    <>
      <label className="field-label">
        {uiText("Gatilho de rebalanceamento")}
        <select
          value={value.triggerPercent}
          disabled={disabled}
          onChange={(e) => set({ triggerPercent: Number(e.target.value) })}
        >
          {!autoGridTriggerChoices(value.widthPercent, binStep).includes(
            value.triggerPercent,
          ) && (
            <option value={value.triggerPercent}>
              {uiText(value.triggerPercent)}
              {uiText("% (não cabe nesta faixa)")}
            </option>
          )}
          {autoGridTriggerChoices(value.widthPercent, binStep).map((t) => (
            <option key={t} value={t}>
              {uiText(t)}%
            </option>
          ))}
        </select>
        <small>
          {uiText("Em preço: rebalanceia quando o preço")}{" "}
          {uiText(autoGridTriggerLabel(value))}
          {uiText(
            ". Cada rebalanceamento recomeça a conta a partir do preço dele.",
          )}
        </small>
        {minTrigger !== undefined && minTrigger > 1 && (
          <small role="note">
            {uiText("Neste passo (")}
            {binStep}
            {uiText(") o menor gatilho é")} {uiText(minTrigger)}
            {uiText("%: abaixo disso ele valeria menos de")}{" "}
            {uiText(AUTO_GRID_TRIGGER_MIN_BINS)} {uiText("bins.")}
          </small>
        )}
        {autoGridNoSmallTrigger(binStep) && (
          <small role="note">
            {uiText("Neste passo (")}
            {binStep}
            {uiText(") nenhum gatilho de 1% a 4% vale")}{" "}
            {uiText(AUTO_GRID_TRIGGER_MIN_BINS)}{" "}
            {uiText(
              "bins: a lista começa em 5%, que você escolhe por sua conta.",
            )}
          </small>
        )}
        {equalBins && <WarnNote>{uiText(equalBins)}</WarnNote>}
        {caveat && <WarnNote>{uiText(caveat)}</WarnNote>}
        <small role="note">
          {uiText(
            autoGridCostEstimateText(
              value,
              priorityFeeLamports,
              binStep && value.widthPercent > 0 && value.widthPercent < 100
                ? autoGridBlockCount(autoGridTotalBins(value, binStep))
                : 1,
              tipLamports,
            ),
          )}
        </small>
      </label>
      <label className="field-label">
        {uiText("Refazer a faixa acima do topo (%)")}
        <input
          type="number"
          inputMode="decimal"
          min={AUTO_GRID_REBUILD_PERCENT_MIN}
          max={AUTO_GRID_REBUILD_PERCENT_MAX}
          step={0.5}
          value={value.rebuildAbovePercent}
          disabled={disabled}
          onChange={(e) => set({ rebuildAbovePercent: Number(e.target.value) })}
        />
      </label>
      <label className="field-label">
        {uiText("… ou após minutos acima do topo")}
        <input
          type="number"
          inputMode="numeric"
          min={0}
          max={AUTO_GRID_REBUILD_MINUTES_MAX}
          step={1}
          value={value.rebuildAboveMinutes}
          disabled={disabled}
          onChange={(e) =>
            set({ rebuildAboveMinutes: Math.round(Number(e.target.value)) })
          }
        />
        <small>{uiText("0 desliga a regra dos minutos")}</small>
        {rebuild && <WarnNote>{uiText(rebuild)}.</WarnNote>}
      </label>
      <label className="field-label">
        {uiText("Formato")}
        <select
          value={shape}
          disabled={disabled}
          onChange={(e) =>
            set({
              shape:
                e.target.value === "bidask-spot" ? "bidask-spot" : undefined,
            })
          }
        >
          {AUTO_GRID_SHAPES.map((s) => (
            <option key={s} value={s}>
              {uiText(AUTO_GRID_SHAPE_LABELS[s])}
              {s === "bidask-spot" ? " (50/50)" : ""}
            </option>
          ))}
        </select>
        <small>{uiText(AUTO_GRID_SHAPE_NOTES[shape])}</small>
      </label>
    </>
  );
}
