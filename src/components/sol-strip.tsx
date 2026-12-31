"use client";
import { uiText } from "@/lib/i18n";
import { CheckCircle, ChartLineUp, Coins, Stack } from "@phosphor-icons/react";
import { cardAmount } from "@/lib/card-format";
import { percentText } from "@/lib/portfolio-pnl-totals";
import type { FeesCard, PlacedNowCard } from "@/lib/portfolio-pnl-totals";
import type { PortfolioTotal } from "@/lib/dashboard";
import type { ClosedPnlCard } from "@/lib/blue-chip-closed-pnl";
import type { PerformanceSummary } from "@/lib/consolidated-pnl";
import type { InRangeCard } from "@/lib/panel-summary";
import { Instrument, InstrumentStrip } from "./terminal-presentation";
import { ClosedCountLink } from "./closed-pnl-list-dialog";
import {
  InRangeInstrument,
  PerformanceInstrument,
} from "./performance-instrument";

/** The strip of a SOL tab: Valor agora, PnL, Taxas a coletar and Na faixa
 * (panel-summary.ts SUMMARY_CARDS) in SOL, with ≈ US$ beside; `more` adds
 * PnL fechadas and APR de taxas. Every figure comes in already computed over
 * the open tab's positions and closed records; the dollar tabs draw the same
 * boxes (usd-strip.tsx). */
export function SolStrip({
  label,
  hidden,
  loaded,
  more,
  positionCount,
  placedNow,
  fees,
  pnl,
  pnlTotal,
  pnlUsd,
  pnlPercent,
  closed,
  closedCount,
  onClosedList,
  performance,
  inRange,
  pnlSplit,
}: {
  label: string;
  hidden: boolean;
  loaded: boolean;
  /** PnL fechadas and APR de taxas (the board leaves them out: the closed
   * results are in "Resultado total"). */
  more: boolean;
  /** SOL positions of the tab (privacy mode shows only this count). */
  positionCount: number;
  placedNow: PlacedNowCard;
  fees: FeesCard;
  /** dashboard.ts portfolioPnl(...).sol of the tab. */
  pnl: PortfolioTotal;
  pnlTotal: number;
  /** The same positions' result in dollars, each deposit at the price of its
   * day (position-unit.ts dollarResultSum), never the SOL one converted. */
  pnlUsd: number | undefined;
  pnlPercent: number | undefined;
  closed: ClosedPnlCard;
  /** Closed rows the count link opens (0: not a link). */
  closedCount: number;
  onClosedList: () => void;
  performance: PerformanceSummary;
  inRange: InRangeCard;
  /** The PnL in fees and liquidity, summed from the cards (position-
   * capital.ts capitalSum): only when every position has it. */
  pnlSplit?: { fees: number; liquidity: number };
}) {
  const veil = (value: string) => (hidden ? "••••••" : value);
  // Another tab, or one position more, is another sum: not a change of it.
  const liveOf = `${label}:${positionCount}`;
  return (
    <InstrumentStrip label={label}>
      <Instrument
        label="Valor agora"
        short={more ? undefined : "Valor"}
        card="placed-now"
        icon={<Stack size={17} weight="duotone" />}
        value={veil(placedNow.value)}
        liveOf={liveOf}
        sub={
          placedNow.lines.length ? (
            <span
              className="instrument-sub-lines"
              title={hidden ? undefined : uiText(placedNow.title || undefined)}
            >
              {placedNow.veilLines && hidden ? (
                <span>
                  {uiText(positionCount)}{" "}
                  {positionCount === 1 ? uiText("posição") : uiText("posições")}
                </span>
              ) : (
                placedNow.lines.map((line) => (
                  <span key={line}>{uiText(line)}</span>
                ))
              )}
            </span>
          ) : undefined
        }
      />
      <Instrument
        card="pnl"
        icon={<ChartLineUp size={17} weight="duotone" />}
        label={`PnL${!pnl.complete && loaded && positionCount ? " · parcial" : ""}`}
        short={
          more
            ? undefined
            : `PnL${!pnl.complete && loaded && positionCount ? "*" : ""}${hidden || pnlPercent === undefined ? "" : ` ${percentText(pnlPercent)}`}`
        }
        tone={
          hidden || !pnl.value
            ? undefined
            : pnl.value < 0
              ? "negative"
              : "positive"
        }
        value={veil(
          pnl.value === undefined ? "—" : cardAmount(pnl.value, "sol", true),
        )}
        liveOf={liveOf}
        sub={
          loaded && positionCount ? (
            <span
              className="instrument-sub-lines"
              title={uiText(
                "Em SOL: contra o SOL colocado. Em dólar: contra os dólares colocados, cada aporte ao preço do dia. Inclui as taxas já coletadas.",
              )}
            >
              <span>
                {hidden
                  ? uiText("valores ocultos")
                  : uiText(
                      `${percentText(pnlPercent)} · ${pnlUsd === undefined ? "—" : cardAmount(pnlUsd, "usd", true)} em dólar`,
                    )}
              </span>
              {pnlSplit && (
                <span className="instrument-pnl-split">
                  {hidden
                    ? uiText("valores ocultos")
                    : uiText(
                        `taxas ${cardAmount(pnlSplit.fees, "sol", true)} · liquidez ${cardAmount(pnlSplit.liquidity, "sol", true)}`,
                      )}
                </span>
              )}
              {pnl.covered < pnlTotal && (
                <span>
                  {uiText(pnl.covered)}/{uiText(pnlTotal)}{" "}
                  {uiText("posições com PnL")}
                </span>
              )}
            </span>
          ) : (
            "—"
          )
        }
      />
      <Instrument
        label="Taxas a coletar"
        short={more ? undefined : "Taxas"}
        card="fees"
        icon={<Coins size={17} weight="duotone" />}
        value={veil(fees.value)}
        liveOf={liveOf}
        sub={fees.usd ? veil(fees.usd) : undefined}
      />
      <InRangeInstrument
        card={inRange}
        presence={performance}
        short={more ? undefined : "Na faixa"}
      />
      {more && (
        <>
          <Instrument
            label="PnL fechadas"
            card="closed"
            icon={<CheckCircle size={17} weight="duotone" />}
            tone={hidden ? undefined : closed.tone}
            value={veil(closed.value)}
            sub={
              <span
                className="instrument-sub-lines"
                title={hidden ? undefined : uiText(closed.title)}
              >
                {closed.amountLine && (
                  <span>
                    {hidden
                      ? uiText("valores ocultos")
                      : uiText(closed.amountLine)}
                  </span>
                )}
                <ClosedCountLink
                  text={closed.countLine}
                  count={closedCount}
                  onOpen={onClosedList}
                />
              </span>
            }
          />
          <PerformanceInstrument
            card="apr"
            summary={performance}
            hidden={hidden}
            loaded={loaded}
          />
        </>
      )}
    </InstrumentStrip>
  );
}
