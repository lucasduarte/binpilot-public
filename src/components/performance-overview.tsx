"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { Skeleton } from "./skeleton";

import { useMemo, useRef, useState, type PointerEvent } from "react";
import {
  CaretLeft,
  CaretRight,
  ShareNetwork,
  Warning,
} from "@phosphor-icons/react";
import { cardAmount } from "@/lib/card-format";
import { countOf } from "@/lib/plural";
import { useCardCurrency } from "./card-currency";
import { formatNumber } from "@/lib/display-format";
import {
  closesByDay,
  cumulativePnl,
  dailyPnl,
  localDay,
  monthGrid,
  performanceStats,
} from "@/lib/portfolio-performance";
import type { Operation, WalletClosedPosition } from "@/lib/types";
import {
  PerformanceBreakdownView,
  profitFactorText,
  shortAmount,
} from "./performance-breakdown";
import { PerformanceDay, dayLabel } from "./performance-day";
import { periodShareModel } from "@/lib/consolidated-pnl";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import type { ReadState } from "@/lib/data-age";
import { missingPoolsText } from "@/lib/performance-merge";
import { DataAge } from "./data-age";
import { useToday } from "./use-now";
import { MAX_POOLS, WINDOW_DAYS } from "./use-wallet-performance";

/** Two of its 10 min reads. */
const HISTORY_STALE_MS = 20 * 60_000;

const MONTHS = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
];
const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const tone = (value?: number) =>
  value === undefined || value === 0 ? "" : value > 0 ? "gain" : "loss";

/** The "?" of "PnL das fechadas": what it adds up and why it differs from
 * the Painel's "Resultado total". */
export const CLOSED_PNL_HELP =
  "Soma o resultado das posições fechadas nos últimos 90 dias, de todas as " +
  "pools da carteira, lido do histórico da Meteora. O “Resultado total” do " +
  "Painel também inclui as posições abertas e usa os fechamentos carregados. Os totais podem diferir.";

/** Realized performance of the last 90 days: one main figure (PnL das
 * fechadas) with Acerto and Fator de lucro beside it, the PnL calendar and
 * the cumulative curve; the rest (averages, drawdown, the 10 best, periods,
 * charts) behind "Ver detalhes". Values follow the card currency and the
 * hide toggle. The page's refresh is the top bar's. */
