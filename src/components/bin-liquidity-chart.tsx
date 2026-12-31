"use client";

import { uiText } from "@/lib/i18n";
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { cardPrice } from "@/lib/card-format";
import { formatNumber } from "@/lib/display-format";
import type { AutoGridTriggerMarkers } from "@/lib/auto-grid-policy";
import type { DualChartView } from "@/lib/auto-grid-dual-chart";
import {
  lastBinTitle,
  triggerLevel,
  triggerMarkerTitle,
} from "@/lib/auto-grid-trigger-view";
import {
  valueScaleName,
  valueScaleText,
  type PoolMarketCap,
} from "@/lib/market-cap-scale";
import type { OpeningView } from "@/lib/position-opening";
import { poolDepthPaths, poolDepthPerBar } from "@/lib/pool-depth-bars";
import type { SimDepth } from "@/lib/simulator";
import { binCompositionLabel, positionBars } from "@/lib/position-monitor";
import { binLevel, nowText, triggerChartLabel } from "@/lib/range-level";
import { tokenIsInverted, tokenPrice } from "@/lib/token-side";
import type { Position } from "@/lib/types";

type Bar = ReturnType<typeof positionBars>[number];

/** Chart width (px) under which the trigger labels use their short text. */
const COMPACT_BELOW = 480;
/** How many bars one screen of the chart shows at the least when zoomed. */
const ZOOM_MIN_BARS = 8;
/** Bars one screen holds before positionBars groups bins (position-monitor). */
const BARS_LIMIT = 140;

/** The zoom levels a range of `bins` bins offers: 1× always, then 2×, 4×
 * and 8× while a screen still shows ZOOM_MIN_BARS bins or more. A narrow
 * range (under 2 screens of that) has no zoom. */
export function binZoomLevels(bins: number) {
  return [1, 2, 4, 8].filter((z) => z === 1 || bins / z >= ZOOM_MIN_BARS);
}
/** Out of the range, the share of the width (in %) kept on the price's side,
 * so the price marker stands beside the bars instead of on their edge. */
export const OUTSIDE_GUTTER = 12;

// Token amounts span dust to millions: four significant digits below 1.
function amount(value: number) {
  if (value === 0) return "0";
  return Math.abs(value) < 1
    ? formatNumber(value, { maximumSignificantDigits: 4 })
    : formatNumber(value, { maximumFractionDigits: 2 });
}

/** Liquidity per bin with an inline readout: hovering, tapping or moving
 * with the arrow keys highlights a bar and shows its bins, market cap and
 * price range, token amounts, share and distance to the market cap (the
 * price without one) inside the chart. Drawn in the token's price, low →
 * high like the range text: an inverted pool (SOL is X, token-side.ts) runs
 * against its bins, its top bin on the left. Labels sit on the lines (no
 * legend): the price now, the triggers ("↑ rebalanceia em … · +9.2%", from
 * the price now) and the opening; the last rebalance is a quiet line with
 * its words in the tooltip. Out of the range the bars leave a gutter on the
 * price's side and the price marker stands in it. */
