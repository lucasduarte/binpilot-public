import type { BlockRange, BlockTarget } from "./reshape-blocks";
import { MAJOR_MINTS } from "./tokens";

/** The ladder's model ("escada", split-ladder-policy.ts): its types, limits
 * and the reads the panel's card needs. No SDK and no Node module here: the
 * panel's client components import it. Pure. */

export type SplitLadderShape = "bidask" | "spot";

export type SplitLadderSettings = {
  shape: SplitLadderShape;
  /** How many positions the range is split into (2–5). */
  parts: number;
  /** The whole range, in percent below the price (like the Auto Grid's). */
  widthPercent: number;
  /** The SOL the whole ladder spreads, a plain decimal ("300"). */
  totalSol: string;
};

export const SPLIT_LADDER_PARTS_MIN = 2;
export const SPLIT_LADDER_PARTS_MAX = 5;
export const SPLIT_LADDER_WIDTH_MIN = 1;
export const SPLIT_LADDER_WIDTH_MAX = 90;
/** Every part spans at least this many bins. */
export const SPLIT_LADDER_PART_MIN_BINS = 2;
export const SPLIT_LADDER_NEXT_AT_LEFT = 0.2;
/** SOL has 9 decimals. */
export const SOL_DECIMALS = 9;

export type SplitLadderPartState =
  /** Not opened yet: its SOL stays in the wallet. */
  | "waiting"
  /** An opening was planned for it (`operation`, `position`). */
  | "opening"
  /** Its position landed. */
  | "open"
  /** The ladder is closing its position (`operation`). */
  | "closing"
  /** Its position was closed (by the ladder or by hand). */
  | "closed";

export type SplitLadderPart = {
  /** 0 is the first part (right below the price), then deeper. */
  index: number;
  minBin: number;
  maxBin: number;
  /** Its slice of the profile, in lamports (decimal string). */
  lamports: string;
  state: SplitLadderPartState;
  position?: string;
  operation?: string;
};

export type SplitLadderRule = {
  id: string;
  wallet: string;
  network: string;
  pool: string;
  settings: SplitLadderSettings;
  /** The one profile over the whole range (its anchor is the active bin the
   * ladder was drawn at). */
  target: BlockTarget;
  range: BlockRange;
  parts: SplitLadderPart[];
  state: "active" | "paused" | "ended";
  /** The one operation the ladder is running now: nothing else of it starts
   * meanwhile. */
  pendingOperation?: string;
  /** Closing every open part to draw the ladder again below the price
   * (the price left it above the first part). */
  rebuilding?: boolean;
  /** Since when the price is above the first part, past the clock's bins. */
  aboveSince?: string;
  /** The part whose "abrir a próxima" notice was sent (once per part). */
  nextNoticeFor?: number;
  /** The "abaixo da escada" notice was sent (again only after the price
   * comes back into the range). */
  belowNoticed?: boolean;
  /** The owner asked to end it ("Encerrar"): every open part is closed
   * (tokens kept, nothing sold), then the ladder ends. */
  ending?: boolean;
  /** How many times the ladder was drawn again above. */
  rebuilds?: number;
  /** When the last rebuilds started (ISO, the last hour's): the ladder
   * draws itself again only so many times an hour (split-ladder-watch.ts),
   * and `rebuildHeldUntil` (ISO) is the time the owner was told it waits
   * for: nothing more is said about it before then. */
  rebuildTimes?: string[];
  rebuildHeldUntil?: string;
  /** The ladder was drawn again and its first part still has to open: the
   * tries made so far and when the last one was (split-ladder-watch.ts tries
   * again by itself, then asks the owner). Absent once the part opened or
   * the watch gave up. */
  reopenTries?: number;
  reopenAt?: string;
  solSide?: "x";
  createdAt: string;
  updatedAt: string;
};

export function splitLadderSolSide(pool: {
  x: { mint: string };
  y: { mint: string };
}): "x" | undefined | null {
  if (pool.y.mint === SPLIT_LADDER_SOL_MINT) return undefined;
  if (pool.x.mint === SPLIT_LADDER_SOL_MINT)
    return MAJOR_MINTS.includes(pool.y.mint) ? null : "x";
  return null;
}
const SPLIT_LADDER_SOL_MINT = "So11111111111111111111111111111111111111112";

export function ladderBin(
  rule: Pick<SplitLadderRule, "solSide">,
  bin: number,
): number {
  return rule.solSide === "x" ? 0 - bin : bin;
}
/** A range of bins in the ladder's own direction (ladderBin); its own
 * inverse. */
