import {
  tokenValueScale,
  tokenValueUsd,
  valueScaleText,
  type TokenValue,
} from "./market-cap-scale";
import { binPrice, weights } from "./math";
import { positionBars } from "./position-monitor";
import { usdPrice } from "./card-format";
import {
  STRATEGY_LABELS,
  formatPrice,
  pairName,
} from "./telegram-format-basics";
import { pricedInDollars, tokenIsInverted, tokenPrice } from "./token-side";
import type { ExitTriggerConfig, Pool, Position, Strategy } from "./types";

/** The picture of a range the Telegram bot sends (render-range-card.ts):
 * its bins from the token's lowest price to the highest, where the price is
 * and the exits that have a price of their own. The same drawing for an
 * opening still under review (what it will be) and for an open position
 * (what it is). Pure. */

export type RangeColumn = {
  /** Where it stands on the picture, 0 (left) to 1. */
  from: number;
  to: number;
  /** 0 to 1; undefined when nobody knows what the bin holds. */
  height?: number;
  side: "quote" | "token" | "both" | "empty";
};
export type RangeMark = {
  kind: "now" | "tp" | "sl";
  at: number;
  /** Past the edge of the picture: drawn at it, with an arrow. */
  beyond?: "low" | "high";
  value: string;
  /** How far from the price now ("−51%"). */
  move?: string;
};
export type RangePicture = {
  pair: string;
  detail: string;
  range: { from: number; to: number };
  low: { value: string; move?: string };
  high: { value: string; move?: string };
  columns: RangeColumn[];
  marks: RangeMark[];
  /** The symbols of the two sides ("SOL", "ALFA"). */
  quote: string;
  token: string;
  /** The exits by PnL, which have no price: "TP +20% e SL −10%, pelo PnL". */
  note?: string;
};

type PicturedPool = Pick<Pool, "x" | "y" | "binStep" | "name">;
/** Columns narrower than this are not seen on a phone. */
const MAX_COLUMNS = 160;
/** How far past the range a mark still widens the picture (in ranges). */
const REACH = 0.6;

const percent = (ratio: number) => {
  const value = (ratio - 1) * 100;
  const digits = Math.abs(value) >= 10 ? 0 : 1;
  const text = Math.abs(value).toFixed(digits).replace(/\.0$/, "");
  return text === "0" ? undefined : `${value < 0 ? "−" : "+"}${text}%`;
};

function picture(input: {
  pool: PicturedPool;
  minBin: number;
  maxBin: number;
  activeId: number;
  bars: {
    start: number;
    end: number;
    height?: number;
    side: RangeColumn["side"];
  }[];
  value?: TokenValue;
  exits?: Pick<
    ExitTriggerConfig,
    "levels" | "takeProfitPercent" | "stopLossPercent"
  >;
  detail: string;
}): RangePicture {
  const { pool, minBin, maxBin, activeId } = input;
  const inverted = tokenIsInverted(pool);
  // Drawn in the token's price: an inverted pool runs against its bins.
  const place = (bin: number) => (inverted ? -bin : bin);
  const price = (bin: number) =>
    tokenPrice(
      pool,
      binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals),
    )!;
  const levels = input.exits?.levels;
  const [low, high] = [place(minBin), place(maxBin)].sort((a, b) => a - b);
  const span = high - low + 1;
  const wanted = [activeId, levels?.takeProfitBin, levels?.stopLossBin].flatMap(
    (bin) => (bin === undefined ? [] : [place(bin)]),
  );
  const reach = Math.ceil(span * REACH);
  const start = Math.min(
    low,
    ...wanted.map((bin) => Math.max(bin, low - reach)),
  );
  const end = Math.max(
    high,
    ...wanted.map((bin) => Math.min(bin, high + reach)),
  );
  // A bin of air at each side: a mark on the edge is not on the frame.
  const pad = Math.max(1, (end - start + 1) * 0.02);
  const left = start - pad;
  const width = end + 1 + pad - left;
  const at = (bin: number) => (bin - left) / width;
  const usd = tokenValueUsd(input.value);
  const text = (bin: number) =>
    usd !== undefined && usd > 0
      ? valueScaleText(
          (usd * price(bin)) / price(activeId),
          tokenValueScale(input.value),
        )
      : pricedInDollars(pool)
        ? usdPrice(price(bin))
        : formatPrice(price(bin));
  const move = (bin: number) => percent(price(bin) / price(activeId));
  const mark = (
    kind: RangeMark["kind"],
    bin: number | undefined,
    typed?: number,
  ): RangeMark[] => {
    if (bin === undefined || !Number.isSafeInteger(bin)) return [];
    const spot = place(bin);
    const beyond = spot < start ? "low" : spot > end ? "high" : undefined;
    return [
      {
        kind,
        at: at(Math.min(end, Math.max(start, spot)) + 0.5),
        ...(beyond ? { beyond } : {}),
        // A level is said as the owner typed it.
        value:
          typed === undefined
            ? text(bin)
            : valueScaleText(typed, levels?.scale ?? "mc"),
        ...(kind !== "now" && move(bin) ? { move: move(bin) } : {}),
      },
    ];
  };
  const edge = (bin: number) => ({
    value: text(bin),
    ...(move(bin) ? { move: move(bin) } : {}),
  });
  const { takeProfitPercent: tp, stopLossPercent: sl } = input.exits ?? {};
  const byPnl = [
    ...(tp !== undefined ? [`TP +${tp}%`] : []),
    ...(sl !== undefined ? [`SL −${sl}%`] : []),
  ];
  const columns = input.bars
    .map((bar) => {
      const [a, b] = [place(bar.start), place(bar.end)].sort((x, y) => x - y);
      return {
        from: at(a),
        to: at(b + 1),
        ...(bar.height !== undefined ? { height: bar.height } : {}),
        side: bar.side,
      };
    })
    .sort((a, b) => a.from - b.from);
  return {
    pair: pairName(pool),
    detail: input.detail,
    range: { from: at(low), to: at(high + 1) },
    // The top edge is the end of its bin, as in the range's own text.
    low: edge(inverted ? maxBin + 1 : minBin),
    high: edge(inverted ? minBin : maxBin + 1),
    columns,
    marks: [
      ...mark("now", activeId),
      ...mark("tp", levels?.takeProfitBin, levels?.takeProfitValue),
      ...mark("sl", levels?.stopLossBin, levels?.stopLossValue),
    ],
    quote: inverted ? pool.x.symbol : pool.y.symbol,
    token: inverted ? pool.y.symbol : pool.x.symbol,
    ...(byPnl.length ? { note: `${byPnl.join(" e ")}, pelo PnL` } : {}),
  };
}

