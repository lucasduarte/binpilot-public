"use client";
import { uiText } from "@/lib/i18n";
import { Warning } from "@phosphor-icons/react";
import { QuoteAmountInput } from "./quote-amount-input";
import {
  ONLY_GRID,
  solFeeLines,
  USDC_ADD_COST_ESTIMATE_SOL,
  USDC_OPEN_COST_ESTIMATE_SOL,
  USDC_SOL_RESERVE_SOL,
} from "./usdc-ui";

export function DollarCapital({
  amount,
  onAmount,
  maxUsd,
  balance,
  walletSol,
  solUsd,
  disabled,
  hidden,
  mode = "open",
}: {
  amount: string;
  onAmount: (text: string) => void;
  /** Optional cap per position; undefined = no limit. */
  maxUsd?: number;
  /** The wallet's USDC in US$ (undefined while unknown). */
  balance?: number;
  /** The wallet's SOL (undefined while unknown). */
  walletSol?: number;
  /** The verified SOL price, for the "≈ US$" beside the SOL fees. */
  solUsd?: number;
  disabled?: boolean;
  /** The panel's hidden-values mode (the "Máx" stays off). */
  hidden?: boolean;
  /** "add": more USDC into a position that exists (the same field, balance
   * and SOL lines, said for an add). Absent: the opening. */
  mode?: "open" | "add";
}) {
  const add = mode === "add";
  const cost = add ? USDC_ADD_COST_ESTIMATE_SOL : USDC_OPEN_COST_ESTIMATE_SOL;
  const lines = solFeeLines(add ? cost : undefined, solUsd);
  const short =
    walletSol !== undefined && walletSol < USDC_SOL_RESERVE_SOL + cost;
  return (
    <div className="dollar-opening">
      <QuoteAmountInput
        value={amount}
        onChange={onAmount}
        maxUsd={maxUsd}
        balance={balance}
        disabled={disabled}
        hidden={hidden}
      />
      <small className="muted">{uiText(lines.fees)}</small>
      <small className={short ? "amber-text" : "muted"}>
        {uiText(lines.reserve)}
        {walletSol !== undefined &&
          uiText(
            ` (agora: ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(walletSol)} SOL)`,
          )}
      </small>
      <small className="muted">
        {add
          ? uiText(
              "Entra só USDC, nos bins do preço para baixo, na faixa que a posição já tem. Se a posição tem Auto Grid, ele continua, com o valor somado ao capital.",
            )
          : uiText("Sem TP/SL, Zap Out nem taxas ao sair por cima.")}{" "}
        {uiText(ONLY_GRID)}
      </small>
    </div>
  );
}

/** Why a dollar pool is not opened (the world or its grid is off, or the
 * token looks like a stablecoin), in the wizard's error banner. */
export function DollarRefusal({ message }: { message: string }) {
  return (
    <div className="error-banner" role="alert">
      <Warning size={18} />
      <span>{uiText(message)}</span>
    </div>
  );
}
