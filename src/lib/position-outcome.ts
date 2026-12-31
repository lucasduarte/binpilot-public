import { binPrice, weights } from "./math";
import { depositSides, type OpeningRangeMode } from "./headroom";
import { countedPosition, resultPnl } from "./position-unit";
import { quoteOfPool, SOL_MINT, STABLE_MINTS } from "./quote";
import { depthAt, type SimDepth } from "./simulator";
import { tokenIsInverted } from "./token-side";
import type { Pool, Position, Strategy } from "./types";

/** What a range is worth at each price of the token: the "Resultado por
 * preço" curve, the break-even price and the worst case, for an opening being
 * drawn and for a position already open.
 *
 * Every bin is one line: above its price it holds only the quote token
 * (`quote`), below it only the token, that same worth following the price. So
 * a range is worth the sum of min(quote, quote × t / price), in the quote
 * token, `t` being the token's price in it (an inverted pool, SOL-TOKEN, is
 * already turned the owner's way: token-side.ts).
 *
 * An open position's curve goes through the PnL its card shows at the price
 * now: only the DIFFERENCE from now comes from the bins, so the network costs,
 * the claimed fees and what already left stay exactly as the PnL counts them.
 * It assumes nobody rebalances on the way and that no new fee comes in: both
 * are said beside the drawing.
 *
 * Pure (no SDK, no network, no clock): the screens and the bot read the same
 * numbers. */

type OutcomePool = Pick<Pool, "binStep" | "x" | "y" | "price">;
type Bin = { price: number; quote: number };

export type Outcome = {
  /** What the figures are in: SOL, or US$ (a dollar pool, or a position the
   * owner counts in US$). */
  unit: "sol" | "usd";
  /** The token's price now, in the pool's quote token. */
  now: number;
  /** The token's price at the bottom and at the top of the range. */
  low: number;
  high: number;
  /** What was put in, in `unit`; undefined when unknown. */
  placed?: number;
  /** Result at the token's price `t`, in `unit`. */
  at: (t: number) => number;
  /** The prices where the curve bends, lowest first. */
  bends: number[];
};

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** `result(t) = base + scale × (Σ min(quote, quote × t / price) + tokens × t)`
 * over sorted bins, each read in O(log n). */
function curve(
  bins: Bin[],
  tokens: number,
  scale: number,
  now: number,
  resultNow: number,
) {
  const sorted = bins
    .filter((b) => b.quote > 0 && b.price > 0)
    .sort((a, b) => a.price - b.price);
  // quoteBelow[k]: the quote held by the k lowest bins; tokensFrom[k]: the
  // tokens of the bins from k up.
  const quoteBelow = [0];
  for (const b of sorted) quoteBelow.push(quoteBelow.at(-1)! + b.quote);
  const tokensFrom = Array<number>(sorted.length + 1).fill(0);
  for (let i = sorted.length - 1; i >= 0; i--)
    tokensFrom[i] = tokensFrom[i + 1] + sorted[i].quote / sorted[i].price;
  const worth = (t: number) => {
    let from = 0,
      to = sorted.length;
    while (from < to) {
      const mid = (from + to) >> 1;
      if (sorted[mid].price <= t) from = mid + 1;
      else to = mid;
    }
    return quoteBelow[from] + (tokensFrom[from] + tokens) * t;
  };
  const start = worth(now);
  return {
    at: (t: number) => resultNow + scale * (worth(Math.max(0, t)) - start),
    bends: [...new Set(sorted.map((b) => b.price))],
  };
}

/** The bins of a pool in the token's price: `x` and `y` in whole tokens. */
function binOf(pool: OutcomePool, bin: number, x: number, y: number): Bin {
  const p = binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals);
  // Inverted: the token is Y, worth 1 / p of the quote token X each.
  return tokenIsInverted(pool)
    ? { price: 1 / p, quote: x + y / p }
    : { price: p, quote: x * p + y };
}

/** The token's price at the two ends of a range (its last bin included). */
function edges(pool: OutcomePool, minBin: number, maxBin: number) {
  const at = (bin: number) => binOf(pool, bin, 0, 0).price;
  return tokenIsInverted(pool)
    ? { low: at(maxBin + 1), high: at(minBin) }
    : { low: at(minBin), high: at(maxBin + 1) };
}

