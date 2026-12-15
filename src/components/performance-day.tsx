"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useRef } from "react";
import { ShareNetwork, X } from "@phosphor-icons/react";
import { formatNumber } from "@/lib/display-format";
import { pnlDuration, walletClosedShareModel } from "@/lib/pnl-share-card";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import {
  PERFORMANCE_TIME_ZONE,
  type PnlUnit,
} from "@/lib/portfolio-performance";
import { terminalCloseResult } from "@/lib/recent-closed";
import type { Operation, WalletClosedPosition } from "@/lib/types";

const tone = (value?: number) =>
  value === undefined || value === 0 ? "" : value > 0 ? "gain" : "loss";
const clock = () =>
  new Intl.DateTimeFormat(uiLocale(), {
    timeZone: PERFORMANCE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  });
export const dayLabel = (day: string) =>
  `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** The closes of one calendar day: what each one made, with its own card,
 * and a card for the whole day. Scrolled into view when opened, so a click
 * on the calendar visibly does something. A close this terminal made, with
 * its result computed, shows that result (capital and percent) and opens its
 * own card (range, bins), the one of "Posições encerradas"; the history row
 * has only the gross aggregate, without either. */
export function PerformanceDay({
  day,
  closes,
  unit,
  hidden,
  money,
  onShare,
  operations,
  onShareOperation,
  onDayCard,
  onClose,
}: {
  day: string;
  closes: WalletClosedPosition[];
  unit: PnlUnit;
  hidden: boolean;
  money: (value?: number, signed?: boolean) => string;
  onShare?: (model: PnlShareModel) => void;
  /** This terminal's operations (the panel's list, closes enriched). */
  operations?: readonly Operation[];
  /** Opens the card of a close this terminal made. */
  onShareOperation?: (op: Operation) => void;
  onDayCard?: () => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [day]);
  const own = (p: WalletClosedPosition) =>
    operations ? terminalCloseResult(p.address, operations) : undefined;
  const rows = closes.map((p) => {
    const op = own(p);
    return { p, op, pnl: op?.closedPnl ?? p.pnl };
  });
  const value = (pnl: WalletClosedPosition["pnl"]) =>
    pnl.status === "unavailable"
      ? undefined
      : unit === "sol"
        ? pnl.sol
        : pnl.usd;
  const total = rows.reduce((s, { pnl }) => s + (value(pnl) ?? 0), 0);
  return (
    <div ref={box} className="performance-day" aria-live="polite">
      <div className="performance-day-head">
        <strong>{uiText(dayLabel(day))}</strong>
        <span>
          {uiText(closes.length)}{" "}
          {closes.length === 1 ? uiText("fechamento") : uiText("fechamentos")}
        </span>
        <span className={hidden ? "" : tone(total)}>{money(total)}</span>
        {onDayCard && (
          <button type="button" className="text-button" onClick={onDayCard}>
            <ShareNetwork size={14} /> {uiText("Card do dia")}
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar o dia")}
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>
      {closes.length === 0 ? (
        <p className="performance-day-empty">
          {uiText("Nenhuma posição fechada neste dia.")}
        </p>
      ) : (
        <div className="performance-day-table">
          <table>
            <thead>
              <tr>
                <th scope="col">{uiText("Pool")}</th>
                <th scope="col">{uiText("Fechou")}</th>
                <th scope="col">{uiText("Ficou aberta")}</th>
                <th scope="col">{uiText("Depósito")}</th>
                <th scope="col">{uiText("Taxas")}</th>
                <th scope="col">{uiText("PnL")}</th>
                <th scope="col">%</th>
                {onShare && <th scope="col" aria-label={uiText("Card")} />}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ p, op, pnl: result }) => {
                const pnl = value(result);
                const opened = Date.parse(
                  result.openedAt ?? p.pnl.openedAt ?? "",
                );
                const closed = Date.parse(result.closedAt ?? p.pnl.closedAt!);
                const percent =
                  unit === "sol" ? result.solPercent : result.usdPercent;
                return (
                  <tr key={p.address}>
                    <th scope="row">
                      {p.pool.symbolX}-{p.pool.symbolY}
                      <small>
                        {uiText("taxa")} {formatNumber(p.pool.baseFee)}
                        {uiText("% · bin step")} {p.pool.binStep}
                      </small>
                    </th>
                    <td>{clock().format(closed)}</td>
                    <td>
                      {Number.isFinite(opened) && closed >= opened
                        ? uiText(pnlDuration((closed - opened) / 1000))
                        : "—"}
                    </td>
                    <td>
                      {money(
                        unit === "sol"
                          ? result.depositsSol
                          : result.depositsUsd,
                        false,
                      )}
                    </td>
                    <td>
                      {money(
                        unit === "sol" ? result.feesSol : result.feesUsd,
                        false,
                      )}
                    </td>
                    <td className={hidden ? "" : tone(pnl)}>
                      {pnl === undefined ? uiText("pendente") : money(pnl)}
                    </td>
                    <td className={hidden ? "" : tone(percent)}>
                      {percent === undefined || hidden
                        ? "—"
                        : uiText(
                            `${percent > 0 ? "+" : ""}${formatNumber(percent, { maximumFractionDigits: 1 })}%`,
                          )}
                    </td>
                    {onShare && (
                      <td>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={uiText(
                            `Card de ${p.pool.symbolX}-${p.pool.symbolY}`,
                          )}
                          onClick={() =>
                            op && onShareOperation
                              ? onShareOperation(op)
                              : onShare(walletClosedShareModel(p))
                          }
                        >
                          <ShareNetwork size={14} />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
