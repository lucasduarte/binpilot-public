"use client";
import { uiText } from "@/lib/i18n";
import { useState } from "react";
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
import { PresenceStrip, ResultOverTime } from "./position-history";
import { OpenResultSource } from "./result-source";
import { useNow } from "./use-now";
import { usePositionHistory } from "./use-position-history";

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

/** What Desempenho draws once opened: the time in the range and the result
 * over time. */
function PerformanceHistory({
  position: p,
  unit,
  hidden,
}: {
  position: Position;
  unit: CardCurrency;
  hidden: boolean;
}) {
  const { read, failed } = usePositionHistory(p.address, true, true);
  const now = useNow();
  const opened = p.openedAt ? Date.parse(p.openedAt) : NaN;
  const since = Number.isFinite(opened) ? opened : read?.presence[0]?.[0];
  return (
    <>
      {failed && !read && (
        <p className="performance-note" role="status">
          {uiText("Os registros desta posição não foram lidos agora.")}
        </p>
      )}
      {read && read.presence.length > 0 && since !== undefined && (
        <section>
          <h4>{uiText("Tempo na faixa")}</h4>
          <PresenceStrip
            intervals={read.presence}
            from={Math.max(since, now - STRIP_MS)}
            to={now}
          />
        </section>
      )}
      {read && (
        <section>
          <h4>{uiText("Resultado ao longo do tempo")}</h4>
          <ResultOverTime samples={read.samples} unit={unit} hidden={hidden} />
        </section>
      )}
    </>
  );
}
/** The strip of an open position: at most what is kept of it. */
const STRIP_MS = 30 * 86_400_000;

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
  const [open, setOpen] = useState(false);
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
  const unit = dollar ? "usd" : currency;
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
      : `Taxas + ganho ou perda de preço (inclui o que os reshapes realizaram), anualizado, em ${dollar ? "USD" : "SOL"}.${whole?.status === "estimated" && whole.reason ? ` ${whole.reason}` : ""}`;
  const reasonTitle = (reason?: string) => (reason ? reason : undefined);
  const rows = [
    ["Taxas e recompensas", split?.feesUsd, split?.feesSol, false],
    ["Preço/IL", split?.priceUsd, split?.priceSol, false],
    ["Variação dos tokens", split?.marketUsd, split?.marketSol, true],
    ["Perda impermanente", split?.impermanentUsd, split?.impermanentSol, true],
  ] as const;
  return (
    <details
      className="position-performance"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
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
        {open && (
          <OpenResultSource performance={perf} unit={unit} hidden={hidden} />
        )}
        <table className="performance-split">
          <caption>{uiText("PnL separado em taxas e preço")}</caption>
          <thead>
            <tr>
              <th scope="col">{uiText("Componente")}</th>
              <th scope="col">USD</th>
              {!dollar && <th scope="col">SOL</th>}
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
        {/* Drawn once opened; a saved wallet's has no history here. */}
        {open && perf && !p.outside && (
          <PerformanceHistory position={p} unit={unit} hidden={hidden} />
        )}
        <dl className="performance-facts">
          <div title={uiText(wholeTitle)}>
            <dt>{uiText("APR total")}</dt>
            <dd className={hidden ? "" : tone(wholeValue)}>
              {wholeValue === undefined
                ? "—"
                : uiText(
                    veil(
                      `${compactPercent(wholeValue)} em ${dollar ? "USD" : "SOL"}`,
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
                    {uiText(veil(`${compactPercent(apr.usd)} em USD`))}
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
