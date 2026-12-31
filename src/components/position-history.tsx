"use client";

import { uiText } from "@/lib/i18n";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { cardAmount } from "@/lib/card-format";
import { fitTimes, timeAxis } from "@/lib/chart-axis";
import { compactPercent, shortDuration } from "@/lib/display-format";
import {
  presenceShares,
  presenceStretches,
  type PositionHistoryRead,
  type PresenceState,
} from "@/lib/position-story";
import type { SeriesSample } from "@/lib/position-series";
import { chartTicks } from "@/lib/price-chart-model";
import { dateTimeText } from "./position-price-chart";
import { useChartWidth } from "./use-chart-width";

/** What the bot recorded of a position (position-history-read.ts), drawn:
 * the time in and out of its range, and its result over time. Both start
 * when the bot first read it: what came before is said, never drawn. */

const LETTER = 6.3;
const STATES: Record<PresenceState, string> = {
  in: "Na faixa",
  above: "Acima da faixa",
  below: "Abaixo da faixa",
  out: "Fora da faixa",
  gap: "Sem leitura",
};
const STRIP_H = 26;
const AXIS_H = 20;
/** The side is told by the place too, not only by the color: above in the
 * upper half, below in the lower one. */
const LANES: Record<Exclude<PresenceState, "gap">, [number, number]> = {
  in: [0, STRIP_H],
  above: [0, STRIP_H * 0.42],
  below: [STRIP_H * 0.58, STRIP_H * 0.42],
  out: [STRIP_H * 0.29, STRIP_H * 0.42],
};

