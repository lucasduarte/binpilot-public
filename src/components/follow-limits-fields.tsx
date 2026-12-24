"use client";
import { uiText } from "@/lib/i18n";
import type { FollowLimits } from "@/lib/types";
import type { Quote } from "@/lib/quote";
import {
  FOLLOW_EXPAND_MAX_GROWTH_BINS,
  FOLLOW_EXPANDER_MAX_BINS,
  FOLLOW_EXPANDER_MIN_BINS,
  followExpanderWidthError,
} from "@/lib/range-follow-policy";
import {
  sameFollowExpander,
  storedFollowLimits,
} from "@/lib/range-follow-budget";

/** Empty input clears an optional guard (undefined = off). */
const optionalNumber = (text: string) =>
  text.trim() === "" || !Number.isFinite(Number(text))
    ? undefined
    : Number(text);
/** "Largura máxima" a newly turned-on expander starts with: the widest one
 * move still rebalances in one transaction. */
export const FOLLOW_EXPANDER_DEFAULT_BINS = FOLLOW_EXPANDER_MAX_BINS;
/** The limits without the expander (off: neither field is sent). */
const withoutExpander = (limits: FollowLimits): FollowLimits => {
  const { expanderMaxBins: _max, expanderAtMax: _atMax, ...rest } = limits;
  void _max;
  void _atMax;
  return rest;
};
/** Why the expander's maximum width cannot be saved (pt-BR), or undefined:
 * the same refusals as the engine's (followLimitsSchema, and the width of
 * the range it is saved for when it is known). The stored rule's own
 * expander handed back as it is (`stored`) is never refused: the engine
 * takes a maximum saved before the compute bound at the bound
 * (storedFollowLimits) and does not judge it against the width. */
export function followExpanderError(
  limits: FollowLimits,
  width?: number,
  stored?: FollowLimits,
) {
  if (sameFollowExpander(limits, stored)) return undefined;
  if (
    limits.expanderAtMax === undefined &&
    limits.expanderMaxBins === undefined
  )
    return undefined;
  const max = limits.expanderMaxBins;
  return max === undefined ||
    !Number.isSafeInteger(max) ||
    max < FOLLOW_EXPANDER_MIN_BINS ||
    max > FOLLOW_EXPANDER_MAX_BINS
    ? `Largura máxima: um número inteiro de ${FOLLOW_EXPANDER_MIN_BINS} a ${FOLLOW_EXPANDER_MAX_BINS} bins (mais que isso não cabe em uma transação).`
    : followExpanderWidthError(limits, width);
}

