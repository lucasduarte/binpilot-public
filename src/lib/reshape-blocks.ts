import BN from "bn.js";
import { resetUninvolvedLiquidityParams, toAmountIntoBins } from "./sdk";
import { headroomDeposits, reshapeDeposits } from "./position-reshape";
import {
  ONE_TRANSACTION_REBALANCE_MAX_BINS,
  blockWindows,
} from "./compute-limit";
import type { Strategy } from "./types";

/** A reshape of a range wider than one transaction, in blocks: the plan.
 * Shared by the Auto Grid's wide rebalance (auto-grid-blocks.ts) and the
 * owner's "Redistribuir por blocos" (reshape-episode.ts). Pure (no network,
 * no store): the SDK's own strategy math only.
 *
 * - Target: the one profile over the whole range that a single reshape of
 *   that range would deposit (`reshapeDeposits`, the SDK's
 *   buildLiquidityStrategyParameters, of the preset asked: Bid-Ask for the
 *   Auto Grid, any preset for the owner), anchored at the active bin of the
 *   plan, spreading everything the episode moves: the position and the
 *   liquidity of the episode still in the wallet (`transit`).
 * - Blocks: contiguous windows of at most `maxBlockBins` bins. Each one is
 *   one rebalance_liquidity that withdraws its bins of the position and
 *   deposits its slice of the target: the same parameters, only the window,
 *   and a window wholly on one side of the active bin with the other side's
 *   parameters zeroed (what the SDK's own chunked deposits do), so the
 *   blocks together are the single reshape, bin for bin, and one block is
 *   exactly it.
 * - Order: the blocks that hand liquidity back to the wallet first, then
 *   the ones that take it, each only when what the blocks before it handed
 *   back (and the episode's transit) covers it: the owner's own funds are
 *   never used. A block that would move only dust is skipped unless its
 *   release is needed for that.
 * - Rebuild above the top (Auto Grid): the windows cover the bins the range
 *   leaves and the bins it takes; the position never grows by more than one
 *   instruction may grow it nor holds more than one position may. */

export const RESHAPE_BLOCK_MAX_BINS = ONE_TRANSACTION_REBALANCE_MAX_BINS;
export const RESHAPE_POSITION_MAX_BINS = 1400;

export type BlockRange = { minBin: number; maxBin: number };
export type BlockAmounts = { x: bigint; y: bigint };

/** The one Bid-Ask of a plan, as stored on the episode (decimal strings; the
 * parameters may be negative once re-expressed at another active bin). */
export type BlockTarget = {
  anchor: number;
  x0: string;
  y0: string;
  deltaX: string;
  deltaY: string;
  favorX: boolean;
  totalX: string;
  totalY: string;
};

export type BlockStep = {
  minBin: number;
  maxBin: number;
  /** Bins of the position withdrawn (all of each). */
  remove?: BlockRange;
  /** Bins of the target range deposited. */
  add?: BlockRange;
  hold: BlockAmounts;
  target: BlockAmounts;
  /** hold − target: positive hands liquidity to the wallet, negative takes
   * it. A capped block's net takes no more than the plan leaves for it. */
  net: BlockAmounts;
  /** The block takes, of this token, at most what the episode has in the
   * wallet when it is built (the last of the plan to take it, or one the
   * releases no longer cover in full): its slice of the target is scaled
   * down to that, never refused (reshape-block-build.ts). */
  cap?: { x?: true; y?: true };
  /** Nothing worth a transaction: every bin within the dust of its target. */
  skip: boolean;
};

export type BlockPlan = {
  target: BlockTarget;
  range: BlockRange;
  /** In the order they are sent (skipped ones included, at the end). */
  steps: BlockStep[];
  /** What the episode leaves in the wallet once every block landed (the
   * transit plus every net): the rounding the shape cannot place. */
  leftover: BlockAmounts;
};

/** The plan was refused: nothing can be sent for it (pt-BR message). */
export class BlockPlanRefused extends Error {
  constructor(
    message: string,
    /** The blocks would leave the position with no liquidity before the first
     * deposit: the old and the new liquidity have no bin in common. */
    readonly emptied = false,
  ) {
    super(message);
    this.name = "BlockPlanRefused";
  }
}

/** Most bins one instruction may add to the position account (10 KiB, 112
 * bytes a bin: the SDK's MAX_RESIZE_LENGTH; range-follow-policy
 * FOLLOW_EXPAND_MAX_GROWTH_BINS). */
