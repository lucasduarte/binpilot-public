import BN from "bn.js";
import { assertNoRebalanceSetup } from "./bin-array-rule";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import DLMM, { RebalancePosition } from "./sdk";
import { buildCheckedMove } from "./dlmm-minimum-liquidity";
import { opt, programId, rpc } from "./meteora";
import { noteMark } from "./operation-log";
import {
  FOLLOW_BASE_TOLERANCE_BINS,
  activeBinTolerance,
  followCoveredDrift,
} from "./range-follow-policy";
import {
  FOLLOW_BUILD_REBUILDS,
  PriceMovedDuringBuild,
  followSnapshot,
  withdrawMinimum,
} from "./follow-rebalance";
import {
  dualDecision,
  dualRange,
  type AutoGridDualRule,
  type DualSide,
} from "./auto-grid-dual-policy";
import { dualDeposits, dualLeftoverTooBig } from "./auto-grid-dual-shape";

export {
  DUAL_LEFTOVER_MAX_BPS,
  dualLeftoverTooBig,
} from "./auto-grid-dual-shape";
import type DlmmClient from "@meteora-ag/dlmm";

/** The MOVE of the Auto Grid dual, built unsigned: the whole band is
 * withdrawn (100% of the old bins, the accrued fees claimed into the wallet in
 * the same transaction, as the Auto Grid's rebuild does, or the position would
 * keep the old bins that hold them and stretch) and deposited again around the
 * price now, with the SAME percents and shape, in ONE transaction. It uses
 * what the position holds and nothing else: no swap, no wallet capital, no
 * token bought or sold. Out the bottom the position holds only the token X
 * and the new band's token Y side stays EMPTY; out the top it holds only the
 * token Y and the token X side stays empty (`dualDeposits` puts an amount of
 * zero as an empty side). Both sides are redeposited whole by the rebalance
 * the SDK assembles; only the dust a shape cannot place and the claimed fees
 * come back to the wallet. A band that does not fit one transaction of compute
 * is refused by the simulation before anything is signed. */
export type DualMoveBuilt = {
  transactions: Transaction[];
  range: { minBin: number; maxBin: number };
  active: number;
  previousMinBin: number;
  previousMaxBin: number;
  rentEstimateSol: number;
  claimsEarnings: boolean;
  /** The fees it collects to the wallet (raw, X and Y), when it claims. */
  claimedFees?: { x: string; y: string };
  maxActiveBinSlippage: number;
  amountXRaw: string;
  amountYRaw: string;
  leftoverXRaw: string;
  leftoverYRaw: string;
};
type BuildOptions = {
  /** Client the caller already read (created with skipSolWrappingOperation). */
  client?: DlmmClient;
  /** Approved slippage of the move (bounds the active-bin tolerance). */
  slippageBps?: number;
  /** The clock (tests). */
  now?: number;
};
const PRICE_MOVED =
  "O preço mudou durante o cálculo. Aguarde uma nova observação.";
/** The drift of the active bin a move is signed with: what the approved
 * slippage gives, at most the Auto Grid's calm-market two bins. The band
 * lands relative to the active bin, so a drift shifts it by as much. */
export function dualMoveTolerance(slippageBps: number, binStep: number) {
  return Math.max(
    0,
    Math.min(
      FOLLOW_BASE_TOLERANCE_BINS,
      activeBinTolerance(slippageBps, binStep),
    ),
  );
}

