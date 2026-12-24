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
import type { SimDepth } from "@/lib/simulator";
import { api } from "@/lib/terminal-api";
import type { Pool } from "@/lib/types";
import { DisclosureSummary } from "./disclosure-summary";
import { usePriceChartFrame } from "./price-chart-choice";
import { useTokenMarketCap } from "./use-token-market-cap";
import { useValueScale } from "./value-scale";
import {
  PriceChartControls,
  PriceChartSvg,
  quoteSymbol,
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
  const depth = usePoolBins(pool.address, shown);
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
            fit: "all",
          })
        : undefined,
    [candles, range?.minBin, range?.maxBin, pool, shownMode, marketCap],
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
          />
          {model ? (
            <PriceChartSvg model={model} frame={frame} profile={profile} />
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

/** The pool's liquidity per bin (pool-bins), read once per pool while
 * `enabled`; undefined until it arrives or when it fails (the chart is
 * drawn without it). */
function usePoolBins(address: string, enabled: boolean) {
  const [read, setRead] = useState<{ address: string; depth?: SimDepth }>();
  useEffect(() => {
    if (!enabled || !address || read?.address === address) return;
    const abort = new AbortController();
    api<SimDepth>(
      `pool-bins?address=${encodeURIComponent(address)}`,
      undefined,
      abort.signal,
    ).then(
      (depth) => {
        if (!abort.signal.aborted) setRead({ address, depth });
      },
      () => {
        if (!abort.signal.aborted) setRead({ address });
      },
    );
    return () => abort.abort();
  }, [address, enabled, read?.address]);
  return read?.address === address ? read.depth : undefined;
}
