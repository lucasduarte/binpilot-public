import { followRiseBins, FOLLOW_MIN_SHIFT_BINS } from "./range-follow-policy";
import { weights } from "./math";
import { strategies } from "./strategies";
import type { Strategy } from "./types";

/** The Simulador (HawkFi's Lab, owner 12/12): a strategy replayed over a
 * pool's last days of 5-minute candles, against the same range left alone
 * (LP parado) and against holding the deposit's tokens (HODL). Pure: the
 * server only reads the candles, the pool's fee rate and its liquidity per
 * bin now (simulator-data.ts); the page runs this, so "Otimizar" (dozens of
 * runs) costs no request.
 *
 * The model, in the pool's own terms (price p = Y per X, bin i trades at
 * (1 + step)^i on this grid):
 * - a bin holds L in Y at its price: all Y below the price, all X (L / p_i)
 *   above it, split by where the price sits inside the active bin;
 * - fees: each candle's volume (US$ → the quote token at the price now) is
 *   spread evenly over the bins between its low and high; a bin pays the
 *   pool's LP fee rate times our share of it, our liquidity over ours plus
 *   the pool's (its liquidity now at the same distance from the price);
 *   fees are counted in the quote token when earned and kept aside;
 * - a rebalance closes and reopens the same plan around the price: it pays
 *   two transactions, and the pool fee plus 0.1 % on the part swapped to
 *   match the new range;
 * - opening and closing pay one transaction each.
 * Everything shown is in the quote token (SOL, or the dollar of a dollar
 * pool), the token's price as the card shows it. */

/** Days of history a run reads; 5-minute candles in 6-hour pages. */
export const SIM_DAYS = [1, 3, 7] as const;
export type SimDays = (typeof SIM_DAYS)[number];
/** A rebalance swap pays the pool fee and this much slippage. */
export const SIM_SLIPPAGE = 0.001;
/** One transaction (priority fee included), in SOL. */
export const SIM_TX_SOL = 0.00015;
/** The widest plan a run accepts (the SDK's shapes stop here). */
export const SIM_MAX_BINS = 1400;
/** Bins of tolerance before a range counts as left: a one-sided range sits
 * right beside the price by design. */
const EDGE_TOLERANCE = 1;

export type SimToken = { mint: string; symbol: string; decimals: number };
export type SimPool = {
  address: string;
  name: string;
  binStep: number;
  x: SimToken;
  y: SimToken;
  /** The price now, Y per X. */
  price: number;
  /** The token is Y (SOL-TOKEN pools): the quote token is X. */
  inverted: boolean;
  /** Share of the volume paid to LPs (fees less the protocol's, 24 h). */
  lpFeeRate: number;
  /** Share of a swap paid as fee (fees over volume, 24 h). */
  swapFeeRate: number;
  /** US$ per quote token now: candle volume (US$) → quote. */
  quoteUsd: number;
  /** One transaction in the quote token. */
  txCost: number;
};
/** One 5-minute candle in the pool's price; `v` is its volume in US$. */
export type SimCandle = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};
/** The pool's liquidity now per bin, in the quote token: the active bin,
 * then the bins below it and above it, nearest first. */
export type SimDepth = {
  active: number;
  below: number[];
  above: number[];
  /** The active bin when it was read (the price of below[k] is that bin's
   * minus k + 1). */
  activeId?: number;
};
export type SimInput = {
  pool: SimPool;
  candles: SimCandle[];
  depth: SimDepth;
  days: SimDays;
  readAt: string;
};

/** In the owner's terms: both tokens, only the quote token (it waits below
 * the token's price) or only the token (above it). */
export type SimSide = "both" | "quote" | "token";
/** "follow": a range left (either way) for `waitMinutes` is reopened around
 * the price; "follow-up": only when the token went up past it. */
export type SimRebalance = "none" | "follow" | "follow-up";
export type SimStrategy = {
  side: SimSide;
  /** Percent below and above the token's price. */
  below: number;
  above: number;
  shape: Strategy;
  rebalance: SimRebalance;
  waitMinutes: number;
  /** Opening's one-sided follower. Mutually exclusive with timed waits. */
  triggerPercent?: 5;
};
export const SIM_DEFAULT: SimStrategy = {
  side: "quote",
  below: 30,
  above: 30,
  shape: "bidask",
  rebalance: "none",
  waitMinutes: 15,
};

