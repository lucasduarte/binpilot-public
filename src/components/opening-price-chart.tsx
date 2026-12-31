"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { ChartLine } from "@phosphor-icons/react";
import {
  marketCapToken,
  poolMarketCap,
  poolValueScale,
  type PoolMarketCap,
} from "@/lib/market-cap-scale";
import {
  depthProfile,
  priceChartModel,
  priceChartModes,
  type PriceChartMode,
} from "@/lib/price-chart-model";
import type { Pool } from "@/lib/types";
import { DisclosureSummary } from "./disclosure-summary";
import { usePriceChartBars, usePriceChartFrame } from "./price-chart-choice";
import { usePoolFees } from "./use-pool-fees";
import { usePoolBins } from "./use-pool-bins";
import { useTokenMarketCap } from "./use-token-market-cap";
import { useValueScale } from "./value-scale";
import {
  PriceChartControls,
  PriceChartSvg,
  quoteSymbol,
  CandlesAge,
  usePoolCandles,
} from "./position-price-chart";

/** Whether the Nova posição shows its chart: this browser's last choice. */
const SHOWN_KEY = "binpilot-community:opening-chart:v1";

/** The Nova posição's price chart: the pool's
 * candles with the range being chosen drawn over them, its edges tagged,
 * and the pool's liquidity per bin from the right edge, so the range is
 * judged against the recent price and the other LPs before depositing.
 * The range moves as the fields change; nothing here sends anything. */
export function OpeningPriceChart({
  pool,
  range,
  marketCap,
}: {
  pool: Pool;
  range: { minBin: number; maxBin: number } | null | undefined;
  marketCap?: PoolMarketCap;
}) {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem(SHOWN_KEY) === "0") setShown(false);
    } catch {
      /* No storage: shown. */
    }
  }, []);
  const [frame, setFrame] = usePriceChartFrame();
  const [mode, setMode] = useState<PriceChartMode>("value");
  const candles = usePoolCandles(pool.address, frame, shown);
  const [bars, setBars] = usePriceChartBars();
  const paid = usePoolFees(pool.address, frame, shown && bars === "fees");
  const { depth, failed: noDepth } = usePoolBins(pool.address, shown);
  const modes = priceChartModes(pool, marketCap);
  const shownMode = modes.includes(mode) ? mode : modes[0];
  const model = useMemo(
    () =>
      candles?.candles
        ? priceChartModel({
            position: {
              // No range (the fields hold no bin): the candles alone.
              minBin: range?.minBin ?? NaN,
              maxBin: range?.maxBin ?? NaN,
              activeId: pool.activeId ?? 0,
              pool,
            },
            candles: candles.candles,
            mode: shownMode,
            marketCap,
            fees: paid.fees,
            fit: "all",
          })
        : undefined,
    [
      candles,
      range?.minBin,
      range?.maxBin,
      pool,
      shownMode,
      marketCap,
      paid.fees,
    ],
  );
  const profile = useMemo(
    () => (model && depth ? depthProfile(depth, pool, model.at) : undefined),
    [model, depth, pool],
  );
  return (
    <details
      className="opening-price-chart position-price-chart"
      open={shown}
      onToggle={(event) => {
        const open = event.currentTarget.open;
        setShown(open);
        try {
          localStorage.setItem(SHOWN_KEY, open ? "1" : "0");
        } catch {
          /* Not remembered. */
        }
      }}
    >
      <DisclosureSummary icon={<ChartLine size={16} aria-hidden="true" />}>
        {uiText("Gráfico com a faixa")}
      </DisclosureSummary>
      {shown && (
        <div className="price-chart-body">
          <PriceChartControls
            frame={frame}
            setFrame={setFrame}
            modes={modes}
            mode={shownMode}
            setMode={setMode}
            valueLabel={marketCap?.scale === "usd" ? "USD" : "MC"}
            quote={quoteSymbol(pool)}
            bars={bars}
            setBars={setBars}
          />
          {model ? (
            <PriceChartSvg
              model={model}
              frame={frame}
              profile={profile}
              bars={bars}
              feesFailed={paid.failed}
              age={
                <>
                  {candles && <CandlesAge read={candles} />}
                  {noDepth && (
                    <span className="data-age is-stuck" role="status">
                      {uiText("Liquidez por bin não lida")}
                    </span>
                  )}
                </>
              }
            />
          ) : (
            <p className="price-chart-note" role="status">
              {uiText(
                candles?.error ??
                  (candles
                    ? "Sem negócios nesta pool no período."
                    : "Carregando velas…"),
              )}
            </p>
          )}
        </div>
      )}
    </details>
  );
}

/** The pool read in the cards' scale (market cap or US$, value-scale.tsx),
 * as the position card does; undefined for a major pair or while unknown. */
export function usePoolValueScale(pool: Pool | null | undefined) {
  const [chosen] = useValueScale();
  const scale = pool ? poolValueScale(pool, chosen) : chosen;
  const usd = useTokenMarketCap(
    pool ? marketCapToken(pool)?.mint : undefined,
    scale === "usd" ? "usdPrice" : "marketCap",
  );
  return pool ? poolMarketCap(pool, usd, scale) : undefined;
}
