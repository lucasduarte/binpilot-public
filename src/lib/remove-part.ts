/** "Retirar" from part of the range: the whole position, only the bins
 * above the price (they hold just the pool's X token) or only the bins
 * below it (just its Y token). The active bin holds both and stays out of
 * either side. */
export type RemovePart = "all" | "above" | "below";

/** The bins of a part, or undefined for the whole range or a side that has
 * no bin now (the price at or beyond that edge). */
export function removePartRange(
  position: { minBin: number; maxBin: number; activeId: number },
  part: RemovePart,
): { from: number; to: number } | undefined {
  const { minBin, maxBin, activeId } = position;
  if (part === "above") {
    const from = Math.max(minBin, activeId + 1);
    return from <= maxBin ? { from, to: maxBin } : undefined;
  }
  if (part === "below") {
    const to = Math.min(maxBin, activeId - 1);
    return minBin <= to ? { from: minBin, to } : undefined;
  }
  return undefined;
}