export type SimPoint = {
  t: number;
  /** The token's price in the quote token. */
  price: number;
  /** Position + fees kept aside, after every cost, in the quote token. */
  value: number;
  fees: number;
  /** What the position holds in the token (not the quote), valued in the
   * quote token at the candle's close; the rest of `value - fees` is in the
   * quote token. */
  token: number;
  /** The price inside the range (earning fees) at the candle's close. */
  inRange: boolean;
};
/** A range held from candle `from` to `to` (inclusive): bins `low` up,
 * liquidity `L` per bin in Y at each bin's price. */
export type SimSegment = { from: number; to: number; low: number; L: number[] };
export type SimRebalanceMark = {
  t: number;
  index: number;
  price: number;
  /** Swap and transactions, in the quote token. */
  cost: number;
};
export type SimFinal = {
  value: number;
  pnl: number;
  pnlPct: number;
  fees: number;
  costs: number;
  /** Share of the candles with the price inside the range. */
  inRange: number;
  rebalances: number;
};
export type SimRun = {
  strategy: SimStrategy;
  bins: number;
  points: SimPoint[];
  segments: SimSegment[];
  rebalances: SimRebalanceMark[];
  final: SimFinal;
};
export type SimResult = {
  deposit: number;
  run: SimRun;
  /** The same range and shape, never rebalanced (the run itself when it
   * has no rebalance rule, or its rule never fired). */
  idle: SimRun;
  hodl: { t: number; value: number }[];
  hodlFinal: { value: number; pnl: number; pnlPct: number };
};

/** The token's price in the quote token, from the pool's price. */
export const userPrice = (pool: Pick<SimPool, "inverted">, p: number) =>
  pool.inverted ? 1 / p : p;

type PoolPlan = { mode: "both" | "bid" | "ask"; low: number; high: number };

/** The strategy in the pool's bins: how many below and above the active
 * bin, and which side. A SOL-TOKEN pool's price is the token's inverted, so
 * "below the token's price" is above the pool's. */
export function poolPlan(
  strategy: Pick<SimStrategy, "side" | "below" | "above">,
  pool: Pick<SimPool, "binStep" | "inverted">,
): PoolPlan {
  const lnStep = Math.log1p(pool.binStep / 10_000);
  const down =
    strategy.below >= 100
      ? Infinity
      : Math.floor(-Math.log(1 - strategy.below / 100) / lnStep + 1e-9);
  const up = Math.floor(Math.log1p(strategy.above / 100) / lnStep + 1e-9);
  const low = Math.max(0, pool.inverted ? up : down);
  const high = Math.max(0, pool.inverted ? down : up);
  const mode =
    strategy.side === "both"
      ? "both"
      : (strategy.side === "quote") !== pool.inverted
        ? "bid"
        : "ask";
  return { mode, low, high };
}

/** Bins of a plan (a one-sided plan stops beside the active bin). */
export function planBins(plan: PoolPlan) {
  return plan.mode === "both"
    ? plan.low + plan.high + 1
    : plan.mode === "bid"
      ? plan.low
      : plan.high;
}

/** Why a strategy cannot run on this pool, in Portuguese; undefined when
 * it can. */
export function strategyProblem(
  strategy: SimStrategy,
  pool: Pick<SimPool, "binStep" | "inverted">,
): string | undefined {
  const pct = (v: number) => Number.isFinite(v) && v > 0;
  if (
    strategy.side !== "token" &&
    !(pct(strategy.below) && strategy.below < 100)
  )
    return "Informe quanto abaixo do preço (entre 0 e 100%).";
  if (
    strategy.side !== "quote" &&
    !(pct(strategy.above) && strategy.above <= 10_000)
  )
    return "Informe quanto acima do preço.";
  if (!strategies.includes(strategy.shape)) return "Formato desconhecido.";
  if (!(Number.isFinite(strategy.waitMinutes) && strategy.waitMinutes >= 0))
    return "Tempo de espera inválido.";
  const bins = planBins(poolPlan(strategy, pool));
  if (bins < 1) return "A faixa não cobre nenhum bin: aumente a porcentagem.";
  if (bins > SIM_MAX_BINS)
    return `A faixa teria ${bins} bins; o máximo é ${SIM_MAX_BINS}.`;
  return undefined;
}

