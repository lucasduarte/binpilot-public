import type { Position, RangeFollowRule } from "./types";
import type { AutoGridDualRule } from "./auto-grid-dual-policy";

/**
 * A rebalance or move of a position that the bot just landed, seen from the
 * panel: the engine rules (services poll, 5 s) say it before the positions'
 * own read (30 s) shows the new bins. The panel uses it to read the
 * positions again at once (use-landed-move-refresh.ts).
 */

type FollowerPart = Pick<
  RangeFollowRule,
  "position" | "moves" | "minBin" | "maxBin" | "grid" | "endedAt"
>;
type DualPart = Pick<
  AutoGridDualRule,
  | "position"
  | "moves"
  | "rebalances"
  | "minBin"
  | "maxBin"
  | "referenceBin"
  | "endedAt"
>;

/** What of each live rule changes when a move or rebalance lands, keyed by
 * kind and position (a position's follower and dual never compare to each
 * other). */
export function landedMoveSignatures(
  followers: readonly FollowerPart[],
  dualRules: readonly DualPart[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of followers) {
    if (r.endedAt) continue;
    const g = r.grid;
    out[`f:${r.position}`] = [
      r.moves,
      r.minBin,
      r.maxBin,
      g?.lastBin,
      g?.rebalances,
      g?.lastRebalanceAt,
    ].join("|");
  }
  for (const r of dualRules) {
    if (r.endedAt) continue;
    out[`d:${r.position}`] = [
      r.moves,
      r.rebalances,
      r.minBin,
      r.maxBin,
      r.referenceBin,
    ].join("|");
  }
  return out;
}

/** The positions whose rule changed between two readings. Nothing on the
 * first reading (`previous` absent) and nothing for a rule that just
 * appeared or ended: only a rule seen before AND now, with another value. */
export function landedMovePositions(
  previous: Record<string, string> | undefined,
  next: Record<string, string>,
): string[] {
  if (!previous) return [];
  const out = new Set<string>();
  for (const [key, value] of Object.entries(next)) {
    const before = previous[key];
    if (before !== undefined && before !== value) out.add(key.slice(2));
  }
  return [...out];
}

/** The position's band and bins as the panel last read them: a different
 * value means the read already shows the landed move. */
export function positionBinsSignature(p: Position | undefined): string {
  if (!p) return "";
  return [
    p.minBin,
    p.maxBin,
    ...(p.bins ?? []).map((b) => `${b.id}:${b.liquidity}`),
  ].join("|");
}
