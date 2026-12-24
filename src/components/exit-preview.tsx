import { uiText } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { formatNumber } from "@/lib/display-format";
import { fmtQuoteAmount } from "@/lib/quote";
import type { ExitPreview as ExitPreviewData } from "@/lib/types";
import { TokenLabel, CurrencyMark } from "./token-avatar";
import { DecimalTextInput } from "./decimal-field";
import { ZAP_IMPACT_LIMITS, ZAP_MINIMUM_LIMITS } from "./remaining-exit-review";

/** The limits typed for a position's Zap Out, named where they apply: the
 * sale in steps takes the impact on its first attempt only and has no
 * minimum (zap-out); only the atomic Zap Out is bound by the minimum. */
export function ZapOutLimitFields({
  impact,
  minimum,
  onImpactChange,
  onMinimumChange,
  dollar = false,
}: {
  impact: string;
  minimum: string;
  onImpactChange: (value: string) => void;
  onMinimumChange: (value: string) => void;
  /** A dollar-world Zap Out: the minimum is written in USDC (US$). */
  dollar?: boolean;
}) {
  return (
    <div className="form-grid exit-protection-fields">
      <label className="field-label">
        {uiText("Impacto máximo na 1ª tentativa (%)")}
        <DecimalTextInput
          {...ZAP_IMPACT_LIMITS}
          placeholder="3"
          value={impact}
          onChange={onImpactChange}
        />
      </label>
      <label className="field-label">
        {dollar
          ? uiText("Mínimo em USDC (USD)")
          : uiText("Mínimo em SOL (só no Zap Out atômico)")}
        <DecimalTextInput
          {...ZAP_MINIMUM_LIMITS}
          placeholder={uiText("Usar o mínimo da cotação")}
          value={minimum}
          onChange={onMinimumChange}
        />
      </label>
    </div>
  );
}

const solText = (value: string) =>
  formatNumber(Number(value), { maximumFractionDigits: 9 });
export function ExitPreview({
  preview,
  sellsAnyway = false,
  hidden = false,
}: {
  preview: ExitPreviewData;
  /** Privacy mode ("Ocultar saldos"): every SOL amount is veiled. */
  hidden?: boolean;
  /** The exit sells in steps: a token without a route inside the limits now
   * is sold after the withdrawal with wider limits, not kept. */
  sellsAnyway?: boolean;
}) {
  const sol = (value: string) => (hidden ? "••••••" : solText(value));
  const dollar = preview.quote === "USDC";
  const usd = (value: string) =>
    hidden ? "••••••" : fmtQuoteAmount("USDC", Number(value));
  return (
    <div
      className="notice"
      aria-label={uiText(`Prévia de saída para ${dollar ? "USDC" : "SOL"}`)}
    >
      <div style={{ width: "100%" }}>
        <strong>
          {preview.scope === "remaining"
            ? uiText("Prévia das conversões restantes")
            : uiText("Prévia de saída líquida")}
        </strong>
        <div className="review-grid" style={{ marginTop: 12 }}>
          <span>
            {uiText("Estimativa")}
            <strong>
              {dollar ? (
                uiText(usd(preview.expectedOutputSol))
              ) : (
                <>
                  <CurrencyMark currency="sol" />{" "}
                  {uiText(sol(preview.expectedOutputSol))} {uiText("SOL")}
                </>
              )}
            </strong>
          </span>
          <span>
            {uiText("Mínimo cotado")}
            <strong>
              {dollar ? (
                uiText(usd(preview.minimumOutputSol))
              ) : (
                <>
                  <CurrencyMark currency="sol" />{" "}
                  {uiText(sol(preview.minimumOutputSol))} {uiText("SOL")}
                </>
              )}
            </strong>
          </span>
          <span>
            {uiText("Reserva estimada de taxas")}
            <strong>
              <CurrencyMark currency="sol" />{" "}
              {uiText(sol(preview.estimatedNetworkFeeSol))} {uiText("SOL")}
            </strong>
          </span>
        </div>
        {preview.tokens.map((token) => (
          <p key={token.mint} style={{ margin: "8px 0" }}>
            <strong>
              <TokenLabel token={token} />
            </strong>
            {" · "}
            {token.status === "kept"
              ? // Withdrawn and left unsold: the owner's "Não vender" as it
                // was written on this plan, or a claim's small value.
                uiText(`fica na carteira (${token.reason || "não vendido"})`)
              : token.status === "blocked"
                ? uiText(token.reason || "Sem rota executável")
                : uiText(
                    `${dollar ? usd(token.expectedOutputSol || "0") : `${sol(token.expectedOutputSol || "0")} SOL`}${token.priceImpactPercent === undefined ? "" : ` · impacto ${formatNumber(Math.abs(token.priceImpactPercent), { maximumFractionDigits: 2 })}%`}`,
                  )}
          </p>
        ))}
        <small>
          {preview.scope === "remaining"
            ? uiText("Somente tokens ainda não convertidos.")
            : uiText("Capital, taxas e recompensas · sem aluguel.")}{" "}
          {preview.blockedTokens > 0
            ? sellsAnyway
              ? uiText(
                  `${countOf(preview.blockedTokens, "token", "tokens")} sem rota dentro dos limites agora: a venda acontece depois da retirada, com tolerância e impacto maiores, até vender.`,
                )
              : uiText(
                  `${countOf(preview.blockedTokens, "token preservado", "tokens preservados")} sem rota dentro dos limites.`,
                )
            : ""}{" "}
          {preview.tokens.some((token) => token.keptByOwner)
            ? uiText(
                `Token marcado para não vender: a liquidez é retirada e ele fica na carteira, fora da estimativa em ${dollar ? "USDC" : "SOL"}. `,
              )
            : ""}
          {uiText("Novas tentativas podem consumir taxas adicionais.")}
        </small>
      </div>
    </div>
  );
}