/** A plan placed at a price: its bins and their liquidity, worth `valueY`
 * (Y at price p), plus helpers to read it at any price in O(1). */
class Placement {
  readonly low: number;
  readonly L: number[];
  private readonly prefY: number[];
  private readonly prefX: number[];
  constructor(
    private readonly grid: Grid,
    low: number,
    raw: number[],
    p: number,
    valueY: number,
  ) {
    this.low = low;
    const unit = Placement.value(grid, low, raw, p);
    this.L = unit > 0 ? raw.map((w) => (w * valueY) / unit) : raw.map(() => 0);
    this.prefY = [0];
    this.prefX = [0];
    this.L.forEach((l, i) => {
      this.prefY.push(this.prefY[i] + l);
      this.prefX.push(this.prefX[i] + l / grid.price(low + i));
    });
  }
  static value(grid: Grid, low: number, L: number[], p: number) {
    let total = 0;
    const a = grid.bin(p);
    L.forEach((l, i) => {
      const bin = low + i;
      if (bin < a) total += l;
      else if (bin > a) total += (l / grid.price(bin)) * p;
      else {
        const f = grid.inside(p, bin);
        total += (1 - f) * (l / grid.price(bin)) * p + f * l;
      }
    });
    return total;
  }
  get high() {
    return this.low + this.L.length - 1;
  }
  /** Tokens held at price p. */
  holdings(p: number) {
    const n = this.L.length;
    const idx = this.grid.bin(p) - this.low;
    if (idx < 0) return { x: this.prefX[n], y: 0 };
    if (idx >= n) return { x: 0, y: this.prefY[n] };
    const f = this.grid.inside(p, this.low + idx);
    return {
      x:
        this.prefX[n] -
        this.prefX[idx + 1] +
        ((1 - f) * this.L[idx]) / this.grid.price(this.low + idx),
      y: this.prefY[idx] + f * this.L[idx],
    };
  }
  valueY(p: number) {
    const h = this.holdings(p);
    return h.x * p + h.y;
  }
}

/** The bin grid of a bin step: bin i trades at (1 + step)^i. */
class Grid {
  readonly lnStep: number;
  constructor(binStep: number) {
    this.lnStep = Math.log1p(binStep / 10_000);
  }
  bin(p: number) {
    return Math.floor(Math.log(p) / this.lnStep + 1e-9);
  }
  price(bin: number) {
    return Math.exp(bin * this.lnStep);
  }
  /** Where p sits inside its bin, 0 at the bin's price, toward 1 at the
   * next bin. */
  inside(p: number, bin: number) {
    const f = Math.log(p) / this.lnStep - bin;
    return f < 0 ? 0 : f > 1 ? 1 : f;
  }
}

function place(
  grid: Grid,
  plan: PoolPlan,
  shape: Strategy,
  binStep: number,
  p: number,
  valueY: number,
) {
  const a = grid.bin(p);
  const low = plan.mode === "ask" ? a + 1 : a - plan.low;
  const size = planBins(plan);
  return new Placement(
    grid,
    low,
    weights(shape, size, plan.mode, binStep),
    p,
    valueY,
  );
}

/** The pool's liquidity `offset` bins from the price, in the quote token:
 * beyond what was read, the mean of the farthest ten bins read on that
 * side; an empty bin counts as the mean of the bins that hold some. */
export function depthAt(depth: SimDepth) {
  const filled = [depth.active, ...depth.below, ...depth.above].filter(
    (v) => v > 0,
  );
  const typical = filled.length
    ? filled.reduce((a, b) => a + b, 0) / filled.length
    : 0;
  const tail = (side: number[]) => {
    const far = side.slice(-10).filter((v) => v > 0);
    return far.length ? far.reduce((a, b) => a + b, 0) / far.length : typical;
  };
  const beyondBelow = tail(depth.below);
  const beyondAbove = tail(depth.above);
  return (offset: number) => {
    const v =
      offset === 0
        ? depth.active
        : offset < 0
          ? (depth.below[-offset - 1] ?? beyondBelow)
          : (depth.above[offset - 1] ?? beyondAbove);
    return v > 0 ? v : typical;
  };
}

