"use client";
import { uiText } from "@/lib/i18n";
import { numberFormat } from "@/lib/display-format";
import { valueScaleText } from "@/lib/market-cap-scale";
import { tokenIsInverted } from "@/lib/token-side";
import type { Pool, Strategy } from "@/lib/types";
import { DecimalField } from "./decimal-field";
import { OpeningPriceChart, usePoolValueScale } from "./opening-price-chart";
import type { RangeMode } from "./auto-grid-toggle";
import { Distribution } from "./terminal-presentation";
import { TokenAvatar, TokenLabel, TokenPair } from "./token-avatar";

const number = (n: number) =>
  numberFormat({ maximumFractionDigits: 10 }).format(n);

/** The "Faixa" tab of the opening: its fields, short enough for the wizard to
 * fit a laptop screen without a scrollbar. `range`: what these percents are in
 * this pool, null when they hold no bin. */
export function OpeningRangeFields({
  pool,
  strategy,
  rangeMode,
  lower,
  upper,
  range,
  maxBins,
  fallback,
  notice,
  onMode,
  onLower,
  onUpper,
  onPreset,
}: {
  pool: Pool | null;
  strategy: Strategy;
  rangeMode: RangeMode;
  lower: number;
  upper: number;
  range?: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null;
  maxBins: number;
  /** What an emptied field goes back to. */
  fallback: number;
  /** Why this is not the last range used. */
  notice?: string;
  onMode: (mode: RangeMode) => void;
  onLower: (percent: number) => void;
  onUpper: (percent: number) => void;
  onPreset: (percent: number) => void;
}) {
  const width = range ? range.maxBin - range.minBin + 1 : undefined;
  const marketCap = usePoolValueScale(pool);
  const edges = rangeEdges(pool, range, marketCap);
  const atDefault =
    (rangeMode === "ask" || lower === fallback) &&
    (rangeMode === "bid" || upper === fallback);
  return (
    <div className="opening-range">
      {notice && (
        <div className="notice" role="status">
          {uiText(notice)}
        </div>
      )}
      {pool && (
        <OpeningPriceChart pool={pool} range={range} marketCap={marketCap} />
      )}
      <div className="preset-row">
        {(
          [
            ["both", "Dois ativos"],
            ["bid", `Somente ${pool?.y.symbol} abaixo`],
            ["ask", `Somente ${pool?.x.symbol} acima`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            className={rangeMode === value ? "chip selected" : "chip"}
            onClick={() => onMode(value)}
          >
            {pool &&
              (value === "both" ? (
                <TokenPair pool={pool} />
              ) : (
                <TokenAvatar token={value === "bid" ? pool.y : pool.x} />
              ))}
            {uiText(label)}
          </button>
        ))}
      </div>
      <Distribution
        strategy={strategy}
        count={width ?? 41}
        mode={rangeMode}
        binStep={pool?.binStep}
      />
      <div className="opening-range-fields">
        <div className="field-label">
          <label htmlFor="opening-lower">{uiText("Abaixo (%)")}</label>
          <span className="range-stepper">
            <button
              type="button"
              aria-label={uiText("Menos abaixo")}
              disabled={rangeMode === "ask" || !(lower > 0)}
              onClick={() => onLower(stepDown(lower))}
            >
              −
            </button>
            <DecimalField
              id="opening-lower"
              min={0}
              max={90}
              disabled={rangeMode === "ask"}
              value={rangeMode === "ask" ? 0 : lower}
              fallback={fallback}
              onChange={onLower}
            />
            <button
              type="button"
              aria-label={uiText("Mais abaixo")}
              disabled={rangeMode === "ask" || !(lower < 90)}
              onClick={() => onLower(stepUp(lower, 90))}
            >
              +
            </button>
          </span>
          {rangeMode !== "ask" && edges && (
            <small className="range-edge">{uiText(edges.below)}</small>
          )}
        </div>
        <div className="field-label">
          <label htmlFor="opening-upper">{uiText("Acima (%)")}</label>
          <span className="range-stepper">
            <button
              type="button"
              aria-label={uiText("Menos acima")}
              disabled={rangeMode === "bid" || !(upper > 0)}
              onClick={() => onUpper(stepDown(upper))}
            >
              −
            </button>
            <DecimalField
              id="opening-upper"
              min={0}
              max={500}
              disabled={rangeMode === "bid"}
              value={rangeMode === "bid" ? 0 : upper}
              fallback={fallback}
              onChange={onUpper}
            />
            <button
              type="button"
              aria-label={uiText("Mais acima")}
              disabled={rangeMode === "bid" || !(upper < 500)}
              onClick={() => onUpper(stepUp(upper, 500))}
            >
              +
            </button>
          </span>
          {rangeMode !== "bid" && edges && (
            <small className="range-edge">{uiText(edges.above)}</small>
          )}
        </div>
        <div className="preset-row">
          {(rangeMode === "bid"
            ? [1, 2, 5, 10, 50, 75, 80]
            : [1, 2, 5, 10]
          ).map((n) => (
            <button
              className={
                (
                  rangeMode === "bid"
                    ? lower === n
                    : rangeMode === "ask"
                      ? upper === n
                      : lower === n && upper === n
                )
                  ? "chip selected"
                  : "chip"
              }
              key={n}
              onClick={() => onPreset(n)}
            >
              {rangeMode === "bid" ? "−" : rangeMode === "ask" ? "+" : "±"}
              {n}%
            </button>
          ))}
          {!atDefault && (
            <button
              type="button"
              className="text-button"
              onClick={() => onPreset(fallback)}
              title={uiText(
                `Volta a faixa para ${formatPercent(fallback)} de cada lado`,
              )}
            >
              {uiText("Voltar ao padrão")}
            </button>
          )}
        </div>
      </div>
      <p className="opening-range-facts">
        <span>
          {uiText("Preço atual")} {number(pool?.price || 0)}{" "}
          {pool && <TokenLabel token={pool.y} />} {uiText("por")}{" "}
          {pool && <TokenLabel token={pool.x} />}
        </span>
        {range && width !== undefined && (
          <span>
            {uiText("Faixa")} {number(range.minPrice)} →{" "}
            {number(range.maxPrice)} {uiText("· bins")} {uiText(range.minBin)} →{" "}
            {uiText(range.maxBin)} ·{" "}
            <span className={width > maxBins ? "amber-text" : ""}>
              {width} {uiText("de")} {uiText(maxBins)} {uiText("bins")}
            </span>
          </span>
        )}
      </p>
      {!range && (
        <div className="error-banner">
          {uiText("A faixa precisa conter pelo menos um bin.")}
        </div>
      )}
    </div>
  );
}

const roundPct = (n: number) => Math.round(n * 100) / 100;
/** The − and + of a range field: 1 point up to 10%, 5 above. */
export const stepDown = (value: number) =>
  roundPct(Math.max(0, value > 10 ? value - 5 : value - 1));
export const stepUp = (value: number, max: number) =>
  roundPct(Math.min(max, value >= 10 ? value + 5 : value + 1));
const formatPercent = (n: number) => `${number(n)}%`;

export function rangeEdges(
  pool: Pool | null,
  range:
    | { minBin: number; maxBin: number; minPrice: number; maxPrice: number }
    | null
    | undefined,
  marketCap:
    | { at: (price: number) => number | undefined; scale: "mc" | "usd" }
    | undefined,
) {
  if (!pool || !range) return undefined;
  const scaled = marketCap && !tokenIsInverted(pool) ? marketCap : undefined;
  const text = (price: number) =>
    scaled ? valueScaleText(scaled.at(price), scaled.scale) : number(price);
  const active = pool.activeId;
  const bins = (n: number | undefined) =>
    n === undefined ? "" : ` · ${n} ${n === 1 ? "bin" : "bins"}`;
  return {
    below: `${text(range.minPrice)}${bins(active === undefined ? undefined : Math.max(0, active - range.minBin))}`,
    above: `${text(range.maxPrice)}${bins(active === undefined ? undefined : Math.max(0, range.maxBin - active))}`,
  };
}
