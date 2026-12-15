"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { Pause, Play, SkipBack, SkipForward } from "@phosphor-icons/react";
import { cardPrice, solFigure } from "@/lib/card-format";
import { formatUsd } from "@/lib/display-format";
import { chartTicks } from "@/lib/price-chart-model";
import {
  replayAt,
  segmentRange,
  type SimInput,
  type SimResult,
  type SimRun,
} from "@/lib/simulator";

/** The Simulador's charts (simulator-page.tsx): the value of each choice
 * over time, the price with the range and the rebalances, and what the
 * range held at any moment. SVG in the panel's tokens, like the card's
 * price chart (position-price-chart.tsx). */

export function simAmount(value: number, unit: string, signed = false) {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) < 1e-9) value = 0;
  const plus = signed && value > 0 ? "+" : "";
  if (unit === "US$") return `${plus}${formatUsd(value)}`;
  return `${plus}${solFigure(value)} ${unit}`;
}
export const simPct = (value: number) =>
  !Number.isFinite(value)
    ? "—"
    : Math.abs(value) < 0.005
      ? "0.00%"
      : `${value > 0 ? "+" : "−"}${Math.abs(value).toFixed(2)}%`;
/** "gain", "loss" or nothing for a zero (dust of float sums included). */
export const simTone = (value: number) =>
  value > 1e-9 ? "gain" : value < -1e-9 ? "loss" : "";

const H = 230;
const PAD = { left: 8, right: 96, top: 12, bottom: 22 };
const plotH = H - PAD.top - PAD.bottom;

function useChartWidth() {
  const figure = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const element = figure.current;
    if (!element) return;
    const update = () => {
      const measured = Math.round(element.getBoundingClientRect().width);
      if (measured > 0) setWidth(Math.max(320, measured));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [figure, width] as const;
}

const when = (t: number, withDate: boolean) =>
  new Date(t * 1000).toLocaleString(
    uiLocale(),
    withDate
      ? { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }
      : { hour: "2-digit", minute: "2-digit" },
  );
const dayText = (t: number) =>
  new Date(t * 1000).toLocaleDateString(uiLocale(), {
    day: "2-digit",
    month: "2-digit",
  });

/** Round times across the run for the bottom axis, at most `most`: the
 * day on a daily step, else the hour, with the day where it changes. */
export function timeAxis(first: number, last: number, most = 6) {
  const span = last - first;
  const step =
    [3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400, 2 * 86_400].find(
      (s) => span / s <= most,
    ) ?? 7 * 86_400;
  const ticks: { t: number; label: string }[] = [];
  let lastDay = "";
  for (let t = Math.ceil(first / step) * step; t <= last; t += step) {
    const day = dayText(t);
    ticks.push({
      t,
      label:
        step >= 86_400
          ? day
          : day !== lastDay
            ? `${day} ${when(t, false)}`
            : when(t, false),
    });
    lastDay = day;
  }
  return ticks;
}

/** Labels at their heights, pushed apart to `gap` so none overlap. */
function spread<T extends { at: number }>(items: T[], gap: number) {
  const sorted = [...items].sort((a, b) => a.at - b.at);
  const placed: (T & { shown: number })[] = [];
  for (const item of sorted) {
    const prev = placed.at(-1);
    placed.push({
      ...item,
      shown: prev ? Math.max(item.at, prev.shown + gap) : item.at,
    });
  }
  return placed;
}

/** A polyline path of `values`, at most ~900 points (every k-th, the last
 * kept). */
function linePath(
  times: number[],
  values: number[],
  x: (t: number) => number,
  y: (v: number) => number,
) {
  const stride = Math.max(1, Math.ceil(values.length / 900));
  let d = "";
  for (let i = 0; i < values.length; i += stride)
    d += `${d ? "L" : "M"}${x(times[i]).toFixed(1)} ${y(values[i]).toFixed(1)}`;
  const last = values.length - 1;
  if (last % stride)
    d += `L${x(times[last]).toFixed(1)} ${y(values[last]).toFixed(1)}`;
  return d;
}

function useHover(count: number, xOf: (i: number) => number, W: number) {
  const svg = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number>();
  const pick = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box?.width) return undefined;
    const at = ((clientX - box.left) / box.width) * W;
    let lo = 0;
    let hi = count - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xOf(mid) < at) lo = mid;
      else hi = mid;
    }
    return Math.abs(xOf(lo) - at) <= Math.abs(xOf(hi) - at) ? lo : hi;
  };
  return { svg, hover, setHover, pick };
}