const tokenNow = (pool: OutcomePool) =>
  tokenIsInverted(pool) ? 1 / pool.price : pool.price;

/** An opening as it is being drawn: the amounts typed over the range chosen,
 * each token on its side of the price in the shape picked. Before any cost
 * and any fee: the result at the price now is zero. Undefined while there is
 * nothing to draw (no amount, no range, no price). */
export function openingOutcome(input: {
  pool: OutcomePool & Pick<Pool, "activeId">;
  range: { minBin: number; maxBin: number } | null | undefined;
  rangeMode: OpeningRangeMode;
  strategy: Strategy;
  amountX: number;
  amountY: number;
}): (Outcome & { bins: { id: number; quote: number }[] }) | undefined {
  const { pool, range, rangeMode, strategy } = input;
  const active = pool.activeId;
  const unit = quoteUnit(pool);
  if (!range || active === undefined || !unit || !(pool.price > 0))
    return undefined;
  if (!(range.maxBin >= range.minBin)) return undefined;
  const takes = depositSides(rangeMode, pool);
  const amountX = takes.x && input.amountX > 0 ? input.amountX : 0;
  const amountY = takes.y && input.amountY > 0 ? input.amountY : 0;
  if (!(amountX > 0) && !(amountY > 0)) return undefined;
  // Y from the bottom up to the price, X from the price to the top. The
  // active bin takes both only in a two-token range.
  const both = rangeMode === "both";
  const spread = (side: "x" | "y", amount: number) => {
    if (!(amount > 0)) return [];
    const from =
      side === "y"
        ? range.minBin
        : Math.max(range.minBin, both ? active : active + 1);
    const to =
      side === "y"
        ? Math.min(range.maxBin, both ? active : active - 1)
        : range.maxBin;
    const size = to - from + 1;
    if (size < 1) return undefined;
    // The shape's weights are worth at each bin's price (math.ts): X is
    // counted out of them, so the tokens add up to the amount typed.
    const shares = weights(
      strategy,
      size,
      side === "y" ? "bid" : "ask",
      pool.binStep,
    );
    const step = Math.log1p(pool.binStep / 10_000);
    const parts =
      side === "y" ? shares : shares.map((w, i) => w * Math.exp(-i * step));
    const total = parts.reduce((sum, part) => sum + part, 0);
    return parts.map((part, i) => ({
      id: from + i,
      amount: (amount * part) / total,
    }));
  };
  const xs = spread("x", amountX);
  const ys = spread("y", amountY);
  if (!xs || !ys) return undefined;
  const held = [
    ...xs.map((b) => ({ id: b.id, ...binOf(pool, b.id, b.amount, 0) })),
    ...ys.map((b) => ({ id: b.id, ...binOf(pool, b.id, 0, b.amount) })),
  ];
  const now = tokenNow(pool);
  const placed = tokenIsInverted(pool)
    ? amountX + amountY / pool.price
    : amountX * pool.price + amountY;
  const byBin = new Map<number, number>();
  for (const b of held) byBin.set(b.id, (byBin.get(b.id) ?? 0) + b.quote);
  return {
    unit,
    now,
    placed,
    ...edges(pool, range.minBin, range.maxBin),
    ...curve(held, 0, 1, now, 0),
    bins: [...byBin].map(([id, quote]) => ({ id, quote })),
  };
}

/** The unit of a pool's quote token: SOL, or US$ for a dollar one. Undefined
 * for a pool quoted in another token: its result is not a line of the
 * token's price. */
function quoteUnit(pool: Pick<Pool, "x" | "y">): "sol" | "usd" | undefined {
  const quote = tokenIsInverted(pool) ? pool.x.mint : pool.y.mint;
  return quote === SOL_MINT
    ? "sol"
    : STABLE_MINTS.has(quote)
      ? "usd"
      : undefined;
}

/** An open position: its bins as read from the chain and the PnL its card
 * shows, in the unit the owner counts it in. Counted in US$ in a SOL pool,
 * the SOL price is taken as it is now. Undefined without the amounts of every
 * bin or without a whole PnL: a curve through a partial one would be a wrong
 * break-even. */
