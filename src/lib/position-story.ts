import type { PresenceInterval } from "./range-presence";
import type { SeriesSample } from "./position-series";
import {
  positive,
  quoteText,
  type CandleFrame,
  type ChartCandle,
  type ChartMark,
  type PoolCandle,
  type PriceChartFit,
  type PriceChartModel,
} from "./price-chart-model";
import { exitKindLabels } from "./position-exit-texts";
import { landedAt } from "./price-chart-marks";
import { openingMarkFromOperation } from "./position-opening";
import { closedResultPnl } from "./position-unit";
import { tokenIsInverted } from "./token-side";
import type {
  ClosedPositionPnl,
  CyclePnl,
  Operation,
  WalletClosedPosition,
} from "./types";

/** "História da posição": what a position went through, as numbers. The
 * price while it was open with its range, its entry, its exit and why
 * (candles of any past window: pool-candles.ts poolLifeCandles); the time in
 * and out of the range; where the result came from. Only what is on record:
 * a position closed outside the bot has times and money, no range and no
 * reason, and none is worked out for it.
 *
 * Pure: no network, no store. */

/** GET position-history/<position> (position-history-read.ts). */
export type PositionHistoryRead = {
  presence: PresenceInterval[];
  samples: SeriesSample[];
};

/* --- The candles of a life --------------------------------------------- */

/** Frames of a whole life, finest first. `span`: the hours one request may
 * cover (CANDLE_FRAMES), `pages`: how
 * many requests a life may take in that frame before the next one is used. */
const LIFE_FRAMES = [
  { frame: "5m", seconds: 300, span: 6, pages: 2 },
  { frame: "30m", seconds: 1800, span: 48, pages: 1 },
  { frame: "1h", seconds: 3600, span: 72, pages: 2 },
  { frame: "4h", seconds: 14_400, span: 168, pages: 3 },
  { frame: "12h", seconds: 43_200, span: 720, pages: 2 },
  { frame: "24h", seconds: 86_400, span: 2160, pages: 1 },
] as const;
export type LifeFrame = CandleFrame | "12h" | "24h";
/** Fewer candles than this read as a few blocks, not as a chart: a short
 * life is drawn with the hours around it. */
const LIFE_MIN_CANDLES = 24;

/** The window that shows a position's life with a little before and after
 * it, and the requests it takes. Seconds. A life longer than 90 days shows
 * its last 90. */
export function lifeWindow(opened: number, closed: number, now: number) {
  for (const { frame, seconds, span, pages } of LIFE_FRAMES) {
    const pad = Math.max(3 * seconds, (closed - opened) * 0.08);
    const last = Math.ceil(now / seconds) * seconds;
    const snapUp = (t: number) =>
      Math.min(last, Math.ceil(t / seconds) * seconds);
    let end = snapUp(closed + pad);
    let start = Math.floor((opened - pad) / seconds) * seconds;
    const lack = LIFE_MIN_CANDLES * seconds - (end - start);
    if (lack > 0) {
      end = snapUp(end + lack / 2);
      start = Math.min(start, end - LIFE_MIN_CANDLES * seconds);
    }
    const whole = end - start <= span * pages * 3600;
    if (!whole && frame !== "24h") continue;
    if (!whole) start = end - span * pages * 3600;
    const parts: { start: number; end: number }[] = [];
    for (let from = start; from < end; from += span * 3600)
      parts.push({ start: from, end: Math.min(end, from + span * 3600) });
    return { frame: frame as LifeFrame, seconds, start, end, parts };
  }
  // The last frame always answers.
  throw new Error("Período inválido.");
}

/* --- What happened to it ------------------------------------------------ */

/** Prices are the pool's (Y per X in whole tokens), times in seconds. */
export type StoryRange = { from: number; low: number; high: number };
export type PositionStory = {
  position: string;
  pool: {
    address: string;
    x: { mint: string; symbol: string };
    y: { mint: string; symbol: string };
  };
  opened: { t: number; price?: number };
  closed: { t: number; price?: number };
  /** The range from each moment on, oldest first; empty when unknown. */
  ranges: StoryRange[];
  rebalances: { t: number; price?: number }[];
  /** Why it was closed, when an automation closed it. */
  cause?: string;
};

type StoryOperation = Pick<
  Operation,
  "status" | "createdAt" | "input" | "steps" | "details" | "reshapeEpisode"
