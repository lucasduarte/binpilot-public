"use client";

import { uiText } from "@/lib/i18n";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { cardAmount } from "@/lib/card-format";
import { formatNumber } from "@/lib/display-format";
import type { OutcomeMark } from "@/lib/outcome-marks";
import { chartTicks } from "@/lib/price-chart-model";
import {
  outcomePoints,
  poolPriceOf,
  type Outcome,
} from "@/lib/position-outcome";
import { levelText, signedPercent, type LevelScale } from "@/lib/range-level";
import type { Pool } from "@/lib/types";
import { useChartWidth } from "./use-chart-width";

/** "Resultado por preço": what a range ends with at each price of the token
 * (position-outcome.ts), for the opening being drawn and for an open
 * position. The zero line is what was put in; the price now, the break-even
 * and the TP/SL are marked on the curve itself. SVG in the panel's tokens,
 * like the other charts. */

const H = 196;
const PAD = { left: 6, right: 10, top: 24, bottom: 22 };
const LETTER = 6.3;

/** The prices drawn: the range with some room on both sides, and the marks
 * that are not so far away that the range would shrink into a corner. */
export function outcomeSpan(
  outcome: Pick<Outcome, "low" | "high" | "now">,
  marks: readonly { price: number }[] = [],
) {
  const width = outcome.high - outcome.low;
  const near = [outcome.now, ...marks.map((m) => m.price)].filter(
    (p) => p >= outcome.low - width && p <= outcome.high + width,
  );
  return {
    from: Math.max(
      0,
      Math.min(
        outcome.low - width * 0.22,
        ...near.map((p) => p - width * 0.06),
      ),
    ),
    to: Math.max(
      outcome.high + width * 0.12,
      ...near.map((p) => p + width * 0.06),
    ),
  };
}

export const outcomePercent = (result: number, placed: number | undefined) =>
  placed ? signedPercent((result / placed) * 100) : undefined;