export async function buildDualMove(
  rule: AutoGridDualRule,
  direction: DualSide,
  options: BuildOptions = {},
): Promise<DualMoveBuilt> {
  const client =
    options.client &&
    options.client.pubkey.toBase58() === rule.pool &&
    (
      options.client as unknown as {
        opt?: { skipSolWrappingOperation?: boolean };
      }
    ).opt?.skipSolWrappingOperation === true
      ? options.client
      : await DLMM.create(rpc(), new PublicKey(rule.pool), {
          ...opt,
          skipSolWrappingOperation: true,
        });
  const position = await client.getPosition(new PublicKey(rule.position));
  if (position.positionData.owner.toBase58() !== rule.wallet)
    throw new Error("A posição não pertence à carteira.");
  const data = position.positionData;
  if (data.lowerBinId !== rule.minBin || data.upperBinId !== rule.maxBin)
    throw new Error(
      "A faixa da posição mudou. Aguarde o Auto Grid dual ler de novo.",
    );
  const binStep = client.lbPair.binStep;
  /** Every check of the move at the price `activeId`: still due, in the
   * direction asked. A refusal here is the price moving under the build, never
   * a failure that counts toward a pause. */
  const judge = (activeId: number) => {
    const decision = dualDecision(
      rule,
      rule.settings,
      activeId,
      binStep,
      options.now ?? Date.now(),
    );
    if (decision.kind !== "move" || decision.direction !== direction)
      throw new PriceMovedDuringBuild(
        "O preço voltou ou o movimento não é mais pedido. Nada foi enviado; a próxima leitura decide de novo.",
        true,
      );
    return followSnapshot(data, activeId, binStep);
  };
  let snapshot = judge(client.lbPair.activeId);
  if (snapshot.hasRewards)
    throw new Error(
      "O Auto Grid dual não coleta recompensas de farm: colete-as antes de mover.",
    );
  const claim = snapshot.hasEarnings;
  let rebalance = await RebalancePosition.create({
    program: client.program,
    pairAddress: client.pubkey,
    positionAddress: position.publicKey,
    positionData: data,
    shouldClaimFee: claim,
    shouldClaimReward: false,
  });
  let rebuilds = 0;
  for (;;) {
    const active = rebalance.lbPair.activeId;
    if (active !== snapshot.activeId) {
      // The price moved between two reads of this build: taken again from the
      // newer read, every check included, a bounded number of times.
      if (rebuilds >= FOLLOW_BUILD_REBUILDS)
        throw new PriceMovedDuringBuild(PRICE_MOVED);
      rebuilds++;
      try {
        snapshot = judge(active);
      } catch (error) {
        throw error instanceof PriceMovedDuringBuild
          ? error
          : new PriceMovedDuringBuild(PRICE_MOVED, true);
      }
    }
    const range = dualRange(rule.settings, binStep, active);
    const [x, y] = rebalance.totalAmounts();
    const [feeX, feeY] = rebalance.totalFeeAmounts();
    if (
      (!claim && (!feeX.isZero() || !feeY.isZero())) ||
      rebalance.totalRewardAmounts().some((v) => !v.isZero())
    )
      throw new Error("A posição tem taxas ou recompensas não previstas.");
    if (x.isZero() && y.isZero())
      throw new Error("A posição não tem liquidez para mover.");
    const deposits = dualDeposits(
      range,
      active,
      binStep,
      x,
      y,
      rule.settings.shape,
    );
    const response = await client.simulateRebalancePosition(
      position.publicKey,
      data,
      claim,
      false,
      deposits,
      [
        {
          minBinId: new BN(data.lowerBinId),
          maxBinId: new BN(data.upperBinId),
          bps: new BN(10000),
        },
      ],
    );
    if (response.rebalancePosition.lbPair.activeId !== active) {
      // The transaction would carry the newer active bin: never signed with a
      // plan of an older one. Taken again from it (above).
      rebalance = response.rebalancePosition;
      continue;
    }
    const result = response.simulationResult;
    // Nothing comes from the wallet and no token is bought: what is deposited
    // is what the position held (SDK 1.9.14 nets the withdrawal and the
    // redeposit before reporting), so a deposit here would debit the wallet.
    if (
      !result.actualAmountXDeposited.isZero() ||
      !result.actualAmountYDeposited.isZero()
    )
      throw new Error(
        "Reposicionamento recusado: não pode utilizar capital adicional da carteira nem fazer swap.",
      );
    const leftoverX = result.actualAmountXWithdrawn.sub(
      claim ? feeX : new BN(0),
    );
    const leftoverY = result.actualAmountYWithdrawn.sub(
      claim ? feeY : new BN(0),
    );
    const bins = range.maxBin - range.minBin + 1;
    if (
      dualLeftoverTooBig(leftoverX, x, bins) ||
      dualLeftoverTooBig(leftoverY, y, bins)
    )
      throw new Error(
        "O redepósito deixaria mais de 0.1% de um dos tokens fora da posição, na carteira. Nada foi enviado.",
      );
    // No more drift than every landing it admits stays on the bin arrays the
    // transaction carries (those of the band it leaves and of the one it
    // draws): the Auto Grid's own bound (followCoveredDrift).
    const asked = dualMoveTolerance(options.slippageBps ?? 0, binStep);
    const signed = Math.min(
      asked,
      followCoveredDrift(
        range,
        { minBin: data.lowerBinId, maxBin: data.upperBinId },
        asked,
      ),
    );
    const epoch = client.clock?.epoch;
    const minimumX = withdrawMinimum(
      result.actualAmountXWithdrawn,
      client.tokenX,
      epoch,
    );
    const minimumY = withdrawMinimum(
      result.actualAmountYWithdrawn,
      client.tokenY,
      epoch,
    );
    noteMark("dual-move-minimums", {
      position: position.publicKey.toBase58(),
      pool: rule.pool,
      claim,
      active,
      range,
      maxActiveBinSlippage: signed,
      withdrawnXRaw: result.actualAmountXWithdrawn.toString(),
      withdrawnYRaw: result.actualAmountYWithdrawn.toString(),
    });
    const instructions = await buildCheckedMove(
      client,
      data,
      {
        ...response,
        simulationResult: {
          ...result,
          actualAmountXWithdrawn: minimumX,
          actualAmountYWithdrawn: minimumY,
        },
      },
      new BN(signed),
      new PublicKey(rule.wallet),
      0,
    );
    // Accounts can be initialized separately; removing and redepositing
    // liquidity stays in the same final atomic transaction.
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
      ...instructions.rebalancePositionInstruction.filter(
        (ix) => !ix.programId.equals(ComputeBudgetProgram.programId),
      ),
    );
    // The owner's rule: a move never creates a bin array or the bitmap
    // extension (their rent never comes back); one its new range needs
    // that does not exist refuses it, nothing signed.
    assertNoRebalanceSetup(instructions, programId);
    return {
      transactions: [tx],
      range,
      active,
      previousMinBin: data.lowerBinId,
      previousMaxBin: data.upperBinId,
      // Nothing is created (above); the SDK's simulation also reports the
      // bitmap extension's rent for a pool that never needs it.
      rentEstimateSol: 0,
      claimsEarnings: claim,
      ...(claim
        ? { claimedFees: { x: feeX.toString(), y: feeY.toString() } }
        : {}),
      maxActiveBinSlippage: signed,
      amountXRaw: x.toString(),
      amountYRaw: y.toString(),
      leftoverXRaw: leftoverX.toString(),
      leftoverYRaw: leftoverY.toString(),
    };
  }
}