>;
const seconds = (value: string | undefined) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
};
const numeric = (value: unknown) => {
  const n = typeof value === "string" && value ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const bin = (value: unknown) => {
  const n = numeric(value);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
};
const priced = (value: unknown) => {
  const n = numeric(value);
  return positive(n) ? n : undefined;
};

/** The price of any bin of the pool, from one the operations priced (they do
 * not store the tokens' decimals). */
function binPricer(operations: StoryOperation[]) {
  for (const { details } of operations) {
    const at = bin(details?.minBin);
    const price = priced(details?.minPrice);
    const step = priced(details?.binStep);
    if (at !== undefined && price && step)
      return (id: number) => price * (1 + step / 10_000) ** (id - at);
  }
  return undefined;
}

/** The story of a closed position, from its times and what the bot did with
 * it. Undefined without both times: there is no life to draw. */
export function closedStory(input: {
  position?: string;
  pool: PositionStory["pool"];
  pnl?: Pick<ClosedPositionPnl, "openedAt" | "closedAt">;
  operations: readonly StoryOperation[];
  /** The bot's own close, when it made it. */
  close?: StoryOperation;
}): PositionStory | undefined {
  const { position, pool, pnl, close } = input;
  if (!position || !pool.address) return undefined;
  const own = input.operations
    .filter((op) => (op.input?.position ?? op.details?.position) === position)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const opening = own
    .map((op) => ({ op, mark: openingMarkFromOperation(op) }))
    .find((o) => o.mark);
  const opened = seconds(pnl?.openedAt) ?? seconds(opening?.mark?.at);
  const closed = seconds(pnl?.closedAt) ?? (close && landedAt(close));
  if (opened === undefined || closed === undefined || closed < opened)
    return undefined;
  const price = binPricer([
    ...(opening ? [opening.op] : []),
    ...(close ? [close] : []),
    ...own,
  ]);
  const ranges: StoryRange[] = [];
  const add = (from: number, a: unknown, b: unknown) => {
    const low = bin(a);
    const high = bin(b);
    if (!price || low === undefined || high === undefined || high < low) return;
    const range = { from, low: price(low), high: price(high) };
    const last = ranges.at(-1);
    if (last && last.low === range.low && last.high === range.high) return;
    // Two of the same moment: the later one is what stood.
    if (last && last.from === range.from) ranges.pop();
    ranges.push(range);
  };
  if (opening)
    add(opened, opening.op.details.minBin, opening.op.details.maxBin);
  // One rebalance of an episode in blocks is several operations: its marks
  // are one, at the last block; its range moves with each.
  const marks = new Map<string, { t: number; price?: number }>();
  own.forEach((op, i) => {
    const { action, gridBlock, reshapeBlock } = op.input ?? {};
    if (op.status !== "completed") return;
    if (action !== "reshape" && action !== "reposition") return;
    const t = landedAt(op);
    if (t === undefined || t < opened || t > closed) return;
    add(
      t,
      op.details?.gridBlockAfterMinBin ?? op.input.minBin,
      op.details?.gridBlockAfterMaxBin ?? op.input.maxBin,
    );
    const at = bin(op.details?.activeId);
    const episode =
      gridBlock?.episode ?? reshapeBlock?.episode ?? op.reshapeEpisode?.id;
    marks.set(episode ? `episode:${episode}` : `operation:${i}`, {
      t,
      ...(price && at !== undefined ? { price: price(at) } : {}),
    });
  });
  // Opened outside the bot: the range it was closed with is the one known.
  if (!ranges.length && close)
    add(opened, close.details?.minBin, close.details?.maxBin);
  const kind = close?.details?.exitTrigger;
  const cause =
    typeof kind === "string" && Object.hasOwn(exitKindLabels, kind)
      ? exitKindLabels[kind as keyof typeof exitKindLabels]
      : undefined;
  const entry = priced(opening?.mark?.price);
  const exit = priced(close?.details?.price);
  return {
    position,
    pool,
    opened: { t: opened, ...(entry ? { price: entry } : {}) },
    closed: { t: closed, ...(exit ? { price: exit } : {}) },
    ranges,
    rebalances: [...marks.values()].sort((a, b) => a.t - b.t),
    ...(cause ? { cause } : {}),
  };
}

/** The chart of that life: its candles in the token's price in the quote
 * token (no market cap: nobody recorded it), the range as it was at each
 * moment, the entry, the exit and the rebalances. */
export function storyChartModel(
  story: PositionStory,
  input: PoolCandle[],
  fit: PriceChartFit = "range",
): PriceChartModel | undefined {
  const { pool } = story;
  const inverted = tokenIsInverted(pool);
  const at = (price: number) =>
    positive(price) ? (inverted ? 1 / price : price) : undefined;
  const candles: ChartCandle[] = input.map((c) => {
    const [open, close, a, b] = [c.o, c.c, c.h, c.l].map((v) => at(v)!);
    return {
      t: c.t,
      open,
      close,
      high: Math.max(a, b, open, close),
      low: Math.min(a, b, open, close),
      up: close >= open,
      ...(c.v !== undefined ? { volume: c.v } : {}),
    };
  });
  if (!candles.length) return undefined;
  const ranges = story.ranges.map((range, i) => {
    const [a, b] = [at(range.low)!, at(range.high)!];
    return {
      from: range.from,
      to: story.ranges[i + 1]?.from ?? story.closed.t,
      low: Math.min(a, b),
      high: Math.max(a, b),
    };
  });
  const mark = (kind: ChartMark["kind"], t: number, price?: number) => {
    const value = price === undefined ? undefined : at(price);
    return { kind, t, ...(positive(value) ? { value } : {}) };
  };
  const marks = [
    mark("open", story.opened.t, story.opened.price),
    ...story.rebalances.map((r) => mark("rebalance", r.t, r.price)),
    mark("close", story.closed.t, story.closed.price),
  ];
  const traded = [
    ...candles.flatMap((c) => [c.low, c.high]),
    ...marks.flatMap((m) => (positive(m.value) ? [m.value] : [])),
  ];
  const closest = Math.min(...traded);
  const farthest = Math.max(...traded);
  const near = (farthest - closest) * 0.6;
  const edges = ranges.flatMap((r) => [r.low, r.high]);
  const beyond = edges.some((v) => v < closest - near || v > farthest + near);
  const values =
    fit === "range"
      ? [...traded, ...edges]
      : [
          ...traded,
          ...edges.filter((v) => v >= closest - near && v <= farthest + near),
        ];
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const pad = (highest - lowest || highest * 0.02) * 0.06;
  const last = ranges.at(-1);
  return {
    candles,
    ...(last ? { range: { low: last.low, high: last.high }, ranges } : {}),
    beyond,
    marks,
    low: Math.max(lowest - pad, lowest * 0.5),
    high: highest + pad,
    unit: (inverted ? pool.x : pool.y).symbol,
    text: quoteText(highest - lowest),
    modes: ["quote"],
    at,
  };
}

/** How far the token's price went from the entry to the exit, in %. */
export function storyMove(story: PositionStory): number | undefined {
  const { opened, closed, pool } = story;
  if (!positive(opened.price) || !positive(closed.price)) return undefined;
  const ratio = closed.price / opened.price;
  return ((tokenIsInverted(pool) ? 1 / ratio : ratio) - 1) * 100;
}

/* --- In and out of the range -------------------------------------------- */

/** "out" is out of the range on a side nobody recorded (older records);
 * "gap", no reading at all. */
export type PresenceState = "in" | "above" | "below" | "out" | "gap";
export type PresenceStretch = {
  from: number;
  to: number;
  state: PresenceState;
};

/** The recorded runs over [from, to] (ms), with what was not read in
 * between. Empty when nothing was recorded there. */
export function presenceStretches(
  intervals: readonly PresenceInterval[],
  from: number,
  to: number,
): PresenceStretch[] {
  const out: PresenceStretch[] = [];
  let at = from;
  for (const [start, end, state, side] of intervals) {
    const a = Math.max(start, at);
    const b = Math.min(end, to);
    if (b <= a) continue;
    if (a > at) out.push({ from: at, to: a, state: "gap" });
    out.push({
      from: a,
      to: b,
      state: state
        ? "in"
        : side === 1
          ? "above"
          : side === -1
            ? "below"
            : "out",
    });
    at = b;
  }
  if (out.length && at < to) out.push({ from: at, to, state: "gap" });
  return out;
}

/** The time in each state and its share of what was read (a gap has no
 * share), the longest first; the gap last. */
export function presenceShares(stretches: readonly PresenceStretch[]) {
  const total = new Map<PresenceState, number>();
  for (const s of stretches)
    total.set(s.state, (total.get(s.state) ?? 0) + s.to - s.from);
  const gap = total.get("gap") ?? 0;
  total.delete("gap");
  const read = [...total.values()].reduce((a, b) => a + b, 0);
  return [
    ...[...total]
      .map(([state, ms]) => ({ state, ms, percent: (ms / read) * 100 }))
      .sort((a, b) => b.ms - a.ms),
    ...(gap > 0
      ? [{ state: "gap" as const, ms: gap, percent: undefined }]
      : []),
  ];
}

/* --- Where the result came from ----------------------------------------- */

export type ResultParts = {
  parts: { key: "fees" | "price" | "costs"; value: number }[];
  total: number;
  /** The total is the cycle's net one: network, tips and rent are in it. */
  net: boolean;
};
const known = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v);

