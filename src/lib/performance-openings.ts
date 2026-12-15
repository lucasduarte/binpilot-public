import type { Operation } from "./types";

/** How a position was set up by this terminal, from its own operations: the
 * shape it had last (the one of its opening, or of a later reshape or move)
 * and how many bins it covered last. A position opened elsewhere has no
 * record. */
export type OpeningShape =
  | "spot"
  | "curve"
  | "bidask"
  | "bidask-spot"
  | "autogrid"
  | "dual";
export type PositionOpening = { shape?: OpeningShape; bins?: number };

const SHAPING = ["open", "reshape", "reposition"];

/** Position address -> its last shape and width, over the completed
 * operations in time order. An Auto Grid or dual opening marks the position
 * for good (its later rebalances belong to the automation, not to a
 * preset). */
export function positionOpenings(
  operations: readonly Operation[],
): Map<string, PositionOpening> {
  const out = new Map<string, PositionOpening>();
  const sorted = [...operations]
    .filter(
      (op) => op.status === "completed" && SHAPING.includes(op.input?.action),
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const op of sorted) {
    const address =
      op.input.position ??
      (typeof op.details?.position === "string"
        ? op.details.position
        : undefined);
    if (!address) continue;
    const known = out.get(address) ?? {};
    const automation: OpeningShape | undefined =
      known.shape === "autogrid" || known.shape === "dual"
        ? known.shape
        : op.input.autoGridDual
          ? "dual"
          : op.input.autoGrid
            ? "autogrid"
            : undefined;
    const shape = automation ?? op.input.strategy ?? known.shape;
    const min = op.input.minBin ?? Number(op.details?.minBin);
    const max = op.input.maxBin ?? Number(op.details?.maxBin);
    const bins =
      Number.isInteger(min) && Number.isInteger(max) && max >= min
        ? max - min + 1
        : known.bins;
    out.set(address, {
      ...(shape ? { shape } : {}),
      ...(bins ? { bins } : {}),
    });
  }
  return out;
}

/** How many times the top price of the range is its bottom one:
 * (1 + step)^(bins - 1). x2 = the token can halve (or double) inside it. */
export function rangeDepth(bins: number, binStep: number) {
  if (!(bins > 0) || !(binStep > 0)) return undefined;
  const depth = Math.pow(1 + binStep / 10_000, bins - 1);
  return Number.isFinite(depth) ? depth : undefined;
}
