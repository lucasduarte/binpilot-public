import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import type { Operation } from "@/lib/types";
import { strategyLabels } from "@/lib/strategies";
import { cardPrice } from "@/lib/card-format";
import { TokenAmount, TokenLabel, CurrencyMark } from "./token-avatar";
import { claimSaleRows, isClaimSale } from "@/lib/claim-sale";
import { saleLadderReview } from "@/lib/sale-ladder";
import {
  OPENING_TOLERANCE_BINS,
  openingTolerance,
  toleranceLabel,
} from "@/lib/opening-tolerance";
import { openingCheckLines, openingRiskLines } from "@/lib/opening-checks";
import { OpeningCheckNotes } from "./opening-checks";
import { fmtQuoteAmount } from "@/lib/quote";

/** Review only: never derives an amount to submit from a formatted value. */
export function OperationReviewSummary({
  operation: op,
  hidden = false,
  received,
  chosenSlippageBps,
  solUsd,
}: {
  operation: Operation;
  hidden?: boolean;
  /** The verified SOL price (US$ per SOL): in the dollar world it puts "≈
   * US$" next to the SOL costs (fees, rent, tips are SOL in both worlds).
   * Absent: the SOL text alone. */
  solUsd?: number;
  /** "Coletar + vender": net SOL its claim and sales brought. */
  received?: number;
  /** The slippage of the settings (bps): said next to a deposit's
   * tolerance when the plan was raised above it (opening-tolerance.ts). */
  chosenSlippageBps?: number;
}) {
  const d = op.details;
  const deposit = op.input.action === "open" || op.input.action === "add";
  const fmt = (value: number) =>
    formatNumber(value, { maximumFractionDigits: 9 });
  const amount = (value: string | number | boolean | undefined) =>
    hidden ? "••••••" : String(value ?? "0");
  const dollar = op.quote === "USDC" || op.input.quote === "USDC";
  const monetary = (value: number, rough = false) =>
    hidden
      ? "••••••"
      : `${rough ? formatNumber(value, { maximumFractionDigits: value >= 0.001 ? 4 : 6 }) : fmt(value)} SOL${dollar && solUsd && solUsd > 0 ? ` (≈ ${fmtQuoteAmount("USDC", value * solUsd)})` : ""}`;
  const strategy = op.input.strategy;
  // Known for plans built since the tolerance is shown in bins.
  const depositBinStep =
    deposit && Number(d.binStep) > 0 ? Number(d.binStep) : 0;
  // Only when this plan's tolerance is the minimum that replaced the
  // slippage of the settings (not, say, a retry with a larger slippage).
  const raised =
    depositBinStep > 0 && chosenSlippageBps !== undefined
      ? openingTolerance(chosenSlippageBps, depositBinStep)
      : undefined;
  const raisedFrom =
    raised?.raised && raised.bps === op.input.slippageBps
      ? raised.chosenBps
      : undefined;
  // A reviewed remainder is bound by the limits of its own review.
  const zapExit =
    op.input.action === "close" &&
    !!op.input.zapOut &&
    op.exitPreview?.scope !== "remaining";
  const atomic = d.atomicZap === true;
  // The cost line: network fees (once simulated) + tips, summed in
  // lamports. The account rent is the position's own (execution-build-open:
  // back on its close), so it is a reserve beside the cost, never in it.
  // Each part stays exact in the details.
  const feeLamports =
    op.steps.length && op.steps.every((step) => step.feeLamports > 0)
      ? op.steps.reduce((total, step) => total + step.feeLamports, 0)
      : undefined;
  const knownLamports =
    (feeLamports ?? 0) +
    (Number(d.tipTotalLamports) > 0 ? Number(d.tipTotalLamports) : 0);
  const reserveSol =
    Number(d.rentEstimateSol) > 0 ? Number(d.rentEstimateSol) : 0;
  const costs = {
    feeLamports,
    text:
      feeLamports !== undefined
        ? monetary(knownLamports / 1e9, true)
        : knownLamports > 0
          ? `${monetary(knownLamports / 1e9, true)} + rede a estimar`
          : "rede a estimar na simulação",
  };
  return (
    <section
      className="operation-review-summary"
      aria-label={uiText("Resumo da operação")}
    >
      {deposit ? (
        <>
          <small>{uiText("Você deposita")}</small>
          <div className="review-deposit">
            <strong>
              <TokenAmount
                token={{
                  mint: String(d.tokenX || op.input.tokenX || ""),
                  symbol: String(d.symbolX || "Token X"),
                }}
              >
                {uiText(amount(d.amountX ?? op.input.amountX))}{" "}
                {d.symbolX || "Token X"}
              </TokenAmount>
            </strong>
            <span>+</span>
            <strong>
              <TokenAmount
                token={{
                  mint: String(d.tokenY || op.input.tokenY || ""),
                  symbol: String(d.symbolY || "Token Y"),
                }}
              >
                {uiText(amount(d.amountY ?? op.input.amountY))}{" "}
                {d.symbolY || "Token Y"}
              </TokenAmount>
            </strong>
          </div>
          <p>
            {String(d.name || uiText("Pool selecionada"))}
            {strategy ? uiText(` · ${strategyLabels[strategy]}`) : ""}
          </p>
          {/* What the review said when the plan was built. */}
          <OpeningCheckNotes
            lines={[
              ...openingCheckLines(d, Date.parse(op.createdAt)),
              ...openingRiskLines(op),
            ]}
          />
        </>
      ) : (
        <p className="review-action-description">
          {hidden ? uiText("Valores ocultos.") : uiText(op.summary)}
        </p>
      )}
      {isClaimSale(op) && (
        <ClaimSaleLines operation={op} hidden={hidden} received={received} />
      )}
      <dl className="review-key-facts">
        {/* Under "Você deposita": the range, then the one cost line. */}
        {d.minPrice !== undefined && d.maxPrice !== undefined && (
          <div>
            <dt>{uiText("Faixa de preço")}</dt>
            <dd>
              {uiText(cardPrice(Number(d.minPrice)))} →{" "}
              {uiText(cardPrice(Number(d.maxPrice)))}
              {d.symbolX && d.symbolY
                ? uiText(` ${d.symbolY}/${d.symbolX}`)
                : ""}
            </dd>
          </div>
        )}
        {dollar && (
          <div>
            <dt>{uiText("Moeda")}</dt>
            <dd>
              {uiText(
                "USDC (US$) · taxas, aluguel e gorjetas são pagos em SOL",
              )}
            </dd>
          </div>
        )}
        {d.minimumOutput !== undefined && (
          <div>
            <dt>{uiText("Mínimo recebido")}</dt>
            <dd>{uiText(amount(d.minimumOutput))}</dd>
          </div>
        )}
        <div>
          <dt>{uiText("Tolerância de preço")}</dt>
          <dd>
            {depositBinStep
              ? // A deposit: how many bins the price may move, and the
                // percentage that gives them at this bin step.
                uiText(
                  toleranceLabel(
                    op.input.slippageBps,
                    depositBinStep,
                    (bps) => `${fmt(bps / 100)}%`,
                  ),
                )
              : uiText(`${fmt(op.input.slippageBps / 100)}%`)}
          </dd>
        </div>
        {raisedFrom !== undefined && (
          <div>
            <dt>{uiText("Sua tolerância")}</dt>
            <dd>
              {uiText(
                toleranceLabel(
                  raisedFrom,
                  depositBinStep,
                  (bps) => `${fmt(bps / 100)}%`,
                ),
              )}{" "}
              {uiText("neste bin step: usado o mínimo de")}{" "}
              {uiText(OPENING_TOLERANCE_BINS)} {uiText("bins")}
            </dd>
          </div>
        )}
        {/* The limits of a position's Zap Out where they apply: the atomic
            one is a single transaction bound by its minimum; the sale in
            steps takes the typed impact on its first attempt only and then
            widens until the tokens are sold (zap-out, protective-sale). */}
        {zapExit && op.input.zapMaxPriceImpactBps !== undefined && (
          <div>
            <dt>
              {atomic
                ? uiText("Impacto máximo")
                : uiText("Impacto máximo na 1ª tentativa")}
            </dt>
            <dd>{uiText(fmt(op.input.zapMaxPriceImpactBps / 100))}%</dd>
          </div>
        )}
        {zapExit && atomic && op.input.zapMinOutputSol !== undefined && (
          <div>
            <dt>
              <CurrencyMark currency="sol" /> {uiText("Mínimo em SOL")}
            </dt>
            <dd>{uiText(monetary(Number(op.input.zapMinOutputSol)))}</dd>
          </div>
        )}
        {/* A dollar-world sale: its minimum is in US$ (the atomic Zap Out,
            the only one bound by a SOL minimum, never happens there). */}
        {zapExit && dollar && op.input.zapMinOutputSol !== undefined && (
          <div>
            <dt>
              <CurrencyMark currency="usd" /> {uiText("Mínimo em USDC")}
            </dt>
            <dd>
              {hidden
                ? "••••••"
                : uiText(
                    fmtQuoteAmount("USDC", Number(op.input.zapMinOutputSol)),
                  )}
            </dd>
          </div>
        )}
        {zapExit && !atomic && (
          <div>
            <dt>{uiText("Se o preço cair ou faltar liquidez")}</dt>
            <dd>
              {uiText(
                saleLadderReview(
                  Number(d.exitMaxSlippageBps) || undefined,
                  op.input.slippageBps,
                  dollar ? "USDC" : "SOL",
                ),
              )}
            </dd>
          </div>
        )}
      </dl>
      {/* The costs in one line; their parts open under it (the exact
          figures, as before). */}
      <details className="review-costs">
        <summary>
          <span>
            <CurrencyMark currency="sol" /> {uiText("Custos estimados")}{" "}
            <strong>{uiText(costs.text)}</strong>
          </span>
          {reserveSol > 0 && (
            <small>
              + {uiText(monetary(reserveSol, true))}{" "}
              {uiText("de reserva (volta ao fechar)")}
            </small>
          )}
          <small>
            {uiText(op.steps.length)} {uiText("transaç")}
            {op.steps.length === 1 ? uiText("ão") : uiText("ões")}
          </small>
          <span
            className="review-costs-help"
            aria-label={uiText("Ver o detalhamento dos custos")}
          >
            ?
          </span>
        </summary>
        <dl className="review-key-facts">
          <div>
            <dt>
              <CurrencyMark currency="sol" /> {uiText("Taxa de rede estimada")}
            </dt>
            <dd>
              {costs.feeLamports !== undefined
                ? uiText(monetary(costs.feeLamports / 1e9))
                : uiText("A estimar na simulação")}
            </dd>
          </div>
          {Number(d.rentEstimateSol) > 0 && (
            <div>
              <dt>
                <CurrencyMark currency="sol" /> {uiText("Reserva para contas")}
              </dt>
              <dd>{uiText(monetary(Number(d.rentEstimateSol)))}</dd>
            </div>
          )}
          {!!d.tipTotalLamports && (
            <div>
              <dt>
                <CurrencyMark currency="sol" /> {uiText("Gorjetas totais")}
              </dt>
              <dd>
                {uiText(monetary(Number(d.tipTotalLamports) / 1e9))}
                {d.tipPerTransactionLamports !== undefined && (
                  <small>
                    {" "}
                    ·{" "}
                    {uiText(
                      monetary(Number(d.tipPerTransactionLamports) / 1e9),
                    )}
                    {uiText("/transação")}
                    {uiText(tipSourceLabel(String(d.tipSource ?? "")))}
                    {d.tipCapped === true && uiText(" · limitada ao teto")}
                    {d.tipMaxLamports !== undefined &&
                      uiText(
                        ` · renovações até ${monetary(Number(d.tipMaxLamports) / 1e9)}`,
                      )}
                  </small>
                )}
              </dd>
            </div>
          )}
          <div>
            <dt>
              <CurrencyMark currency="sol" />{" "}
              {uiText("Taxa de prioridade máx. / transação")}
            </dt>
            <dd>{uiText(monetary(op.input.priorityFeeLamports / 1e9))}</dd>
          </div>
        </dl>
        {dollar && deposit && (
          <small>
            {uiText("A carteira precisa manter ≥ 0.05 SOL depois")}{" "}
            {op.input.action === "add"
              ? uiText("do depósito")
              : uiText("da abertura")}
            .
          </small>
        )}
        <small>{uiText("Novas tentativas podem cobrar taxas de rede.")}</small>
      </details>
      {op.input.action === "create-pool" && (
        <p>{uiText("O depósito inicial é uma operação separada.")}</p>
      )}
    </section>
  );
}
/** Each collected token and what happens to it, in SOL (never lamports), or
 * in US$ in the dollar world. */
