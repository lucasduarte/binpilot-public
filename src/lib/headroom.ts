/** Room above the price: a position opened with SOL only, below the price,
 * whose range already goes on ABOVE it. Those bins are born empty. When the
 * price falls and the position is reshaped (by hand or by the Auto Grid), the
 * token bought is spread from the price up to the top of the range, above the
 * entry: it buys on the way down and sells up to a price higher than the one
 * it came in at.
 *
 * Pure (no SDK, no network): the screens, the bot and the engine read the same
 * numbers. In a SOL-TOKEN pool everything here is in the mirrored view
 * (grid-mirror.ts), as every other bin of a grid. */
import { gridSolSide } from "./grid-mirror";

/** The kind of range of an opening, in the pool's own terms (Y per X): both
 * tokens, only Y below the price, only X above it, or `room`: one token alone
 * (SOL; the pool's quote without it) with the range going on past the price
 * on the other side, where its bins are born empty. */
export type OpeningRangeMode = "both" | "bid" | "ask" | "room";
export const OPENING_RANGE_MODES = ["both", "bid", "ask", "room"] as const;

/** The pool token a `room` opening deposits: SOL as token X in a SOL-TOKEN
 * pool (grid-mirror.ts), else Y (SOL, USDC or the pool's quote). */
export const roomSide = (pool: {
  x: { mint: string };
  y: { mint: string };
}): "x" | "y" =>
  gridSolSide({ mintX: pool.x.mint, mintY: pool.y.mint }) === "x" ? "x" : "y";

/** Which amounts of an opening are typed: the other one stays at zero. */
export const depositSides = (
  mode: OpeningRangeMode,
  pool: Parameters<typeof roomSide>[0] | null | undefined,
) => {
  const only =
    mode === "bid"
      ? "y"
      : mode === "ask"
        ? "x"
        : mode === "room"
          ? pool
            ? roomSide(pool)
            : "y"
          : undefined;
  return { x: only !== "y", y: only !== "x" };
};

/** Most room above the price (%): four times it. */
export const HEADROOM_MAX_PERCENT = 300;
/** What the screens offer first. */
export const HEADROOM_DEFAULT_PERCENT = 20;
export const HEADROOM_CHOICES = [10, 20, 50, 100] as const;

/** The percent of these settings: 0 (none) for anything unusable. */
export const headroomPercent = (
  settings: { abovePercent?: number } | null | undefined,
) => {
  const percent = settings?.abovePercent;
  return typeof percent === "number" &&
    Number.isInteger(percent) &&
    percent > 0 &&
    percent <= HEADROOM_MAX_PERCENT
    ? percent
    : 0;
};

/** Bins above the active bin that reach `percent`% above its price: 0 for
 * none. Rounded up, never short of what was asked. */
export function headroomBins(percent: number, binStep: number) {
  if (!(percent > 0)) return 0;
  if (!(binStep > 0) || !Number.isFinite(percent))
    throw new Error("Espaço acima do preço inválido.");
  return Math.ceil(
    Math.log(1 + percent / 100) / Math.log(1 + binStep / 10_000) - 1e-9,
  );
}

/** Bins a rule keeps above the price each time its range is placed: 0 for
 * every rule without room above (all the older ones). */
export const ruleHeadroom = (
  rule: { headroom?: number } | null | undefined,
) => {
  const bins = rule?.headroom;
  return typeof bins === "number" && Number.isSafeInteger(bins) && bins > 0
    ? bins
    : 0;
};

/** The room a move can give a range of this width: what the rule keeps, less
 * whatever would leave no bin under the price for the SOL (a partial opening
 * or an adopted range can be narrower than the one reviewed). */
export const placedHeadroom = (
  rule: { headroom?: number; width: number } | null | undefined,
) => Math.min(ruleHeadroom(rule), Math.max(0, (rule?.width ?? 0) - 2));

/** The edge of the range (real bins) that is born empty and has to stay when a
 * rule with room above is rebuilt: the top, or the bottom of a SOL-TOKEN
 * pool's mirrored grid. Undefined without room above. */
export const headroomEdge = (
  rule: { headroom?: number; solSide?: "x" } | null | undefined,
): "top" | "bottom" | undefined =>
  !ruleHeadroom(rule) ? undefined : rule?.solSide === "x" ? "bottom" : "top";

/** The program's shrink mode of a block: a rebalance keeps both edges (3); a
 * rebuild trims the empty bins of both (0), or, with an edge born empty
 * (`emptyEdge`), only of the other one (2 keeps the top, 1 the bottom:
 * measured on the real program). */
export const blockShrinkMode = (block: {
  rebuild: boolean;
  emptyEdge?: "top" | "bottom";
}): 0 | 1 | 2 | 3 =>
  !block.rebuild
    ? 3
    : block.emptyEdge === "top"
      ? 2
      : block.emptyEdge === "bottom"
        ? 1
        : 0;

/** Where a rebuild in blocks can put the range (the rule's view). Two ranges
 * that do not touch are not rebuilt in blocks (the position is resized at its
 * edges, never jumps), and with room above a jump of the price longer than the
 * part of the range below it already leaves the new one apart. Then the range
 * goes as far up as the blocks reach, same width: around the price, with less
 * room for now, or still under it, and its own trigger takes it the rest.
 * They share one bin, the block that rewrites it holding the position's
 * liquidity while the others leave. */
export function reachableRebuild(
  current: { minBin: number; maxBin: number },
  target: { minBin: number; maxBin: number },
) {
  const apart = target.minBin - current.maxBin;
  return apart > 0
    ? { minBin: target.minBin - apart, maxBin: target.maxBin - apart }
    : target;
}

/** A deposit of one token whose range goes past the price on the other side:
 * SOL only (token Y) with the range reaching the active bin or above it, or,
 * in a SOL-TOKEN pool, SOL only (token X) with it reaching the active bin or
 * below. Those bins stay empty. */
export function oneSidedOver(
  range: { minBin: number; maxBin: number },
  active: number,
  amounts: { x: boolean; y: boolean },
): "y" | "x" | undefined {
  if (amounts.x === amounts.y) return undefined;
  if (amounts.y)
    return range.minBin < active && range.maxBin >= active ? "y" : undefined;
  return range.maxBin > active && range.minBin <= active ? "x" : undefined;
}
