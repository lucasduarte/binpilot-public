"use client";

import { uiText } from "@/lib/i18n";
import type { Operation } from "@/lib/types";
import { decimalAmount } from "@/lib/decimal-input";
import { DecimalTextInput, decimalFieldValue } from "./decimal-field";

export const ZAP_IMPACT_LIMITS = { min: 0, max: 100 };
export const ZAP_MINIMUM_LIMITS = { min: 0 };
/** Zap Out limits as typed ("1,5" or "1.5"): an empty impact leaves the
 * engine default (3%), an empty minimum the quote's own minimum; a
 * malformed value is an error, never 0. */
export function zapOutLimits(impact: string, minimum: string) {
  const maxImpact = decimalFieldValue(impact, ZAP_IMPACT_LIMITS);
  const min = decimalFieldValue(minimum, ZAP_MINIMUM_LIMITS);
  return {
    error: maxImpact.error || min.error,
    request: {
      ...(maxImpact.value !== undefined
        ? { zapMaxPriceImpactBps: Math.round(maxImpact.value * 100) }
        : {}),
      zapMinOutputSol:
        min.value !== undefined && !min.error
          ? decimalAmount(minimum)
          : undefined,
    },
  };
}

export function remainingExitReviewRequest(
  operation: Operation,
  maxImpactPercent: string,
  minimumSol: string,
) {
  return {
    ...zapOutLimits(maxImpactPercent, minimumSol).request,
    ...(operation.input.exitRuleId ? { takeManualControl: true } : {}),
  };
}

export function RemainingExitReview({
  operation,
  busy,
  maxImpactPercent,
  minimumSol,
  onImpactChange,
  onMinimumChange,
  onReview,
}: {
  operation: Operation;
  busy: boolean;
  maxImpactPercent: string;
  minimumSol: string;
  onImpactChange: (value: string) => void;
  onMinimumChange: (value: string) => void;
  onReview: (
    limits: ReturnType<typeof remainingExitReviewRequest>,
  ) => Promise<void>;
}) {
  if (
    !operation.input.zapOut ||
    operation.input.action !== "close" ||
    operation.status !== "completed" ||
    operation.zapOut?.state === "completed" ||
    operation.cancelledAt
  )
    return null;
  const automatic = !!operation.input.exitRuleId;
  const invalid = !!zapOutLimits(maxImpactPercent, minimumSol).error;
  return (
    <details
      className="pnl-accounting"
      open={automatic || !operation.exitPreview}
    >
      <summary>{uiText("Revisar limites das conversões restantes")}</summary>
      {automatic && (
        <p className="notice amber">
          {uiText(
            "Assumir a conversão pausa a automação; o TP/SL será desativado. Nenhuma conversão será enviada agora.",
          )}
        </p>
      )}
      <div className="form-grid exit-protection-fields">
        <label className="field-label">
          {uiText("Impacto máximo (%)")}
          <DecimalTextInput
            {...ZAP_IMPACT_LIMITS}
            placeholder="3"
            disabled={busy}
            value={maxImpactPercent}
            onChange={onImpactChange}
          />
        </label>
        <label className="field-label">
          {uiText("Mínimo restante em")}{" "}
          {(operation.quote ?? operation.input.quote) === "USDC"
            ? uiText("USDC")
            : uiText("SOL")}
          <DecimalTextInput
            {...ZAP_MINIMUM_LIMITS}
            disabled={busy}
            placeholder={uiText("Usar a nova cotação")}
            value={minimumSol}
            onChange={onMinimumChange}
          />
        </label>
      </div>
      <button
        className="button small"
        disabled={busy || invalid}
        onClick={() =>
          void onReview(
            remainingExitReviewRequest(operation, maxImpactPercent, minimumSol),
          )
        }
      >
        {automatic
          ? uiText("Assumir conversão manual")
          : uiText("Calcular nova revisão")}
      </button>
      <p>{uiText("Retomar Zap Out autoriza uma nova execução explícita.")}</p>
    </details>
  );
}