export function ladderRange(
  rule: Pick<SplitLadderRule, "solSide">,
  range: { minBin: number; maxBin: number },
): { minBin: number; maxBin: number } {
  return rule.solSide === "x"
    ? { minBin: 0 - range.maxBin, maxBin: 0 - range.minBin }
    : { minBin: range.minBin, maxBin: range.maxBin };
}
export function ladderEdgePrice(
  rule: Pick<SplitLadderRule, "solSide">,
  bin: number,
  price: (bin: number) => number,
): number {
  return rule.solSide === "x" ? 1 / price(1 - bin) : price(bin);
}
/** A range's token price in SOL, low to high (ladderEdgePrice). */
export function ladderPriceSpan(
  rule: Pick<SplitLadderRule, "solSide">,
  range: { minBin: number; maxBin: number },
  price: (bin: number) => number,
): [number, number] {
  const own = ladderRange(rule, range);
  return [
    ladderEdgePrice(rule, own.minBin, price),
    ladderEdgePrice(rule, own.maxBin + 1, price),
  ];
}

const SOL_AMOUNT = /^(?:[1-9]\d{0,9}|0)(?:\.\d{1,9})?$/;

/** The SOL amount in lamports, or undefined when it is not a plain decimal
 * with at most 9 decimals. */
export function lamportsOf(sol: string): bigint | undefined {
  if (!SOL_AMOUNT.test(sol)) return undefined;
  const [whole, fraction = ""] = sol.split(".");
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
}
export function solOf(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const whole = abs / 1_000_000_000n;
  const fraction = (abs % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** The bin at or below which the next part is offered: when only
 * SPLIT_LADDER_NEXT_AT_LEFT of the deepest opened part is left above its
 * floor. In the ladder's own direction (ladderBin). Undefined when every
 * part is opened (or none is). With the price (`active`), a waiting part the
 * price already went through whole (no bin of it left below the price: it
 * can no longer open) is skipped, so a fast fall does not lock the parts
 * under it; `skipped` lists those. */
export function splitLadderNextBin(
  rule: Pick<SplitLadderRule, "parts" | "solSide">,
  active?: number,
): { part: SplitLadderPart; atBin: number; skipped: number[] } | undefined {
  const opened = rule.parts.filter(
    (p) => p.state === "open" || p.state === "opening",
  );
  if (!opened.length) return undefined;
  const deepest = opened.reduce((a, b) => (b.index > a.index ? b : a));
  const skipped: number[] = [];
  let next: SplitLadderPart | undefined;
  for (let index = deepest.index + 1; !next; index++) {
    const part = rule.parts.find((p) => p.index === index);
    if (!part || part.state !== "waiting") return undefined;
    if (active !== undefined && splitLadderPartGone(rule, part, active))
      skipped.push(index);
    else next = part;
  }
  const own = ladderRange(rule, deepest);
  const width = own.maxBin - own.minBin + 1;
  return {
    part: next,
    atBin: own.minBin + Math.floor(width * SPLIT_LADDER_NEXT_AT_LEFT),
    skipped,
  };
}

/** No bin of the part is left below the price (in the ladder's own
 * direction): it can no longer receive SOL. */
export function splitLadderPartGone(
  rule: Pick<SplitLadderRule, "solSide">,
  part: Pick<SplitLadderPart, "minBin" | "maxBin">,
  active: number,
) {
  return ladderBin(rule, active) <= ladderRange(rule, part).minBin;
}

/** The SOL the parts not opened yet still wait for, in lamports. */
export function splitLadderWaitingLamports(
  rule: Pick<SplitLadderRule, "parts">,
) {
  return rule.parts
    .filter((p) => p.state === "waiting")
    .reduce((sum, p) => sum + BigInt(p.lamports), 0n);
}

/** The part the owner may open now, in order, and where the price is
 * against it: `cut` when the price already went into it (only the bins
 * below it can still receive SOL), `gone` when no bin of it is left below
 * the price. Undefined when none can be opened (every part opened, the
 * ladder busy or not running). */
export function splitLadderNextPart(
  rule: SplitLadderRule,
  active: number | undefined,
) {
  if (
    rule.state !== "active" ||
    rule.ending ||
    rule.rebuilding ||
    rule.pendingOperation
  )
    return undefined;
  const opened = rule.parts.filter(
    (p) => p.state === "open" || p.state === "opening",
  );
  const part = opened.length
    ? splitLadderNextBin(rule, active)?.part
    : rule.parts.find((p) => p.index === 0 && p.state === "waiting");
  if (!part) return undefined;
  const own = ladderRange(rule, part);
  const at = active === undefined ? undefined : ladderBin(rule, active);
  return {
    part,
    cut: at !== undefined && at <= own.maxBin,
    gone: at !== undefined && at <= own.minBin,
  };
}

export const splitLadderShapeText = (shape: SplitLadderShape) =>
  shape === "bidask" ? "Bid-Ask" : "Spot";