/** "Tempo na faixa" as a strip from `from` to `to` (ms). */
export function PresenceStrip({
  intervals,
  from,
  to,
}: {
  intervals: PositionHistoryRead["presence"];
  from: number;
  to: number;
}) {
  const [figure, W] = useChartWidth();
  const svg = useRef<SVGSVGElement>(null);
  const [picked, setPicked] = useState<number>();
  const stretches = useMemo(
    () => presenceStretches(intervals, from, to),
    [intervals, from, to],
  );
  const shares = useMemo(() => presenceShares(stretches), [stretches]);
  if (!stretches.length) return null;
  const x = (t: number) => ((t - from) / (to - from || 1)) * W;
  const path = (state: PresenceState) => {
    if (state === "gap") return "";
    const [top, height] = LANES[state];
    return stretches
      .filter((s) => s.state === state)
      .map((s) => {
        // A short visit is still seen.
        const width = Math.max(1, x(s.to) - x(s.from));
        return `M${x(s.from).toFixed(1)} ${top}h${width.toFixed(1)}v${height}h${(-width).toFixed(1)}z`;
      })
      .join("");
  };
  const pick = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box?.width) return;
    const t = from + ((clientX - box.left) / box.width) * (to - from);
    const at = stretches.findIndex((s) => t >= s.from && t <= s.to);
    setPicked(at < 0 ? undefined : at);
  };
  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "Escape") return setPicked(undefined);
    const at = {
      ArrowLeft: (picked ?? stretches.length) - 1,
      ArrowRight: (picked ?? -1) + 1,
      Home: 0,
      End: stretches.length - 1,
    }[e.key];
    if (at === undefined) return;
    e.preventDefault();
    setPicked(Math.min(stretches.length - 1, Math.max(0, at)));
  };
  const shown = picked === undefined ? undefined : stretches[picked];
  const inside = shares.find((s) => s.state === "in");
  return (
    <figure className="presence-strip" ref={figure}>
      <figcaption>
        {shares.map((share) => (
          <span key={share.state}>
            <i className={`presence-key is-${share.state}`} />
            {uiText(STATES[share.state])}{" "}
            <b>
              {share.percent === undefined
                ? uiText(shortDuration(share.ms))
                : uiText(compactPercent(share.percent))}
            </b>
          </span>
        ))}
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${STRIP_H + AXIS_H}`}
        role="img"
        tabIndex={0}
        aria-label={uiText(
          `Tempo na faixa: ${compactPercent(inside?.percent ?? 0)} do tempo lido. Use as setas para ler cada trecho.`,
        )}
        onPointerDown={(e) => pick(e.clientX)}
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setPicked(undefined)}
        onKeyDown={onKeyDown}
        onBlur={() => setPicked(undefined)}
      >
        <rect className="presence-back" width={W} height={STRIP_H} />
        {(["in", "above", "below", "out"] as const).map((state) => (
          <path
            key={state}
            className={`presence-run is-${state}`}
            d={path(state)}
          />
        ))}
        {shown && (
          <rect
            className="presence-picked"
            x={Math.max(0.5, x(shown.from))}
            width={Math.max(2, x(shown.to) - x(shown.from) - 1)}
            y={0.5}
            height={STRIP_H - 1}
          />
        )}
        {fitTimes(
          timeAxis(from / 1000, to / 1000, Math.max(2, Math.floor(W / 92))),
          (t) => x(t * 1000),
          LETTER,
          W,
        ).map((tick) => (
          <text
            key={tick.t}
            className="outcome-edge"
            x={tick.x}
            y={STRIP_H + 14}
            textAnchor="middle"
          >
            {tick.label}
          </text>
        ))}
      </svg>
      <p className="outcome-readout" role="status">
        {shown ? (
          <span>
            {uiText(STATES[shown.state])}{" "}
            <b>{uiText(shortDuration(shown.to - shown.from))}</b>{" "}
            {`${dateTimeText(shown.from / 1000)} → ${dateTimeText(shown.to / 1000)}`}
          </span>
        ) : (
          <span>{uiText("Aponte um trecho para ver quando foi.")}</span>
        )}
      </p>
    </figure>
  );
}

const H = 168;
const PAD = { left: 6, right: 10, top: 12, bottom: 22 };

/** The samples of one currency: [ms, result, fees]. */
export function seriesIn(
  samples: readonly SeriesSample[],
  unit: "sol" | "usd",
): { at: number; result: number; fees?: number }[] {
  const [result, fees] = unit === "sol" ? [1, 3] : [2, 4];
  return samples.flatMap((s) => {
    const value = s[result];
    return value === null || value === undefined
      ? []
      : [{ at: s[0], result: value, fees: s[fees] ?? undefined }];
  });
}

/** "Resultado ao longo do tempo": the whole result and, beside it, what the
 * fees alone made. The distance between the two is what the price did. */
export function ResultOverTime({
  samples,
  unit,
  hidden,
  end,
}: {
  samples: readonly SeriesSample[];
  unit: "sol" | "usd";
  hidden: boolean;
  /** Where a closed position ended. */
  end?: { at: number; result: number; fees?: number };
}) {
  const [figure, W] = useChartWidth();
  const [picked, setPicked] = useState<number>();
  const svg = useRef<SVGSVGElement>(null);
  const clip = useId();
  const points = useMemo(() => {
    const read = seriesIn(samples, unit);
    return end && end.at > (read.at(-1)?.at ?? 0) ? [...read, end] : read;
  }, [samples, unit, end]);
  if (points.length < 2)
    return (
      <p className="outcome-note">
        {uiText(
          end
            ? "Sem registro do resultado desta posição ao longo do tempo."
            : "O resultado ao longo do tempo começa a ser desenhado após as primeiras leituras.",
        )}
      </p>
    );
  const withFees = points.every((p) => p.fees !== undefined);
  const values = [0, ...points.flatMap((p) => [p.result, p.fees ?? 0])];
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const pad = (highest - lowest || 1) * 0.08;
  const [low, high] = [lowest - pad, highest + pad];
  const first = points[0].at;
  const last = points.at(-1)!.at;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (t: number) =>
    PAD.left + ((t - first) / (last - first || 1)) * plotW;
  const y = (v: number) => PAD.top + ((high - v) / (high - low)) * plotH;
  const path = (value: (p: (typeof points)[number]) => number) =>
    points
      .map(
        (p, i) =>
          `${i ? "L" : "M"}${x(p.at).toFixed(1)} ${y(value(p)).toFixed(1)}`,
      )
      .join("");
  const line = path((p) => p.result);
  const zero = y(0);
  const area = `${line}L${x(last).toFixed(1)} ${zero.toFixed(1)}L${x(first).toFixed(1)} ${zero.toFixed(1)}Z`;
  const money = (v: number) => (hidden ? "••••" : cardAmount(v, unit, true));
  const pick = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box?.width) return;
    const at = ((clientX - box.left) / box.width) * W;
    let best = 0;
    for (let i = 1; i < points.length; i++)
      if (Math.abs(x(points[i].at) - at) < Math.abs(x(points[best].at) - at))
        best = i;
    setPicked(best);
  };
  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "Escape") return setPicked(undefined);
    const from = picked ?? points.length;
    const step = e.shiftKey ? 10 : 1;
    const at = {
      ArrowLeft: from - step,
      ArrowRight: from + step,
      Home: 0,
      End: points.length - 1,
    }[e.key];
    if (at === undefined) return;
    e.preventDefault();
    setPicked(Math.min(points.length - 1, Math.max(0, at)));
  };
  // A read can bring fewer points than the one picked (an old series thins).
  const shown = points[Math.min(picked ?? Infinity, points.length - 1)];
  const tone = (v: number) =>
    hidden || Math.abs(v) < 1e-9 ? undefined : v > 0 ? "positive" : "negative";
  return (
    <figure className="outcome-chart" ref={figure}>
      <figcaption className="outcome-legend">
        <span>
          <i className="outcome-key is-main" />
          {uiText("Resultado total")}
        </span>
        {withFees && (
          <span>
            <i className="outcome-key is-other" />
            {uiText("Só as taxas")}
          </span>
        )}
      </figcaption>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        tabIndex={0}
        aria-label={uiText(
          `Resultado ao longo do tempo: ${money(points.at(-1)!.result)} em ${dateTimeText(last / 1000)}. Use as setas para ler cada momento.`,
        )}
        onPointerDown={(e) => pick(e.clientX)}
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setPicked(undefined)}
        onKeyDown={onKeyDown}
        onBlur={() => setPicked(undefined)}
      >
        <defs>
          <clipPath id={`${clip}-up`}>
            <rect width={W} height={Math.max(0, zero)} />
          </clipPath>
          <clipPath id={`${clip}-down`}>
            <rect width={W} y={zero} height={Math.max(0, H - zero)} />
          </clipPath>
        </defs>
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
              <text x={PAD.left + 2} y={y(tick) - 4}>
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
        {withFees && (
          <path className="outcome-line is-other" d={path((p) => p.fees!)} />
        )}
        <path className="outcome-line is-main" d={line} />
        {fitTimes(
          timeAxis(first / 1000, last / 1000, Math.max(2, Math.floor(W / 92))),
          (t) => x(t * 1000),
          LETTER,
          W,
        ).map((tick) => (
          <text
            key={tick.t}
            className="outcome-edge"
            x={tick.x}
            y={H - 6}
            textAnchor="middle"
          >
            {tick.label}
          </text>
        ))}
        {picked !== undefined && (
          <g className="outcome-cross">
            <line
              x1={x(shown.at)}
              x2={x(shown.at)}
              y1={PAD.top}
              y2={H - PAD.bottom}
            />
            {withFees && (
              <circle
                className="is-other"
                cx={x(shown.at)}
                cy={y(shown.fees!)}
                r={4}
              />
            )}
            <circle
              className="is-main"
              cx={x(shown.at)}
              cy={y(shown.result)}
              r={4}
            />
          </g>
        )}
      </svg>
      <p className="outcome-readout" role="status">
        <span>{dateTimeText(shown.at / 1000)}</span>
        <span>
          {uiText("Resultado total")}{" "}
          <b className={tone(shown.result)}>{money(shown.result)}</b>
        </span>
        {withFees && (
          <>
            <span>
              {uiText("Taxas")} <b>{money(shown.fees!)}</b>
            </span>
            <span>
              {uiText("Preço")}{" "}
              <b className={tone(shown.result - shown.fees!)}>
                {money(shown.result - shown.fees!)}
              </b>
            </span>
          </>
        )}
      </p>
    </figure>
  );
}
