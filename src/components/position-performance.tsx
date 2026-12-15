"use client";
import { uiText } from "@/lib/i18n";
import type { Position } from "@/lib/types";
import { cardAmount, cardSol, type CardCurrency } from "@/lib/card-format";
import { yieldPercent } from "./positions-list";
import { fmtQuoteAmount } from "@/lib/quote";
import { positionWorld, quoteSigned } from "./usdc-ui";
import {
  compactPercent,
  shortDuration,
  formatNumber,
} from "@/lib/display-format";

const tone = (value?: number) =>
  value === undefined || !Number.isFinite(value) || value === 0
    ? ""
    : value < 0
      ? "negative"
      : "positive";
const methodText = {
  constant: "Capital de um único aporte, sem retiradas.",
  "time-weighted":
    "Capital médio ponderado no tempo pelos aportes e retiradas externos (tempo medido em slots).",
  net: "Estimado: aportes líquidos de retiradas sobre a idade da posição.",
} as const;

/** Compact, expandable performance row of the position card: fee APR, the
 * fees × price/IL split of the PnL and time in range. */
export function PositionPerformance({
  position: p,
  currency,
  hidden,
}: {
  position: Position;
  currency: CardCurrency;
  hidden: boolean;
}) {
  const perf = p.performance,
    presence = p.rangePresence;
  if (!perf && !presence) return null;
  // The dollar world has only its US$ side: the SOL column and the SOL halves
  // of the readings are not printed (never a "— SOL").
  const dollar = positionWorld(p) === "USDC";
  const money = (value: number | undefined, signed = false) =>
    dollar
      ? signed
        ? quoteSigned("USDC", value)
        : fmtQuoteAmount("USDC", value ?? NaN)
      : cardAmount(value, "usd", signed);
  const veil = (s: string) => (hidden ? "••••" : s);
  const apr = perf?.feeApr,
    split = perf?.decomposition;
  const key = currency === "usd" ? "Usd" : "Sol";
  const aprValue = apr?.[currency];
  const fees = split?.[`fees${key}`],
    price = split?.[`price${key}`];
  const percent = presence?.percent;
  const aprLabel = compactPercent(aprValue);
  // The whole result (fees + price/IL): in the position's own basis, SOL or
  // US$ in the dollar world, whatever the card's currency switch says.
  const whole = perf?.totalApr,
    day = perf?.totalEarned24h;
  const wholeValue = dollar ? whole?.usd : whole?.sol;
  const dayValue = dollar ? day?.usd : day?.sol;
  const dayGain = dollar ? day?.gainUsd : day?.gainSol;
  const wholeTitle =
    wholeValue === undefined
      ? whole?.reason
      : `Taxas + ganho ou perda de preço (inclui o que os reshapes realizaram), anualizado, em ${dollar ? "US$" : "SOL"}.${whole?.status === "estimated" && whole.reason ? ` ${whole.reason}` : ""}`;
  const reasonTitle = (reason?: string) => (reason ? reason : undefined);
  const rows = [
    ["Taxas e recompensas", split?.feesUsd, split?.feesSol, false],
    ["Preço/IL", split?.priceUsd, split?.priceSol, false],
    ["Variação dos tokens", split?.marketUsd, split?.marketSol, true],
    ["Perda impermanente", split?.impermanentUsd, split?.impermanentSol, true],
  ] as const;
  return (
    <details className="position-performance">
      <summary
        aria-label={uiText(
          "Desempenho: APR total, APR de taxas, taxas versus preço e tempo na faixa",
        )}
      >
        <span className="performance-title">{uiText("Desempenho")}</span>
        <span className="performance-reading" title={uiText(wholeTitle)}>
          <small>
            {uiText("APR total")}
            {whole?.status === "estimated" && wholeValue !== undefined
              ? uiText(" · estimado")
              : ""}
          </small>
          <b className={hidden ? "" : tone(wholeValue)}>
            {uiText(veil(compactPercent(wholeValue)))}
          </b>
        </span>
        <span
          className="performance-reading"
          title={uiText(
            reasonTitle(
              aprValue === undefined
                ? apr?.reason
                : apr?.status === "estimated"
                  ? apr.reason
                  : undefined,
            ),
          )}
        >
          <small>
            {uiText("APR de taxas")}
            {apr?.status === "estimated" && aprValue !== undefined
              ? uiText(" · estimado")
              : ""}
          </small>
          <b>{uiText(veil(aprLabel))}</b>
        </span>
        <span
          className="performance-reading"
          title={uiText(
            reasonTitle(fees === undefined ? split?.reason : undefined),
          )}
        >
          <small>{uiText("Taxas")}</small>
          <b className={hidden ? "" : tone(fees)}>
            {uiText(
              veil(
                dollar
                  ? quoteSigned("USDC", fees)
                  : cardAmount(fees, currency, true),
              ),
            )}
          </b>
        </span>
        <span
          className="performance-reading"
          title={uiText(
            reasonTitle(price === undefined ? split?.reason : undefined),
          )}
        >
          <small>{uiText("Preço/IL")}</small>
          <b className={hidden ? "" : tone(price)}>
            {uiText(
              veil(
                dollar
                  ? quoteSigned("USDC", price)
                  : cardAmount(price, currency, true),
              ),
            )}
          </b>
        </span>
        <span
          className="performance-reading"
          title={
            percent === undefined
              ? uiText("Coletando amostras a cada leitura das posições.")
              : uiText(
                  `${shortDuration(presence?.observedMs)} observados nos últimos 7 dias`,
                )
          }
        >
          <small>{uiText("Na faixa · 7d")}</small>
          <b>{uiText(compactPercent(percent))}</b>
        </span>
      </summary>
      <div className="performance-body">
        <table className="performance-split">
          <caption>{uiText("PnL separado em taxas e preço")}</caption>
          <thead>
            <tr>
              <th scope="col">{uiText("Componente")}</th>
              <th scope="col">{dollar ? uiText("US$") : uiText("USD")}</th>
              {!dollar && <th scope="col">{uiText("SOL")}</th>}
            </tr>
          </thead>
          <tbody>
            {rows
              .filter(
                ([, usd, sol, sub]) =>
                  !sub || usd !== undefined || sol !== undefined,
              )
              .map(([label, usd, sol, sub]) => (
                <tr key={label} className={sub ? "is-sub" : ""}>
                  <th scope="row">{uiText(label)}</th>
                  <td className={hidden ? "" : tone(usd)}>
                    {uiText(veil(money(usd, true)))}
                  </td>
                  {!dollar && (
                    <td className={hidden ? "" : tone(sol)}>
                      {uiText(veil(cardAmount(sol, "sol", true)))}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">{uiText("Total")}</th>
              <td className={hidden ? "" : tone(split?.totalUsd)}>
                {uiText(veil(money(split?.totalUsd, true)))}
              </td>
              {!dollar && (
                <td className={hidden ? "" : tone(split?.totalSol)}>
                  {uiText(veil(cardAmount(split?.totalSol, "sol", true)))}
                </td>
              )}
            </tr>
          </tfoot>
        </table>
        {split?.reason && (
          <p className="performance-note">{uiText(split.reason)}</p>
        )}
        <dl className="performance-facts">
          <div title={uiText(wholeTitle)}>
            <dt>{uiText("APR total")}</dt>
            <dd className={hidden ? "" : tone(wholeValue)}>
              {wholeValue === undefined
                ? "—"
                : uiText(
                    veil(
                      `${compactPercent(wholeValue)} em ${dollar ? "US$" : "SOL"}`,
                    ),
                  )}
            </dd>
          </div>
          <div
            title={
              dayValue === undefined
                ? uiText(
                    day?.reason ||
                      "Rendimento de 24 h ainda indisponível para esta posição.",
                  )
                : uiText(
                    `Quanto o resultado inteiro (taxas + preço) mudou nas últimas 24 h, sem anualizar.${day?.reason ? ` ${day.reason}` : ""}`,
                  )
            }
          >
            <dt>{uiText("Rendeu 24h")}</dt>
            <dd className={hidden ? "" : tone(dayValue)}>
              {dayValue === undefined ? (
                "—"
              ) : (
                <>
                  <span>{uiText(veil(yieldPercent(dayValue)))}</span>
                  {dayGain !== undefined && (
                    <span>
                      {uiText(
                        veil(
                          dollar
                            ? quoteSigned("USDC", dayGain)
                            : cardSol(dayGain, true),
                        ),
                      )}
                    </span>
                  )}
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>{uiText("APR de taxas")}</dt>
            <dd>
              {dollar ? (
                apr?.usd === undefined ? (
                  "—"
                ) : (
                  <span>
                    {uiText(veil(`${compactPercent(apr.usd)} em US$`))}
                  </span>
                )
              ) : apr?.usd === undefined && apr?.sol === undefined ? (
                "—"
              ) : (
                <>
                  <span>
                    {uiText(veil(`${compactPercent(apr?.usd)} em USD`))}
                  </span>
                  <span>
                    {uiText(veil(`${compactPercent(apr?.sol)} em SOL`))}
                  </span>
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>{uiText("Capital médio")}</dt>
            <dd>
              <span>{uiText(veil(money(apr?.capitalUsd)))}</span>
              {!dollar && (
                <span>{uiText(veil(cardAmount(apr?.capitalSol, "sol")))}</span>
              )}
            </dd>
          </div>
          <div>
            <dt>{uiText("Na faixa · 7 dias")}</dt>
            <dd>
              {percent === undefined
                ? "—"
                : uiText(
                    `${compactPercent(percent)} de ${shortDuration(presence?.observedMs)}`,
                  )}
            </dd>
          </div>
          <div>
            <dt>{uiText("Sequência atual")}</dt>
            <dd
              className={
                presence?.streakInRange === undefined
                  ? ""
                  : presence.streakInRange
                    ? "positive"
                    : "negative"
              }
            >
              {presence?.streakMs === undefined
                ? "—"
                : uiText(
                    `${presence.streakInRange ? "Na faixa" : "Fora"} há ${shortDuration(presence.streakMs)}`,
                  )}
            </dd>
          </div>
        </dl>
        <p
          className="performance-note"
          title={
            apr?.status !== "unavailable" && apr?.method
              ? uiText(
                  `${methodText[apr.method]} APR = (taxas coletadas + pendentes) ÷ capital médio × 365 ÷ idade.`,
                )
              : undefined
          }
        >
          {apr?.status === "unavailable"
            ? uiText(`APR indisponível: ${apr.reason}`)
            : !apr?.method
              ? ""
              : p.openedAt
                ? // The card's heading already says the age.
                  uiText(methodText[apr.method])
                : uiText(
                    `Idade: ${apr.days === undefined ? "—" : apr.days < 1 ? shortDuration(apr.days * 86_400_000) : `${formatNumber(apr.days, { maximumFractionDigits: 1 })} dias`}`,
                  )}
        </p>
      </div>
    </details>
  );
}
