import { tokenSide } from "./token-side";

/**
 * Which side of the range the price is on, for the red "out of range" badges.
 * "above" when the active bin is past maxBin, "below" when it is under minBin,
 * undefined when it is inside the range or any of the numbers is missing.
 */
export type RangeDirection = "above" | "below";

export function rangeDirection(
  activeId: number | undefined,
  minBin: number | undefined,
  maxBin: number | undefined,
): RangeDirection | undefined {
  if (
    typeof activeId !== "number" ||
    typeof minBin !== "number" ||
    typeof maxBin !== "number" ||
    !Number.isFinite(activeId) ||
    !Number.isFinite(minBin) ||
    !Number.isFinite(maxBin)
  )
    return undefined;
  if (activeId > maxBin) return "above";
  if (activeId < minBin) return "below";
  return undefined;
}

export function tokenRangeDirection(position: {
  activeId?: number;
  minBin?: number;
  maxBin?: number;
  pool: { x: { mint: string }; y: { mint: string } };
}): RangeDirection | undefined {
  return tokenSide(
    position.pool,
    rangeDirection(position.activeId, position.minBin, position.maxBin),
  );
}

export function rangeDirectionArrow(direction?: RangeDirection): string {
  return direction === "above" ? "↑" : direction === "below" ? "↓" : "";
}

export function rangeDirectionTitle(
  direction?: RangeDirection,
): string | undefined {
  return direction === "above"
    ? "Preço acima da faixa"
    : direction === "below"
      ? "Preço abaixo da faixa"
      : undefined;
}