export function positionOutcome(position: Position): Outcome | undefined {
  const { pool } = position;
  const quote = quoteUnit(pool);
  if (!quote || !(pool.price > 0) || !position.bins?.length) return undefined;
  // A pool of the SOL world quoted in dollars (SOL-USDC) has its PnL in SOL:
  // no line of the price either.
  if (quote === "usd" && quoteOfPool(pool) !== "USDC") return undefined;
  const counted = countedPosition(position);
  const pnl = resultPnl(counted);
  if (!pnl || pnl.status !== "ready") return undefined;
  const unit = (counted.quote ?? quoteOfPool(pool)) === "USDC" ? "usd" : "sol";
  const resultNow = unit === "usd" ? pnl.usd : pnl.sol;
  if (!finite(resultNow)) return undefined;
  const scale = unitScale(position, quote, unit);
  if (scale === undefined) return undefined;
  const tenX = 10 ** pool.x.decimals;
  const tenY = 10 ** pool.y.decimals;
  const bins: Bin[] = [];
  for (const b of position.bins) {
    if (b.amountX === undefined || b.amountY === undefined) return undefined;
    const x = Number(b.amountX) / tenX;
    const y = Number(b.amountY) / tenY;
    if (!finite(x) || !finite(y)) return undefined;
    if (x > 0 || y > 0) bins.push(binOf(pool, b.id, x, y));
  }
  if (!bins.length) return undefined;
  // The fees still to collect follow the price in the token's part only.
  const pending =
    position.feesOwnedByWallet === false
      ? 0
      : Number(tokenIsInverted(pool) ? position.feeY : position.feeX);
  const now = tokenNow(pool);
  const placed = unit === "usd" ? pnl.depositsUsd : pnl.depositsSol;
  return {
    unit,
    now,
    ...(finite(placed) && placed > 0 ? { placed } : {}),
    ...edges(pool, position.minBin, position.maxBin),
    ...curve(
      bins,
      finite(pending) && pending > 0 ? pending : 0,
      scale,
      now,
      resultNow,
    ),
  };
}

/** `unit` per quote token now: 1 in the pool's own unit, the SOL price when a
 * SOL pool is counted in US$, its inverse the other way round. */
function unitScale(
  position: Position,
  quote: "sol" | "usd",
  unit: "sol" | "usd",
): number | undefined {
  if (quote === unit) return 1;
  const solUsd =
    quote === "sol" &&
    finite(position.valueUsd) &&
    finite(position.valueSol) &&
    position.valueUsd > 0 &&
    position.valueSol > 0
      ? position.valueUsd / position.valueSol
      : position.costSolUsd;
  if (!finite(solUsd) || solUsd <= 0) return undefined;
  return quote === "sol" ? solUsd : 1 / solUsd;
}

export type BreakEven =
  /** The result is zero at this price of the token (in the quote token) and
   * above it from there up. */
  | { kind: "price"; price: number }
  /** Fees and withdrawals already gave back all that was put in: no price
   * loses. */
  | { kind: "paid" }
  /** Not even with everything sold above the range: `missing` more in fees
   * is what brings it to zero. */
  | { kind: "short"; missing: number };

/** The price where what the position is worth plus its fees equals what was
 * put in. Past the top of the range only the fees still in the token follow
 * the price, so a break-even up there is no price to wait for: it is told as
 * the fees that are missing. */
export function breakEven(outcome: Outcome): BreakEven {
  const { at, high } = outcome;
  if (at(0) >= -zeroOf(outcome)) return { kind: "paid" };
  const price = priceOfResult(outcome, 0);
  return price === undefined
    ? { kind: "short", missing: -at(high) }
    : { kind: "price", price };
}

/** Below this a result is zero: the dust of float sums. */
const zeroOf = (outcome: Outcome) =>
  Math.max(Math.abs(outcome.at(0)), outcome.placed ?? 0, 1e-12) * 1e-9;

/** The lowest price, up to the top of the range, where the result reaches
 * `target`; undefined when no price in there does (or every one does). The
 * curve never falls as the token rises, and each stretch between two bends is
 * a straight line, solved exactly. */
