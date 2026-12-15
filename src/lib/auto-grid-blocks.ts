import { AUTO_GRID_BLOCK_BINS, type AutoGridShape } from "./auto-grid-policy";
import {
  BLOCK_MAX_GROWTH_BINS,
  BlockPlanRefused,
  planReshapeBlocks,
  reshapeBlockAmounts,
  reshapeBlockCrossed,
  reshapeBlockDeposit,
  reshapeBlockFunded,
  reshapeBlockTarget,
  type BlockAmounts,
  type BlockPlan,
  type BlockRange,
  type BlockStep,
  type BlockTarget,
} from "./reshape-blocks";

/** The rebalance of an Auto Grid wider than one transaction, in blocks
 * (auto-grid-policy.ts AUTO_GRID_BLOCK_BINS): the shared plan of a reshape
 * in blocks (reshape-blocks.ts), always the one profile of the grid's shape
 * (Bid-Ask, or Bid-Ask + Spot 50/50) over its whole range, in windows of the grid's own block width (one transaction's
 * compute, the shared RESHAPE_BLOCK_MAX_BINS). */

export type GridRange = BlockRange;
export type GridAmounts = BlockAmounts;
export type GridBlockTarget = BlockTarget;
export type GridBlockStep = BlockStep;
export type GridBlockPlan = BlockPlan;
export {
  BlockPlanRefused as GridBlockPlanRefused,
  BLOCK_MAX_GROWTH_BINS as GRID_BLOCK_MAX_GROWTH_BINS,
  reshapeBlockAmounts as gridBlockAmounts,
  reshapeBlockCrossed as gridBlockCrossed,
  reshapeBlockDeposit as gridBlockDeposit,
  reshapeBlockFunded as gridBlockFunded,
};

/** The grid's target: the single reshape's profile of its `shape` over
 * `range` at `anchor`, spreading `total`. */
export const gridBlockTarget = (
  range: GridRange,
  anchor: number,
  binStep: number,
  total: GridAmounts,
  shape: AutoGridShape,
) => reshapeBlockTarget(range, anchor, binStep, total, shape);

/** The plan of a grid's episode (reshape-blocks.ts planReshapeBlocks), the
 * profile of its `shape` (autoGridStrategy of its settings: required, so no
 * caller can forget it) in blocks of AUTO_GRID_BLOCK_BINS. The 50/50 mix is
 * the shared default split (no `bidaskPercent`). */
export const planGridBlocks = ({
  shape,
  ...input
}: Omit<
  Parameters<typeof planReshapeBlocks>[0],
  "strategy" | "bidaskPercent" | "maxBlockBins"
> & { shape: AutoGridShape }) =>
  planReshapeBlocks({
    ...input,
    strategy: shape,
    maxBlockBins: AUTO_GRID_BLOCK_BINS,
  });
