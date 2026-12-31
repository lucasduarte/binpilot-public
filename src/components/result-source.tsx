"use client";

import { uiText } from "@/lib/i18n";
import { cardAmount } from "@/lib/card-format";
import {
  closedResultParts,
  resultBars,
  resultParts,
  type ResultParts,
} from "@/lib/position-story";
import type {
  ClosedPositionPnl,
  CyclePnl,
  PositionPerformance,
} from "@/lib/types";
import { useCardCurrency } from "./card-currency";

/** "De onde veio o resultado": the parts that add up to it, each one starting
 * where the one before ended, and the result itself last. */
export function ResultSource({
  source,
  unit,
  hidden,
}: {
  source: ResultParts;
  unit: "sol" | "usd";
  hidden: boolean;
}) {
  const { zero, rows } = resultBars(source);
  const label = {
    fees: "Taxas",
    price: source.net ? "Preço e trocas" : "Preço dos tokens",
    costs: "Rede, tips e aluguel",
    total: source.net ? "Líquido do ciclo" : "Resultado total",
  };
  return (
    <section className="result-source">
      <h4>{uiText("De onde veio o resultado")}</h4>
      <dl>
        {rows.map((row) => {
          const tone =
            hidden || Math.abs(row.value) < 1e-9
              ? ""
              : row.value > 0
                ? "positive"
                : "negative";
          return (
            <div
              key={row.key}
              className={row.key === "total" ? "is-total" : undefined}
            >
              <dt>{uiText(label[row.key])}</dt>
              {/* The lengths would tell what the hidden values hide. */}
              {!hidden && (
                <dd className="result-source-bar" aria-hidden="true">
                  <i
                    className={tone}
                    style={{ left: `${row.left}%`, width: `${row.width}%` }}
                  />
                  <span style={{ left: `${zero}%` }} />
                </dd>
              )}
              <dd className={tone || undefined}>
                {hidden ? "••••" : cardAmount(row.value, unit, true)}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

/** Of a closed position, in the cards' currency (a dollar pool only has
 * dollars). Nothing while its result or its fees are not known. */
export function ClosedResultSource({
  pnl,
  cycle,
  hidden,
}: {
  pnl?: ClosedPositionPnl;
  cycle?: CyclePnl;
  hidden: boolean;
}) {
  const [currency] = useCardCurrency();
  if (pnl?.status !== "ready") return null;
  const unit = pnl.quote === "USDC" ? "usd" : currency;
  const source = closedResultParts(pnl, unit, cycle);
  return source ? (
    <ResultSource source={source} unit={unit} hidden={hidden} />
  ) : null;
}

/** Of an open position: fees so far and what the price did to it. */
export function OpenResultSource({
  performance,
  unit,
  hidden,
}: {
  performance?: PositionPerformance;
  unit: "sol" | "usd";
  hidden: boolean;
}) {
  const split = performance?.decomposition;
  const source =
    unit === "sol"
      ? resultParts(split?.totalSol, split?.feesSol)
      : resultParts(split?.totalUsd, split?.feesUsd);
  return source ? (
    <ResultSource source={source} unit={unit} hidden={hidden} />
  ) : null;
}