export function FollowLimitsFields({
  value,
  onChange,
  disabled = false,
  quote = "SOL",
  width,
  grid = false,
  stored,
}: {
  value: FollowLimits;
  onChange: (limits: FollowLimits) => void;
  disabled?: boolean;
  /** The pool's world. A dollar-world rule reads its price ceiling in US$ per
   * token (`maxPriceQuote`) and never writes `maxPriceSol`; the daily budget
   * stays in SOL (network costs are SOL in both worlds). */
  quote?: Quote;
  /** Bins of the range the limits are for (the position, or the opening's
   * plan), when known: the expander's maximum must be above it. */
  width?: number;
  /** An Auto Grid's rule: its range is the grid's own, so the
   * expander does not apply and is not offered. */
  grid?: boolean;
  /** The limits the rule has stored: its own expander, unchanged, is not
   * refused (a maximum from before the compute bound is said instead). */
  stored?: FollowLimits;
}) {
  // On while either field is set (a cleared width stays on, to be fixed).
  const expander =
    !grid &&
    (value.expanderMaxBins !== undefined || value.expanderAtMax !== undefined);
  const expanderError = grid
    ? undefined
    : followExpanderError(value, width, stored);
  const storedNote = sameFollowExpander(value, stored)
    ? storedFollowLimits(value).note
    : undefined;
  return (
    <fieldset className="follow-limits" disabled={disabled}>
      <legend>{uiText("Limites do acompanhamento")}</legend>
      <div className="follow-limits-grid">
        <label>
          {uiText("Máximo de movimentos")}
          <input
            type="number"
            min={1}
            max={100}
            value={value.maxMoves}
            onChange={(e) =>
              onChange({ ...value, maxMoves: Number(e.target.value) })
            }
          />
        </label>
        <label>
          {uiText("Orçamento diário · SOL")}
          <input
            type="number"
            min="0.000001"
            max="10"
            step="any"
            value={value.dailyBudgetSol}
            onChange={(e) =>
              onChange({ ...value, dailyBudgetSol: e.target.value })
            }
          />
        </label>
        <label>
          {uiText("Válido por")}
          <select
            value={value.durationMinutes}
            onChange={(e) =>
              onChange({ ...value, durationMinutes: Number(e.target.value) })
            }
          >
            <option value={60}>{uiText("1 hora")}</option>
            <option value={360}>{uiText("6 horas")}</option>
            <option value={1440}>{uiText("24 horas")}</option>
            <option value={4320}>{uiText("3 dias")}</option>
            <option value={10080}>{uiText("7 dias")}</option>
          </select>
        </label>
        {quote === "USDC" ? (
          <label>
            {uiText("Preço máximo · USD/token")}
            <input
              type="number"
              min="0"
              step="any"
              placeholder={uiText("Sem teto de preço")}
              value={value.maxPriceQuote || ""}
              onChange={(e) => {
                const { maxPriceSol: _sol, ...rest } = value;
                void _sol;
                onChange({
                  ...rest,
                  maxPriceQuote: e.target.value || undefined,
                });
              }}
            />
          </label>
        ) : (
          <label>
            {uiText("Preço máximo · SOL/token")}
            <input
              type="number"
              min="0"
              step="any"
              placeholder={uiText("Sem teto de preço")}
              value={value.maxPriceSol || ""}
              onChange={(e) =>
                onChange({ ...value, maxPriceSol: e.target.value || undefined })
              }
            />
          </label>
        )}
      </div>
      <small>{uiText("Por posição · renova à meia-noite de São Paulo.")}</small>
      <div className="follow-limits-grid follow-guards">
        <label>
          {uiText("Esperar na zona · segundos")}
          <input
            type="number"
            min={0}
            max={3600}
            step={1}
            placeholder={uiText("0 · move na hora")}
            value={value.dwellSeconds ?? ""}
            onChange={(e) =>
              onChange({
                ...value,
                dwellSeconds: optionalNumber(e.target.value),
              })
            }
          />
        </label>
        <label>
          {uiText("Movimentos por pool · 24 h")}
          <input
            type="number"
            min={1}
            max={100}
            step={1}
            placeholder={uiText("Sem limite extra")}
            value={value.maxMovesPerPool24h ?? ""}
            onChange={(e) =>
              onChange({
                ...value,
                maxMovesPerPool24h: optionalNumber(e.target.value),
              })
            }
          />
        </label>
        <label>
          {uiText("Custo máximo · horas de taxas")}
          <input
            type="number"
            min={0.5}
            max={168}
            step="any"
            placeholder={uiText("Desligado")}
            value={value.costGateHours ?? ""}
            onChange={(e) =>
              onChange({
                ...value,
                costGateHours: optionalNumber(e.target.value),
              })
            }
          />
        </label>
      </div>
      <small>
        {uiText(
          "Custo máximo: adia se os custos superam as taxas esperadas (taxas da pool em 24 h × fatia da posição). Saídas nunca são bloqueadas por custo.",
        )}
      </small>
      {!grid && (
        <label className="range-follow-opt-in">
          <input
            type="checkbox"
            checked={expander}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? {
                      ...value,
                      expanderMaxBins: FOLLOW_EXPANDER_DEFAULT_BINS,
                      expanderAtMax: "shift",
                    }
                  : withoutExpander(value),
              )
            }
          />
          <span>
            <strong>{uiText("Modo expander")}</strong>
            <small>
              {uiText(
                "Em vez de deslocar a faixa, alarga a faixa até perto do preço mantendo o piso, e espalha a liquidez na faixa maior com a mesma distribuição. Cada movimento acrescenta até",
              )}{" "}
              {uiText(FOLLOW_EXPAND_MAX_GROWTH_BINS)}{" "}
              {uiText("bins e paga o aluguel da posição maior, até")}{" "}
              {uiText(FOLLOW_EXPANDER_MAX_BINS)}{" "}
              {uiText(
                "bins (o que um movimento rebalanceia em uma transação). Vale os mesmos limites e proteções acima.",
              )}
            </small>
          </span>
        </label>
      )}
      {expander && (
        <div className="follow-limits-grid follow-guards">
          <label>
            {uiText("Largura máxima · bins")}
            <input
              type="number"
              min={FOLLOW_EXPANDER_MIN_BINS}
              max={FOLLOW_EXPANDER_MAX_BINS}
              step={1}
              aria-invalid={!!expanderError}
              value={value.expanderMaxBins ?? ""}
              onChange={(e) =>
                onChange({
                  ...value,
                  expanderMaxBins: optionalNumber(e.target.value),
                })
              }
            />
          </label>
          <label>
            {uiText("Na largura máxima")}
            <select
              value={value.expanderAtMax ?? "shift"}
              onChange={(e) =>
                onChange({
                  ...value,
                  expanderAtMax: e.target.value === "stop" ? "stop" : "shift",
                })
              }
            >
              <option value="shift">{uiText("Mover a faixa (padrão)")}</option>
              <option value="stop">{uiText("Parar de acompanhar")}</option>
            </select>
          </label>
        </div>
      )}
      {expander && (
        <small role={expanderError ? "alert" : undefined}>
          {uiText(
            expanderError ??
              storedNote ??
              `Ao chegar a ${value.expanderMaxBins} bins: ${value.expanderAtMax === "stop" ? "pausa o acompanhamento, sem mover." : "volta a mover a faixa como sem o expander, nessa largura."}`,
          )}
        </small>
      )}
    </fieldset>
  );
}