/** One strategy over the candles, from a deposit of `deposit` in the
 * quote token. */
export function simulate(
  input: Pick<SimInput, "pool" | "candles" | "depth">,
  strategy: SimStrategy,
  deposit: number,
): SimRun {
  const { pool, candles } = input;
  if (!candles.length) throw new Error("Sem velas para simular.");
  const problem = strategyProblem(strategy, pool);
  if (problem) throw new Error(problem);
  if (!(Number.isFinite(deposit) && deposit > 0))
    throw new Error("Informe o depósito.");
  const grid = new Grid(pool.binStep);
  const plan = poolPlan(strategy, pool);
  const poolDepth = depthAt(input.depth);
  // Quote ↔ Y at price p (the quote token is X in a SOL-TOKEN pool).
  const toQuote = (y: number, p: number) => (pool.inverted ? y / p : y);
  const fromQuote = (q: number, p: number) => (pool.inverted ? q * p : q);
  const p0 = candles[0].o;
  let position = place(
    grid,
    plan,
    strategy.shape,
    pool.binStep,
    p0,
    fromQuote(deposit - pool.txCost, p0),
  );
  const segments: SimSegment[] = [];
  let segmentFrom = 0;
  const points: SimPoint[] = [];
  const rebalances: SimRebalanceMark[] = [];
  let fees = 0;
  let costs = pool.txCost;
  let outSince: number | undefined;
  const rise =
    strategy.rebalance === "follow-up" && strategy.triggerPercent === 5
      ? Math.max(
          FOLLOW_MIN_SHIFT_BINS,
          followRiseBins({ thresholdPercent: 5 }, pool.binStep),
        )
      : undefined;
  let inRangeCount = 0;
  const swapRate = pool.swapFeeRate + SIM_SLIPPAGE;
  candles.forEach((c, k) => {
    // Fees: the candle's volume over the bins it crossed, our share of each.
    const lo = grid.bin(c.l);
    const hi = grid.bin(c.h);
    const reference = grid.bin(c.o);
    const crossed = hi - lo + 1;
    const volume = c.v / pool.quoteUsd / crossed;
    if (volume > 0 && Number.isFinite(volume))
      for (
        let bin = Math.max(lo, position.low);
        bin <= Math.min(hi, position.high);
        bin++
      ) {
        const ours = toQuote(position.L[bin - position.low], c.c);
        if (!(ours > 0)) continue;
        fees +=
          volume *
          pool.lpFeeRate *
          (ours / (ours + poolDepth(bin - reference)));
      }
    const a = grid.bin(c.c);
    const inside =
      a >= position.low - EDGE_TOLERANCE && a <= position.high + EDGE_TOLERANCE;
    const inRange = a >= position.low && a <= position.high;
    if (inRange) inRangeCount++;
    const tokenUp = pool.inverted ? a < position.low : a > position.high;
    // The follower measures from the bin just beyond the range.
    const beyond =
      rise === undefined
        ? !inside
        : pool.inverted
          ? a <= position.low - 1 - rise
          : a >= position.high + 1 + rise;
    if (!beyond || (strategy.rebalance === "follow-up" && !tokenUp))
      outSince = undefined;
    else outSince ??= c.t;
    if (
      strategy.rebalance !== "none" &&
      outSince !== undefined &&
      c.t - outSince >= strategy.waitMinutes * 60 &&
      (strategy.rebalance === "follow" || tokenUp)
    ) {
      const held = position.holdings(c.c);
      const before = held.x * c.c + held.y;
      const tx = fromQuote(2 * pool.txCost, c.c);
      // The swap that turns what is held into what the new range needs.
      const trial = place(
        grid,
        plan,
        strategy.shape,
        pool.binStep,
        c.c,
        before,
      );
      const swapY = Math.abs(trial.holdings(c.c).x - held.x) * c.c * swapRate;
      const after = Math.max(0, before - swapY - tx);
      if (k > segmentFrom)
        segments.push({
          from: segmentFrom,
          to: k - 1,
          low: position.low,
          L: position.L,
        });
      segmentFrom = k;
      position = place(grid, plan, strategy.shape, pool.binStep, c.c, after);
      const cost = toQuote(before - after, c.c);
      costs += cost;
      rebalances.push({
        t: c.t,
        index: k,
        price: userPrice(pool, c.c),
        cost,
      });
      outSince = undefined;
    }
    const held = position.holdings(c.c);
    points.push({
      t: c.t,
      price: userPrice(pool, c.c),
      value: toQuote(position.valueY(c.c), c.c) + fees,
      fees,
      // The token is X in a TOKEN-quote pool, Y in a quote-TOKEN one.
      token: pool.inverted ? held.y / c.c : held.x * c.c,
      inRange,
    });
  });
  segments.push({
    from: segmentFrom,
    to: candles.length - 1,
    low: position.low,
    L: position.L,
  });
  // Closing at the end: one more transaction.
  costs += pool.txCost;
  const last = points.at(-1)!;
  last.value -= pool.txCost;
  return {
    strategy,
    bins: planBins(plan),
    points,
    segments,
    rebalances,
    final: {
      value: last.value,
      pnl: last.value - deposit,
      pnlPct: ((last.value - deposit) / deposit) * 100,
      fees,
      costs,
      inRange: inRangeCount / candles.length,
      rebalances: rebalances.length,
    },
  };
}