/** "Valor no tempo": the strategy, the same range left alone and the
 * deposit's tokens held, in the quote token, with the deposit as a rule. */
export function EquityChart({
  result,
  unit,
}: {
  result: SimResult;
  unit: string;
}) {
  const [figure, W] = useChartWidth();
  const plotW = W - PAD.left - PAD.right;
  const times = result.run.points.map((p) => p.t);
  const same = result.run === result.idle;
  const series = [
    {
      key: "run",
      label: same ? "LP" : "Estratégia",
      className: "is-run",
      values: result.run.points.map((p) => p.value),
    },
    ...(same
      ? []
      : [
          {
            key: "idle",
            label: "LP parado",
            className: "is-idle",
            values: result.idle.points.map((p) => p.value),
          },
        ]),
    {
      key: "hodl",
      label: "HODL",
      className: "is-hodl",
      values: result.hodl.map((h) => h.value),
    },
  ];
  const all = [result.deposit, ...series.flatMap((s) => s.values)];
  const lowest = Math.min(...all);
  const highest = Math.max(...all);
  const pad = (highest - lowest || highest * 0.01) * 0.08;
  const low = lowest - pad;
  const high = highest + pad;
  const first = times[0];
  const last = times.at(-1)!;
  const x = (t: number) =>
    PAD.left + ((t - first) / Math.max(1, last - first)) * plotW;
  const y = (v: number) => PAD.top + ((high - v) / (high - low)) * plotH;
  const { svg, hover, setHover, pick } = useHover(
    times.length,
    (i) => x(times[i]),
    W,
  );
  const ticks = chartTicks(low, high, 4);
  const axis = timeAxis(first, last, Math.max(2, Math.floor(plotW / 110)));
  const tags = spread(
    series.map((s) => ({ ...s, at: y(s.values.at(-1)!) })),
    13,
  );
  return (
    <figure className="sim-chart" ref={figure}>
      <figcaption className="sim-chart-title">
        <strong>{uiText("Valor no tempo")}</strong>
        <span className="sim-legend">
          {series.map((s) => (
            <span key={s.key}>
              <i className={`sim-key ${s.className}`} />
              {uiText(s.label)}
            </span>
          ))}
          <span>
            <i className="sim-key is-deposit" />
            {uiText("Depósito")}
          </span>
        </span>
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={uiText(
          `Valor no tempo em ${unit}: ${series
            .map(
              (s) =>
                `${s.label} termina em ${simAmount(s.values.at(-1)!, unit)}`,
            )
            .join(", ")}.`,
        )}
        onPointerMove={(e) => setHover(pick(e.clientX))}
        onPointerLeave={() => setHover(undefined)}
      >
        {ticks.map((tick) => (
          <g key={tick} className="sim-grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
          </g>
        ))}
        <line
          className="sim-deposit"
          x1={PAD.left}
          x2={W - PAD.right}
          y1={y(result.deposit)}
          y2={y(result.deposit)}
        />
        {series.map((s) => (
          <path
            key={s.key}
            className={`sim-line ${s.className}`}
            d={linePath(times, s.values, x, y)}
          />
        ))}
        {/* The scale over the lines, with a halo so a line never hides it. */}
        {ticks.map((tick) => (
          <text
            key={tick}
            className="sim-axis-label"
            x={PAD.left + 2}
            y={y(tick) - 4}
          >
            {uiText(simAmount(tick, unit))}
          </text>
        ))}
        {tags.map((s) => (
          <text
            key={s.key}
            className={`sim-tag ${s.className}`}
            x={W - PAD.right + 6}
            y={s.shown + 4}
          >
            {uiText(s.label)}
          </text>
        ))}
        {axis.map((tick) => (
          <text
            key={tick.t}
            className="sim-time"
            x={x(tick.t)}
            y={H - 6}
            textAnchor="middle"
          >
            {uiText(tick.label)}
          </text>
        ))}
        {hover !== undefined && (
          <g className="sim-hover">
            <line
              x1={x(times[hover])}
              x2={x(times[hover])}
              y1={PAD.top}
              y2={H - PAD.bottom}
            />
            {series.map((s) => (
              <circle
                key={s.key}
                className={s.className}
                cx={x(times[hover])}
                cy={y(s.values[hover])}
                r={4}
              />
            ))}
          </g>
        )}
      </svg>
      <p className="sim-chart-note" role="status">
        {hover !== undefined ? (
          <>
            {uiText(when(times[hover], true))} ·{" "}
            {uiText(
              series
                .map((s) => `${s.label} ${simAmount(s.values[hover], unit)}`)
                .join(" · "),
            )}
          </>
        ) : (
          <>
            {uiText("Passe o mouse para ver cada momento · em")} {unit}
          </>
        )}
      </p>
    </figure>
  );
}

