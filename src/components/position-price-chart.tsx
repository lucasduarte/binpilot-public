"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChartLine,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
} from "@phosphor-icons/react";
import { fitTimes, spreadLabels, tickTexts, timeAxis } from "@/lib/chart-axis";
import { compactUsd } from "@/lib/display-format";
import type { PoolMarketCap } from "@/lib/market-cap-scale";
import { countOf } from "@/lib/plural";
import type { LifeFrame } from "@/lib/position-story";
import type { RebalanceMark } from "@/lib/price-chart-marks";
import {
  CANDLE_FRAMES,
  chartTicks,
  priceChartModel,
  priceChartModes,
  type CandleFrame,
  type ChartCandle,
  type ChartMark,
  type PoolCandle,
  type PriceChartBars,
  type PriceChartFit,
  type PriceChartMode,
  type PriceChartModel,
} from "@/lib/price-chart-model";
import { signedPercent } from "@/lib/range-level";
import { api } from "@/lib/terminal-api";
import { tokenIsInverted } from "@/lib/token-side";
import type { Position } from "@/lib/types";
import { DisclosureSummary } from "./disclosure-summary";
import {
  useNearScreen,
  usePriceChartBars,
  usePriceChartFit,
  usePriceChartFrame,
  usePriceChartOpen,
} from "./price-chart-choice";
import { useChartWidth } from "./use-chart-width";
import { useNow } from "./use-now";
import { usePoolFees } from "./use-pool-fees";
import { ageKind, clockText, isAged } from "@/lib/data-age";

/** The card's "Gráfico de preço": the pool's candles with the range, the
 * TP/SL levels and the price now (price-chart-model.ts). Open unless this
 * browser closed it (price-chart-choice.ts); its candles (pool-candles.ts,
 * the Meteora data API) are read only while it is open and near the screen,
 * and again every 60 s. */
