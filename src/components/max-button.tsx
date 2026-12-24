"use client";
import Decimal from "decimal.js";
import { uiText } from "@/lib/i18n";
import type { MaxAmount } from "./max-amount";

/** The "Máx" beside an amount of the capital step: fills the field with the
 * largest usable amount (max-amount.ts). Disabled while the balance is
 * unknown, when nothing is usable, and in the hidden-values mode (it would
 * write the balance in the field). When the per-opening cap was used, a note
 * says so while the field holds it. */
export function MaxButton({
  max,
  value,
  onChange,
  disabled,
  hidden,
  title,
  unknownTitle = "Saldo ainda não lido",
  half,
}: {
  max: MaxAmount;
  value: string;
  onChange: (text: string) => void;
  disabled?: boolean;
  hidden?: boolean;
  title: string;
  unknownTitle?: string;
  /** Also offer "Metade": half of the same largest amount, in this many
   * decimals (the token's: one more is refused at the send). */
  half?: number;
}) {
  const usable = max.kind === "ok" && Number(max.amount) > 0;
  return (
    <>
      {half !== undefined && (
        <button
          type="button"
          className="button small"
          disabled={disabled || hidden || !usable}
          title={
            hidden
              ? uiText(
                  "Desligue o modo oculto para usar a metade (ela escreve no campo)",
                )
              : usable
                ? uiText("Metade do máximo")
                : max.kind === "unknown"
                  ? uiText(unknownTitle)
                  : uiText("Nada disponível para depositar")
          }
          onClick={() => usable && onChange(halfAmount(max.amount, half))}
        >
          {uiText("Metade")}
        </button>
      )}
      <button
        type="button"
        className="button small"
        disabled={disabled || hidden || !usable}
        title={
          hidden
            ? uiText(
                "Desligue o modo oculto para usar o máx (ele escreve o saldo no campo)",
              )
            : max.kind === "unknown"
              ? uiText(unknownTitle)
              : !usable
                ? uiText("Nada disponível para depositar")
                : max.capped
                  ? uiText(max.note)
                  : uiText(title)
        }
        onClick={() => usable && onChange(max.amount)}
      >
        {uiText("Máx")}
      </button>
      {max.kind === "ok" && max.capped && value === max.amount && (
        <small className="muted amount-max-note" role="note">
          {uiText(max.note)}
        </small>
      )}
    </>
  );
}

/** Half of a decimal amount, rounded down to `decimals`, without trailing
 * zeros. */
export function halfAmount(amount: string, decimals: number) {
  return new Decimal(amount)
    .div(2)
    .toDecimalPlaces(decimals, Decimal.ROUND_DOWN)
    .toFixed();
}
