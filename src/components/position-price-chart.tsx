"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PoolMarketCap } from "@/lib/market-cap-scale";
import {
  CANDLE_FRAMES,
  DEFAULT_CANDLE_FRAME,
  chartTicks,
  priceChartModel,
  priceChartModes,
  type CandleFrame,
  type PoolCandle,
  type PriceChartMode,
  type PriceChartModel,
} from "@/lib/price-chart-model";
import { api } from "@/lib/terminal-api";
import { tokenIsInverted } from "@/lib/token-side";
import type { Position } from "@/lib/types";

/** The card's "Gráfico de preço": the pool's candles with the range, the
 * TP/SL levels and the price now (price-chart-model.ts), read only while
 * it is open (pool-candles.ts, the Meteora data API) and again every 60 s
 * while it stays open. Closed, it reads nothing. */
export function PositionPriceChart({
  position,
  marketCap,
  levels,
}: {
  position: Position;
  marketCap?: PoolMarketCap;
  levels?: { takeProfitBin?: number; stopLossBin?: number };
}) {
  const [open, setOpen] = useState(false);
  const [frame, setFrame] = useState<CandleFrame>(DEFAULT_CANDLE_FRAME);
  const [mode, setMode] = useState<PriceChartMode>("value");
  const current = usePoolCandles(position.pool.address, frame, open);
  const modes = priceChartModes(position.pool, marketCap);
  const shownMode = modes.includes(mode) ? mode : modes[0];
  const model = useMemo(
    () =>
      current?.candles
        ? priceChartModel({
            position,
            candles: current.candles,
            mode: shownMode,
            marketCap,
            levels,
          })
        : undefined,
    [current, position, shownMode, marketCap, levels],
  );
  return (
    <details
      className="position-price-chart"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {uiText("Gráfico de preço")}{" "}
        <span>{uiText(CANDLE_FRAMES[frame].label)}</span>
      </summary>
      {open && (
        <div className="price-chart-body">
          <PriceChartControls
            frame={frame}
            setFrame={setFrame}
            modes={modes}
            mode={shownMode}
            setMode={setMode}
            valueLabel={marketCap?.scale === "usd" ? "US$" : "MC"}
            quote={quoteSymbol(position.pool)}
          />
          {model ? (
            <PriceChartSvg model={model} frame={frame} />
          ) : (
            <p className="price-chart-note" role="status">
              {uiText(
                current?.error ??
                  (current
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

/** The pool's candles of `frame` (pool-candles.ts), read while `enabled`
 * and again every 60 s; undefined until the first answer. A later failure
 * keeps the candles already drawn. */
export function usePoolCandles(
  pool: string,
  frame: CandleFrame,
  enabled: boolean,
) {
  const [read, setRead] = useState<{
    key: string;
    candles?: PoolCandle[];
    error?: string;
  }>();
  const key = `${pool}:${frame}`;
  useEffect(() => {
    if (!enabled || !pool) return;
    const abort = new AbortController();
    const load = () =>
      api<{ candles: PoolCandle[] }>(
        `pool-candles?address=${encodeURIComponent(pool)}&frame=${frame}`,
        undefined,
        abort.signal,
      ).then(
        (result) => {
          if (!abort.signal.aborted) setRead({ key, candles: result.candles });
        },
        (error) => {
          if (abort.signal.aborted) return;
          setRead((old) =>
            old?.key === key && old.candles
              ? old
              : {
                  key,
                  error:
                    error instanceof Error && error.message
                      ? error.message
                      : "Velas indisponíveis agora.",
                },
          );
        },
      );
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [enabled, key, pool, frame]);
  return read?.key === key ? read : undefined;
}

/** The token the pool quotes the token in (SOL is X in an inverted pool). */
export const quoteSymbol = (pool: Position["pool"]) =>
  (tokenIsInverted(pool) ? pool.x : pool.y).symbol;

/** The chart's period and unit switches. */
export function PriceChartControls({
  frame,
  setFrame,
  modes,
  mode,
  setMode,
  valueLabel,
  quote,
}: {
  frame: CandleFrame;
  setFrame: (frame: CandleFrame) => void;
  modes: PriceChartMode[];
  mode: PriceChartMode;
  setMode: (mode: PriceChartMode) => void;
  valueLabel: string;
  quote: string;
}) {
  return (
    <div className="price-chart-controls">
      <div
        className="segmented"
        role="group"
        aria-label={uiText("Período das velas")}
      >
        {(Object.keys(CANDLE_FRAMES) as CandleFrame[]).map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={f === frame}
            className={f === frame ? "active" : undefined}
            title={uiText(CANDLE_FRAMES[f].label)}
            onClick={() => setFrame(f)}
          >
            {uiText(f)}
          </button>
        ))}
      </div>
      {modes.length > 1 && (
        <div
          className="segmented"
          role="group"
          aria-label={uiText("Unidade do gráfico")}
        >
          {modes.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={m === mode}
              className={m === mode ? "active" : undefined}
              onClick={() => setMode(m)}
            >
              {m === "value" ? uiText(valueLabel) : uiText(quote)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const W = 640;
const H = 230;
const PAD = { left: 6, right: 84, top: 10, bottom: 22 };

/** The drawing: candles, the range band, the lines, axes and the hover. */
export function PriceChartSvg({
  model,
  frame,
  profile,
  edges,
}: {
  model: PriceChartModel;
  frame: CandleFrame;
  /** The pool's liquidity per bin (value in the chart's unit, amount in
   * any one unit), drawn as bars from the right edge of the plot. */
  profile?: { value: number; amount: number }[];
  /** Tag the range's edges ("mín", "máx"): the opening shows the range it
   * is choosing. */
  edges?: boolean;
}) {
  const [hover, setHover] = useState<number>();
  const svg = useRef<SVGSVGElement>(null);
  const frameSec = frameSeconds(frame);
  const first = model.candles[0].t;
  const last = model.candles[model.candles.length - 1].t;
  const span = Math.max(frameSec, last - first + frameSec);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - first) / span) * plotW;
  const y = (v: number) =>
    PAD.top + ((model.high - v) / (model.high - model.low)) * plotH;
  const body = Math.max(1, (plotW / (span / frameSec)) * 0.62);
  const ticks = chartTicks(model.low, model.high, 4);
  const times = timeTicks(first, last, frame);
  const lines = [
    model.takeProfit !== undefined && {
      key: "tp",
      value: model.takeProfit,
      label: "TP",
      className: "is-tp",
    },
    model.stopLoss !== undefined && {
      key: "sl",
      value: model.stopLoss,
      label: "SL",
      className: "is-sl",
    },
    model.now !== undefined && {
      key: "now",
      value: model.now,
      label: "agora",
      className: "is-now",
    },
    edges &&
      model.range && {
        key: "max",
        value: model.range.high,
        label: "máx",
        className: "is-edge",
      },
    edges &&
      model.range && {
        key: "min",
        value: model.range.low,
        label: "mín",
        className: "is-edge",
      },
  ].filter((line): line is Exclude<typeof line, false | undefined> => !!line);
  const bars = profileBars(profile, model, y, plotW * 0.24);
  const labels = spread(
    lines.map((line) => ({ ...line, at: y(line.value) })),
    13,
  );
  const shown = hover !== undefined ? model.candles[hover] : undefined;
  const pick = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || !box.width) return;
    const at = ((clientX - box.left) / box.width) * W;
    let best = 0;
    for (let i = 1; i < model.candles.length; i++)
      if (
        Math.abs(x(model.candles[i].t + frameSec / 2) - at) <
        Math.abs(x(model.candles[best].t + frameSec / 2) - at)
      )
        best = i;
    setHover(best);
  };
  const lastCandle = model.candles[model.candles.length - 1];
  return (
    <figure className="price-chart">
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={uiText(
          `Velas de ${model.unit}: último fechamento ${model.text(lastCandle.close)}${model.range ? `, faixa de ${model.text(model.range.low)} a ${model.text(model.range.high)}` : ""}.`,
        )}
        onPointerMove={(event) => pick(event.clientX)}
        onPointerLeave={() => setHover(undefined)}
      >
        {ticks.map((tick) => (
          <g key={tick} className="price-chart-grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
            {/* A tick's words give way to a line's tag at its height. */}
            {!labels.some((tag) => Math.abs(tag.shown - y(tick)) < 12) && (
              <text x={W - PAD.right + 6} y={y(tick) + 4}>
                {uiText(model.text(tick))}
              </text>
            )}
          </g>
        ))}
        {model.range && (
          <rect
            className="price-chart-range"
            x={PAD.left}
            width={plotW}
            y={y(Math.min(model.range.high, model.high))}
            height={Math.max(
              1,
              y(Math.max(model.range.low, model.low)) -
                y(Math.min(model.range.high, model.high)),
            )}
          >
            <title>
              {uiText(
                `Faixa: ${model.text(model.range.low)} a ${model.text(model.range.high)}`,
              )}
            </title>
          </rect>
        )}
        {bars.map((bar) => (
          <rect
            key={bar.y}
            className={`price-chart-depth ${bar.quote ? "is-quote" : "is-token"}`}
            x={W - PAD.right - bar.width}
            width={bar.width}
            y={bar.y - 1.25}
            height={2.5}
          />
        ))}
        {model.candles.map((c, i) => {
          const cx = x(c.t + frameSec / 2);
          const top = y(Math.max(c.open, c.close));
          const bottom = y(Math.min(c.open, c.close));
          return (
            <g
              key={c.t}
              className={`price-chart-candle ${c.up ? "is-up" : "is-down"}${i === hover ? " is-hover" : ""}`}
            >
              <line x1={cx} x2={cx} y1={y(c.high)} y2={y(c.low)} />
              <rect
                x={cx - body / 2}
                width={body}
                y={top}
                height={Math.max(1, bottom - top)}
                rx={Math.min(1.5, body / 4)}
              />
            </g>
          );
        })}
        {lines.map((line) => (
          <line
            key={line.key}
            className={`price-chart-line ${line.className}`}
            x1={PAD.left}
            x2={W - PAD.right}
            y1={y(line.value)}
            y2={y(line.value)}
          />
        ))}
        {labels.map((line) => (
          <text
            key={line.key}
            className={`price-chart-tag ${line.className}`}
            x={W - PAD.right + 6}
            y={line.shown + 4}
          >
            {uiText(line.label)} {uiText(model.text(line.value))}
          </text>
        ))}
        {times.map((t) => (
          <text
            key={t}
            className="price-chart-time"
            x={x(t)}
            y={H - 6}
            textAnchor="middle"
          >
            {uiText(timeText(t, frame))}
          </text>
        ))}
      </svg>
      <figcaption className="price-chart-legend">
        {shown ? (
          <span>
            {uiText(dateTimeText(shown.t))} {uiText("· A")}{" "}
            {uiText(model.text(shown.open))} {uiText("· M")}{" "}
            {uiText(model.text(shown.high))} {uiText("· m")}{" "}
            {uiText(model.text(shown.low))} {uiText("· F")}{" "}
            {uiText(model.text(shown.close))}
          </span>
        ) : (
          <span>
            {model.range && <i className="price-chart-key is-range" />}
            {model.range && uiText("Faixa ")}
            {bars.length > 0 && (
              <>
                <i className="price-chart-key is-depth" />
                {uiText("Liquidez da pool")}{" "}
              </>
            )}
            {model.takeProfit !== undefined && (
              <>
                <i className="price-chart-key is-tp" />
                {uiText("TP")}{" "}
              </>
            )}
            {model.stopLoss !== undefined && (
              <>
                <i className="price-chart-key is-sl" />
                {uiText("SL")}{" "}
              </>
            )}
            {model.unit === "MC" || model.unit === "Preço"
              ? ""
              : uiText(`· em ${model.unit} `)}
            {uiText("· Meteora · passe o mouse para ver cada vela")}
          </span>
        )}
      </figcaption>
    </figure>
  );
}

/** The profile in rows of 3 px (a wide pool has hundreds of bins), each
 * as long as its share of the fullest row; a row below the price holds the
 * quote, one above the token. Rows outside the drawn span are left out. */
export function profileBars(
  profile: { value: number; amount: number }[] | undefined,
  model: Pick<PriceChartModel, "low" | "high" | "now">,
  y: (value: number) => number,
  widest: number,
) {
  if (!profile?.length) return [];
  const rows = new Map<number, { amount: number; quote: boolean }>();
  for (const bin of profile) {
    if (!(bin.amount > 0) || bin.value < model.low || bin.value > model.high)
      continue;
    const row = Math.round(y(bin.value) / 3) * 3;
    const old = rows.get(row);
    rows.set(row, {
      amount: (old?.amount ?? 0) + bin.amount,
      quote: model.now !== undefined ? bin.value < model.now : false,
    });
  }
  const fullest = Math.max(0, ...[...rows.values()].map((r) => r.amount));
  if (!fullest) return [];
  return [...rows.entries()].map(([row, r]) => ({
    y: row,
    width: Math.max(1, (r.amount / fullest) * widest),
    quote: r.quote,
  }));
}

const frameSeconds = (frame: CandleFrame) =>
  ({ "5m": 300, "30m": 1800, "1h": 3600, "4h": 14400 })[frame];

/** Labels at the lines' heights, pushed apart to `gap` so none overlap. */
function spread<T extends { at: number }>(items: T[], gap: number) {
  const sorted = [...items].sort((a, b) => a.at - b.at);
  const placed: (T & { shown: number })[] = [];
  for (const item of sorted) {
    const prev = placed[placed.length - 1];
    placed.push({
      ...item,
      shown: prev ? Math.max(item.at, prev.shown + gap) : item.at,
    });
  }
  return placed;
}

const TIME_STEP: Record<CandleFrame, number> = {
  "5m": 3600,
  "30m": 6 * 3600,
  "1h": 12 * 3600,
  "4h": 86400,
};
/** Round times across the candles, at most 5. */
export function timeTicks(first: number, last: number, frame: CandleFrame) {
  const base = TIME_STEP[frame];
  const step = base * Math.max(1, Math.ceil((last - first) / (base * 5)));
  const ticks: number[] = [];
  for (let t = Math.ceil(first / step) * step; t <= last; t += step)
    ticks.push(t);
  return ticks;
}
const timeText = (t: number, frame: CandleFrame) => {
  const date = new Date(t * 1000);
  return frame === "4h" || frame === "1h"
    ? date.toLocaleDateString(uiLocale(), { day: "2-digit", month: "2-digit" })
    : date.toLocaleTimeString(uiLocale(), {
        hour: "2-digit",
        minute: "2-digit",
      });
};
const dateTimeText = (t: number) =>
  new Date(t * 1000).toLocaleString(uiLocale(), {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