export const BLOCK_MAX_GROWTH_BINS = 91;

const bigOf = (value: BN | bigint | string | number) => BigInt(String(value));
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** A bin's amount "as it would be" after a reshape (position-reshape.ts
 * closeAmount): within ten raw units or 0.01% of the larger. */
const close = (a: bigint, b: bigint) => {
  const gap = a > b ? a - b : b - a;
  return gap <= 10n || gap * 10000n <= max(a, b);
};

/** The target of a plan: the single reshape's profile of `strategy` over
 * `range` at `anchor`, spreading `total`. Every preset is linear parameters
 * (the 50/50 one is the sum of two), so its blocks are the same parameters
 * in their own windows. */
export function reshapeBlockTarget(
  range: BlockRange,
  anchor: number,
  binStep: number,
  total: BlockAmounts,
  strategy: Strategy = "bidask",
  /** "bidask-spot" only: the Bid-Ask's share (50 when absent). */
  bidaskPercent?: number,
  /** A range with room above the price (headroom.ts): one token alone goes
   * only in the bins of its own side of the price. */
  headroom = false,
): BlockTarget {
  const [deposit] = (headroom ? headroomDeposits : reshapeDeposits)(
    range,
    anchor,
    binStep,
    new BN(total.x.toString()),
    new BN(total.y.toString()),
    strategy,
    bidaskPercent,
  );
  return {
    anchor,
    x0: deposit.x0.toString(),
    y0: deposit.y0.toString(),
    deltaX: deposit.deltaX.toString(),
    deltaY: deposit.deltaY.toString(),
    favorX: deposit.favorXInActiveBin,
    totalX: total.x.toString(),
    totalY: total.y.toString(),
  };
}

export function reshapeBlockDeposit(
  target: BlockTarget,
  window: BlockRange,
  active: number,
) {
  const shift = active - target.anchor;
  const deltaX = new BN(target.deltaX),
    deltaY = new BN(target.deltaY);
  const minDeltaId = new BN(window.minBin - active),
    maxDeltaId = new BN(window.maxBin - active);
  return {
    minDeltaId,
    maxDeltaId,
    ...resetUninvolvedLiquidityParams(minDeltaId, maxDeltaId, target.favorX, {
      x0: new BN(target.x0).add(deltaX.muln(shift)),
      y0: new BN(target.y0).sub(deltaY.muln(shift)),
      deltaX,
      deltaY,
    }),
    favorXInActiveBin: target.favorX,
  };
}

/** What the target puts in each bin of `window` with the price at `active`
 * (the SDK's toAmountIntoBins: what its simulation and the program use). */
export function reshapeBlockAmounts(
  target: BlockTarget,
  window: BlockRange,
  active: number,
  binStep: number,
): Map<number, BlockAmounts> {
  const deposit = reshapeBlockDeposit(target, window, active);
  const out = new Map<number, BlockAmounts>();
  for (const bin of toAmountIntoBins(
    new BN(active),
    deposit.minDeltaId,
    deposit.maxDeltaId,
    deposit.deltaX,
    deposit.deltaY,
    deposit.x0,
    deposit.y0,
    new BN(binStep),
    deposit.favorXInActiveBin,
  ))
    out.set(bin.binId.toNumber(), {
      x: bigOf(bin.amountX),
      y: bigOf(bin.amountY),
    });
  return out;
}

const intersect = (a: BlockRange, b: BlockRange): BlockRange | undefined => {
  const minBin = Math.max(a.minBin, b.minBin),
    maxBin = Math.min(a.maxBin, b.maxBin);
  return minBin <= maxBin ? { minBin, maxBin } : undefined;
};
/** The bins of `window` the price crossed since the plan was anchored: from
 * the anchor to the active bin of now, both included, or undefined when the
 * price is where the plan was made (or the window is away from the move).
 * Only these can change side (token above the price, SOL below it); every
 * other bin keeps its share exactly at the new price (reshapeBlockDeposit). A
 * bin the price crossed traded with the pool: the block leaves it as it is
 * (reshape-block-build.ts). */