export function OutcomeCurve({
  outcome,
  pool,
  marketCap,
  marks,
  name,
  compare,
  hidden = false,
}: {
  outcome: Outcome;
  pool: Pool;
  marketCap?: LevelScale;
  marks: OutcomeMark[];
  /** What the curve is ("Bid-Ask", "Esta posição"). */
  name: string;
  /** Another shape over the same range, for the same money. */
  compare?: { name: string; at: (t: number) => number };
  hidden?: boolean;
}) {
  const [figure, W] = useChartWidth();
  const [picked, setPicked] = useState<number>();
  const svg = useRef<SVGSVGElement>(null);
  const clip = useId();
  const { from, to } = outcomeSpan(outcome, marks);
  const drawn = marks.filter((m) => m.price > from && m.price < to);
  const points = outcomePoints(outcome, from, to, [
    outcome.low,
    outcome.high,
    ...drawn.map((m) => m.price),
  ]);
  const other = compare && points.map((p) => compare.at(p.price));
  const values = [0, ...points.map((p) => p.result), ...(other ?? [])];
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const pad = (highest - lowest || 1) * 0.1;
  const low = lowest - pad;
  const high = highest + pad;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - from) / (to - from)) * plotW;
  const y = (v: number) => PAD.top + ((high - v) / (high - low)) * plotH;
  const path = (results: number[]) =>
    results
      .map(
        (v, i) =>
          `${i ? "L" : "M"}${x(points[i].price).toFixed(1)} ${y(v).toFixed(1)}`,
      )
      .join("");
  const line = path(points.map((p) => p.result));
  const zero = y(0);
  const area = `${line}L${x(points.at(-1)!.price).toFixed(1)} ${zero.toFixed(1)}L${x(points[0].price).toFixed(1)} ${zero.toFixed(1)}Z`;
  const money = (v: number, signed = true) =>
    hidden ? "••••" : cardAmount(v, outcome.unit, signed);
  const price = (t: number) =>
    levelText({ pool, minBin: 0, maxBin: 0 }, poolPriceOf(pool, t), marketCap);
  const pick = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box?.width) return;
    const t =
      from +
      ((((clientX - box.left) / box.width) * W - PAD.left) / plotW) *
        (to - from);
    setPicked(nearest(points, t));
  };
  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "Escape") return setPicked(undefined);
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    const at =
      step !== undefined
        ? (picked ?? nearest(points, outcome.now)) +
          step * (picked === undefined ? 0 : e.shiftKey ? 10 : 1)
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? points.length - 1
            : undefined;
    if (at === undefined) return;
    e.preventDefault();
    setPicked(Math.min(points.length - 1, Math.max(0, at)));
  };
  const shown = picked === undefined ? undefined : points[picked];
  // The words over the marks, dropped where two would touch: the price now
  // stays, then the stop, the break-even and the target.
  const rank = ["now", "sl", "even", "tp"];
  const words = [...drawn]
    .sort((a, b) => rank.indexOf(a.key) - rank.indexOf(b.key))
    .reduce<{ mark: OutcomeMark; at: number; half: number }[]>((kept, mark) => {
      const half = (uiText(mark.label).length * LETTER) / 2 + 3;
      const at = Math.min(W - half, Math.max(half, x(mark.price)));
      if (!kept.some((k) => Math.abs(k.at - at) < k.half + half))
        kept.push({ mark, at, half });
      return kept;
    }, []);
  // The bottom labels are the range's own edges: what the curve is about.
  const edges = [
    { t: outcome.low, text: price(outcome.low) },
    { t: outcome.high, text: price(outcome.high) },
  ].map((edge) => {
    const half = (edge.text.length * LETTER) / 2;
    return { ...edge, x: Math.min(W - half, Math.max(half, x(edge.t))), half };
  });
  const bothEdges = edges[1].x - edges[0].x > edges[0].half + edges[1].half + 8;
  const bottom = outcome.at(outcome.low);
  const percent = outcomePercent(bottom, outcome.placed);
  return (
    <figure className="outcome-chart" ref={figure}>
      <figcaption className="outcome-legend">
        <span>
          <i className="outcome-key is-main" />
          {uiText(name)}
        </span>
        {compare && (
          <span>
            <i className="outcome-key is-other" />
            {uiText(compare.name)}
          </span>
        )}
        <span>
          <i className="outcome-key is-zero" />
          {uiText(outcome.unit === "sol" ? "ficar em SOL" : "ficar em dólar")}
        </span>
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        tabIndex={0}
        aria-label={uiText(
          `Resultado por preço: no piso da faixa, ${price(outcome.low)}, ${money(bottom)}${percent && !hidden ? ` (${percent})` : ""}. Use as setas para ler cada preço.`,
        )}
        onPointerDown={(e) => pick(e.clientX)}
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setPicked(undefined)}
        onKeyDown={onKeyDown}
        onBlur={() => setPicked(undefined)}
      >
        <defs>
          <clipPath id={`${clip}-up`}>
            <rect x={0} width={W} y={0} height={Math.max(0, zero)} />
          </clipPath>
          <clipPath id={`${clip}-down`}>
            <rect x={0} width={W} y={zero} height={Math.max(0, H - zero)} />
          </clipPath>
        </defs>
        <rect
          className="outcome-range"
          x={x(outcome.low)}
          width={Math.max(0, x(outcome.high) - x(outcome.low))}
          y={PAD.top}
          height={plotH}
        />
        {chartTicks(low, high, 3)
          .filter((tick) => Math.abs(y(tick) - zero) > 14)
          .map((tick) => (
            <g key={tick} className="outcome-grid">
              <line
                x1={PAD.left}
                x2={W - PAD.right}
                y1={y(tick)}
                y2={y(tick)}
              />
              <text x={W - PAD.right - 2} y={y(tick) - 4} textAnchor="end">
                {money(tick)}
              </text>
            </g>
          ))}
        <path
          className="outcome-area is-gain"
          clipPath={`url(#${clip}-up)`}
          d={area}
        />
        <path
          className="outcome-area is-loss"
          clipPath={`url(#${clip}-down)`}
          d={area}
        />
        <line
          className="outcome-zero"
          x1={PAD.left}
          x2={W - PAD.right}
          y1={zero}
          y2={zero}
        />
        {other && <path className="outcome-line is-other" d={path(other)} />}
        <path className="outcome-line is-main" d={line} />
        {drawn.map((mark) => (
          <g key={mark.key} className={`outcome-mark is-${mark.key}`}>
            <title>{uiText(`${mark.label}: ${price(mark.price)}`)}</title>
            <line
              x1={x(mark.price)}
              x2={x(mark.price)}
              y1={PAD.top - 4}
              y2={H - PAD.bottom}
            />
            <circle cx={x(mark.price)} cy={y(outcome.at(mark.price))} r={4} />
          </g>
        ))}
        {words.map(({ mark, at }) => (
          <text
            key={mark.key}
            className={`outcome-word is-${mark.key}`}
            x={at}
            y={PAD.top - 9}
            textAnchor="middle"
          >
            {uiText(mark.label)}
          </text>
        ))}
        {(bothEdges ? edges : edges.slice(0, 1)).map((edge) => (
          <text
            key={edge.t}
            className="outcome-edge"
            x={edge.x}
            y={H - 6}
            textAnchor="middle"
          >
            {uiText(edge.text)}
          </text>
        ))}
        {shown && (
          <g className="outcome-cross">
            <line
              x1={x(shown.price)}
              x2={x(shown.price)}
              y1={PAD.top}
              y2={H - PAD.bottom}
            />
            {compare && (
              <circle
                className="is-other"
                cx={x(shown.price)}
                cy={y(compare.at(shown.price))}
                r={4}
              />
            )}
            <circle
              className="is-main"
              cx={x(shown.price)}
              cy={y(shown.result)}
              r={4}
            />
          </g>
        )}
      </svg>
      <p className="outcome-readout" role="status">
        {shown ? (
          <>
            <span>
              {uiText(price(shown.price))}{" "}
              <b>{signedPercent((shown.price / outcome.now - 1) * 100)}</b>
            </span>
            <Reading
              name={compare ? name : "Resultado nesse preço"}
              result={shown.result}
              placed={outcome.placed}
              money={money}
              hidden={hidden}
            />
            {compare && (
              <Reading
                name={compare.name}
                result={compare.at(shown.price)}
                placed={outcome.placed}
                money={money}
                hidden={hidden}
              />
            )}
          </>
        ) : (
          <span>{uiText("Aponte um preço para ver o resultado nele.")}</span>
        )}
      </p>
    </figure>
  );
}

function Reading({
  name,
  result,
  placed,
  money,
  hidden,
}: {
  name: string;
  result: number;
  placed: number | undefined;
  money: (v: number) => string;
  hidden: boolean;
}) {
  const percent = outcomePercent(result, placed);
  const tone =
    hidden || Math.abs(result) < 1e-9
      ? undefined
      : result > 0
        ? "positive"
        : "negative";
  return (
    <span>
      {uiText(name)} <b className={tone}>{money(result)}</b>
      {percent && !hidden ? ` (${percent})` : ""}
    </span>
  );
}

function nearest(points: { price: number }[], t: number) {
  let best = 0;
  for (let i = 1; i < points.length; i++)
    if (Math.abs(points[i].price - t) < Math.abs(points[best].price - t))
      best = i;
  return best;
}

/** Hours in words: "40 min", "9 h", "3 dias". */
export function paybackText(hours: number) {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48)
    return `${formatNumber(hours, { maximumFractionDigits: hours < 10 ? 1 : 0 })} h`;
  return `${formatNumber(hours / 24, { maximumFractionDigits: hours < 240 ? 1 : 0 })} dias`;
}