/** What an opening with SOL (or USDC) alone will look like: the plan's own
 * range, its money below the price in the chosen shape and, with room above
 * it, the bins that are born empty. */
export function openingPicture(input: {
  pool: PicturedPool;
  minBin: number;
  maxBin: number;
  activeId: number;
  strategy: Strategy;
  amount: string;
  value?: TokenValue;
  exits?: Parameters<typeof picture>[0]["exits"];
  /** "Auto Grid": what is opened, instead of the shape's name. */
  name?: string;
}): RangePicture | undefined {
  const { pool, minBin, maxBin, activeId } = input;
  const count = maxBin - minBin + 1;
  if (![minBin, maxBin, activeId].every(Number.isSafeInteger) || count < 1)
    return undefined;
  // The deposit is token Y: it goes in the bins under the active one.
  const funded = Math.min(maxBin, activeId - 1) - minBin + 1;
  if (funded < 1) return undefined;
  const shape = weights(input.strategy, funded, "bid", pool.binStep);
  const per = Math.ceil(count / MAX_COLUMNS);
  const bars = [];
  for (let start = minBin; start <= maxBin; start += per) {
    const stop = Math.min(maxBin, start + per - 1);
    const held = shape.slice(start - minBin, stop - minBin + 1);
    bars.push({
      start,
      end: stop,
      height: held.reduce((sum, w) => sum + w, 0) / (stop - start + 1),
      side: held.length ? ("quote" as const) : ("empty" as const),
    });
  }
  const top = Math.max(...bars.map((bar) => bar.height));
  return picture({
    ...input,
    bars: bars.map((bar) => ({ ...bar, height: bar.height / top })),
    detail: `${input.name ?? STRATEGY_LABELS[input.strategy]} · ${input.amount}`,
  });
}

/** An open position as it is: each bin with what it holds now. */
export function positionPicture(
  position: Position,
  options: {
    value?: TokenValue;
    exits?: Parameters<typeof picture>[0]["exits"];
  } = {},
): RangePicture | undefined {
  const bars = positionBars(position, MAX_COLUMNS);
  if (!bars.length) return undefined;
  const inverted = tokenIsInverted(position.pool);
  const known = !!position.bins?.length;
  return picture({
    pool: position.pool,
    minBin: position.minBin,
    maxBin: position.maxBin,
    activeId: position.activeId,
    ...options,
    bars: bars.map((bar) => ({
      start: bar.start,
      end: bar.end,
      ...(known ? { height: bar.funded ? bar.height / 100 : 0 } : {}),
      side: !bar.funded
        ? "empty"
        : bar.composition === "mixed" || bar.composition === "unknown"
          ? "both"
          : (bar.composition === "y") === inverted
            ? "token"
            : "quote",
    })),
    detail: position.inRange ? "Na faixa" : "Fora da faixa",
  });
}