export function BinLiquidityChart({
  position: p,
  bars: binBars,
  marker,
  outside,
  state,
  hidden,
  compositionClass,
  marketCap,
  triggers,
  opening,
  breakEven,
  compact,
  dual,
  priceSide,
  pool,
}: {
  position: Position;
  /** The bars low bin → high bin (positionBars). */
  bars: Bar[];
  /** Price marker position, 0–100 % of the chart width, in the token's
   * price (tokenGauge). */
  marker: number;
  outside: boolean;
  state: string;
  hidden: boolean;
  /** Color class per composition (depends on which side is SOL). */
  compositionClass: (kind: Bar["composition"]) => string;
  /** The token's market cap: levels read in it instead of the price. */
  marketCap?: PoolMarketCap;
  /** Where a running Auto Grid rebalances next. */
  triggers?: AutoGridTriggerMarkers;
  /** The FIXED mark of the opening (position-opening.ts): drawn at the bin
   * the position was opened at, whatever the band is today; outside the shown
   * range it sits on the edge on its side. Never taken away. */
  opening?: OpeningView;
  /** Where the position's result is zero (break-even-text.ts): drawn only
   * inside the shown range, the card's line says it wherever it is. */
  breakEven?: { bin: number; level: string; title: string };
  /** The Auto Grid dual's marks (auto-grid-dual-chart.ts), drawn in the
   * same style; ignored when `triggers` is given. */
  dual?: DualChartView;
  /** Force the short trigger labels ("↓ −6,0% · MC $3.52M"); by default the
   * chart switches to them when it is narrower than COMPACT_BELOW px. */
  compact?: boolean;
  /** Out of the range: on which side of it the price is, in the token's
   * price (tokenGauge `side`). The gutter goes there. */
  priceSide?: "below" | "above";
  /** The pool's own liquidity per bin (use-pool-bins.ts), a grey outline
   * behind the bars on a scale of its own. Absent: not offered here. */
  pool?: { depth?: SimDepth; failed: boolean };
}) {
  const inverted = tokenIsInverted(p.pool);
  // Zoom: the plot widens to `zoom` screens inside a strip that scrolls
  // sideways (every mark is placed in % of the plot, so all follow). A
  // range grouped into bars of several bins regroups finer when zoomed.
  const zoomLevels = binZoomLevels(p.maxBin - p.minBin + 1);
  const [chosenZoom, setZoom] = useState(1);
  const zoom = zoomLevels.includes(chosenZoom) ? chosenZoom : 1;
  const scroller = useRef<HTMLDivElement>(null);
  const zoomedBars =
    zoom > 1 && binBars.some((b) => b.end !== b.start)
      ? positionBars(p, BARS_LIMIT * zoom)
      : binBars;
  // The gutter on the price's side, and where a % of the bars lands in the
  // whole width (every position on the plot goes through `x`).
  const gutterLeft = outside && priceSide === "below" ? OUTSIDE_GUTTER : 0;
  const gutterRight = outside && priceSide === "above" ? OUTSIDE_GUTTER : 0;
  const plot = 100 - gutterLeft - gutterRight;
  const x = (percent: number) => gutterLeft + (percent * plot) / 100;
  const markerAt = gutterLeft
    ? gutterLeft / 2
    : gutterRight
      ? 100 - gutterRight / 2
      : marker;
  const bars = inverted ? [...zoomedBars].reverse() : zoomedBars;
  /** A pool price (Y per X) as the token's, as the range text writes it. */
  const price = (poolPrice: number) =>
    cardPrice(tokenPrice(p.pool, poolPrice) ?? poolPrice);
  /** A bar's prices, low – high in the token's price. */
  const priceSpan = (min: number, max: number) =>
    inverted
      ? `${price(max)} – ${price(min)}`
      : `${price(min)} – ${price(max)}`;
  const area = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  const [readoutLeft, setReadoutLeft] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const index = selected !== null && selected < bars.length ? selected : null;
  const bar = index !== null ? bars[index] : undefined;
  const activeIndex = Math.max(
    0,
    bars.findIndex((b) => b.active),
  );

  const indexAt = (clientX: number) => {
    const rect = area.current?.getBoundingClientRect();
    if (!rect || !rect.width || !bars.length) return null;
    const ratio =
      (((clientX - rect.left) / rect.width) * 100 - gutterLeft) / plot;
    return Math.min(
      bars.length - 1,
      Math.max(0, Math.floor(ratio * bars.length)),
    );
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (pinned) return;
    setSelected(indexAt(e.clientX));
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    // Touch has no hover: a tap pins the readout, tapping the same bar again
    // releases it.
    if (e.pointerType === "mouse") return;
    const next = indexAt(e.clientX);
    if (pinned && next === index) {
      setPinned(false);
      setSelected(null);
    } else {
      setPinned(true);
      setSelected(next);
    }
  };
  const onPointerLeave = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && !pinned) setSelected(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = index ?? activeIndex;
    const step = e.shiftKey ? 10 : 1;
    const next =
      e.key === "ArrowRight"
        ? from + (index === null ? 0 : step)
        : e.key === "ArrowLeft"
          ? from - (index === null ? 0 : step)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? bars.length - 1
              : undefined;
    if (e.key === "Escape") {
      setSelected(null);
      setPinned(false);
      return;
    }
    if (next === undefined) return;
    e.preventDefault();
    setPinned(true);
    setSelected(Math.min(bars.length - 1, Math.max(0, next)));
  };

  const center =
    index !== null ? x(((index + 0.5) / Math.max(1, bars.length)) * 100) : 0;
  useLayoutEffect(() => {
    const box = area.current,
      panel = readout.current;
    if (index === null || !box || !panel) return setReadoutLeft(null);
    const width = box.clientWidth,
      own = panel.offsetWidth,
      guide = (center / 100) * width,
      gap = 8;
    // Zoomed, the part of the plot on screen: the readout stays in it, and
    // a bar picked off screen (the arrow keys) scrolls into it.
    const strip = zoom > 1 ? scroller.current : null;
    if (
      strip &&
      (guide < strip.scrollLeft || guide > strip.scrollLeft + strip.clientWidth)
    )
      strip.scrollLeft = guide - strip.clientWidth / 2;
    const from = strip ? strip.scrollLeft : 0,
      to = strip ? Math.min(width, from + strip.clientWidth) : width;
    const preferred = guide + gap + own <= to ? guide + gap : guide - gap - own;
    setReadoutLeft(
      Math.min(Math.max(from, preferred), Math.max(from, to - own)),
    );
  }, [index, center, hidden, bars.length, zoom]);
  // A new zoom centres the strip on the price now.
  useLayoutEffect(() => {
    const strip = scroller.current;
    if (!strip || zoom === 1) return;
    strip.scrollLeft =
      (markerAt / 100) * strip.scrollWidth - strip.clientWidth / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);
  // A trigger bin sits in the bar that holds it (bars may group bins); one
  // outside the shown range draws nothing.
  const triggerAt = (bin: number) => {
    const i = bars.findIndex((b) => bin >= b.start && bin <= b.end);
    return i < 0 ? undefined : x(((i + 0.5) / bars.length) * 100);
  };
  // What each line says. The Auto Grid's from its own trigger words; the
  // Auto Grid dual's (auto-grid-dual-chart.ts) come ready, the chart only
  // draws them in the same style.
  const [plotWidth, setPlotWidth] = useState(0);
  const narrow = compact ?? (plotWidth > 0 && plotWidth < COMPACT_BELOW);
  /** `rising`: the line is above the price now (its colour, its arrow and
   * the side its label hangs to). */
  type Shown = { bin: number; text: string; title: string; rising?: boolean };
  // Every trigger label reads the same way, from the price now (range-
  // level.ts); the tooltips keep their own words (from the last rebalance).
  const labelOf = (
    bin: number,
    what: "rebalance" | "move",
    kind: "down" | "up",
  ) => {
    const level = binLevel(p, bin, marketCap);
    return {
      text: level ? triggerChartLabel(level, what, kind, narrow) : "",
      rising: level?.fromNow === undefined ? kind === "up" : level.fromNow >= 0,
    };
  };
  const fromDual = (
    m: { bin: number; title: string } | undefined,
    what: "rebalance" | "move",
    kind: "down" | "up",
  ): Shown | undefined =>
    m && { bin: m.bin, ...labelOf(m.bin, what, kind), title: m.title };
  const gridSide = (kind: "down" | "up"): Shown | undefined => {
    const side = triggers?.[kind];
    if (!triggers || !side) return undefined;
    const level = triggerLevel(side.bin, p.pool, marketCap);
    if (!level) return undefined;
    return {
      bin: side.bin,
      ...labelOf(side.bin, "rebalance", kind),
      title: triggerMarkerTitle(kind, side, triggers, level, p.pool),
    };
  };
  const down = triggers
    ? gridSide("down")
    : fromDual(dual?.down, "rebalance", "down");
  const up = triggers ? gridSide("up") : fromDual(dual?.up, "rebalance", "up");
  const last: Shown | undefined = triggers
    ? {
        bin: triggers.lastBin,
        text: "",
        title: lastBinTitle(triggers.lastBin),
      }
    : dual?.reference
      ? { bin: dual.reference.bin, text: "", title: dual.reference.title }
      : undefined;
  const followDown = triggers
    ? undefined
    : fromDual(dual?.follow.down, "move", "down");
  const followUp = triggers
    ? undefined
    : fromDual(dual?.follow.up, "move", "up");
  const downAt = down ? triggerAt(down.bin) : undefined;
  const upAt = up ? triggerAt(up.bin) : undefined;
  const lastAt = last ? triggerAt(last.bin) : undefined;
  const followDownAt = followDown ? triggerAt(followDown.bin) : undefined;
  const followUpAt = followUp ? triggerAt(followUp.bin) : undefined;
  // The opening mark: at its bin, or on the edge of the side it is on when
  // the band moved away from it (it never disappears).
  const openedAt = (() => {
    if (!opening || !binBars.length) return undefined;
    if (opening.bin < binBars[0].start) return x(inverted ? 100 : 0);
    if (opening.bin > binBars[binBars.length - 1].end)
      return x(inverted ? 0 : 100);
    return triggerAt(opening.bin);
  })();
  const evenAt =
    breakEven &&
    binBars.length &&
    breakEven.bin >= binBars[0].start &&
    breakEven.bin <= binBars[binBars.length - 1].end
      ? triggerAt(breakEven.bin)
      : undefined;
  // Each label sits in its own row above the chart (below the live price
  // tag's), so two labels never meet whatever the distance between the lines.
  const downRow = downAt !== undefined ? 1 : 0;
  const upRow = upAt !== undefined ? downRow + 1 : downRow;
  const followDownRow = followDownAt !== undefined ? upRow + 1 : upRow;
  const followUpRow =
    followUpAt !== undefined ? followDownRow + 1 : followDownRow;
  const rows = followUpRow;
  const downText = down?.text ?? "";
  const upText = up?.text ?? "";
  const downLabel = useRef<HTMLSpanElement>(null);
  const upLabel = useRef<HTMLSpanElement>(null);
  const followDownLabel = useRef<HTMLSpanElement>(null);
  const followUpLabel = useRef<HTMLSpanElement>(null);
  type Offsets = {
    down?: number;
    up?: number;
    followDown?: number;
    followUp?: number;
  };
  const [offsets, setOffsets] = useState<Offsets>({});
  useLayoutEffect(() => {
    const box = area.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const read = () => setPlotWidth(box.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    return () => observer.disconnect();
    // Zoomed or not, the plot is another element (the strip wraps it).
  }, [zoom > 1]);
  useLayoutEffect(() => {
    const width = plotWidth;
    if (!width) return;
    const place = (
      el: HTMLSpanElement | null,
      at: number | undefined,
      toward: "left" | "right",
    ) => {
      if (!el || at === undefined) return undefined;
      const own = el.offsetWidth;
      const line = (at / 100) * width;
      const fits = (edge: number) => edge >= 0 && edge + own <= width;
      const out = line - own;
      const edge =
        toward === "left"
          ? fits(out)
            ? out
            : fits(line)
              ? line
              : out
          : fits(line)
            ? line
            : fits(out)
              ? out
              : line;
      return Math.min(Math.max(0, edge), Math.max(0, width - own)) - line;
    };
    const toward = (shown: Shown | undefined) =>
      shown?.rising === false ? "left" : "right";
    const next: Offsets = {
      down: place(downLabel.current, downAt, toward(down)),
      up: place(upLabel.current, upAt, toward(up)),
      followDown: place(
        followDownLabel.current,
        followDownAt,
        toward(followDown),
      ),
      followUp: place(followUpLabel.current, followUpAt, toward(followUp)),
    };
    setOffsets((old) =>
      (Object.keys(next) as (keyof Offsets)[]).every((k) => old[k] === next[k])
        ? old
        : next,
    );
  }, [
    plotWidth,
    narrow,
    downAt,
    upAt,
    followDownAt,
    followUpAt,
    downText,
    upText,
    followDown?.text,
    followUp?.text,
    down?.rising,
    up?.rising,
    followDown?.rising,
    followUp?.rising,
  ]);
  const at = (offset: number | undefined) =>
    offset === undefined ? undefined : { left: offset, right: "auto" as const };
  const veil = (s: string) => (hidden ? "••••" : s);
  const span = bar && bar.end !== bar.start;
  const mid = bar ? (bar.minPrice + bar.maxPrice) / 2 : 0;
  // Market cap scales with the price (inverted: with its inverse), so the
  // distance is read in whichever the card shows.
  const midCap = marketCap?.at(mid);
  const midPrice = tokenPrice(p.pool, mid);
  const nowPrice = tokenPrice(p.pool, p.pool.price);
  const distance = marketCap
    ? midCap === undefined
      ? undefined
      : (midCap / marketCap.now - 1) * 100
    : bar && midPrice !== undefined && nowPrice !== undefined
      ? (midPrice / nowPrice - 1) * 100
      : undefined;
  const scale = marketCap?.scale ?? "mc";
  const reference = marketCap
    ? scale === "usd"
      ? "do preço atual"
      : "do market cap atual"
    : "do preço";
  /** A level of the range: its market cap (or US$ price), else its price. */
  const level = (poolPrice: number) =>
    marketCap
      ? valueScaleText(marketCap.at(poolPrice), scale)
      : price(poolPrice);
  const capRange = (low: number, high: number) => {
    const [a, b] = [marketCap?.at(low), marketCap?.at(high)];
    return a === undefined || b === undefined
      ? "—"
      : `${valueScaleText(Math.min(a, b), scale)} – ${valueScaleText(Math.max(a, b), scale)}`;
  };
  // The token at each end of the axis when the bars hold both (direct
  // labels instead of a legend): the side of the first and last funded bar.
  const funded = bars.filter(
    (b) => b.funded && (b.composition === "x" || b.composition === "y"),
  );
  const endToken = (b: Bar | undefined) =>
    b && (b.composition === "x" || b.composition === "y")
      ? {
          symbol: p.pool[b.composition].symbol,
          cls: compositionClass(b.composition),
        }
      : undefined;
  const [leftToken, rightToken] =
    funded.length &&
    funded[0].composition !== funded[funded.length - 1].composition
      ? [endToken(funded[0]), endToken(funded[funded.length - 1])]
      : [undefined, undefined];
  const showX =
    bar?.amountX !== undefined && (bar.amountX > 0 || bar.composition !== "y");
  const showY =
    bar?.amountY !== undefined && (bar.amountY > 0 || bar.composition !== "x");

  const poolAmounts = pool?.depth
    ? poolDepthPerBar(bars, pool.depth, p.activeId)
    : undefined;
  const drawn = poolAmounts ? poolDepthPaths(poolAmounts) : undefined;
  const poolDrawn = drawn?.area ? drawn : undefined;
  const poolBox = {
    viewBox: `0 0 ${bars.length} 100`,
    preserveAspectRatio: "none",
    style: { left: `${gutterLeft}%`, width: `${plot}%` },
    "aria-hidden": true,
  } as const;
  const poolAmount = index !== null ? poolAmounts?.[index] : undefined;
  // The depth is counted in the token the pool quotes in.
  const poolQuote = (inverted ? p.pool.x : p.pool.y).symbol;

  const body = (
    <>
      <div
        ref={area}
        className={`position-bins${bar ? " is-inspecting" : ""}`}
        style={
          gutterLeft || gutterRight
            ? { paddingLeft: `${gutterLeft}%`, paddingRight: `${gutterRight}%` }
            : undefined
        }
        role="group"
        tabIndex={0}
        aria-label={uiText(
          `Suas cotas de liquidez nos bins ${p.minBin} a ${p.maxBin}. Bin ativo ${p.activeId}. ${state}. Use as setas para inspecionar cada bin.`,
        )}
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerLeave={onPointerLeave}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setPinned(false);
          setSelected(null);
        }}
      >
        {poolDrawn && (
          <svg className="position-pool-depth" {...poolBox}>
            <path d={poolDrawn.area} />
          </svg>
        )}
        {bars.map((b, i) => (
          <span
            key={b.start}
            className={`position-bin ${b.active ? "active" : ""} ${b.funded ? `funded ${compositionClass(b.composition)}` : "empty"}${i === index ? " is-selected" : ""}`}
            style={{ height: `${Math.max(4, b.height)}%`, flexGrow: 1 }}
          />
        ))}
        {poolDrawn && (
          // Over the bars: where they are tall, the area is behind them.
          <svg className="position-pool-depth is-line" {...poolBox}>
            <path
              className="halo"
              d={poolDrawn.line}
              vectorEffect="non-scaling-stroke"
            />
            <path d={poolDrawn.line} vectorEffect="non-scaling-stroke" />
          </svg>
        )}
        <i
          className={`position-price-marker ${markerAt > 72 ? "flip" : ""}`}
          style={{ left: `${markerAt}%` }}
        >
          <span>
            {uiText("agora")} {uiText(nowText(p, marketCap))}
          </span>
        </i>
        {lastAt !== undefined && last && (
          // The reference of the triggers: a quiet line, its words in the
          // tooltip only.
          <i
            className="position-trigger-last"
            style={{ left: `${lastAt}%` }}
            data-testid="trigger-last"
            role="img"
            title={uiText(last.title)}
            aria-label={uiText(last.title)}
          />
        )}
        {opening && openedAt !== undefined && (
          <i
            className={`position-opened${openedAt > 45 ? " flip" : ""}`}
            style={{ left: `${openedAt}%` }}
            data-testid="opening-marker"
            data-side={opening.side}
          >
            <span
              role="img"
              title={uiText(opening.title)}
              aria-label={uiText(opening.title)}
            >
              {opening.side === "below" ? "← " : ""}
              {uiText("abertura")}
              {opening.priceText ? uiText(` ${opening.priceText}`) : ""}
              {opening.side === "above" ? " →" : ""}
            </span>
          </i>
        )}
        {breakEven && evenAt !== undefined && (
          // Its label goes to the side with more room: past the middle, the
          // other one is too short for it on a phone.
          <i
            className={`position-breakeven${evenAt > 50 ? " flip" : ""}`}
            style={{ left: `${evenAt}%` }}
            data-testid="breakeven-marker"
          >
            <span
              role="img"
              title={uiText(breakEven.title)}
              aria-label={uiText(breakEven.title)}
            >
              {uiText(`empate ${breakEven.level}`)}
            </span>
          </i>
        )}
        {downAt !== undefined && down && (
          <i
            className={`position-trigger ${down.rising ? "is-up" : "is-down"} row-${downRow}`}
            style={{ left: `${downAt}%` }}
            data-testid="trigger-down"
          >
            <span
              ref={downLabel}
              style={at(offsets.down)}
              role="img"
              title={uiText(down.title)}
              aria-label={uiText(down.title)}
            >
              {uiText(down.text)}
            </span>
          </i>
        )}
        {upAt !== undefined && up && (
          <i
            className={`position-trigger ${up.rising === false ? "is-down" : "is-up"} row-${upRow}`}
            style={{ left: `${upAt}%` }}
            data-testid="trigger-up"
          >
            <span
              ref={upLabel}
              style={at(offsets.up)}
              role="img"
              title={uiText(up.title)}
              aria-label={uiText(up.title)}
            >
              {uiText(up.text)}
            </span>
          </i>
        )}
        {followDownAt !== undefined && followDown && (
          <i
            className={`position-trigger ${followDown.rising ? "is-up" : "is-down"} is-follow row-${followDownRow}`}
            style={{ left: `${followDownAt}%` }}
            data-testid="follow-down"
          >
            <span
              ref={followDownLabel}
              style={at(offsets.followDown)}
              role="img"
              title={uiText(followDown.title)}
              aria-label={uiText(followDown.title)}
            >
              {uiText(followDown.text)}
            </span>
          </i>
        )}
        {followUpAt !== undefined && followUp && (
          <i
            className={`position-trigger ${followUp.rising === false ? "is-down" : "is-up"} is-follow row-${followUpRow}`}
            style={{ left: `${followUpAt}%` }}
            data-testid="follow-up"
          >
            <span
              ref={followUpLabel}
              style={at(offsets.followUp)}
              role="img"
              title={uiText(followUp.title)}
              aria-label={uiText(followUp.title)}
            >
              {uiText(followUp.text)}
            </span>
          </i>
        )}
        {bar && (
          <>
            <i className="position-bin-guide" style={{ left: `${center}%` }} />
            <div
              ref={readout}
              className="position-bin-readout"
              style={{
                left: readoutLeft ?? 0,
                visibility: readoutLeft === null ? "hidden" : undefined,
              }}
              aria-live="polite"
            >
              <div className="readout-head">
                <i
                  className={
                    bar.funded ? compositionClass(bar.composition) : "empty"
                  }
                />
                <strong>
                  {span
                    ? uiText(`Bins ${bar.start} a ${bar.end}`)
                    : uiText(`Bin ${bar.start}`)}
                </strong>
                {bar.active && (
                  <span className="readout-tag">{uiText("ativo")}</span>
                )}
              </div>
              {marketCap && (
                <div className="readout-row">
                  <span>{uiText(valueScaleName(scale))}</span>
                  <b>{uiText(capRange(bar.minPrice, bar.maxPrice))}</b>
                </div>
              )}
              <div className="readout-row">
                <span>{uiText("Preço")}</span>
                <b>{uiText(priceSpan(bar.minPrice, bar.maxPrice))}</b>
              </div>
              {bar.funded ? (
                <>
                  {showX && (
                    <div className="readout-row">
                      <span>{p.pool.x.symbol}</span>
                      <b>{uiText(veil(amount(bar.amountX!)))}</b>
                    </div>
                  )}
                  {showY && (
                    <div className="readout-row">
                      <span>{p.pool.y.symbol}</span>
                      <b>{uiText(veil(amount(bar.amountY!)))}</b>
                    </div>
                  )}
                  {bar.amountX === undefined && (
                    <div className="readout-row">
                      <span>
                        {uiText(binCompositionLabel(p, bar.composition))}
                      </span>
                    </div>
                  )}
                  {bar.sharePercent !== undefined && (
                    <div className="readout-row">
                      <span>
                        {uiText("Sua cota")}
                        {span ? uiText(" (média)") : ""}
                      </span>
                      <b>
                        {formatNumber(bar.sharePercent, {
                          maximumFractionDigits: 2,
                        })}
                        %
                      </b>
                    </div>
                  )}
                </>
              ) : (
                <div className="readout-row">
                  <span>{uiText("Sem liquidez")}</span>
                </div>
              )}
              {poolAmount !== undefined && (
                <div className="readout-row">
                  <span>{uiText("Pool inteira")}</span>
                  <b>
                    {uiText(amount(poolAmount))} {poolQuote}
                  </b>
                </div>
              )}
              <div className="readout-foot">
                {bar.active
                  ? marketCap
                    ? uiText(`${valueScaleName(scale)} atual neste bin`)
                    : uiText("Preço atual neste bin")
                  : distance === undefined
                    ? ""
                    : uiText(
                        `${distance > 0 ? "+" : "−"}${formatNumber(Math.abs(distance), { maximumFractionDigits: 2 })}% ${distance > 0 ? "acima" : "abaixo"} ${reference}`,
                      )}
              </div>
            </div>
          </>
        )}
      </div>
      <div
        className={`position-bin-axis${p.maxBin === p.minBin ? " is-single" : ""}`}
        style={
          gutterLeft || gutterRight
            ? { paddingLeft: `${gutterLeft}%`, paddingRight: `${gutterRight}%` }
            : undefined
        }
        aria-hidden="true"
      >
        {p.maxBin === p.minBin ? (
          <span>
            {marketCap
              ? uiText(capRange(bars[0]?.minPrice ?? 0, bars[0]?.maxPrice ?? 0))
              : uiText(
                  priceSpan(bars[0]?.minPrice ?? 0, bars[0]?.maxPrice ?? 0),
                )}
          </span>
        ) : (
          <>
            <span>
              {uiText(
                level((inverted ? bars[0]?.maxPrice : bars[0]?.minPrice) ?? 0),
              )}
              {leftToken && (
                <>
                  {" · "}
                  <b className={`axis-token ${leftToken.cls}`}>
                    {leftToken.symbol}
                  </b>
                </>
              )}
            </span>
            <span>
              {rightToken && (
                <>
                  <b className={`axis-token ${rightToken.cls}`}>
                    {rightToken.symbol}
                  </b>
                  {" · "}
                </>
              )}
              {uiText(
                level(
                  (inverted ? bars.at(-1)?.minPrice : bars.at(-1)?.maxPrice) ??
                    0,
                ),
              )}
            </span>
          </>
        )}
      </div>
    </>
  );
  return (
    <div
      className={`position-bin-chart ${outside ? "is-outside" : ""}${rows ? ` trigger-rows-${rows}` : ""}${zoom > 1 ? " is-zoomed" : ""}`}
    >
      {zoom > 1 ? (
        <div className="position-bin-scroll" ref={scroller}>
          <div
            className="position-bin-plot"
            style={{ width: `${zoom * 100}%` }}
          >
            {uiText(body)}
          </div>
        </div>
      ) : (
        uiText(body)
      )}
      {zoomLevels.length > 1 && (
        <div className="position-bin-zoom">
          {zoom > 1 && <span>{uiText("Role para os lados")}</span>}
          <div
            className="segmented"
            role="group"
            aria-label={uiText("Zoom dos bins")}
          >
            {zoomLevels.map((level) => (
              <button
                key={level}
                type="button"
                className={zoom === level ? "active" : undefined}
                aria-pressed={zoom === level}
                title={
                  level === 1
                    ? uiText("A faixa inteira")
                    : uiText(`${level}× mais perto, centrado no preço agora`)
                }
                onClick={() => {
                  setZoom(level);
                  setSelected(null);
                  setPinned(false);
                }}
              >
                {uiText(level)}
                {uiText("×")}
              </button>
            ))}
          </div>
        </div>
      )}
      {pool && (
        // Always in its place, so the card does not grow when it is read.
        <p
          className={`position-depth-key${poolDrawn || pool.failed ? "" : " is-waiting"}`}
        >
          {pool.failed ? (
            uiText("Liquidez da pool não lida agora")
          ) : (
            <>
              <svg viewBox="0 0 20 12" aria-hidden="true">
                <path className="area" d="M0 12V8H4V4H8V1H12V5H16V9H20V12Z" />
                <path d="M0 8H4V4H8V1H12V5H16V9H20" />
              </svg>
              {uiText(
                poolDrawn?.cut
                  ? "Liquidez da pool, em escala própria · picos cortados no topo"
                  : "Liquidez da pool, em escala própria",
              )}
            </>
          )}
        </p>
      )}
    </div>
  );
}