/** The run, the same range left alone, and holding the deposit's tokens. */
export function simulateAll(
  input: Pick<SimInput, "pool" | "candles" | "depth">,
  strategy: SimStrategy,
  deposit: number,
): SimResult {
  const run = simulate(input, strategy, deposit);
  // A rule that never fired ran exactly as the range left alone.
  const idle =
    strategy.rebalance === "none" || !run.final.rebalances
      ? run
      : simulate(input, { ...strategy, rebalance: "none" }, deposit);
  const { pool, candles } = input;
  const grid = new Grid(pool.binStep);
  const p0 = candles[0].o;
  const start = place(
    grid,
    poolPlan(strategy, pool),
    strategy.shape,
    pool.binStep,
    p0,
    pool.inverted ? deposit * p0 : deposit,
  ).holdings(p0);
  const hodl = candles.map((c) => {
    const y = start.x * c.c + start.y;
    return { t: c.t, value: pool.inverted ? y / c.c : y };
  });
  const end = hodl.at(-1)!.value;
  return {
    deposit,
    run,
    idle,
    hodl,
    hodlFinal: {
      value: end,
      pnl: end - deposit,
      pnlPct: ((end - deposit) / deposit) * 100,
    },
  };
}

/** The largest fall from a peak of `values` (HawkFi review, package 5):
 * how much and how far down from that peak, and where it bottomed. Zero
 * when the series never fell. */
export function maxDrawdown(values: number[]) {
  let peak = -Infinity;
  let peakIndex = -1;
  const worst: {
    amount: number;
    pct: number;
    index: number;
    peakIndex?: number;
    pctIndex?: number;
    pctPeakIndex?: number;
  } = { amount: 0, pct: 0, index: -1 };
  values.forEach((value, index) => {
    if (!Number.isFinite(value)) return;
    if (value > peak) {
      peak = value;
      peakIndex = index;
    }
    const amount = peak - value;
    if (peak <= 0) return;
    if (amount > worst.amount)
      Object.assign(worst, { amount, index, peakIndex });
    const pct = (100 * amount) / peak;
    if (pct > worst.pct)
      Object.assign(worst, { pct, pctIndex: index, pctPeakIndex: peakIndex });
  });
  return worst;
}

/** The ranges "Otimizar" tries for a side, in percent. */
export const OPTIMIZE_RANGES: Record<SimSide, number[]> = {
  both: [5, 10, 15, 25, 40, 60],
  quote: [5, 10, 20, 30, 50, 70, 85],
  token: [10, 25, 50, 100, 200, 400],
};
export type SimRanked = {
  validation?: SimFinal;
  strategy: SimStrategy;
  bins: number;
  final: SimFinal;
};

/** Every range of `OPTIMIZE_RANGES` for the strategy's side × every shape
 * × no rebalance / follow / follow up (the strategy's wait), best first. A
 * plan the pool cannot hold (too many bins) is skipped, and so is a
 * rebalance rule that never fired (the same run as none). */