export function priceOfResult(
  outcome: Outcome,
  target: number,
): number | undefined {
  const { at, bends, high } = outcome;
  const reached = (t: number) => at(t) >= target - zeroOf(outcome);
  if (reached(0)) return undefined;
  let before = 0;
  for (const bend of [...bends.filter((b) => b < high), high]) {
    if (reached(bend)) {
      const from = at(before);
      const to = at(bend);
      return to > from
        ? Math.min(
            bend,
            before + ((target - from) * (bend - before)) / (to - from),
          )
        : bend;
    }
    before = bend;
  }
  return undefined;
}

/** A price of the token as the pool's own (Y per X), which the screens turn
 * into a market cap. */
export const poolPriceOf = (pool: Pick<Pool, "x" | "y">, t: number) =>
  tokenIsInverted(pool) ? 1 / t : t;

/** The fall shown when the range has no floor under the price. */
export const NO_FLOOR_FALL_PERCENT = 50;

/** The worst the range itself can do: the result with the price at its
 * bottom, all of it turned into the token. The price can still go on down:
 * `at` says how much then. A range wholly over the price is token already
 * and its bottom is a gain: there is no floor, so it says what a fall of
 * `fall` percent from now costs. */
export function worstCase(outcome: Outcome): {
  price: number;
  result: number;
  percent?: number;
  fall?: number;
} {
  const floorless = outcome.low >= outcome.now * (1 - 1e-9);
  const price = floorless
    ? outcome.now * (1 - NO_FLOOR_FALL_PERCENT / 100)
    : outcome.low;
  const result = outcome.at(price);
  return {
    price,
    result,
    ...(floorless ? { fall: NO_FLOOR_FALL_PERCENT } : {}),
    ...(outcome.placed ? { percent: (result / outcome.placed) * 100 } : {}),
  };
}

/** The fees an opening would earn per hour while the price moves inside its
 * range, in the outcome's unit: what the pool pays its LPs per hour times our
 * share of the bins, the mean over the range (a fall to the bottom goes
 * through all of them). An estimate from the pool's last hours and its
 * liquidity now. Undefined when any part is unknown. */
export function openingFeesPerHour(input: {
  bins: { id: number; quote: number }[];
  activeId: number;
  depth: SimDepth;
  /** LP fees of the pool per hour, in the outcome's unit. */
  poolPerHour: number | undefined;
}): number | undefined {
  const { bins, activeId, depth, poolPerHour } = input;
  if (!finite(poolPerHour) || !(poolPerHour > 0) || !bins.length)
    return undefined;
  const other = depthAt(depth);
  let shares = 0;
  for (const bin of bins) {
    const theirs = other(bin.id - activeId);
    if (!(theirs > 0)) return undefined;
    shares += bin.quote / (bin.quote + theirs);
  }
  return (poolPerHour * shares) / bins.length;
}

/** The pool's LP fees per hour in US$: the last hour and the mean of the last
 * day, whichever is lower, so one busy hour does not promise a quick payback.
 * The data API's figures already leave the protocol's part out
 * (pool-fee-history.ts). */
export function poolFeesPerHourUsd(
  pool: Pick<Pool, "feesByWindow" | "fees24h" | "unindexed">,
): number | undefined {
  if (pool.unindexed) return undefined;
  const hour = pool.feesByWindow?.["1h"];
  const day = pool.feesByWindow?.["24h"] ?? pool.fees24h;
  const rates = [hour, finite(day) ? day / 24 : undefined].filter(
    (v): v is number => finite(v) && v >= 0,
  );
  if (!rates.length) return undefined;
  return Math.min(...rates);
}

/** Points of the curve from `from` to `to` for a drawing: evenly spaced, plus
 * every price in `also` (the edges, the levels, the price now), so a mark
 * always sits on the line. */
export function outcomePoints(
  outcome: Pick<Outcome, "at">,
  from: number,
  to: number,
  also: (number | undefined)[] = [],
  count = 96,
): { price: number; result: number }[] {
  if (!(to > from) || !(from >= 0)) return [];
  const prices = new Set<number>();
  for (let i = 0; i <= count; i++) prices.add(from + ((to - from) * i) / count);
  for (const price of also)
    if (finite(price) && price > from && price < to) prices.add(price);
  return [...prices]
    .sort((a, b) => a - b)
    .map((price) => ({ price, result: outcome.at(price) }));
}