/** The rebalance just before and just after candle `index` of the run. */
export function rebalanceAround(
  run: Pick<SimRun, "rebalances">,
  index: number,
) {
  const marks = run.rebalances.map((mark) => mark.index);
  return {
    previous: [...marks].reverse().find((i) => i < index),
    following: marks.find((i) => i > index),
  };
}

/** The stacked area path between `bottom` and `top` (same times), at most
 * ~900 points like linePath. */
function areaPath(
  times: number[],
  bottom: number[],
  top: number[],
  x: (t: number) => number,
  y: (v: number) => number,
) {
  const stride = Math.max(1, Math.ceil(times.length / 900));
  const at: number[] = [];
  for (let i = 0; i < times.length; i += stride) at.push(i);
  if (at.at(-1) !== times.length - 1) at.push(times.length - 1);
  const up = at.map(
    (i, k) =>
      `${k ? "L" : "M"}${x(times[i]).toFixed(1)} ${y(top[i]).toFixed(1)}`,
  );
  const down = [...at]
    .reverse()
    .map((i) => `L${x(times[i]).toFixed(1)} ${y(bottom[i]).toFixed(1)}`);
  return `${up.join("")}${down.join("")}Z`;
}

/** The position's composition over time (HawkFi review, package 5): what
 * it held in the quote token and in the token, stacked, valued in the
 * quote token (fees aside are in "Valor no tempo"); each rebalance marked.
 * A click picks the moment the replay shows. */
