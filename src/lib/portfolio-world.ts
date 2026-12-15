import type { Quote } from "./quote";


/** What the world of an open record is read from: its runtime `quote`, which
 * the position reading (position-pnl.ts) sets to "USDC" for the dollar world
 * only and leaves absent for SOL. */
export type WorldCarrier = { quote?: Quote };

/** World of an OPEN position: `Position.quote ?? "SOL"`. World: both (it only
 * names the world). */
export function worldOf(position: WorldCarrier): Quote {
  return position.quote ?? "SOL";
}

/** The positions of one world, in their order. World: the one asked for. */
export function filterWorld<T extends WorldCarrier>(
  positions: readonly T[],
  world: Quote,
): T[] {
  return positions.filter((p) => worldOf(p) === world);
}

/** "Dentro da faixa" over the given positions of `world` only: the strip of
 * a tab passes the tab's positions (owner, 04/11: a dual tab with one
 * position reads 1/1, never the whole world's 7/7). A position out of range
 * in another tab is not hidden: that tab says "N fora" on itself
 * (world-panel.ts worldTabs). World: the one asked for. */
export function inRangeCard(
  positions: readonly (WorldCarrier & { inRange: boolean })[],
  world: Quote,
) {
  const own = filterWorld(positions, world);
  const outside = own.filter((p) => !p.inRange).length;
  return {
    total: own.length,
    inside: own.length - outside,
    outside,
    line: !own.length
      ? "Sem posições abertas"
      : !outside
        ? "Todas na faixa"
        : `${outside} fora da faixa`,
  };
}
export type InRangeCard = ReturnType<typeof inRangeCard>;

/** What the world of a CLOSED record is read from: only what the record
 * stored. closedPositionPnl writes `quote: "USDC"` on a dollar-world result
 * (also when it is unavailable); a record without it is a SOL-world one, even
 * if its pool pairs with USDC (an older record was valued in SOL: absent =
 * SOL, as everywhere in lib/quote.ts). */
export type ClosedWorldCarrier = {
  quote?: Quote;
  pnl?: { quote?: Quote };
};

/** World of a closed record ("SOL" unless it says "USDC"). World: both (it
 * only names the world). */
export function closedWorldOf(record: ClosedWorldCarrier): Quote {
  return record.pnl?.quote ?? record.quote ?? "SOL";
}

/** The closed records of one world, in their order. World: the one asked
 * for. */
export function filterClosedWorld<T extends ClosedWorldCarrier>(
  closed: readonly T[],
  world: Quote,
): T[] {
  return closed.filter((r) => closedWorldOf(r) === world);
}
