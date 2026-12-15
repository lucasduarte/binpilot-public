
/** [unix seconds, open, high, low, close]: GeckoTerminal's OHLCV order. */
export type SimCandle = [number, number, number, number, number];

export const SIM_STEPS = 8;
export const SIM_MIN_OUT_BINS = 4;

export type SimResult = {
  /** Value at the end at market + fees − costs − 1. */
  total: number;
  fees: number;
  costs: number;
  /** In-range rebalances (by the trigger). */
  rebalances: number;
  /** Rebuilds above the top (grid) or band moves (dual). */
  rebuilds: number;
  /** Σ (sale − its average cost): the round-trip gain. */
  roundTrip: number;
  /** The price at the end over the price at the start, − 1. */
  hold: number;
};

export type GridSimParams = {
  /** Range width below the top, fraction (0.15 = 15%). */
  width: number;
  /** Trigger fraction (0.05 = falls 5% / rises 2.5%). */
  trigger: number;
  /** Bin step as a fraction (20 bps = 0.002). */
  binStep: number;
  /** Base fee as a fraction (0.2% = 0.002). */
  fee: number;
  /** Network cost of one transaction, as a share of the hand. */
  txFraction: number;
  /** Minutes one candle spans (15 for the advisor's candles). */
  candleMinutes: number;
  rebuildPercent?: number;
  rebuildMinutes?: number;
  /** Rise trigger = max(trigger / 2, this); the engine's 1% minimum move.
   * The study used plain trigger / 2 (identical for triggers ≥ 2%). */
  minRise?: number;
};

type Book = {
  quote: Map<number, number>;
  token: Map<number, number>;
  idleQuote: number;
  idleToken: number;
  tokens: number;
  basis: number;
};

function geometry(binStep: number) {
  const step = Math.log(1 + binStep);
  return {
    binOf: (price: number) => Math.floor(Math.log(price) / step),
    priceOf: (bin: number) => Math.exp((bin + 0.5) * step),
  };
}

/** The crossing of bins between two consecutive points: buys the quote of
 * the bins the price fell through, sells the token of the bins it rose
 * through (the study's rule, bin by bin). */
function cross(
  book: Book,
  from: number,
  to: number,
  priceOf: (bin: number) => number,
  fee: number,
  acc: { fees: number; roundTrip: number },
) {
  if (to < from) {
    for (let k = to; k < from; k++) {
      const q = book.quote.get(k);
      if (!q) continue;
      book.quote.delete(k);
      const t = q / priceOf(k);
      book.token.set(k, (book.token.get(k) ?? 0) + t);
      book.tokens += t;
      book.basis += q;
      acc.fees += fee * q;
    }
  } else if (to > from) {
    for (let k = from + 1; k <= to; k++) {
      const t = book.token.get(k);
      if (!t) continue;
      book.token.delete(k);
      const got = t * priceOf(k);
      book.quote.set(k, (book.quote.get(k) ?? 0) + got);
      const cost = book.tokens > 0 ? (book.basis * t) / book.tokens : 0;
      acc.roundTrip += got - cost;
      book.basis -= cost;
      book.tokens -= t;
      acc.fees += fee * got;
    }
  }
}

function collect(book: Book) {
  for (const v of book.quote.values()) book.idleQuote += v;
  for (const v of book.token.values()) book.idleToken += v;
  book.quote.clear();
  book.token.clear();
}

const valueOf = (book: Book, price: number) => {
  let quote = book.idleQuote,
    token = book.idleToken;
  for (const v of book.quote.values()) quote += v;
  for (const v of book.token.values()) token += v;
  return quote + token * price;
};

/** Points of a candle as the study walks them. */
function* candlePoints(candles: readonly SimCandle[]) {
  for (const c of candles) {
    const [, o, h, l, cl] = c;
    const pts = cl >= o ? [o, l, h, cl] : [o, h, l, cl];
    for (let i = 0; i < 3; i++) {
      const a = pts[i],
        b = pts[i + 1];
      for (let j = 1; j <= SIM_STEPS; j++) yield a + ((b - a) * j) / SIM_STEPS;
    }
  }
}

const usable = (candles: readonly SimCandle[]) =>
  candles.length > 0 &&
  candles.every((c) => c.slice(1).every((v) => Number.isFinite(v) && v > 0));