/** The result in the parts that add up to it: fees and the rest, the
 * tokens' price. */
export function resultParts(
  total: number | undefined,
  fees: number | undefined,
): ResultParts | undefined {
  if (!known(total) || !known(fees)) return undefined;
  return {
    parts: [
      { key: "fees", value: fees },
      { key: "price", value: total - fees },
    ],
    total,
    net: false,
  };
}

/** A closed position's: in SOL the net result of the cycle with its costs
 * apart, when every receipt is known; otherwise its PnL, which leaves
 * network and rent out. */
export function closedResultParts(
  closed: ClosedPositionPnl,
  unit: "sol" | "usd",
  cycle?: CyclePnl,
): ResultParts | undefined {
  const pnl = closedResultPnl(closed);
  const fees = unit === "sol" ? pnl.feesSol : pnl.feesUsd;
  if (
    unit === "sol" &&
    cycle?.status === "ready" &&
    known(cycle.sol) &&
    known(cycle.networkFeeSol) &&
    known(cycle.tipSol) &&
    known(cycle.rentLockedSol) &&
    known(cycle.rentReturnedSol) &&
    known(fees)
  ) {
    const costs = -(
      cycle.networkFeeSol +
      cycle.tipSol +
      cycle.rentLockedSol -
      cycle.rentReturnedSol
    );
    return {
      parts: [
        { key: "fees", value: fees },
        { key: "price", value: cycle.sol - fees - costs },
        { key: "costs", value: costs },
      ],
      total: cycle.sol,
      net: true,
    };
  }
  return resultParts(unit === "sol" ? pnl.sol : pnl.usd, fees);
}