export function PerformanceOverview({
  positions,
  hidden,
  read,
  capped = false,
  keptPools = 0,
  missingPools = 0,
  onReload,
  reloadFailed = false,
  onShare,
  onShareOperation,
  operations,
}: {
  positions: WalletClosedPosition[];
  hidden: boolean;
  /** The history as a read (lib/data-age.ts): its time is beside the count. */
  read: ReadState;
  /** More pools closed in the period than the reading takes. */
  capped?: boolean;
  /** Pools that did not answer now, with an earlier reading and without. */
  keptPools?: number;
  missingPools?: number;
  onReload?: () => void;
  /** The last read asked for by hand failed. */
  reloadFailed?: boolean;
  /** Opens a PnL card (a close's, a day's or a week's). */
  onShare?: (model: PnlShareModel) => void;
  /** Opens the card of a close this terminal made (its own result). */
  onShareOperation?: (op: Operation) => void;
  operations?: readonly Operation[];
}) {
  // Shares the card currency preference (SOL/USD) with the PnL cards.
  const [currency, setCurrency] = useCardCurrency();
  const unit = currency;
  const money = (value?: number, signed = true) =>
    hidden ? "••••" : cardAmount(value, currency, signed);
  const stats = useMemo(
    () => performanceStats(positions, unit),
    [positions, unit],
  );
  const days = useMemo(() => dailyPnl(positions, unit), [positions, unit]);
  const curve = useMemo(
    () => cumulativePnl(positions, unit),
    [positions, unit],
  );
  const closesOn = useMemo(() => closesByDay(positions), [positions]);
  const [selected, setSelected] = useState<string | null>(null);
  const [closedHelp, setClosedHelp] = useState(false);
  const periodCard = (days: string[], name: string, period: string) => {
    const model = periodShareModel(
      days.flatMap((d) => closesOn.get(d) ?? []),
      uiText(name),
      period,
      new Date().toISOString(),
    );
    if (model) onShare?.(model);
  };
  const today = useToday();
  // By the calendar: the days of a zone without daylight saving are 24 h.
  const firstDay = localDay(
    new Date(
      Date.parse(`${today}T12:00:00Z`) - WINDOW_DAYS * 86_400_000,
    ).toISOString(),
  );
  const [month, setMonth] = useState(() => ({
    year: Number(today.slice(0, 4)),
    month: Number(today.slice(5, 7)) - 1,
  }));
  // No read of the history yet (running, or the try failed): a row of zeros
  // and an empty calendar would read as "no closes".
  const unread = read.at === undefined;
  const failed = unread && !!read.failed;
  const missing = missingPoolsText({
    kept: keptPools,
    missing: missingPools,
  });
  const weeks = monthGrid(month.year, month.month);
  const monthTotal = weeks
    .flat()
    .reduce((sum, d) => sum + (d ? (days.get(d)?.pnl ?? 0) : 0), 0);
  /** The month's closes: its days up to today, and never one before the 90
   * days read (the card says from when it counts). */
  const monthDays = weeks
    .flat()
    .filter((d): d is string => !!d && d <= today && d >= firstDay);
  const shift = (delta: number) =>
    setMonth((m) => {
      const d = new Date(Date.UTC(m.year, m.month + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() };
    });

  return (
    <section className="performance" aria-label={uiText("Resultado · 90 dias")}>
      <div className="performance-head">
        <h2>{uiText("Resultado · 90 dias")}</h2>
        <DataAge
          read={read}
          staleMs={HISTORY_STALE_MS}
          label="lido"
          prefix={
            unread
              ? undefined
              : `${countOf(stats.closes, "fechamento", "fechamentos")}${stats.pending ? ` · ${stats.pending} pendentes` : ""}${capped ? ` · só as ${MAX_POOLS} pools mais recentes` : ""}`
          }
          className="performance-meta"
        />
        <div className="segmented" role="group" aria-label={uiText("Moeda")}>
          {(["sol", "usd"] as const).map((value) => (
            <button
              key={value}
              className={currency === value ? "active" : ""}
              aria-pressed={currency === value}
              onClick={() => setCurrency(value)}
            >
              {value.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      {reloadFailed && !unread && (
        <p role="status" className="amber-text">
          {uiText(
            "Não consegui atualizar o histórico: os números são os da leitura anterior.",
          )}
        </p>
      )}
      {missing && !unread && (
        <p role="status" className="amber-text">
          {uiText(missing)}
        </p>
      )}
      {failed && (
        <div className="empty-state is-error" role="alert">
          <Warning size={38} />
          <h3>{uiText("Sem leitura do histórico")}</h3>
          <p>{uiText(read.failed)}</p>
          {onReload && (
            <button
              type="button"
              className="button"
              disabled={read.busy}
              onClick={onReload}
            >
              {read.busy ? uiText("Lendo…") : uiText("Tentar novamente")}
            </button>
          )}
        </div>
      )}
      {unread && !failed && (
        <>
          <Skeleton label="Lendo o histórico" shape="tile" count={3} />
          <p className="performance-loading">
            {uiText(
              "Lendo o histórico de 90 dias na Meteora. Com muitas pools isso leva até um minuto; os números aparecem quando terminar.",
            )}
          </p>
        </>
      )}
      <div className="performance-hero" hidden={unread}>
        <div className="performance-main">
          <span>
            {uiText("PnL das fechadas")}{" "}
            <button
              type="button"
              className="position-help performance-help-button"
              aria-expanded={closedHelp}
              aria-controls="performance-closed-help"
              aria-label={uiText("O que entra no PnL das fechadas")}
              title={uiText("O que entra no PnL das fechadas")}
              onClick={() => setClosedHelp(!closedHelp)}
            >
              ?
            </button>
          </span>
          <strong className={hidden ? "" : tone(stats.net)}>
            {money(stats.net)}
          </strong>
        </div>
        <dl className="performance-side">
          <div>
            <dt>{uiText("Acerto")}</dt>
            <dd>
              {stats.winRate === undefined
                ? "—"
                : uiText(
                    `${formatNumber(stats.winRate, { maximumFractionDigits: 1 })}%`,
                  )}
              <small>
                <span className="gain">
                  {uiText(countOf(stats.wins, "ganho", "ganhos"))}
                </span>{" "}
                ·{" "}
                <span className="loss">
                  {uiText(countOf(stats.losses, "perda", "perdas"))}
                </span>
              </small>
            </dd>
          </div>
          <div>
            <dt>{uiText("Fator de lucro")}</dt>
            <dd>{uiText(profitFactorText(stats.profitFactor))}</dd>
          </div>
        </dl>
      </div>
      {closedHelp && !unread && (
        <p id="performance-closed-help" className="performance-help">
          {uiText(CLOSED_PNL_HELP)}
        </p>
      )}
      <div className="performance-charts" hidden={unread}>
        <div className="pnl-calendar">
          <div className="pnl-calendar-head">
            <button
              type="button"
              className="icon-button"
              aria-label={uiText("Mês anterior")}
              onClick={() => shift(-1)}
            >
              <CaretLeft size={14} />
            </button>
            <strong>
              {uiText(MONTHS[month.month])} {uiText(month.year)}
            </strong>
            <span className="pnl-calendar-unit">
              {uiText(`em ${unit === "usd" ? "USD" : "SOL"}`)}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={uiText("Próximo mês")}
              onClick={() => shift(1)}
            >
              <CaretRight size={14} />
            </button>
            <span
              className={`pnl-calendar-total ${hidden ? "" : tone(monthTotal)}`}
            >
              {money(monthTotal)}
            </span>
            {onShare && monthDays.some((d) => closesOn.has(d)) && (
              <button
                type="button"
                className="icon-button month-card"
                aria-label={uiText("Card do mês")}
                title={uiText("Card do mês")}
                onClick={() =>
                  periodCard(
                    monthDays,
                    `${uiText(MONTHS[month.month])} ${month.year}`,
                    `${dayLabel(monthDays[0])}–${dayLabel(monthDays.at(-1)!)}`,
                  )
                }
              >
                <ShareNetwork size={14} />
              </button>
            )}
          </div>
          <table>
            <thead>
              <tr>
                {WEEKDAYS.map((d) => (
                  <th key={d} scope="col">
                    {uiText(d)}
                  </th>
                ))}
                <th scope="col">{uiText("Semana")}</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((week, i) => {
                const total = week.reduce(
                  (s, d) => s + (d ? (days.get(d)?.pnl ?? 0) : 0),
                  0,
                );
                const active = week.some((d) => d && days.has(d));
                return (
                  <tr key={i}>
                    {week.map((d, j) => {
                      const day = d ? days.get(d) : undefined;
                      return (
                        <td
                          key={j}
                          className={`${d ? "" : "out"} ${d === today ? "today" : ""} ${day && !hidden ? tone(day.pnl) : ""}`}
                          title={
                            day
                              ? uiText(
                                  `${d}: ${money(day.pnl)} · ${day.count} ${day.count === 1 ? "fechamento" : "fechamentos"}`,
                                )
                              : undefined
                          }
                        >
                          {d && closesOn.has(d) ? (
                            <button
                              type="button"
                              className={`pnl-day ${selected === d ? "selected" : ""}`}
                              aria-pressed={selected === d}
                              aria-label={uiText(
                                `Ver as posições fechadas em ${dayLabel(d)}`,
                              )}
                              onClick={() =>
                                setSelected(selected === d ? null : d)
                              }
                            >
                              <span className="day">
                                {uiText(Number(d.slice(8)))}
                              </span>
                              {day && (
                                <span className="value">
                                  <span className="value-full">
                                    {money(day.pnl)}
                                  </span>
                                  <span className="value-short">
                                    {hidden
                                      ? "••"
                                      : uiText(
                                          shortAmount(
                                            day.pnl,
                                            unit,
                                            true,
                                            false,
                                          ),
                                        )}
                                  </span>
                                </span>
                              )}
                            </button>
                          ) : (
                            d && (
                              <span className="day">
                                {uiText(Number(d.slice(8)))}
                              </span>
                            )
                          )}
                        </td>
                      );
                    })}
                    <td
                      className={`week ${active && !hidden ? tone(total) : ""}`}
                    >
                      {active ? money(total) : ""}
                      {active && onShare && (
                        <button
                          type="button"
                          className="icon-button week-card"
                          aria-label={uiText("Card da semana")}
                          title={uiText("Card da semana")}
                          onClick={() => {
                            const days = week.filter((d): d is string => !!d);
                            periodCard(
                              days,
                              "Semana",
                              `${dayLabel(days[0])}–${dayLabel(days.at(-1)!)}`,
                            );
                          }}
                        >
                          <ShareNetwork size={12} />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {/* The phone drops the week column: the weeks' totals here. */}
          <ul
            className="pnl-calendar-weeks"
            aria-label={uiText("Total por semana")}
          >
            {weeks.map((week, i) => {
              const inMonth = week.filter((d): d is string => !!d);
              if (!week.some((d) => d && days.has(d))) return null;
              const total = inMonth.reduce(
                (s, d) => s + (days.get(d)?.pnl ?? 0),
                0,
              );
              return (
                <li key={i}>
                  <span>
                    {uiText("Semana")} {uiText(dayLabel(inMonth[0]))}–
                    {uiText(dayLabel(inMonth.at(-1)!))}
                  </span>
                  <span className={hidden ? "" : tone(total)}>
                    {money(total)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <CumulativeCurve points={curve} money={money} hidden={hidden} />
      </div>
      {selected && (
        <PerformanceDay
          day={selected}
          closes={closesOn.get(selected) ?? []}
          unit={unit}
          hidden={hidden}
          money={money}
          onShare={onShare}
          operations={operations}
          onShareOperation={onShareOperation}
          onDayCard={
            onShare
              ? () => periodCard([selected], "Dia", dayLabel(selected))
              : undefined
          }
          onClose={() => setSelected(null)}
        />
      )}
      {!unread && stats.closes > 0 && (
        <details className="performance-details">
          <summary>{uiText("Ver detalhes")}</summary>
          <PerformanceBreakdownView
            positions={positions}
            unit={unit}
            hidden={hidden}
            money={money}
            operations={operations}
            partial={capped || keptPools + missingPools > 0}
            leading={
              <>
                <div>
                  <dt>{uiText("Ganho médio")}</dt>
                  <dd className={hidden ? "" : "gain"}>
                    {money(stats.avgWin)}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("Perda média")}</dt>
                  <dd className={hidden ? "" : "loss"}>
                    {money(stats.avgLoss)}
                  </dd>
                </div>
              </>
            }
          />
        </details>
      )}
    </section>
  );
}

function CumulativeCurve({
  points,
  money,
  hidden,
}: {
  points: { at: string; value: number }[];
  money: (value?: number) => string;
  hidden: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState<number | null>(null);
  const W = 600,
    H = 180,
    PAD = 8;
  if (points.length < 2)
    return (
      <div className="pnl-curve empty">
        <strong>{uiText("PnL acumulado")}</strong>
        <span>—</span>
      </div>
    );
  const values = [0, ...points.map((p) => p.value)];
  const min = Math.min(...values),
    max = Math.max(...values);
  const span = max - min || 1;
  const x = (i: number) => PAD + (i / (points.length - 1)) * (W - 2 * PAD);
  const y = (v: number) => PAD + (1 - (v - min) / span) * (H - 2 * PAD);
  const line = points
    .map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`)
    .join("");
  const area = `${line}L${x(points.length - 1)},${y(0)}L${x(0)},${y(0)}Z`;
  const last = points.at(-1)!.value;
  const selected = index !== null ? points[index] : undefined;
  const date = (at: string) =>
    new Date(at).toLocaleDateString(uiLocale(), {
      day: "2-digit",
      month: "2-digit",
    });
  // Pointer and touch alike: a tap shows the value of that point; only the
  // mouse leaving clears it (a finger "leaves" right after the tap).
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect?.width) return;
    const ratio = (e.clientX - rect.left) / rect.width;
    setIndex(
      Math.max(
        0,
        Math.min(points.length - 1, Math.round(ratio * (points.length - 1))),
      ),
    );
  };
  return (
    <div className="pnl-curve">
      <div className="pnl-curve-head">
        <strong>{uiText("PnL acumulado")}</strong>
        <span className={hidden ? "" : last >= 0 ? "gain" : "loss"}>
          {selected
            ? uiText(
                `${money(selected.value)} · ${new Date(selected.at).toLocaleDateString(uiLocale())}`,
              )
            : money(last)}
        </span>
      </div>
      <div
        ref={box}
        className="pnl-curve-plot"
        role="img"
        aria-label={uiText(
          `PnL acumulado: ${money(last)} em ${points.length} fechamentos`,
        )}
        onPointerDown={onMove}
        onPointerMove={onMove}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") setIndex(null);
        }}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          <line className="zero" x1={0} x2={W} y1={y(0)} y2={y(0)} />
          <path className={`area ${last >= 0 ? "gain" : "loss"}`} d={area} />
          <path className="line" d={line} vectorEffect="non-scaling-stroke" />
          {selected && (
            <line
              className="guide"
              x1={x(index!)}
              x2={x(index!)}
              y1={0}
              y2={H}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {/* The scale: the highest and lowest of the curve and the zero. */}
        <span className="pnl-curve-axis top">{money(max)}</span>
        <span className="pnl-curve-axis bottom">{money(min)}</span>
        {min < 0 && max > 0 && (
          <span
            className="pnl-curve-axis zero"
            style={{ top: `${(y(0) / H) * 100}%` }}
          >
            0
          </span>
        )}
      </div>
      <div className="pnl-curve-dates">
        <span>{uiText(date(points[0].at))}</span>
        <span>{uiText(date(points.at(-1)!.at))}</span>
      </div>
    </div>
  );
}
