"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { ClockCounterClockwise } from "@phosphor-icons/react";
import { countOf } from "@/lib/plural";
import {
  storyChartModel,
  storyMove,
  type LifeFrame,
  type PositionStory,
} from "@/lib/position-story";
import { closedResultPnl } from "@/lib/position-unit";
import type { PoolCandle } from "@/lib/price-chart-model";
import { signedPercent } from "@/lib/range-level";
import { api } from "@/lib/terminal-api";
import type { ClosedPositionPnl } from "@/lib/types";
import { useCardCurrency } from "./card-currency";
import { DisclosureSummary } from "./disclosure-summary";
import { PanelBlock } from "./panel-error-boundary";
import { PresenceStrip, ResultOverTime } from "./position-history";
import { PriceChartSvg } from "./position-price-chart";
import { usePriceChartFit } from "./price-chart-choice";
import { usePositionHistory } from "./use-position-history";

export type LifeCandles = { frame: LifeFrame; candles: PoolCandle[] };
export const lifeCandlesPath = (story: PositionStory) =>
  `pool-candles?address=${encodeURIComponent(story.pool.address)}&opened=${story.opened.t}&closed=${story.closed.t}`;

export function useLifeCandles(path: string, enabled: boolean) {
  const [state, setState] = useState<{
    path: string;
    read?: LifeCandles;
    failed?: boolean;
  }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    api<LifeCandles>(path, undefined, abort.signal).then(
      (read) => {
        if (!abort.signal.aborted) setState({ path, read });
      },
      () => {
        if (!abort.signal.aborted) setState({ path, failed: true });
      },
    );
    return () => abort.abort();
  }, [path, enabled, attempt]);
  return {
    ...(state?.path === path ? state : {}),
    retry: () => {
      setState(undefined);
      setAttempt((n) => n + 1);
    },
  };
}

/** "História da posição" on the card of a closed one: the price from before
 * the opening to after the closing, with the range, the entry and the exit;
 * the time in the range; the result over time. Closed until asked for:
 * nothing is read before. */
export function ClosedStory({
  story,
  pnl,
  hidden,
  /** What the bot recorded while it was open; false for another wallet's. */
  recorded = true,
}: {
  story: PositionStory;
  pnl?: ClosedPositionPnl;
  hidden: boolean;
  recorded?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="closed-story"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <DisclosureSummary
        icon={<ClockCounterClockwise size={16} aria-hidden="true" />}
      >
        {uiText("História da posição")}
      </DisclosureSummary>
      {open && (
        <PanelBlock what="a história da posição" resetKey={story.position}>
          <ClosedStoryBody
            story={story}
            pnl={pnl}
            hidden={hidden}
            recorded={recorded}
          />
        </PanelBlock>
      )}
    </details>
  );
}

function ClosedStoryBody({
  story,
  pnl,
  hidden,
  recorded,
}: {
  story: PositionStory;
  pnl?: ClosedPositionPnl;
  hidden: boolean;
  recorded: boolean;
}) {
  const [fit, setFit] = usePriceChartFit();
  const [currency] = useCardCurrency();
  const { read, failed, retry } = useLifeCandles(lifeCandlesPath(story), true);
  const history = usePositionHistory(story.position, recorded, false);
  const model = useMemo(
    () => (read ? storyChartModel(story, read.candles, fit) : undefined),
    [read, story, fit],
  );
  const unit = pnl?.quote === "USDC" ? "usd" : currency;
  const end = useMemo(() => {
    if (pnl?.status !== "ready") return undefined;
    const shown = closedResultPnl(pnl);
    const result = unit === "sol" ? shown.sol : shown.usd;
    return result === undefined
      ? undefined
      : {
          at: story.closed.t * 1000,
          result,
          fees: unit === "sol" ? shown.feesSol : shown.feesUsd,
        };
  }, [pnl, unit, story]);
  const move = storyMove(story);
  const price = (value: number | undefined) => {
    const shown = value === undefined ? undefined : model?.at(value);
    return shown === undefined ? undefined : model!.text(shown);
  };
  const entry = price(story.opened.price);
  const exit = price(story.closed.price);
  return (
    <>
      <p className="closed-story-facts">
        {entry && (
          <span>
            {uiText("Entrada")} <b>{entry}</b>
          </span>
        )}
        {exit && (
          <span>
            {uiText("Saída")} <b>{exit}</b>
            {move !== undefined && ` (${signedPercent(move)})`}
          </span>
        )}
        {story.cause && (
          <span>
            {uiText("Motivo")} <b>{uiText(story.cause)}</b>
          </span>
        )}
        {story.rebalances.length > 0 && (
          <span>
            {uiText(
              countOf(
                story.rebalances.length,
                "rebalanceamento",
                "rebalanceamentos",
              ),
            )}
          </span>
        )}
      </p>
      {model && read ? (
        <PriceChartSvg
          model={model}
          frame={read.frame}
          zoom={{ fit, choose: setFit }}
        />
      ) : (
        <p className="price-chart-note" role="status">
          {uiText(
            failed
              ? "Não foi possível ler as velas desse período."
              : read
                ? "Sem negócios nesta pool no período."
                : "Carregando velas…",
          )}{" "}
          {failed && (
            <button type="button" className="text-button" onClick={retry}>
              {uiText("Tentar novamente")}
            </button>
          )}
        </p>
      )}
      {!story.ranges.length && (
        <p className="outcome-note">
          {uiText(
            "Posição aberta e fechada fora do bot: a faixa dela não ficou registrada.",
          )}
        </p>
      )}
      {history.failed && (
        <p className="outcome-note" role="status">
          {uiText("Os registros desta posição não foram lidos agora.")}
        </p>
      )}
      {history.read && (
        <>
          {history.read.presence.length > 0 && (
            <>
              <h4>{uiText("Tempo na faixa")}</h4>
              <PresenceStrip
                intervals={history.read.presence}
                from={story.opened.t * 1000}
                to={story.closed.t * 1000}
              />
            </>
          )}
          {history.read.samples.length > 0 && (
            <>
              <h4>{uiText("Resultado ao longo do tempo")}</h4>
              <ResultOverTime
                samples={history.read.samples}
                unit={unit}
                hidden={hidden}
                end={end}
              />
            </>
          )}
        </>
      )}
    </>
  );
}
