import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import type DLMM from "@meteora-ag/dlmm";
import {
  ComputeBudgetProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import type BN from "bn.js";
import {
  DEFAULT_BIN_PER_POSITION,
  MAX_ACTIVE_BIN_SLIPPAGE,
  MAX_RESIZE_LENGTH,
  chunkDepositWithRebalanceEndpoint,
  getAndCapMaxActiveBinSlippage,
} from "./sdk";
import { maxParallelOpeningBins, preserveParallelRange } from "./opening";

export type OpeningParams = Parameters<
  DLMM["initializePositionAndAddLiquidityByStrategy"]
>[0];

/** The linear parameters of a deposit, relative to the active bin (the SDK's
 * buildLiquidityStrategyParameters shape). */
export type OpeningDeposit = {
  x0: BN;
  y0: BN;
  deltaX: BN;
  deltaY: BN;
  favorXInActiveBin: boolean;
};

/** A range too wide for independent packets: each packet of the parallel
 * layout carries the creation and EVERY extension of the position, which past
 * `maxParallelOpeningBins` (opening.ts, 525 bins) no longer fits one
 * transaction. Such a range opens in sequence: the first transaction creates
 * the position with its first packet, each next one extends it by that
 * packet and deposits it, one after another, up to the 1,400 bins of one
 * position. */
export const openingSequential = (width: number) =>
  width > maxParallelOpeningBins;

/** The transactions that create a position over `params.strategy`'s range and
 * deposit exactly `deposit` (explicit linear parameters, never a preset the
 * SDK derives again), none a swap. Shared by the Auto Grid dual's opening
 * (auto-grid-dual-opening.ts) and the ladder's parts (split-ladder-*.ts).
 *
 * The SDK cuts the range in chunks of at most 70 bins
 * (`chunkDepositWithRebalanceEndpoint`). Up to `maxParallelOpeningBins` every
 * packet is independent (each initializes and extends the same position and
 * keeps both edges: `preserveParallelRange`), wider they go in sequence
 * (`openingSequential`). A packet whose bins receive nothing keeps its place
 * (it still creates the position's bin arrays) without a deposit
 * instruction: no zero-liquidity add is ever sent. `bins` is what the deposit
 * places per bin (the SDK's toAmountIntoBins of the same parameters). */
export async function buildOpeningWithParameters(
  pool: DLMM,
  params: OpeningParams,
  deposit: OpeningDeposit,
  bins: { binId: BN; amountX: BN; amountY: BN }[],
  /** In sequence, the packets before the first deposit go in its transaction,
   * as long as that creates no more bins than one packet of the independent
   * layout: alone they check no price, and the deposit refused after them
   * would leave an empty position behind (headroom-opening.ts). */
  createWithDeposit = false,
): Promise<Transaction[]> {
  const { minBinId, maxBinId } = params.strategy;
  const width = maxBinId - minBinId + 1;
  const slippage = params.slippage ?? 0.5;
  const strategy = {
    ...params.strategy,
    singleSidedX: deposit.favorXInActiveBin,
  };
  const initialWidth = Math.min(DEFAULT_BIN_PER_POSITION.toNumber(), width);
  const init = await pool.program.methods
    .initializePosition2(minBinId, initialWidth)
    .accountsPartial({
      position: params.positionPubKey,
      lbPair: pool.pubkey,
      owner: params.user,
      payer: params.user,
    })
    .instruction();
  const extend = async (upper: number) =>
    pool.program.methods
      .increasePositionLength2(upper)
      .accountsPartial({
        position: params.positionPubKey,
        lbPair: pool.pubkey,
        owner: params.user,
        funder: params.user,
      })
      .instruction();
  /** From the position just created up to `last`. */
  const extendTo = async (last: number) => {
    const out: TransactionInstruction[] = [];
    for (let upper = minBinId + initialWidth - 1; upper < last; ) {
      upper = Math.min(last, upper + MAX_RESIZE_LENGTH.toNumber());
      out.push(await extend(upper));
    }
    return out;
  };
  const groups = await chunkDepositWithRebalanceEndpoint(
    pool,
    strategy,
    slippage,
    getAndCapMaxActiveBinSlippage(
      slippage,
      pool.lbPair.binStep,
      MAX_ACTIVE_BIN_SLIPPAGE,
    ),
    params.positionPubKey,
    minBinId,
    maxBinId,
    {
      x0: deposit.x0,
      y0: deposit.y0,
      deltaX: deposit.deltaX,
      deltaY: deposit.deltaY,
    },
    params.user,
    params.user,
    true,
  );
  const chunks = Math.ceil(width / DEFAULT_BIN_PER_POSITION.toNumber());
  if (groups.length !== chunks)
    throw new Error("Plano de abertura do SDK inconsistente.");
  const empty = groups.map((_, index) => {
    const lower = minBinId + index * DEFAULT_BIN_PER_POSITION.toNumber();
    const upper = lower + DEFAULT_BIN_PER_POSITION.toNumber() - 1;
    return bins
      .filter((bin) => bin.binId.gten(lower) && bin.binId.lten(upper))
      .every((bin) => bin.amountX.isZero() && bin.amountY.isZero());
  });
  const coder = pool.program.coder.instruction as BorshInstructionCoder;
  const withoutDeposit = (ixs: TransactionInstruction[]) =>
    ixs.filter(
      (ix) =>
        !ix.programId.equals(pool.program.programId) ||
        coder.decode(ix.data)?.name !== "rebalanceLiquidity",
    );
  if (openingSequential(width)) {
    // In sequence: the creation with the first packet, then each packet with
    // the one extension that reaches its last bin (a packet is 70 bins, an
    // extension adds up to 91: never more than one), simulated and sent after
    // the one before it. Every deposit keeps both edges of the position as
    // it is then (preserveParallelRange: never shrinks it), so an empty
    // packet leaves its bins in the position.
    const per = DEFAULT_BIN_PER_POSITION.toNumber();
    const sequence: Transaction[] = [];
    const paid = createWithDeposit ? Math.max(0, empty.indexOf(false)) : 0;
    const first = (paid + 1) * per <= maxParallelOpeningBins ? paid : 0;
    for (const [index, ixs] of groups.entries()) {
      if (index < first) continue;
      const upper = Math.min(maxBinId, minBinId + (index + 1) * per - 1);
      sequence.push(
        new Transaction().add(
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
          ...(index === first
            ? [init, ...(await extendTo(upper))]
            : [await extend(upper)]),
          ...(empty[index] ? withoutDeposit(ixs) : ixs),
        ),
      );
    }
    return preserveParallelRange(pool, sequence);
  }
  const resize = await extendTo(maxBinId);
  return preserveParallelRange(
    pool,
    groups.map((ixs, index) =>
      new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
        init,
        ...resize,
        ...(empty[index] ? withoutDeposit(ixs) : ixs),
      ),
    ),
  );
}
