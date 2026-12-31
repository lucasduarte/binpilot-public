"use client";

import { uiText } from "@/lib/i18n";
import { useMemo, useState, type ReactNode } from "react";
import { formatNumber, signOf } from "@/lib/display-format";
import type { PnlUnit } from "@/lib/portfolio-performance";
import {
  breakdownVerdict,
  performanceBreakdown,
  VERDICT_MIN_CLOSES,
  type BreakdownGroup,
} from "@/lib/performance-breakdown";
import { positionOpenings } from "@/lib/performance-openings";
import type { Operation, WalletClosedPosition } from "@/lib/types";

/** "1.51", "—" without losses, ">99" when the losses are next to nothing
 * (a ratio in the thousands reads as a defect). */
export const profitFactorText = (value?: number) =>
  value === undefined
    ? "—"
    : value > 99
      ? ">99"
      : formatNumber(value, { maximumFractionDigits: 2 });
const tone = (value?: number) =>
  value === undefined || value === 0 ? "" : value > 0 ? "gain" : "loss";

export function shortAmount(
  value: number,
  unit: PnlUnit,
  dense = false,
  withUnit = true,
) {
  const abs = Math.abs(value);
  const usdDigits = abs >= 10 || (dense && abs >= 1) ? 0 : 2;
  const solDigits = abs >= 100 ? 0 : abs >= 10 || dense ? 1 : 2;
  const text = formatNumber(abs, {
    maximumFractionDigits: unit === "usd" ? usdDigits : solDigits,
  });
  const sign = signOf(value, text);
  if (!withUnit) return `${sign}${text}`;
  if (unit === "usd") return `${sign}$${text}`;
  return dense ? `${sign}${text}` : `${sign}${text}\u00a0SOL`;
}