export function reshapeBlockCrossed(
  target: Pick<BlockTarget, "anchor">,
  window: BlockRange,
  active: number,
): BlockRange | undefined {
  if (active === target.anchor) return undefined;
  return intersect(window, {
    minBin: Math.min(active, target.anchor),
    maxBin: Math.max(active, target.anchor),
  });
}

const width = (r: BlockRange) => r.maxBin - r.minBin + 1;

/** The windows of a plan: the range's own blocks when the range stays; for a
 * rebuild, even blocks over the bins it leaves and takes, and no window
 * grows the position by more than BLOCK_MAX_GROWTH_BINS. */
function windowsOf(
  current: BlockRange,
  target: BlockRange,
  maxBlockBins: number,
): BlockRange[] {
  if (current.minBin === target.minBin && current.maxBin === target.maxBin)
    return blockWindows(target, maxBlockBins);
  const union = {
    minBin: Math.min(current.minBin, target.minBin),
    maxBin: Math.max(current.maxBin, target.maxBin),
  };
  const windows: BlockRange[] = [];
  for (const window of blockWindows(union, maxBlockBins)) {
    // The bins of the window outside the position grow it: cut them off
    // into windows of at most what one instruction may add.
    const inside = intersect(window, current);
    const below =
      window.minBin < current.minBin
        ? {
            minBin: window.minBin,
            maxBin: Math.min(window.maxBin, current.minBin - 1),
          }
        : undefined;
    const above =
      window.maxBin > current.maxBin
        ? {
            minBin: Math.max(window.minBin, current.maxBin + 1),
            maxBin: window.maxBin,
          }
        : undefined;
    const chunks = (part: BlockRange) => {
      const out: BlockRange[] = [];
      for (let bin = part.minBin; bin <= part.maxBin; ) {
        const end = Math.min(part.maxBin, bin + BLOCK_MAX_GROWTH_BINS - 1);
        out.push({ minBin: bin, maxBin: end });
        bin = end + 1;
      }
      return out;
    };
    const growth = width(window) - (inside ? width(inside) : 0);
    if (growth <= BLOCK_MAX_GROWTH_BINS) {
      windows.push(window);
      continue;
    }
    if (below) windows.push(...chunks(below));
    if (inside) windows.push(inside);
    if (above) windows.push(...chunks(above));
  }
  return windows;
}

/** The blocks that take the empty bins of `target` past `core` (its edge with
 * room above the price): the block of `live` at that edge takes what still
 * fits it, the rest goes in blocks that deposit nothing, from the position
 * outwards. None when `core` is the whole target. */
function emptyWindows(
  live: BlockStep[],
  current: BlockRange,
  core: BlockRange,
  target: BlockRange,
  maxBlockBins: number,
): BlockStep[] {
  const up = target.maxBin > core.maxBin;
  let missing = up ? target.maxBin - core.maxBin : core.minBin - target.minBin;
  if (missing <= 0) return [];
  let edge = up ? core.maxBin : core.minBin;
  const last = live.find(
    (step) => !!step.add && (up ? step.add.maxBin : step.add.minBin) === edge,
  );
  // Near the most bins a position may hold, the bins at the other edge have to
  // leave before any new one comes: the empty ones then wait for the end.
  const both =
    Math.max(current.maxBin, target.maxBin) -
    Math.min(current.minBin, target.minBin) +
    1;
  if (last?.add && both <= RESHAPE_POSITION_MAX_BINS) {
    const inside = intersect(last, current);
    const growth = width(last) - (inside ? width(inside) : 0);
    const fits = Math.min(
      missing,
      Math.max(0, maxBlockBins - width(last)),
      Math.max(0, BLOCK_MAX_GROWTH_BINS - growth),
    );
    edge += up ? fits : -fits;
    missing -= fits;
    if (up) last.maxBin = last.add.maxBin = edge;
    else last.minBin = last.add.minBin = edge;
  }
  const out: BlockStep[] = [];
  const size = Math.min(BLOCK_MAX_GROWTH_BINS, maxBlockBins);
  while (missing > 0) {
    const take = Math.min(size, missing);
    const window = up
      ? { minBin: edge + 1, maxBin: edge + take }
      : { minBin: edge - take, maxBin: edge - 1 };
    out.push({
      ...window,
      add: { ...window },
      hold: { x: 0n, y: 0n },
      target: { x: 0n, y: 0n },
      net: { x: 0n, y: 0n },
      skip: false,
    });
    edge += up ? take : -take;
    missing -= take;
  }
  return out;
}

