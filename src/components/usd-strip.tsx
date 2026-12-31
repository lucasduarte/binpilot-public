"use client";
import { uiText } from "@/lib/i18n";
import { CheckCircle, ChartLineUp, Coins, Stack } from "@phosphor-icons/react";
import type { UsdStrip as UsdStripData } from "@/lib/portfolio-usd-totals";
import { Instrument, InstrumentStrip } from "./terminal-presentation";
import { quoteSigned } from "./usdc-ui";
import { ClosedCountLink } from "./closed-pnl-list-dialog";
import {
  InRangeInstrument,
  PerformanceInstrument,
} from "./performance-instrument";

export function UsdStrip({
  strip,
  hidden,
  loaded = true,
  positionCount,
  more = true,
  closedCount = 0,
  onClosedList,
  pnlSplit,
}: {
  strip: UsdStripData;
  hidden: boolean;
  /** The open positions are read (the empty boxes then say so). */
  loaded?: boolean;
  /** Dollar positions open (privacy mode shows only this count). */
  positionCount: number;
  /** PnL fechadas and APR de taxas, as in the SOL strip (the board leaves
   * them out; a watched wallet shows them). */
  more?: boolean;
  /** Closed positions the "PnL fechadas · US$" card counts; with
   * `onClosedList`, its count line opens the box listing them. */
  closedCount?: number;
  onClosedList?: () => void;
  /** The PnL in fees and liquidity, summed from the cards: only when every
   * position has it. */
  pnlSplit?: { fees: number; liquidity: number };
}) {
  const veil = (text: string) => (hidden ? "••••••" : text);
  // One position more is another sum: not a change of it.
  const liveOf = String(positionCount);
  const { placedNow, fees, pnl, closed, performance, inRange } = strip;
  const empty = loaded && !positionCount ? "Sem posições abertas" : undefined;
  return (
    <InstrumentStrip
      label="Resumo das posições em dólar (USDC), em USD"
      footer={
        strip.warning ? (
          <p className="instrument-warning amber-text" role="status">
            {uiText(strip.warning)}
          </p>
        ) : undefined
      }
    >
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
        icon={<ChartLineUp size={17} weight="duotone" />}
        label="PnL"
        short={
          more
            ? undefined
            : `PnL${!hidden && pnl.amountLine ? ` ${pnl.amountLine}` : ""}`
        }
        card="pnl"
        tone={hidden ? undefined : pnl.tone}
        value={veil(pnl.value)}
        liveOf={liveOf}
        sub={
          pnl.visible ? (
            <span
              className="instrument-sub-lines"
              title={hidden ? undefined : uiText(pnl.title)}
            >
              {pnl.amountLine && (
                <span>
                  {hidden ? uiText("valores ocultos") : uiText(pnl.amountLine)}
                </span>
              )}
              {pnlSplit && (
                <span className="instrument-pnl-split">
                  {hidden
                    ? uiText("valores ocultos")
                    : uiText(
                        `taxas ${quoteSigned("USDC", pnlSplit.fees)} · liquidez ${quoteSigned("USDC", pnlSplit.liquidity)}`,
                      )}
                </span>
              )}
              <span>{uiText(pnl.countLine)}</span>
            </span>
          ) : (
            empty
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
        sub={fees.visible ? undefined : empty}
      />
      <InRangeInstrument
        card={inRange}
        presence={performance}
        short={more ? undefined : "Na faixa"}
      />
      {more && (
        <>
          <Instrument
            label="PnL fechadas · USD"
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
                {onClosedList ? (
                  <ClosedCountLink
                    text={closed.countLine}
                    count={closedCount}
                    onOpen={onClosedList}
                  />
                ) : (
                  <span>{uiText(closed.countLine)}</span>
                )}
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