export function PositionPriceChart({
  position,
  marketCap,
  inPair = false,
  levels,
  openedAt,
  openedPrice,
  rebalances,
  averageCost,
  breakEvenPrice,
}: {
  position: Position;
  marketCap?: PoolMarketCap;
  /** The card reads its range in the pair's price (value-scale.tsx): the
   * chart starts in it too, and its own switch still changes it. */
  inPair?: boolean;
  levels?: { takeProfitBin?: number; stopLossBin?: number };
  /** The opening: its time and the pool's price then, when on record. */
  openedAt?: string;
  openedPrice?: number;
  rebalances?: RebalanceMark[];
  averageCost?: number;
  /** The pool's price where the position breaks even. */
  breakEvenPrice?: number;
}) {
  const box = useRef<HTMLDetailsElement>(null);
  const near = useNearScreen(box);
  const [open, setOpen] = usePriceChartOpen(position.address);
  const [frame, setFrame] = usePriceChartFrame();
  const [fit, setFit] = usePriceChartFit();
  // Follows the card's choice; picked here, until the card's changes.
  const [mode, setMode] = useState<PriceChartMode>(inPair ? "quote" : "value");
  const [followed, setFollowed] = useState(inPair);
  if (followed !== inPair) {
    setFollowed(inPair);
    setMode(inPair ? "quote" : "value");
  }
  const [bars, setBars] = usePriceChartBars();
  const current = usePoolCandles(position.pool.address, frame, open && near);
  const paid = usePoolFees(
    position.pool.address,
    frame,
    open && near && bars === "fees",
  );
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
            opened: { at: openedAt, price: openedPrice },
            rebalances,
            averageCost,
            breakEvenPrice,
            fees: paid.fees,
            fit,
          })
        : undefined,
    [
      current,
      fit,
      position,
      shownMode,
      marketCap,
      levels,
      openedAt,
      openedPrice,
      rebalances,
      averageCost,
      breakEvenPrice,
      paid.fees,
    ],
  );
  return (
    <details
      ref={box}
      className="position-price-chart"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <DisclosureSummary icon={<ChartLine size={16} aria-hidden="true" />}>
        {uiText("Gráfico de preço")}{" "}
        <span>{uiText(CANDLE_FRAMES[frame].label)}</span>
      </DisclosureSummary>
      {open && (
        <div className="price-chart-body">
          <PriceChartControls
            frame={frame}
            setFrame={setFrame}
            modes={modes}
            mode={shownMode}
            setMode={setMode}
            valueLabel={marketCap?.scale === "usd" ? "USD" : "MC"}
            quote={quoteSymbol(position.pool)}
            bars={bars}
            setBars={setBars}
          />
          {model ? (
            <PriceChartSvg
              model={model}
              age={current && <CandlesAge read={current} />}
              frame={frame}
              zoom={{ fit, choose: setFit }}
              bars={bars}
              feesFailed={paid.failed}
            />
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

/** Older than this (three reads), the last candle passes for a price the
 * pool no longer has. */
export const CANDLES_STALE_MS = 3 * 60_000;
const CANDLES_READ_MS = 60_000;

type CandlesRead = {
  key: string;
  candles?: PoolCandle[];
  /** Why there is nothing to draw. */
  error?: string;
  /** When the candles drawn were read (ms). */
  at?: number;
  /** The last read failed; the candles drawn are the ones before it. */
  failed?: string;
};

/** At the end of the readout: of when the candles are, only while they are
 * old. */
export function CandlesAge({
  read,
  now: fixed,
}: {
  read: Pick<CandlesRead, "at" | "failed">;
  now?: number;
}) {
  const clock = useNow();
  const now = fixed ?? clock;
  const kind = ageKind(read, now, CANDLES_STALE_MS);
  if (!isAged(kind)) return null;
  return (
    <span className={`data-age is-${kind}`} role="status">
      {uiText(
        `Velas de ${clockText(read.at!, now)} · ${kind === "stuck" ? "sem atualização" : "atualizando…"}`,
      )}
    </span>
  );
}

/** The pool's candles of `frame` (pool-candles.ts), read while `enabled`,
 * again every 60 s and at once when the page comes back to view; undefined
 * until the first answer. A later failure keeps the candles already drawn. */
export function usePoolCandles(
  pool: string,
  frame: CandleFrame,
  enabled: boolean,
) {
  const [read, setRead] = useState<CandlesRead>();
  const key = `${pool}:${frame}`;
  useEffect(() => {
    if (!enabled || !pool) return;
    const abort = new AbortController();
    let asked = 0;
    const load = () => {
      asked = Date.now();
      return api<{ candles: PoolCandle[] }>(
        `pool-candles?address=${encodeURIComponent(pool)}&frame=${frame}`,
        undefined,
        abort.signal,
      ).then(
        (result) => {
          if (!abort.signal.aborted)
            setRead({ key, candles: result.candles, at: Date.now() });
        },
        (error) => {
          if (abort.signal.aborted) return;
          const failed =
            error instanceof Error && error.message
              ? error.message
              : "Velas indisponíveis agora.";
          setRead((old) =>
            old?.key === key && old.candles
              ? { ...old, failed }
              : { key, error: failed },
          );
        },
      );
    };
    void load();
    // A tab nobody looks at asks for nothing; back in view, it asks at once
    // for what a cycle would have read meanwhile.
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, CANDLES_READ_MS);
    const onVisible = () => {
      if (!document.hidden && Date.now() - asked >= CANDLES_READ_MS)
        void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      abort.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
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
  bars,
  setBars,
}: {
  frame: CandleFrame;
  setFrame: (frame: CandleFrame) => void;
  modes: PriceChartMode[];
  mode: PriceChartMode;
  setMode: (mode: PriceChartMode) => void;
  valueLabel: string;
  quote: string;
  /** What the strip under the candles shows, and its switch. */
  bars?: PriceChartBars;
  setBars?: (bars: PriceChartBars) => void;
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
      {setBars && (
        <div
          className="segmented"
          role="group"
          aria-label={uiText("Barras embaixo das velas")}
        >
          {(["volume", "fees"] as const).map((b) => (
            <button
              key={b}
              type="button"
              aria-pressed={b === bars}
              className={b === bars ? "active" : undefined}
              title={
                b === "fees"
                  ? uiText(
                      "O que a pool pagou aos LPs em cada vela. Apagadas, as velas em que o preço esteve fora da faixa.",
                    )
                  : undefined
              }
              onClick={() => setBars(b)}
            >
              {uiText(b === "fees" ? "Taxas" : "Volume")}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Heights in px: the price plot, the strip of volume bars and the times. */
const TOP = 8;
const VOLUME_H = 40;
const VOLUME_GAP = 8;
const AXIS_H = 22;
/** A tag's pill on the right axis, and the room its text takes per letter. */
const TAG_H = 18;
const LETTER = 6.3;

/** The drawing: candles over their volume bars, the range band, the lines
 * with their tags on the right axis, the times and the crosshair. Drawn in
 * the figure's own pixels (use-chart-width.ts), so the text and the
 * candles have one size on every screen. */
export function PriceChartSvg({
  model,
  frame,
  profile,
  zoom,
  age,
  bars: strip = "volume",
  feesFailed = false,
}: {
  model: PriceChartModel;
  frame: LifeFrame;
  /** The strip under the candles. */
  bars?: PriceChartBars;
  /** The last read of the fees did not come. */
  feesFailed?: boolean;
  /** Of when the candles are, while they are old (CandlesAge). */
  age?: ReactNode;
  /** Between the whole range and the candles close: offered when the two
   * are different drawings. */
  zoom?: { fit: PriceChartFit; choose: (fit: PriceChartFit) => void };
  /** The pool's liquidity per bin (value in the chart's unit, amount in
   * any one unit), drawn as bars from the right edge of the plot. */
  profile?: { value: number; amount: number }[];
}) {
  const [figure, W] = useChartWidth();
  const [hover, setHover] = useState<{ index: number; y: number }>();
  const svg = useRef<SVGSVGElement>(null);
  const frameSec = frameSeconds(frame);
  const { candles } = model;
  const first = candles[0].t;
  const last = candles[candles.length - 1].t;
  const span = Math.max(frameSec, last - first + frameSec);

  const ticks = chartTicks(model.low, model.high, 5);
  const tickLabels = tickTexts(ticks, model.text);
  const narrow = W < 520;
  const tags = levelTags(model, narrow);
  const right = Math.ceil(
    Math.max(
      ...tags.map((tag) => tag.text.length * LETTER + 14),
      ...tickLabels.map((label) => label.length * LETTER + 10),
    ) + 4,
  );
  const plotW = Math.max(80, W - right);
  const plotH = narrow ? 200 : W < 900 ? 240 : 280;
  const plotBottom = TOP + plotH;
  const fees = strip === "fees";
  const busiest = Math.max(
    0,
    ...candles.map((c) => (fees ? c.fees : c.volume) ?? 0),
  );
  // The strip keeps its place while the fees are read: the times under it
  // do not jump at each switch.
  const bottom =
    busiest > 0 || fees ? plotBottom + VOLUME_GAP + VOLUME_H : plotBottom;
  const H = bottom + AXIS_H;

  const x = (t: number) => ((t - first) / span) * plotW;
  const y = (v: number) =>
    TOP + ((model.high - v) / (model.high - model.low)) * plotH;
  const inside = (v: number) => Math.min(plotBottom, Math.max(TOP, y(v)));
  const slot = plotW / (span / frameSec);
  // Whole odd pixels (the wick in the middle of the body, both sharp) while
  // there is room for them.
  const wide = Math.min(13, Math.floor(slot * 0.72));
  const body = slot < 5 ? Math.max(1, slot * 0.72) : wide - (wide % 2 ? 0 : 1);
  const center = (t: number) =>
    slot < 5 ? x(t + frameSec / 2) : Math.floor(x(t + frameSec / 2)) + 0.5;
  const axis = timeAxis(
    first,
    last + frameSec,
    Math.max(2, Math.floor(plotW / (narrow ? 64 : 92))),
  );
  const bars = profileBars(profile, model, y, plotW * 0.24);
  const labels = spreadLabels(
    tags.map((tag) => ({ ...tag, at: inside(tag.value) })),
    TAG_H + 2,
    { min: TOP + TAG_H / 2, max: plotBottom - TAG_H / 2 },
  );
  const shown = hover && candles[Math.min(hover.index, candles.length - 1)];
  const events = chartEvents(model.marks, candles, frameSec);
  const opening = model.marks.find((mark) => mark.kind === "open");
  const rebalanced = events.reduce((sum, e) => sum + e.rebalances, 0);
  const pick = (clientX: number, clientY: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || !box.width) return;
    const at = ((clientX - box.left) / box.width) * W;
    let best = 0;
    for (let i = 1; i < candles.length; i++)
      if (
        Math.abs(center(candles[i].t) - at) <
        Math.abs(center(candles[best].t) - at)
      )
        best = i;
    setHover({ index: best, y: ((clientY - box.top) / box.height) * H });
  };
  // One band across the chart, or the range as it was at each moment.
  const bands = (
    model.ranges?.map((range) => {
      const from = Math.min(plotW, Math.max(0, x(range.from)));
      const to = Math.min(plotW, Math.max(from, x(range.to)));
      return { ...range, x: from, width: to - from };
    }) ?? (model.range ? [{ ...model.range, x: 0, width: plotW }] : [])
  )
    .map((range) => ({
      ...range,
      top: inside(range.high),
      bottom: inside(range.low),
    }))
    .filter((b) => b.bottom - b.top >= 1 && b.width > 0);
  const pointed =
    hover && hover.y >= TOP && hover.y <= plotBottom
      ? model.high - ((hover.y - TOP) / plotH) * (model.high - model.low)
      : undefined;
  return (
    <figure className="price-chart" ref={figure}>
      <PriceChartReadout
        model={model}
        candle={shown}
        age={
          <>
            {age}
            {fees && feesFailed && (
              <span className="data-age is-stuck" role="status">
                {uiText("Taxas não lidas agora")}
              </span>
            )}
          </>
        }
        fees={fees}
        event={shown && events.find((e) => e.candle.t === shown.t)}
      />
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={uiText(
          `Velas de ${model.unit}: último fechamento ${model.text(candles[candles.length - 1].close)}${model.range ? `, faixa de ${model.text(model.range.low)} a ${model.text(model.range.high)}` : ""}${model.average !== undefined ? `, custo médio ${model.text(model.average)}` : ""}${model.breakEven !== undefined ? `, empate ${model.text(model.breakEven)}` : ""}${rebalanced ? `, ${countOf(rebalanced, "rebalanceamento", "rebalanceamentos")} no período` : ""}.`,
        )}
        onPointerDown={(event) => pick(event.clientX, event.clientY)}
        onPointerMove={(event) => pick(event.clientX, event.clientY)}
        onPointerLeave={() => setHover(undefined)}
      >
        <g className="price-chart-grid">
          {axis.map((tick) => (
            <line
              key={tick.t}
              x1={Math.round(x(tick.t)) + 0.5}
              x2={Math.round(x(tick.t)) + 0.5}
              y1={TOP}
              y2={bottom}
            />
          ))}
          {ticks.map((tick) => (
            <line
              key={tick}
              x1={0}
              x2={plotW}
              y1={Math.round(y(tick)) + 0.5}
              y2={Math.round(y(tick)) + 0.5}
            />
          ))}
        </g>
        {bands.map((band) => (
          <rect
            key={band.x}
            className={`price-chart-range${model.ranges ? " is-step" : ""}`}
            x={band.x}
            width={band.width}
            y={band.top}
            height={band.bottom - band.top}
          >
            <title>
              {uiText(
                `Faixa: ${model.text(band.low)} a ${model.text(band.high)}`,
              )}
            </title>
          </rect>
        ))}
        {bars.map((bar) => (
          <rect
            key={bar.y}
            className={`price-chart-depth ${bar.quote ? "is-quote" : "is-token"}`}
            x={plotW - bar.width}
            width={bar.width}
            y={bar.y - 1.25}
            height={2.5}
          />
        ))}
        {busiest > 0 &&
          candles.map((c) => {
            const value = (fees ? c.fees : c.volume) ?? 0;
            const height = (value / busiest) * VOLUME_H;
            return height > 0 ? (
              <rect
                key={c.t}
                className={
                  fees
                    ? `price-chart-fees${c.inRange === false ? " is-out" : ""}`
                    : `price-chart-volume ${c.up ? "is-up" : "is-down"}`
                }
                x={center(c.t) - body / 2}
                width={body}
                y={bottom - Math.max(1, height)}
                height={Math.max(1, height)}
              />
            ) : null;
          })}
        {candles.map((c) => {
          const cx = center(c.t);
          const top = Math.round(y(Math.max(c.open, c.close)));
          const low = Math.round(y(Math.min(c.open, c.close)));
          return (
            <g
              key={c.t}
              className={`price-chart-candle ${c.up ? "is-up" : "is-down"}`}
            >
              <line x1={cx} x2={cx} y1={y(c.high)} y2={y(c.low)} />
              <rect
                x={cx - body / 2}
                width={body}
                y={top}
                height={Math.max(1, low - top)}
              />
            </g>
          );
        })}
        {events.map((event) => {
          const cx = center(event.candle.t);
          return (
            <g key={event.candle.t}>
              {event.opened && (
                <g className="price-chart-mark is-open">
                  <title>{uiText(eventText(event.opened, model))}</title>
                  <line x1={cx} x2={cx} y1={TOP} y2={plotBottom} />
                  <circle
                    cx={cx}
                    cy={inside(event.opened.value ?? event.candle.open)}
                    r={4}
                  />
                </g>
              )}
              {event.closed && (
                <g className="price-chart-mark is-close">
                  <title>{uiText(eventText(event.closed, model))}</title>
                  <line x1={cx} x2={cx} y1={TOP} y2={plotBottom} />
                  <circle
                    cx={cx}
                    cy={inside(event.closed.value ?? event.candle.close)}
                    r={4.5}
                  />
                </g>
              )}
              {event.last && (
                <g className="price-chart-mark is-rebalance">
                  <title>
                    {uiText(
                      event.rebalances > 1
                        ? `${event.rebalances} rebalanceamentos, o último em ${dateTimeText(event.last.t)}`
                        : eventText(event.last, model),
                    )}
                  </title>
                  <path
                    d={diamond(
                      cx,
                      inside(event.last.value ?? event.candle.close),
                    )}
                  />
                </g>
              )}
            </g>
          );
        })}
        {tags
          .filter((tag) => !tag.off)
          .map((tag) => (
            <line
              key={tag.key}
              className={`price-chart-line ${tag.className}`}
              // The edges of the last range, not of the ones before it.
              x1={
                model.ranges && tag.className === "is-edge"
                  ? (bands.at(-1)?.x ?? 0)
                  : 0
              }
              x2={plotW}
              y1={Math.round(y(tag.value)) + 0.5}
              y2={Math.round(y(tag.value)) + 0.5}
            />
          ))}
        {ticks.map(
          (tick, i) =>
            // A tick's words give way to a tag at its height.
            !labels.some(
              (tag) => Math.abs(tag.shown - y(tick)) < TAG_H - 2,
            ) && (
              <text
                key={tick}
                className="price-chart-tick"
                x={plotW + 7}
                y={y(tick) + 4}
              >
                {tickLabels[i]}
              </text>
            ),
        )}
        {labels.map((tag) => (
          <PriceChartTag
            key={tag.key}
            x={plotW}
            y={tag.shown}
            width={W - plotW}
            text={tag.text}
            className={tag.className}
          />
        ))}
        {fitTimes(axis, x, LETTER, W).map((tick) => (
          <text
            key={tick.t}
            className="price-chart-time"
            x={tick.x}
            y={H - 6}
            textAnchor="middle"
          >
            {tick.label}
          </text>
        ))}
        {hover && shown && (
          <g className="price-chart-cross">
            <line
              x1={center(shown.t)}
              x2={center(shown.t)}
              y1={TOP}
              y2={bottom}
            />
            {pointed !== undefined && (
              <>
                <line x1={0} x2={plotW} y1={hover.y} y2={hover.y} />
                <PriceChartTag
                  x={plotW}
                  y={hover.y}
                  width={W - plotW}
                  text={model.text(pointed)}
                  className="is-cross"
                />
              </>
            )}
          </g>
        )}
      </svg>
      <figcaption className="price-chart-legend">
        {model.range && (
          <span>
            <i className="price-chart-key is-range" />
            {uiText("Faixa")}
          </span>
        )}
        {bars.length > 0 && (
          <span>
            <i className="price-chart-key is-depth" />
            {uiText("Liquidez da pool")}
          </span>
        )}
        {model.takeProfit !== undefined && (
          <span>
            <i className="price-chart-key is-tp" />
            TP
          </span>
        )}
        {model.stopLoss !== undefined && (
          <span>
            <i className="price-chart-key is-sl" />
            SL
          </span>
        )}
        {model.average !== undefined && (
          <span>
            <i className="price-chart-key is-average" />
            {uiText("Custo médio")}
          </span>
        )}
        {model.breakEven !== undefined && (
          <span>
            <i className="price-chart-key is-even" />
            {uiText("Empate com as taxas")}
          </span>
        )}
        {events.some((event) => event.opened) ? (
          <span>
            <i className="price-chart-key is-open" />
            {uiText("Abertura")}
          </span>
        ) : (
          opening &&
          opening.t < first && (
            <span>
              {uiText(`Aberta em ${dateTimeText(opening.t)}, antes do período`)}
            </span>
          )
        )}
        {events.some((event) => event.closed) && (
          <span>
            <i className="price-chart-key is-close" />
            {uiText("Saída")}
          </span>
        )}
        {rebalanced > 0 && (
          <span>
            <i className="price-chart-key is-rebalance" />
            {uiText(countOf(rebalanced, "rebalanceamento", "rebalanceamentos"))}
          </span>
        )}
        {model.unit !== "MC" && model.unit !== "Preço" && (
          <span>{uiText(`em ${model.unit}`)}</span>
        )}
        {zoom && model.beyond && (
          <button
            type="button"
            className="price-chart-zoom"
            onClick={() =>
              zoom.choose(zoom.fit === "range" ? "candles" : "range")
            }
          >
            {zoom.fit === "range" ? (
              <>
                <MagnifyingGlassPlus size={14} aria-hidden="true" />{" "}
                {uiText("Aproximar nas velas")}
              </>
            ) : (
              <>
                <MagnifyingGlassMinus size={14} aria-hidden="true" />{" "}
                {uiText("Ver a faixa inteira")}
              </>
            )}
          </button>
        )}
      </figcaption>
    </figure>
  );
}

/** What happened within each candle: the opening, the rebalances and the
 * closing, those outside the drawn span left out. */
export function chartEvents(
  marks: ChartMark[],
  candles: ChartCandle[],
  frameSec: number,
) {
  const events: {
    candle: ChartCandle;
    opened?: ChartMark;
    closed?: ChartMark;
    rebalances: number;
    last?: ChartMark;
  }[] = [];
  for (const mark of marks) {
    // The candle of that time; an hour without trades has none, and the
    // mark goes to the one before.
    const candle = candles.filter((c) => c.t <= mark.t).at(-1);
    if (!candle || mark.t >= candles[candles.length - 1].t + 2 * frameSec)
      continue;
    let event = events.find((e) => e.candle === candle);
    if (!event) events.push((event = { candle, rebalances: 0 }));
    if (mark.kind === "open") event.opened = mark;
    else if (mark.kind === "close") event.closed = mark;
    else {
      event.rebalances++;
      event.last = mark;
    }
  }
  return events;
}
const EVENTS = {
  open: "Abertura",
  close: "Saída",
  rebalance: "Rebalanceamento",
} as const;
const eventText = (mark: ChartMark, model: Pick<PriceChartModel, "text">) =>
  `${EVENTS[mark.kind]} em ${dateTimeText(mark.t)}${mark.value !== undefined ? ` · ${model.text(mark.value)}` : ""}`;
const diamond = (x: number, y: number, r = 5) =>
  `M${x} ${y - r}L${x + r} ${y}L${x} ${y + r}L${x - r} ${y}Z`;

/** What the right axis tags: the price now, the TP/SL, the average cost and
 * the range's two edges; one off the chart says to which side ("teto $0.76
 * ↑"). `narrow` (a phone): the edges go without their word, in the range's
 * colour. */
export function levelTags(
  model: Pick<
    PriceChartModel,
    | "low"
    | "high"
    | "now"
    | "takeProfit"
    | "stopLoss"
    | "average"
    | "breakEven"
    | "range"
    | "text"
  >,
  narrow = false,
) {
  const tag = (
    key: string,
    value: number | undefined,
    label: string,
    className: string,
  ) => {
    if (value === undefined) return [];
    const off = value > model.high ? "↑" : value < model.low ? "↓" : "";
    return [
      {
        key,
        value,
        className,
        off,
        text: [label, model.text(value), off].filter(Boolean).join(" "),
      },
    ];
  };
  return [
    ...tag("max", model.range?.high, uiText(narrow ? "" : "teto"), "is-edge"),
    ...tag("min", model.range?.low, uiText(narrow ? "" : "piso"), "is-edge"),
    ...tag("tp", model.takeProfit, "TP", "is-tp"),
    ...tag("sl", model.stopLoss, "SL", "is-sl"),
    ...tag(
      "avg",
      model.average,
      uiText(narrow ? "méd." : "médio"),
      "is-average",
    ),
    ...tag(
      "even",
      model.breakEven,
      uiText(narrow ? "emp." : "empate"),
      "is-even",
    ),
    // The price now last: drawn over the others.
    ...tag("now", model.now, "", "is-now"),
  ];
}

function PriceChartTag({
  x,
  y,
  width,
  text,
  className,
}: {
  x: number;
  y: number;
  /** The axis' own width: every pill the same. */
  width: number;
  text: string;
  className: string;
}) {
  return (
    <g className={`price-chart-tag ${className}`}>
      <rect
        x={x + 1}
        y={y - TAG_H / 2}
        width={width - 2}
        height={TAG_H}
        rx={3}
      />
      <text x={x + 7} y={y + 4}>
        {text}
      </text>
    </g>
  );
}

/** What the pool paid its LPs over these candles and, of it, how much came
 * while the price was in the range. */
export function feesReadout(candles: ChartCandle[]): [string, string][] {
  const read = candles.filter((c) => c.fees !== undefined);
  if (!read.length) return [["Taxas da pool", "—"]];
  const sum = (list: ChartCandle[]) =>
    list.reduce((total, c) => total + c.fees!, 0);
  const all = sum(read);
  const known = read.every((c) => c.inRange !== undefined);
  return [
    ["Taxas da pool", compactUsd(all)],
    ...(known && all > 0 && candles.length > 1
      ? ([
          [
            "com o preço na faixa",
            `${Math.round((sum(read.filter((c) => c.inRange)) / all) * 100)}%`,
          ],
        ] as [string, string][])
      : []),
  ];
}

/** The line over the chart: the candle under the pointer, or the whole
 * period. Always there, so nothing moves when the pointer comes and goes. */
function PriceChartReadout({
  model,
  candle,
  event,
  age,
  fees = false,
}: {
  model: PriceChartModel;
  age?: ReactNode;
  /** The strip shows the fees: the readout says them instead. */
  fees?: boolean;
  candle?: ChartCandle;
  /** What happened to the position within that candle. */
  event?: { opened?: ChartMark; closed?: ChartMark; rebalances: number };
}) {
  const { candles, text } = model;
  const volumes = candles.flatMap((c) => c.volume ?? []);
  const paid = feesReadout(candle ? [candle] : candles);
  const shown = candle ?? {
    open: candles[0].open,
    close: model.now ?? candles[candles.length - 1].close,
    high: Math.max(...candles.map((c) => c.high)),
    low: Math.min(...candles.map((c) => c.low)),
    volume: volumes.length ? volumes.reduce((a, b) => a + b, 0) : undefined,
  };
  const change = (shown.close / shown.open - 1) * 100;
  const facts: [string, string][] = [
    ...(candle
      ? ([
          ["Abriu", text(shown.open)],
          ["Fechou", text(shown.close)],
        ] as [string, string][])
      : []),
    ["Máx.", text(shown.high)],
    ["Mín.", text(shown.low)],
    ...(fees
      ? paid
      : shown.volume !== undefined
        ? ([["Volume", compactUsd(shown.volume)]] as [string, string][])
        : []),
  ];
  return (
    <p className="price-chart-readout">
      <span>
        {candle ? dateTimeText(candle.t) : uiText("No período")}{" "}
        {Math.abs(change) < 0.05 ? (
          <b>0.0%</b>
        ) : (
          <b className={change > 0 ? "positive" : "negative"}>
            {signedPercent(change)}
          </b>
        )}
      </span>
      {facts.map(([label, value]) => (
        <span key={label}>
          {uiText(label)} <b>{value}</b>
        </span>
      ))}
      {event?.opened && <b>{uiText("Abertura")}</b>}
      {event?.closed && <b>{uiText("Saída")}</b>}
      {!!event?.rebalances && (
        <b>
          {uiText(
            countOf(event.rebalances, "rebalanceamento", "rebalanceamentos"),
          )}
        </b>
      )}
      {age}
    </p>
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

export const frameSeconds = (frame: LifeFrame) =>
  ({
    "5m": 300,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
    "12h": 43200,
    "24h": 86400,
  })[frame];

export const dateTimeText = (t: number) =>
  new Date(t * 1000).toLocaleString(uiLocale(), {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