/** The plan of an episode. `bins`: what the position holds in every bin of
 * `current` (its range now). `target`: the range it ends with (the same
 * range, or the rebuilt one). `active`: the active bin now. `transit`: the
 * episode's liquidity in the wallet, spread with the rest. `keep`: the
 * episode's own target, anchored where it began (a new plan of the same
 * episode while the price stays near it): the blocks still away from it are
 * planned again against it, the bins the price crossed since stay as the
 * pool left them, and what the releases no longer cover is taken from the
 * last blocks that take it (capped), never from the owner. Without it the
 * target is anchored at `active`.
 *
 * `strategy`: the preset of the target (Bid-Ask when absent: the Auto
 * Grid's). `maxBlockBins`: the widest block (one transaction's compute when
 * absent).
 *
 * Order: the block of the active bin first (the one the price trades in),
 * then the blocks that only hand back, then the ones that take, each when
 * the wallet's share of the episode covers it. */
export function planReshapeBlocks(input: {
  bins: ReadonlyMap<number, BlockAmounts>;
  current: BlockRange;
  target: BlockRange;
  active: number;
  binStep: number;
  transit?: BlockAmounts;
  keep?: BlockTarget;
  strategy?: Strategy;
  /** "bidask-spot" only: the Bid-Ask's share (50 when absent). */
  bidaskPercent?: number;
  maxBlockBins?: number;
  /** A grid with room above the price (headroom.ts headroomEdge): the edge of
   * the target range that is born empty. A rebuild still takes those bins,
   * with blocks that deposit nothing, after every other block and from the
   * position outwards, and that edge never shrinks. */
  emptyEdge?: "top" | "bottom";
}): BlockPlan {
  const { current, target, active, binStep, emptyEdge } = input;
  const transit = input.transit ?? { x: 0n, y: 0n };
  const maxBlockBins = input.maxBlockBins ?? RESHAPE_BLOCK_MAX_BINS;
  if (
    !Number.isSafeInteger(current.minBin) ||
    !Number.isSafeInteger(current.maxBin) ||
    !Number.isSafeInteger(target.minBin) ||
    !Number.isSafeInteger(target.maxBin) ||
    current.minBin > current.maxBin ||
    target.minBin > target.maxBin ||
    width(target) > RESHAPE_POSITION_MAX_BINS ||
    width(current) > RESHAPE_POSITION_MAX_BINS ||
    !Number.isSafeInteger(maxBlockBins) ||
    maxBlockBins < 1 ||
    maxBlockBins > RESHAPE_BLOCK_MAX_BINS ||
    transit.x < 0n ||
    transit.y < 0n
  )
    throw new BlockPlanRefused(
      "Faixa ou saldo inválido para rebalancear em blocos.",
    );
  // A rebuild moves the range by blocks: the old and the new range must touch
  // (the position is resized at its edges, never jumps).
  if (target.minBin > current.maxBin + 1 || target.maxBin < current.minBin - 1)
    throw new BlockPlanRefused(
      "A faixa nova não encosta na atual: não dá para refazê-la em blocos. Nada foi enviado.",
    );
  const holding = (bin: number) => input.bins.get(bin) ?? { x: 0n, y: 0n };
  let totalX = transit.x,
    totalY = transit.y;
  for (let bin = current.minBin; bin <= current.maxBin; bin++) {
    const held = holding(bin);
    if (held.x < 0n || held.y < 0n)
      throw new BlockPlanRefused("Liquidez por bin inválida.");
    totalX += held.x;
    totalY += held.y;
  }
  if (totalX === 0n && totalY === 0n)
    throw new BlockPlanRefused("A posição não tem liquidez para rebalancear.");
  let plan: BlockTarget;
  try {
    plan =
      input.keep ??
      reshapeBlockTarget(
        target,
        active,
        binStep,
        { x: totalX, y: totalY },
        input.strategy,
        input.bidaskPercent,
        !!emptyEdge,
      );
  } catch (error) {
    throw new BlockPlanRefused(
      error instanceof Error ? error.message : String(error),
    );
  }
  const amounts = reshapeBlockAmounts(plan, target, plan.anchor, binStep);
  // The bins the price crossed since the anchor: left as they are.
  const band =
    plan.anchor === active
      ? undefined
      : {
          minBin: Math.min(active, plan.anchor),
          maxBin: Math.max(active, plan.anchor),
        };
  const crossed = (bin: number) =>
    !!band && bin >= band.minBin && bin <= band.maxBin;
  // The empty bins of a range with room above the price that the position
  // does not have yet (past its edge and past the last bin that takes
  // liquidity): apart from the blocks that move liquidity, so a plan made
  // again halfway still takes them, whatever landed before.
  const core = { ...target };
  if (emptyEdge) {
    const wanted = [...amounts]
      .filter(([, amount]) => amount.x > 0n || amount.y > 0n)
      .map(([bin]) => bin);
    if (emptyEdge === "top")
      core.maxBin = Math.min(
        target.maxBin,
        Math.max(target.minBin, current.maxBin, ...wanted),
      );
    else
      core.minBin = Math.max(
        target.minBin,
        Math.min(target.maxBin, current.minBin, ...wanted),
      );
  }
  const steps: BlockStep[] = windowsOf(current, core, maxBlockBins).map(
    (window) => {
      const remove = intersect(window, current);
      const add = intersect(window, core);
      const hold = { x: 0n, y: 0n },
        want = { x: 0n, y: 0n };
      let unchanged = true;
      for (let bin = window.minBin; bin <= window.maxBin; bin++) {
        if (crossed(bin)) continue;
        const held =
          remove && bin >= remove.minBin && bin <= remove.maxBin
            ? holding(bin)
            : { x: 0n, y: 0n };
        const wanted =
          add && bin >= add.minBin && bin <= add.maxBin
            ? amounts.get(bin)!
            : { x: 0n, y: 0n };
        hold.x += held.x;
        hold.y += held.y;
        want.x += wanted.x;
        want.y += wanted.y;
        if (!close(held.x, wanted.x) || !close(held.y, wanted.y))
          unchanged = false;
      }
      if (width(window) > maxBlockBins)
        throw new BlockPlanRefused("Bloco maior que uma transação.");
      return {
        minBin: window.minBin,
        maxBin: window.maxBin,
        ...(remove ? { remove } : {}),
        ...(add ? { add } : {}),
        hold,
        target: want,
        net: { x: hold.x - want.x, y: hold.y - want.y },
        skip: unchanged,
      };
    },
  );
  // Dust: a block in its shape is skipped unless what it hands back of a
  // token is needed for what the blocks take of it (a skipped block that
  // would have handed back counts against). Sending one that hands back
  // nothing of the token that is short covers nothing: it stays skipped.
  const slack = { x: transit.x, y: transit.y };
  for (const step of steps) {
    slack.x += step.net.x;
    slack.y += step.net.y;
  }
  // With room above the price, no block that takes bins of that side the
  // position does not have yet is skipped, dust or not: the next one could not
  // reach its bins. (The other edge is trimmed when it is empty.)
  for (const step of steps)
    if (
      step.add &&
      ((emptyEdge === "top" && step.add.maxBin > current.maxBin) ||
        (emptyEdge === "bottom" && step.add.minBin < current.minBin))
    )
      step.skip = false;
  for (const step of steps) {
    if (!step.skip) continue;
    const needed = (key: "x" | "y") =>
      step.net[key] > 0n && slack[key] - step.net[key] < 0n;
    if (needed("x") || needed("y")) step.skip = false;
    else {
      slack.x -= step.net.x;
      slack.y -= step.net.y;
    }
  }
  // A rebuild resizes the position: the windows that only take liquidity
  // outside it (growth) go last, the ones that leave its bins first.
  const grows = (step: BlockStep) =>
    step.minBin < current.minBin || step.maxBin > current.maxBin;
  const live = steps.filter((s) => !s.skip);
  const empties = emptyWindows(live, current, core, target, maxBlockBins);
  const ordered: BlockStep[] = [];
  const available = { x: transit.x, y: transit.y };
  const covered = (step: BlockStep) =>
    available.x + step.net.x >= 0n && available.y + step.net.y >= 0n;
  const take = (step: BlockStep) => {
    // What the wallet's share of the episode does not cover is never taken:
    // the block is capped at it (the owner's own funds are never used).
    for (const key of ["x", "y"] as const)
      if (available[key] + step.net[key] < 0n) {
        step.net[key] = -available[key];
        step.cap = { ...step.cap, [key]: true };
      }
    available.x += step.net.x;
    available.y += step.net.y;
    ordered.push(step);
  };
  // With room above the price the range may grow by several blocks: always
  // the one next to the position, or it would grow past what one instruction
  // may add.
  const reachable = (step: BlockStep, among: BlockStep[]) =>
    !emptyEdge ||
    !among.some(
      (other) =>
        other !== step &&
        ((step.maxBin > current.maxBin &&
          other.maxBin > current.maxBin &&
          other.minBin < step.minBin) ||
          (step.minBin < current.minBin &&
            other.minBin < current.minBin &&
            other.maxBin > step.maxBin)),
    );
  // The block of the active bin first: its bins are the ones the price trades
  // in, so it goes before the price can move them.
  const first = live.find(
    (s) =>
      active >= s.minBin &&
      active <= s.maxBin &&
      covered(s) &&
      reachable(s, live),
  );
  if (first) take(first);
  for (const step of live)
    if (step !== first && step.net.x >= 0n && step.net.y >= 0n && !grows(step))
      take(step);
  let rest = live.filter((s) => !ordered.includes(s));
  while (rest.length) {
    // A block the releases no longer cover in full (a plan kept at its anchor
    // after the price crossed some bins) goes last among the ones that take,
    // capped at what is left.
    const near = rest.filter((s) => reachable(s, rest));
    const next =
      near.find((s) => covered(s) && !grows(s)) ??
      near.find((s) => covered(s)) ??
      near.find((s) => !grows(s)) ??
      near[0];
    take(next);
    rest = rest.filter((s) => s !== next);
  }
  const leftover = { x: available.x, y: available.y };
  ordered.push(...empties);
  // A rebuild resizes the position as it goes (the program keeps it from the
  // first to the last bin with liquidity, and the bins a deposit takes): it
  // never grows by more than one instruction may grow it, nor holds more
  // than one position may. The same range never resizes.
  if (current.minBin !== target.minBin || current.maxBin !== target.maxBin) {
    const liquid = new Set<number>();
    for (let bin = current.minBin; bin <= current.maxBin; bin++) {
      const held = holding(bin);
      if (held.x > 0n || held.y > 0n) liquid.add(bin);
    }
    let lo = current.minBin,
      hi = current.maxBin;
    for (const step of ordered) {
      if (step.remove)
        for (let bin = step.remove.minBin; bin <= step.remove.maxBin; bin++)
          liquid.delete(bin);
      if (step.add)
        for (let bin = step.add.minBin; bin <= step.add.maxBin; bin++) {
          const wanted = amounts.get(bin)!;
          if (wanted.x > 0n || wanted.y > 0n) liquid.add(bin);
        }
      let nextLo = step.add?.minBin ?? Infinity,
        nextHi = step.add?.maxBin ?? -Infinity;
      for (const bin of liquid) {
        if (bin < nextLo) nextLo = bin;
        if (bin > nextHi) nextHi = bin;
      }
      // The edge that is born empty never shrinks (reshape-block-build.ts).
      if (emptyEdge === "top") nextHi = Math.max(nextHi, hi);
      if (emptyEdge === "bottom") nextLo = Math.min(nextLo, lo);
      if (!Number.isFinite(nextLo) || !Number.isFinite(nextHi))
        throw new BlockPlanRefused(
          "A posição ficaria vazia no meio dos blocos.",
          true,
        );
      if (
        Math.max(0, lo - nextLo) + Math.max(0, nextHi - hi) >
        BLOCK_MAX_GROWTH_BINS
      )
        throw new BlockPlanRefused(
          "Um bloco aumentaria a posição mais do que uma transação permite.",
        );
      if (nextHi - nextLo + 1 > RESHAPE_POSITION_MAX_BINS)
        throw new BlockPlanRefused(
          "A posição passaria do máximo de bins durante os blocos.",
        );
      lo = nextLo;
      hi = nextHi;
    }
  }
  return {
    target: plan,
    range: { ...target },
    steps: [...ordered, ...steps.filter((s) => s.skip)],
    leftover,
  };
}

/** The same check the plan makes, on the episode's numbers: the blocks sent
 * so far took no more than they (and the transit at the start) handed back. */
export const reshapeBlockFunded = (transit: BlockAmounts, net: BlockAmounts) =>
  transit.x + net.x >= 0n && transit.y + net.y >= 0n;
