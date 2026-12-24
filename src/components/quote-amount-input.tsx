"use client";
import { uiText } from "@/lib/i18n";
import { fmtQuoteAmount } from "@/lib/quote";
import { DecimalTextInput } from "./decimal-field";
import { MaxButton } from "./max-button";
import { maxUsdcAmount } from "./max-amount";
import { quoteAmountProblem } from "./usdc-ui";

/** The dollar opening's amount: US$ typed as a decimal (comma or dot, at most
 * 6 decimals — USDC's), with the wallet's USDC balance and the per-position
 * cap beside it, and a "Máx" that fills the whole balance (at most the cap).
 * The text stays as typed; the caller parses it with `decimalAmount` when it
 * builds the plan. */
export function QuoteAmountInput({
  value,
  onChange,
  maxUsd,
  balance,
  disabled,
  hidden,
  ariaLabel = "Valor em dólar (USDC)",
}: {
  value: string;
  onChange: (text: string) => void;
  /** The owner's optional cap per position (`usdcWorldState().maxOpenUsd`);
   * undefined = no limit. */
  maxUsd?: number;
  /** The wallet's USDC balance in US$; undefined while unknown. */
  balance?: number;
  disabled?: boolean;
  /** The panel's hidden-values mode: "Máx" would write the balance. */
  hidden?: boolean;
  ariaLabel?: string;
}) {
  const problem = quoteAmountProblem(value, maxUsd);
  return (
    <div className="quote-amount-input">
      <label className="field-label">
        <span>{uiText("USD (USDC)")}</span>
        <span className="amount-max">
          <DecimalTextInput
            autoFocus
            aria-label={uiText(ariaLabel)}
            placeholder="0.00"
            disabled={disabled}
            value={value}
            onChange={onChange}
          />
          <MaxButton
            max={maxUsdcAmount(balance, maxUsd)}
            value={value}
            onChange={onChange}
            disabled={disabled}
            hidden={hidden}
            title={uiText("Todo o saldo USDC da carteira")}
            unknownTitle="Saldo USDC ainda não lido"
          />
        </span>
      </label>
      {problem && (
        <small className="field-error" role="alert">
          {uiText(problem)}
        </small>
      )}
      <small className="muted">
        {uiText("Saldo USDC da carteira:")}{" "}
        {balance === undefined
          ? uiText("indisponível")
          : uiText(fmtQuoteAmount("USDC", balance))}
        {maxUsd !== undefined &&
          uiText(` · limite por posição ${fmtQuoteAmount("USDC", maxUsd)}`)}
      </small>
    </div>
  );
}