export function CompositionChart({
  run,
  unit,
  token,
  cursor,
  onCursor,
}: {
  run: SimRun;
  unit: string;
  token: string;
  cursor: number;
  onCursor: (index: number) => void;
}) {
  const [figure, W] = useChartWidth();
  const plotW = W - PAD.left - PAD.right;
  const times = run.points.map((p) => p.t);
  const tokenPart = run.points.map((p) => Math.max(0, p.token));
  const quotePart = run.points.map((p) =>
    Math.max(0, p.value - p.fees - p.token),
  );
  const totals = quotePart.map((q, i) => q + tokenPart[i]);
  const high = (Math.max(...totals) || 1) * 1.08;
  const first = times[0];
  const last = times.at(-1)!;
  const x = (t: number) =>
    PAD.left + ((t - first) / Math.max(1, last - first)) * plotW;
  const y = (v: number) => PAD.top + ((high - v) / high) * plotH;
  const { svg, hover, setHover, pick } = useHover(
    times.length,
    (i) => x(times[i]),
    W,
  );
  const ticks = chartTicks(0, high, 4);
  const axis = timeAxis(first, last, Math.max(2, Math.floor(plotW / 110)));
  const zero = run.points.map(() => 0);
  const shown = hover ?? Math.min(cursor, times.length - 1);
  const tokenShare = (i: number) =>
    totals[i] > 0 ? Math.round((tokenPart[i] / totals[i]) * 100) : 0;
  const quoteWord = unit === "US$" ? "dólar" : unit;
  return (
    <figure className="sim-chart" ref={figure}>
      <figcaption className="sim-chart-title">
        <strong>{uiText("Composição no tempo")}</strong>
        <span className="sim-legend">
          <span>
            <i className="sim-key is-token" />
            {uiText(token)}
          </span>
          <span>
            <i className="sim-key is-quote" />
            {uiText(quoteWord)}
          </span>
          {run.rebalances.length > 0 && (
            <span>
              <i className="sim-key is-rebalance" />
              {uiText("Rebalanceamento")}
            </span>
          )}
        </span>
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={uiText(
          `Composição da posição em ${unit}: termina com ${tokenShare(times.length - 1)}% em ${token} e ${100 - tokenShare(times.length - 1)}% em ${quoteWord}.`,
        )}
        onPointerMove={(e) => setHover(pick(e.clientX))}
        onPointerLeave={() => setHover(undefined)}
        onClick={(e) => {
          const index = pick(e.clientX);
          if (index !== undefined) onCursor(index);
        }}
      >
        {ticks.map((tick) => (
          <g key={tick} className="sim-grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
          </g>
        ))}
        <path
          className="sim-area is-quote"
          d={areaPath(times, zero, quotePart, x, y)}
        />
        <path
          className="sim-area is-token"
          d={areaPath(times, quotePart, totals, x, y)}
        />
        {/* The seam between the two, in the surface colour. */}
        <path className="sim-seam" d={linePath(times, quotePart, x, y)} />
        {run.rebalances.map((mark) => (
          <line
            key={mark.index}
            className="sim-rebalance-rule"
            x1={x(mark.t)}
            x2={x(mark.t)}
            y1={PAD.top}
            y2={H - PAD.bottom}
          />
        ))}
        {ticks.map((tick) => (
          <text
            key={tick}
            className="sim-axis-label"
            x={PAD.left + 2}
            y={y(tick) - 4}
          >
            {uiText(simAmount(tick, unit))}
          </text>
        ))}
        <text
          className="sim-tag"
          x={W - PAD.right + 6}
          y={y(totals.at(-1)! - tokenPart.at(-1)! / 2) + 4}
        >
          {uiText(token)} {uiText(tokenShare(times.length - 1))}%
        </text>
        {axis.map((tick) => (
          <text
            key={tick.t}
            className="sim-time"
            x={x(tick.t)}
            y={H - 6}
            textAnchor="middle"
          >
            {uiText(tick.label)}
          </text>
        ))}
        <line
          className={hover !== undefined ? "sim-hover-rule" : "sim-cursor"}
          x1={x(times[shown])}
          x2={x(times[shown])}
          y1={PAD.top}
          y2={H - PAD.bottom}
        />
      </svg>
      <p className="sim-chart-note" role="status">
        {uiText(when(times[shown], true))} · {uiText(token)}{" "}
        {uiText(simAmount(tokenPart[shown], unit))} ({uiText(tokenShare(shown))}
        %) · {uiText(quoteWord)} {uiText(simAmount(quotePart[shown], unit))} (
        {uiText(100 - tokenShare(shown))}%)
      </p>
    </figure>
  );
}

/** "Preço e faixa": the token's price, the range held between rebalances
 * and each rebalance; a click picks the moment the replay shows. */
