import Decimal from "decimal.js";
import { quoteOfPool } from "./quote";
import { tokenIsInverted } from "./token-side";
import type { Operation, Position, RangeFollowRule } from "./types";

/** What the bot itself did with a position, for its price chart: each
 * rebalance (when and at which bin) and the Auto Grid's average cost. Only
 * what is on record here: a move made outside the bot has no mark, and a
 * position without an Auto Grid has no average cost (none is invented).
 *
 * Pure: no network, no store. */

export type RebalanceMark = {
  /** Seconds, as the candles' times. */
  t: number;
  /** The pool's active bin the rebalance was built at. */
  bin: number;
};

type MovedOperation = Pick<
  Operation,
  "status" | "createdAt" | "input" | "steps" | "details" | "reshapeEpisode"
>;

const seconds = (value: string | undefined) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
};

/** When the operation ended: its last confirmation, else its last send. */
export function landedAt(op: Pick<MovedOperation, "createdAt" | "steps">) {
  const steps = op.steps ?? [];
  const latest = (times: (string | undefined)[]) => {
    const known = times.map(seconds).filter((t) => t !== undefined);
    return known.length ? Math.max(...known) : undefined;
  };
  return (
    latest(steps.map((step) => step.metrics?.confirmedAt)) ??
    latest(steps.map((step) => step.submittedAt)) ??
    seconds(op.createdAt)
  );
}

/** The finished rebalances of each position, oldest first: every
 * redistribution or move of the range, by an automation or by hand. One made
 * in blocks is several operations of one episode (and, by hand, the one that
 * asked for them) and counts once, at its last block. */
export function rebalancesByPosition(operations: MovedOperation[]) {
  const found = new Map<string, Map<string, RebalanceMark>>();
  operations.forEach((op, index) => {
    const { action, gridBlock, reshapeBlock } = op.input ?? {};
    if (op.status !== "completed") return;
    if (action !== "reshape" && action !== "reposition") return;
    const position = op.input.position ?? op.details?.position;
    const bin = op.details?.activeId;
    const t = landedAt(op);
    if (typeof position !== "string" || !position) return;
    if (typeof bin !== "number" || !Number.isSafeInteger(bin)) return;
    if (t === undefined) return;
    const episode =
      gridBlock?.episode ?? reshapeBlock?.episode ?? op.reshapeEpisode?.id;
    const key = episode ? `episode:${episode}` : `operation:${index}`;
    const marks = found.get(position) ?? new Map<string, RebalanceMark>();
    const known = marks.get(key);
    if (!known || known.t < t) marks.set(key, { t, bin });
    found.set(position, marks);
  });
  return new Map(
    [...found].map(([position, marks]) => [
      position,
      [...marks.values()].sort((a, b) => a.t - b.t),
    ]),
  );
}

/** The token's average cost in the Auto Grid's book, in the quote token per
 * whole token (SOL, or USDC): the "Custo médio" of its figures. Absent when
 * the book is empty or stopped being kept. */
export function averageCostOf(
  rule: Pick<RangeFollowRule, "grid" | "quote"> | undefined,
  pool: Position["pool"],
): number | undefined {
  const grid = rule?.grid;
  if (!grid?.book || grid.bookStoppedAt) return undefined;
  const tokens = new Decimal(grid.book.tokens || "0");
  const cost = new Decimal(grid.book.cost || "0");
  if (!tokens.gt(0) || !cost.gt(0)) return undefined;
  const dollars = rule?.quote === "USDC" || quoteOfPool(pool) === "USDC";
  const token = tokenIsInverted(pool) ? pool.y : pool.x;
  const average = cost
    .div(dollars ? 1e6 : 1e9)
    .div(tokens.div(new Decimal(10).pow(token.decimals)))
    .toNumber();
  return Number.isFinite(average) && average > 0 ? average : undefined;
}