export function PerformanceBreakdownView({
  positions,
  unit,
  hidden,
  money,
  operations,
  leading,
  partial = false,
}: {
  positions: WalletClosedPosition[];
  unit: PnlUnit;
  hidden: boolean;
  money: (value?: number, signed?: boolean) => string;
  /** This terminal's operations: the shape and range of the positions it
   * opened (the breakdowns by shape and by range depth). */
  operations?: readonly Operation[];
  /** Figures shown first in the same row (Resultado: the averages). */
  leading?: ReactNode;
  /** Part of the history could not be read. */
  partial?: boolean;
}) {
  const openings = useMemo(
    () => (operations ? positionOpenings(operations) : undefined),
    [operations],
  );
  const data = useMemo(
    () => performanceBreakdown(positions, unit, "SOL", Date.now(), openings),
    [positions, unit, openings],
  );
  const kpisClass = `performance-kpis breakdown-kpis${leading ? " has-leading" : ""}`;
  if (!data.closes)
    return leading ? (
      <div className="performance-breakdown">
        <dl className={kpisClass}>{uiText(leading)}</dl>
      </div>
    ) : null;
  const percent = (v?: number) =>
    v === undefined ? "—" : `${formatNumber(v, { maximumFractionDigits: 1 })}%`;
  return (
    <div className="performance-breakdown">
      <dl className={kpisClass}>
        {uiText(leading)}
        <div>
          <dt>{uiText("Pior queda (drawdown)")}</dt>
          <dd className={hidden ? "" : tone(data.drawdown)}>
            {money(data.drawdown)}
          </dd>
        </div>
        <div>
          <dt>{uiText("10 melhores = % do lucro")}</dt>
          <dd>
            {percent(data.topTenShare)}
            {data.topTenShare !== undefined && data.topTenShare > 100 && (
              <small>{uiText("o resto dá prejuízo")}</small>
            )}
          </dd>
        </div>
      </dl>
      <div className="breakdown-periods">
        <table>
          <thead>
            <tr>
              <th scope="col">{uiText("Período")}</th>
              <th scope="col">{uiText("Fechamentos")}</th>
              <th scope="col">{uiText("Dias")}</th>
              <th scope="col">{uiText("PnL")}</th>
              <th scope="col">{uiText("Taxas")}</th>
              <th scope="col">{uiText("Acerto")}</th>
              <th scope="col">{uiText("Fator de lucro")}</th>
              <th scope="col">{uiText("Por dia ativo")}</th>
            </tr>
          </thead>
          <tbody>
            {data.periods.map((p) => (
              <tr key={p.days}>
                <th scope="row">
                  {uiText("Últimos")} {uiText(p.days)} {uiText("dias")}
                </th>
                <td>{uiText(p.closes)}</td>
                <td>{uiText(p.activeDays)}</td>
                <td className={hidden ? "" : tone(p.pnl)}>
                  {p.closes ? money(p.pnl) : "—"}
                </td>
                <td>{p.closes ? money(p.fees, false) : "—"}</td>
                <td>{percent(p.winRate)}</td>
                <td>{uiText(profitFactorText(p.profitFactor))}</td>
                <td className={hidden ? "" : tone(p.pnl)}>
                  {p.activeDays ? money(p.pnl / p.activeDays) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="breakdown-note">
        {uiText(
          `As frases comparam barras com ${VERDICT_MIN_CLOSES} fechamentos ou mais.`,
        )}
        {partial && uiText(" Histórico parcial: a leitura pode mudar.")}
      </p>
      <div className="breakdown-charts">
        {data.groups
          // Nothing recorded by this terminal: no empty chart.
          .filter((group) => group.covered !== 0)
          .map((group) => (
            <BreakdownChart
              key={group.key}
              group={group}
              unit={unit}
              hidden={hidden}
              money={money}
            />
          ))}
      </div>
    </div>
  );
}

export function BreakdownChart({
  group,
  unit,
  hidden,
  money,
}: {
  group: BreakdownGroup;
  unit: PnlUnit;
  hidden: boolean;
  money: (value?: number, signed?: boolean) => string;
}) {
  // A tapped bar says its value under the chart (a hover title never
  // shows on the phone).
  const [picked, setPicked] = useState<string | null>(null);
  const pickedBucket = group.buckets.find((b) => b.label === picked);
  const detail = (b: BreakdownGroup["buckets"][number]) =>
    b.closes === 0
      ? `${b.label}: nenhum fechamento`
      : `${b.label}: ${money(b.pnl)} · ${b.closes} ${b.closes === 1 ? "fechamento" : "fechamentos"}${b.closes > 1 && b.average !== undefined ? ` · média ${money(b.average)}` : ""} · acerto ${b.winRate === undefined ? "—" : `${formatNumber(b.winRate, { maximumFractionDigits: 0 })}%`}`;
  const top = Math.max(0, ...group.buckets.map((b) => b.pnl));
  const bottom = Math.max(0, ...group.buckets.map((b) => -b.pnl));
  const span = top + bottom || 1;
  const dense = group.buckets.length > 12;
  return (
    <figure className={`breakdown-chart ${dense ? "dense" : ""}`}>
      <figcaption>
        {uiText(group.title)}
        <span>
          {" "}
          {uiText(`· PnL total em ${unit === "sol" ? "SOL" : "USD"}`)}
          {group.covered !== undefined &&
            uiText(
              ` · ${group.covered} ${group.coveredNote ?? (group.covered === 1 ? "posição aberta pelo bot" : "posições abertas pelo bot")}`,
            )}
        </span>
      </figcaption>
      <p className="breakdown-verdict">
        {uiText(
          breakdownVerdict(group, (pnl) =>
            hidden ? "••••" : shortAmount(pnl, unit),
          ),
        )}
      </p>
      <div
        className="breakdown-bars"
        style={{
          gridTemplateColumns: `repeat(${group.buckets.length}, minmax(0, 1fr))`,
        }}
      >
        {group.buckets.map((b) => {
          const empty = b.closes === 0;
          const label = hidden || empty ? "" : shortAmount(b.pnl, unit, dense);
          return (
            <button
              type="button"
              key={b.label}
              className={`breakdown-bar ${empty ? "empty" : tone(b.pnl)}${picked === b.label ? " picked" : ""}`}
              title={uiText(detail(b))}
              aria-label={uiText(detail(b))}
              aria-pressed={picked === b.label}
              onClick={() => setPicked(picked === b.label ? null : b.label)}
            >
              <div
                className="up"
                style={{ flexBasis: `${(top / span) * 100}%` }}
              >
                {b.pnl >= 0 && !empty && (
                  <i style={{ height: `${top ? (b.pnl / top) * 100 : 0}%` }}>
                    <span className="amount">{uiText(label)}</span>
                  </i>
                )}
              </div>
              <div
                className="down"
                style={{ flexBasis: `${(bottom / span) * 100}%` }}
              >
                {b.pnl < 0 && (
                  <i style={{ height: `${(-b.pnl / bottom) * 100}%` }}>
                    <span className="amount">{uiText(label)}</span>
                  </i>
                )}
              </div>
            </button>
          );
        })}
      </div>
      <div
        className="breakdown-labels"
        style={{
          gridTemplateColumns: `repeat(${group.buckets.length}, minmax(0, 1fr))`,
        }}
      >
        {group.buckets.map((b) => (
          <div key={b.label}>
            <strong>{uiText(b.label)}</strong>
            {!dense && (
              <small>
                {b.closes
                  ? uiText(
                      `${b.closes} · ${b.winRate === undefined ? "—" : `${formatNumber(b.winRate, { maximumFractionDigits: 0 })}%`}`,
                    )
                  : "—"}
              </small>
            )}
            {!dense && b.closes > 1 && b.average !== undefined && (
              <small className="average">
                {uiText(
                  `${hidden ? "••" : shortAmount(b.average, unit, false, unit === "usd")} cada`,
                )}
              </small>
            )}
          </div>
        ))}
      </div>
      {pickedBucket && (
        <p className="breakdown-picked" role="status">
          {uiText(detail(pickedBucket))}
        </p>
      )}
    </figure>
  );
}