export function PriceRangeChart({
  input,
  run,
  cursor,
  onCursor,
  unit,
}: {
  input: Pick<SimInput, "pool" | "candles">;
  run: SimRun;
  cursor: number;
  onCursor: (index: number) => void;
  unit: string;
}) {
  const [figure, W] = useChartWidth();
  const plotW = W - PAD.left - PAD.right;
  const times = run.points.map((p) => p.t);
  const prices = run.points.map((p) => p.price);
  const bands = run.segments.map((s) => ({
    ...s,
    ...segmentRange(input.pool, s),
  }));
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  // A wide range would flatten the price: it is drawn clipped.
  const lowest = Math.min(
    minPrice,
    ...bands.map((b) => Math.max(b.low, minPrice * 0.6)),
  );
  const highest = Math.max(
    maxPrice,
    ...bands.map((b) => Math.min(b.high, maxPrice * 1.6)),
  );
  const pad = (highest - lowest || highest * 0.02) * 0.06;
  const low = Math.max(lowest - pad, lowest * 0.5);
  const high = highest + pad;
  const first = times[0];
  const last = times.at(-1)!;
  const x = (t: number) =>
    PAD.left + ((t - first) / Math.max(1, last - first)) * plotW;
  const y = (v: number) =>
    PAD.top +
    ((high - Math.min(high, Math.max(low, v))) / (high - low)) * plotH;
  const { svg, hover, setHover, pick } = useHover(
    times.length,
    (i) => x(times[i]),
    W,
  );
  const ticks = chartTicks(low, high, 4);
  const axis = timeAxis(first, last, Math.max(2, Math.floor(plotW / 110)));
  const shown = hover ?? cursor;
  return (
    <figure className="sim-chart" ref={figure}>
      <figcaption className="sim-chart-title">
        <strong>{uiText("Preço e faixa")}</strong>
        <span className="sim-legend">
          <span>
            <i className="sim-key is-price" />
            {uiText("Preço")}
          </span>
          <span>
            <i className="sim-key is-band" />
            {uiText("Faixa")}
          </span>
          {run.rebalances.length > 0 && (
            <span>
              <i className="sim-key is-rebalance" />
              {uiText("Rebalanceamento")}
            </span>
          )}
        </span>
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={uiText(
          `Preço do token em ${unit} de ${cardPrice(prices[0])} a ${cardPrice(prices.at(-1)!)}, ${run.rebalances.length} rebalanceamentos.`,
        )}
        onPointerMove={(e) => setHover(pick(e.clientX))}
        onPointerLeave={() => setHover(undefined)}
        onClick={(e) => {
          const at = pick(e.clientX);
          if (at !== undefined) onCursor(at);
        }}
      >
        {ticks.map((tick) => (
          <g key={tick} className="sim-grid">
            <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
            <text x={W - PAD.right + 6} y={y(tick) + 4}>
              {uiText(cardPrice(tick))}
            </text>
          </g>
        ))}
        {bands.map((b) => (
          <rect
            key={b.from}
            className="sim-band"
            x={x(times[b.from])}
            width={Math.max(1, x(times[b.to]) - x(times[b.from]))}
            y={y(b.high)}
            height={Math.max(1, y(b.low) - y(b.high))}
          >
            <title>
              {uiText(
                `Faixa: ${cardPrice(b.low)} a ${cardPrice(b.high)} ${unit}`,
              )}
            </title>
          </rect>
        ))}
        <path className="sim-price" d={linePath(times, prices, x, y)} />
        {run.rebalances.map((r) => (
          <circle
            key={r.index}
            className="sim-rebalance"
            cx={x(r.t)}
            cy={y(r.price)}
            r={4}
          >
            <title>
              {uiText(
                `Rebalanceamento ${when(r.t, true)} · custo ${simAmount(r.cost, unit)}`,
              )}
            </title>
          </circle>
        ))}
        <line
          className="sim-cursor"
          x1={x(times[shown])}
          x2={x(times[shown])}
          y1={PAD.top}
          y2={H - PAD.bottom}
        />
        {axis.map((tick) => (
          <text
            key={tick.t}
            className="sim-time"
            x={x(tick.t)}
            y={H - 6}
            textAnchor="middle"
          >
            {uiText(tick.label)}
          </text>
        ))}
      </svg>
      <p className="sim-chart-note" role="status">
        {uiText(when(times[shown], true))} {uiText("· preço")}{" "}
        {uiText(cardPrice(prices[shown]))} {unit} ·{" "}
        {run.points[shown].inRange
          ? uiText("na faixa")
          : uiText("fora da faixa")}{" "}
        {uiText("· clique para ver a liquidez nesse momento")}
      </p>
    </figure>
  );
}

const MAX_BARS = 160;

/** "Liquidez": the range's bins at one moment, the token's part and the
 * quote's part of each, the price as a line; a slider and ▶ replay it. */