/** The Auto Grid (single-sided) as the study simulates it. */
export function simulateGrid(
  candles: readonly SimCandle[],
  p: GridSimParams,
): SimResult {
  if (!usable(candles)) throw new Error("Velas inválidas para a simulação.");
  const { binOf, priceOf } = geometry(p.binStep);
  const rebuildPct = p.rebuildPercent ?? 0.01;
  const rebuildMin = p.rebuildMinutes ?? 3;
  const stepMinutes = p.candleMinutes / (3 * SIM_STEPS);
  const rise = Math.max(p.trigger / 2, p.minRise ?? 0);
  const book: Book = {
    quote: new Map(),
    token: new Map(),
    idleQuote: 1,
    idleToken: 0,
    tokens: 0,
    basis: 0,
  };
  const acc = { fees: 0, roundTrip: 0 };
  let costs = 0,
    rebalances = 0,
    rebuilds = 0;
  const start = candles[0][1];
  let top = start,
    floor = start * (1 - p.width),
    last = start,
    above = 0,
    price = start;
  const pay = () => {
    costs += p.txFraction;
    if (book.tokens > 0) book.basis += p.txFraction;
  };
  const deploy = (at: number) => {
    collect(book);
    const a = binOf(at),
      lo = binOf(floor),
      hi = binOf(top);
    if (book.idleQuote > 0 && lo < a) {
      let total = 0;
      for (let k = lo; k < a; k++) total += a - k;
      for (let k = lo; k < a; k++)
        book.quote.set(k, (book.idleQuote * (a - k)) / total);
      book.idleQuote = 0;
    }
    if (book.idleToken > 0 && a + 1 <= hi) {
      let total = 0;
      for (let k = a + 1; k <= hi; k++) total += k - a;
      for (let k = a + 1; k <= hi; k++)
        book.token.set(k, (book.idleToken * (k - a)) / total);
      book.idleToken = 0;
    }
  };
  deploy(start);
  pay();
  for (const point of candlePoints(candles)) {
    const kp = binOf(price),
      kn = binOf(point);
    cross(book, kp, kn, priceOf, p.fee, acc);
    price = point;
    const out = point > top && kn - (binOf(top) - 1) >= SIM_MIN_OUT_BINS;
    above = out ? above + 1 : 0;
    if (
      out &&
      (point >= top * (1 + rebuildPct) ||
        (rebuildMin > 0 && above * stepMinutes >= rebuildMin))
    ) {
      top = point;
      floor = Math.max(floor, point * (1 - p.width));
      deploy(point);
      pay();
      rebuilds++;
      last = point;
      above = 0;
      continue;
    }
    const down =
      last * (1 - p.trigger) >= floor ? last * (1 - p.trigger) : undefined;
    const up = last * (1 + rise);
    const hit =
      point < last
        ? down !== undefined && point <= down * (1 + 1e-12)
        : point <= top && point >= up * (1 - 1e-12);
    if (hit) {
      deploy(point);
      pay();
      rebalances++;
      last = point;
    }
  }
  pay();
  const end = valueOf(book, price);
  return {
    total: end + acc.fees - costs - 1,
    fees: acc.fees,
    costs,
    rebalances,
    rebuilds,
    roundTrip: acc.roundTrip,
    hold: price / start - 1,
  };
}

export type DualSimShape =
  | { kind: "bidask" }
  | { kind: "curve" }
  | { kind: "spot" }
  | { kind: "mix"; bidaskPercent: number };

export type DualSimParams = {
  /** Token side above the price and quote side below it, fractions. */
  above: number;
  below: number;
  shape: DualSimShape;
  /** Automatic rebalance trigger, fraction, both ways. */
  trigger: number;
  binStep: number;
  fee: number;
  txFraction: number;
  candleMinutes: number;
  /** The band's directions: follow and the early trigger (fraction). */
  up: { follow: boolean; trigger: number };
  down: { follow: boolean; trigger: number };
  rebuildPercent?: number;
  rebuildMinutes?: number;
};

