import { MAJOR_MINTS, SOL } from "./tokens";


export type SolSide = { solSide?: "x" };

export const gridSolSide = (mints: {
  mintX?: string;
  mintY?: string;
}): "x" | undefined =>
  mints.mintX === SOL &&
  mints.mintY !== SOL &&
  !MAJOR_MINTS.includes(mints.mintY ?? "")
    ? "x"
    : undefined;

export const mirrored = (side: SolSide | undefined | null) =>
  side?.solSide === "x";

/** A bin in the rule's view (mirrored for a SOL-TOKEN rule). */
export const viewBin = (side: SolSide | undefined | null, bin: number) =>
  mirrored(side) ? 0 - bin : bin;

/** A range in the rule's view (mirrored: negated and swapped). */
export function viewRange<T extends { minBin: number; maxBin: number }>(
  side: SolSide | undefined | null,
  range: T,
): T {
  if (!mirrored(side)) return range;
  return { ...range, minBin: 0 - range.maxBin, maxBin: 0 - range.minBin };
}

/** A range of the rule's view in real bins (for an operation): the same
 * mirror (its own inverse), named for the direction it goes. */
export const realRange = viewRange;

/** The follower's snapshot in the rule's view: the active bin and the range
 * mirrored, token X and Y swapped (X is the token, Y is SOL). */
export function viewSnapshot<
  T extends {
    activeId: number;
    minBin: number;
    maxBin: number;
    amountX: string;
    amountY: string;
  },
>(side: SolSide | undefined | null, snapshot: T): T {
  if (!mirrored(side)) return snapshot;
  return {
    ...snapshot,
    activeId: 0 - snapshot.activeId,
    minBin: 0 - snapshot.maxBin,
    maxBin: 0 - snapshot.minBin,
    amountX: snapshot.amountY,
    amountY: snapshot.amountX,
  };
}

/** A position's bins in the rule's view (followExitAmountY): ids mirrored,
 * X and Y swapped. */
export function viewPositionBins<
  T extends { binId: number; positionXAmount: string; positionYAmount: string },
>(
  side: SolSide | undefined | null,
  data: { positionBinData: T[] },
): { positionBinData: T[] } {
  if (!mirrored(side)) return data;
  return {
    positionBinData: data.positionBinData.map((bin) => ({
      ...bin,
      binId: 0 - bin.binId,
      positionXAmount: bin.positionYAmount,
      positionYAmount: bin.positionXAmount,
    })),
  };
}

/** The bins of a reshape preview (before/after per bin) in the rule's
 * view: ids mirrored, X and Y swapped, sorted by id again. */
export function viewPreviewBins<
  T extends {
    binId: number;
    beforeXRaw: string;
    beforeYRaw: string;
    afterXRaw: string;
    afterYRaw: string;
  },
>(side: SolSide | undefined | null, bins: T[]): T[] {
  if (!mirrored(side)) return bins;
  return bins
    .map((bin) => ({
      ...bin,
      binId: 0 - bin.binId,
      beforeXRaw: bin.beforeYRaw,
      beforeYRaw: bin.beforeXRaw,
      afterXRaw: bin.afterYRaw,
      afterYRaw: bin.afterXRaw,
    }))
    .sort((a, b) => a.binId - b.binId);
}

/** An episode's funds in the wallet (its `transit`, real X and Y) in the
 * rule's view: swapped for a SOL-TOKEN rule, so X is the token. The
 * episode's own `token` (decimals, symbol) is stored in the view already
 * (range-follow-grid-episode.ts startGridEpisode). */
export function viewTransit<T extends { transit: { x: string; y: string } }>(
  side: SolSide | undefined | null,
  episode: T,
): T {
  if (!mirrored(side)) return episode;
  return {
    ...episode,
    transit: { x: episode.transit.y, y: episode.transit.x },
  };
}

/** A pair of per-token values (amounts, decimals, mints) in the rule's
 * view: swapped for a SOL-TOKEN rule. */
export function viewPair<T>(
  side: SolSide | undefined | null,
  x: T,
  y: T,
): [T, T] {
  return mirrored(side) ? [y, x] : [x, y];
}