function ClaimSaleLines({
  operation: op,
  hidden,
  received,
}: {
  operation: Operation;
  hidden: boolean;
  received?: number;
}) {
  const rows = claimSaleRows(op);
  if (!rows.length) return null;
  const veil = (text: string) => (hidden ? "••••••" : text);
  // The amounts are in the sale's output unit: SOL, or US$ in the dollar
  // world (the preview carries the mark).
  const dollar =
    op.quote === "USDC" ||
    op.input.quote === "USDC" ||
    op.exitPreview?.quote === "USDC";
  const sol = (value: string | number | undefined) =>
    dollar
      ? fmtQuoteAmount("USDC", Number(value ?? 0))
      : `${formatNumber(Number(value ?? 0), { maximumFractionDigits: 9 })} SOL`;
  const mark = dollar ? "usd" : "sol";
  return (
    <dl
      className="review-key-facts"
      aria-label={uiText(`Venda para ${dollar ? "USDC" : "SOL"}`)}
    >
      {rows.map((row) => (
        <div key={row.mint}>
          <dt>
            {uiText(
              veil(
                formatNumber(Number(row.amount), { maximumFractionDigits: 9 }),
              ),
            )}{" "}
            <TokenLabel token={row} />
          </dt>
          <dd>
            {row.kind === "sell"
              ? uiText(
                  veil(
                    `~${sol(row.expectedSol)} · mín. ${sol(row.minimumSol)}`,
                  ),
                )
              : row.kind === "sol"
                ? uiText(`fica em ${dollar ? "USDC" : "SOL"}`)
                : uiText(`fica na carteira (${row.reason})`)}
          </dd>
        </div>
      ))}
      <div>
        <dt>
          <CurrencyMark currency={mark} /> {uiText("Total estimado")}
        </dt>
        <dd>{uiText(veil(`≈ ${sol(op.exitPreview?.expectedOutputSol)}`))}</dd>
      </div>
      <div>
        <dt>
          <CurrencyMark currency={mark} /> {uiText("Mínimo aprovado")}
        </dt>
        <dd>{uiText(veil(sol(op.input.zapMinOutputSol)))}</dd>
      </div>
      <div>
        <dt>{uiText("Impacto máximo")}</dt>
        <dd>
          {formatNumber((op.input.zapMaxPriceImpactBps ?? 300) / 100, {
            maximumFractionDigits: 2,
          })}
          %
        </dd>
      </div>
      {received !== undefined && (
        <div>
          <dt>
            <CurrencyMark currency={mark} /> {uiText("Recebido")}
          </dt>
          <dd>{uiText(veil(`${received > 0 ? "+" : ""}${sol(received)}`))}</dd>
        </div>
      )}
    </dl>
  );
}
function tipSourceLabel(source: string) {
  if (["p50", "p75", "p95"].includes(source))
    return ` · percentil ${source.slice(1)} das gorjetas Jito recentes`;
  if (source === "fallback") return " · gorjeta mínima (mercado indisponível)";
  return "";
}