/** Weights of `n` bins at distances 1..n from the price, in the shape. */
export function shapeWeights(shape: DualSimShape, n: number): number[] {
  if (n <= 0) return [];
  const d = Array.from({ length: n }, (_, i) => i + 1);
  const norm = (w: number[]) => {
    const s = w.reduce((a, b) => a + b, 0);
    return w.map((v) => v / s);
  };
  const bidask = norm(d);
  const spot = norm(d.map(() => 1));
  if (shape.kind === "bidask") return bidask;
  if (shape.kind === "spot") return spot;
  if (shape.kind === "curve") return norm(d.map((x) => n + 1 - x));
  const b = Math.min(Math.max(shape.bidaskPercent, 0), 100) / 100;
  return bidask.map((v, i) => b * v + (1 - b) * spot[i]);
}

/** The Auto Grid dual with its automatic rebalance (no swap anywhere). */
export function simulateDual(
  candles: readonly SimCandle[],
  p: DualSimParams,
): SimResult {
  if (!usable(candles)) throw new Error("Velas inválidas para a simulação.");
  const { binOf, priceOf } = geometry(p.binStep);
  const rebuildPct = p.rebuildPercent ?? 0.01;
  const rebuildMin = p.rebuildMinutes ?? 3;
  const stepMinutes = p.candleMinutes / (3 * SIM_STEPS);
  const start = candles[0][1];
  const book: Book = {
    quote: new Map(),
    token: new Map(),
    idleQuote: 0.5,
    idleToken: 0.5 / start,
    tokens: 0.5 / start,
    basis: 0.5,
  };
  const acc = { fees: 0, roundTrip: 0 };
  let costs = 0,
    rebalances = 0,
    rebuilds = 0;
  let lo = 0,
    hi = 0,
    ref = start,
    above = 0,
    price = start;
  const draw = (at: number) => {
    lo = binOf(at * (1 - p.below));
    hi = binOf(at * (1 + p.above));
  };
  const pay = () => {
    costs += p.txFraction;
    if (book.tokens > 0) book.basis += p.txFraction;
  };
  const deploy = (at: number) => {
    collect(book);
    const a = binOf(at);
    if (book.idleQuote > 0 && lo < a) {
      const w = shapeWeights(p.shape, a - lo);
      // Distance 1 is the bin right under the price.
      for (let i = 0; i < w.length; i++)
        book.quote.set(a - 1 - i, book.idleQuote * w[i]);
      book.idleQuote = 0;
    }
    if (book.idleToken > 0 && a + 1 <= hi) {
      const w = shapeWeights(p.shape, hi - a);
      for (let i = 0; i < w.length; i++)
        book.token.set(a + 1 + i, book.idleToken * w[i]);
      book.idleToken = 0;
    }
  };
  draw(start);
  deploy(start);
  pay();
  const move = (at: number) => {
    draw(at);
    deploy(at);
    pay();
    rebuilds++;
    ref = at;
    above = 0;
  };
  for (const point of candlePoints(candles)) {
    const kp = binOf(price),
      kn = binOf(point);
    cross(book, kp, kn, priceOf, p.fee, acc);
    price = point;
    const upEarly = p.up.follow && point >= ref * (1 + p.up.trigger);
    const downEarly = p.down.follow && point <= ref * (1 - p.down.trigger);
    if (kn > hi) {
      above++;
      if (!p.up.follow || kn - hi < SIM_MIN_OUT_BINS) continue;
      if (
        upEarly ||
        point >= priceOf(hi + 1) * (1 + rebuildPct) ||
        (rebuildMin > 0 && above * stepMinutes >= rebuildMin)
      )
        move(point);
      continue;
    }
    above = 0;
    if (kn < lo) {
      if (p.down.follow && lo - kn >= SIM_MIN_OUT_BINS) move(point);
      continue;
    }
    if (upEarly || downEarly) {
      move(point);
      continue;
    }
    const hit =
      point <= ref * (1 - p.trigger) * (1 + 1e-12) ||
      point >= ref * (1 + p.trigger) * (1 - 1e-12);
    if (hit) {
      deploy(point);
      pay();
      rebalances++;
      ref = point;
    }
  }
  pay();
  const end = valueOf(book, price);
  return {
    total: end + acc.fees - costs - 1,
    fees: acc.fees,
    costs,
    rebalances,
    rebuilds,
    roundTrip: acc.roundTrip,
    hold: price / start - 1,
  };
}