export function LiquidityReplay({
  input,
  run,
  index,
  setIndex,
  unit,
  token,
}: {
  input: Pick<SimInput, "pool" | "candles">;
  run: SimRun;
  index: number;
  setIndex: (index: number) => void;
  unit: string;
  token: string;
}) {
  const [figure, W] = useChartWidth();
  const plotW = W - PAD.left - PAD.right;
  const [playing, setPlaying] = useState(false);
  const count = run.points.length;
  const latest = useRef(index);
  latest.current = index;
  useEffect(() => {
    if (!playing) return;
    const step = Math.max(1, Math.round(count / 240));
    const timer = setInterval(() => {
      const next = latest.current + step;
      if (next >= count - 1) {
        setIndex(count - 1);
        setPlaying(false);
      } else setIndex(next);
    }, 60);
    return () => clearInterval(timer);
  }, [playing, count, setIndex]);
  const at = replayAt(input, run, index);
  // "Pular para o rebalanceamento" (package 5): the moments the range moved.
  const { previous, following } = rebalanceAround(run, index);
  // Wide ranges are drawn in groups of bins.
  const group = Math.max(1, Math.ceil(at.bins.length / MAX_BARS));
  const bars: { price: number; token: number; quote: number }[] = [];
  for (let i = 0; i < at.bins.length; i += group) {
    const part = at.bins.slice(i, i + group);
    bars.push({
      price: part[0].price,
      token: part.reduce((s, b) => s + b.token, 0),
      quote: part.reduce((s, b) => s + b.quote, 0),
    });
  }
  const tallest = Math.max(...bars.map((b) => b.token + b.quote), 1e-12);
  const RH = 150;
  const base = RH - 18;
  const width = plotW + PAD.right - 8;
  const barW = width / bars.length;
  const h = (v: number) => (v / tallest) * (base - 8);
  // Where the price sits among the bars.
  let priceAt = bars.findIndex((b) => b.price > at.price);
  if (priceAt < 0) priceAt = bars.length;
  const priceX = PAD.left + Math.min(bars.length, priceAt) * barW;
  const held = at.bins.reduce(
    (s, b) => ({ token: s.token + b.token, quote: s.quote + b.quote }),
    { token: 0, quote: 0 },
  );
  const t = run.points[index].t;
  return (
    <figure className="sim-chart" ref={figure}>
      <figcaption className="sim-chart-title">
        <strong>{uiText("Liquidez")}</strong>
        <span className="sim-legend">
          <span>
            <i className="sim-key is-token" />
            {uiText(token)}
          </span>
          <span>
            <i className="sim-key is-quote" />
            {unit === "US$" ? uiText("Dólar") : unit}
          </span>
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${RH}`}
        role="img"
        aria-label={uiText(
          `Liquidez em ${when(t, true)}: ${simAmount(held.token, unit)} em ${token} e ${simAmount(held.quote, unit)} em ${unit}.`,
        )}
      >
        {bars.map((b, i) => {
          const qh = h(b.quote);
          const th = h(b.token);
          const bx = PAD.left + i * barW;
          const w = Math.max(0.5, barW - (barW > 3 ? 1 : 0));
          return (
            <g key={i}>
              {qh > 0 && (
                <rect
                  className="sim-bin is-quote"
                  x={bx}
                  width={w}
                  y={base - qh}
                  height={qh}
                />
              )}
              {th > 0 && (
                <rect
                  className="sim-bin is-token"
                  x={bx}
                  width={w}
                  y={base - qh - th}
                  height={th}
                />
              )}
            </g>
          );
        })}
        <line className="sim-now" x1={priceX} x2={priceX} y1={4} y2={base} />
        <text className="sim-time" x={PAD.left} y={RH - 4}>
          {uiText(cardPrice(bars[0].price))}
        </text>
        <text
          className="sim-time"
          x={PAD.left + width}
          y={RH - 4}
          textAnchor="end"
        >
          {uiText(cardPrice(at.bins.at(-1)!.price))}
        </text>
      </svg>
      <div className="sim-replay">
        <button
          type="button"
          className="button small"
          aria-label={playing ? uiText("Pausar") : uiText("Reproduzir")}
          onClick={() => {
            if (!playing && index >= count - 1) setIndex(0);
            setPlaying(!playing);
          }}
        >
          {playing ? <Pause size={12} /> : <Play size={12} />}
        </button>
        {run.rebalances.length > 0 && (
          <>
            <button
              type="button"
              className="button small"
              aria-label={uiText("Rebalanceamento anterior")}
              title={uiText("Rebalanceamento anterior")}
              disabled={previous === undefined}
              onClick={() => {
                setPlaying(false);
                setIndex(previous!);
              }}
            >
              <SkipBack size={12} />
            </button>
            <button
              type="button"
              className="button small"
              aria-label={uiText("Próximo rebalanceamento")}
              title={uiText("Próximo rebalanceamento")}
              disabled={following === undefined}
              onClick={() => {
                setPlaying(false);
                setIndex(following!);
              }}
            >
              <SkipForward size={12} />
            </button>
          </>
        )}
        <input
          type="range"
          min={0}
          max={count - 1}
          value={index}
          aria-label={uiText("Momento da reprodução")}
          onChange={(e) => {
            setPlaying(false);
            setIndex(Number(e.target.value));
          }}
        />
        <span className="sim-replay-time">
          {uiText(when(t, true))} · {uiText(simAmount(held.token, unit))}{" "}
          {uiText("em")} {uiText(token)} · {uiText(simAmount(held.quote, unit))}{" "}
          {uiText("em")} {unit === "US$" ? uiText("dólar") : unit}
        </span>
      </div>
    </figure>
  );
}