export function optimize(
  input: Pick<SimInput, "pool" | "candles" | "depth">,
  base: SimStrategy,
  deposit: number,
): SimRanked[] {
  const ranked: SimRanked[] = [];
  for (const pct of OPTIMIZE_RANGES[base.side])
    for (const shape of strategies)
      for (const rebalance of ["none", "follow", "follow-up"] as const) {
        const strategy: SimStrategy = {
          ...base,
          triggerPercent:
            rebalance === "follow-up" ? base.triggerPercent : undefined,
          below: base.side === "token" ? base.below : pct,
          above: base.side === "quote" ? base.above : pct,
          shape,
          rebalance,
        };
        if (strategyProblem(strategy, input.pool)) continue;
        const run = simulate(input, strategy, deposit);
        // A rebalance rule that never fired is the same run as none.
        if (rebalance !== "none" && !run.final.rebalances) continue;
        ranked.push({ strategy, bins: run.bins, final: run.final });
      }
  return ranked.sort((a, b) => b.final.pnl - a.final.pnl);
}

/** Rank only on the first slice, then restart each run on later candles. */
export function validateOptimization(
  input: Parameters<typeof optimize>[0],
  base: SimStrategy,
  deposit: number,
): SimRanked[] {
  const cut = Math.floor(input.candles.length * 0.7);
  if (cut < 2 || input.candles.length - cut < 2)
    throw new Error("Histórico curto demais para separar treino e validação.");
  const train = { ...input, candles: input.candles.slice(0, cut) };
  const validation = { ...input, candles: input.candles.slice(cut) };
  return optimize(train, base, deposit).map((r) => ({
    ...r,
    validation: simulate(validation, r.strategy, deposit).final,
  }));
}

export type SimReplayBin = {
  /** The bin's price as the token's price in the quote token. */
  price: number;
  /** What the bin holds, in the quote token: the token part and the
   * quote part. */
  token: number;
  quote: number;
};
/** What the run held at candle `index`: its bins at that candle's close,
 * lowest token price first. */
export function replayAt(
  input: Pick<SimInput, "pool" | "candles">,
  run: Pick<SimRun, "segments">,
  index: number,
): { price: number; bins: SimReplayBin[]; active: number } {
  const { pool, candles } = input;
  const k = Math.min(Math.max(0, Math.round(index)), candles.length - 1);
  const segment =
    run.segments.find((s) => k >= s.from && k <= s.to) ?? run.segments.at(-1)!;
  const grid = new Grid(pool.binStep);
  const p = candles[k].c;
  const a = grid.bin(p);
  const bins: SimReplayBin[] = segment.L.map((l, i) => {
    const bin = segment.low + i;
    const pb = grid.price(bin);
    const f = bin < a ? 1 : bin > a ? 0 : grid.inside(p, bin);
    const yPart = f * l;
    const xPart = (1 - f) * (l / pb) * p;
    // In the quote token: Y is the quote unless the pool is inverted.
    const toQ = (v: number) => (pool.inverted ? v / p : v);
    return pool.inverted
      ? { price: 1 / pb, token: toQ(yPart), quote: toQ(xPart) }
      : { price: pb, token: toQ(xPart), quote: toQ(yPart) };
  });
  if (pool.inverted) bins.reverse();
  return { price: userPrice(pool, p), bins, active: a };
}

/** A segment's range as the token's price in the quote token, low → high
 * (a SOL-TOKEN pool flips the edges). */
export function segmentRange(
  pool: Pick<SimPool, "binStep" | "inverted">,
  segment: Pick<SimSegment, "low" | "L">,
) {
  const grid = new Grid(pool.binStep);
  const a = userPrice(pool, grid.price(segment.low));
  const b = userPrice(pool, grid.price(segment.low + segment.L.length));
  return { low: Math.min(a, b), high: Math.max(a, b) };
}

/** The quote token's words: "US$" for a dollar, else its symbol. */
export function simUnit(pool: Pick<SimPool, "inverted" | "x" | "y">) {
  const quote = pool.inverted ? pool.x : pool.y;
  return /^(USDC|USDT)$/.test(quote.symbol) ? "US$" : quote.symbol;
}
/** The token the strategy is about (the quote's other side). */
export const simToken = (pool: Pick<SimPool, "inverted" | "x" | "y">) =>
  pool.inverted ? pool.y : pool.x;