/** Each part as a stretch of one scale that starts where the one before
 * ended, and the total from zero: `left` and `width` in % of the row,
 * `zero` where the zero line stands. */
export function resultBars({ parts, total }: ResultParts) {
  let at = 0;
  const rows = [
    ...parts.map(({ key, value }) => {
      const from = at;
      at += value;
      return { key, value, from, to: at };
    }),
    { key: "total" as const, value: total, from: 0, to: total },
  ];
  const ends = [0, ...rows.flatMap((r) => [r.from, r.to])];
  const low = Math.min(...ends);
  const span = Math.max(...ends) - low || 1;
  const place = (v: number) => ((v - low) / span) * 100;
  return {
    zero: place(0),
    rows: rows.map(({ key, value, from, to }) => ({
      key,
      value,
      left: place(Math.min(from, to)),
      width: (Math.abs(to - from) / span) * 100,
    })),
  };
}

/* --- From the panel's two kinds of closed position ---------------------- */

const symbolOf = (value: unknown, mint: string) =>
  typeof value === "string" && value ? value : mint.slice(0, 5);

/** Of a position the bot closed. */
export function operationStory(
  op: Operation,
  operations: readonly Operation[],
): PositionStory | undefined {
  const { tokenX, tokenY, symbolX, symbolY } = op.details;
  if (typeof tokenX !== "string" || typeof tokenY !== "string")
    return undefined;
  return closedStory({
    position: op.input.position,
    pool: {
      address: op.input.pool ?? "",
      x: { mint: tokenX, symbol: symbolOf(symbolX, tokenX) },
      y: { mint: tokenY, symbol: symbolOf(symbolY, tokenY) },
    },
    pnl: op.closedPnl,
    operations,
    close: op,
  });
}

/** Of a position in the wallet's history, whoever closed it. */
export function walletStory(
  p: WalletClosedPosition,
  operations: readonly Operation[],
): PositionStory | undefined {
  return closedStory({
    position: p.address,
    pool: {
      address: p.pool.address,
      x: { mint: p.pool.tokenX, symbol: p.pool.symbolX },
      y: { mint: p.pool.tokenY, symbol: p.pool.symbolY },
    },
    pnl: p.pnl,
    operations,
  });
}
