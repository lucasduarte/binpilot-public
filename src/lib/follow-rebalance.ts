import { SOL } from "./tokens";
import { followStrategy } from "./auto-grid-policy";
import {
  mirrored,
  viewBin,
  viewPair,
  realRange,
  viewRange,
  type SolSide,
  viewSnapshot,
} from "./grid-mirror";
import { RefusalError } from "./refusal";
import { assertNoRebalanceSetup } from "./bin-array-rule";
import BN from "bn.js";
import Decimal from "decimal.js";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  getTransferFeeConfig,
  type Mint,
} from "@solana/spl-token";
import DLMM, { RebalancePosition } from "./sdk";
import { rpc, opt, programId } from "./meteora";
import { buildCheckedMove } from "./dlmm-minimum-liquidity";
import { headroomEdge } from "./headroom";
import {
  headroomDeposits,
  reshapeDeposits,
  reshapeResidualTransfer,
} from "./position-reshape";
import { noteMark } from "./operation-log";
import {
  FOLLOW_BASE_TOLERANCE_BINS,
  FOLLOW_MAX_TOLERANCE_BINS,
  activeBinTolerance,
  followCoveredDrift,
  followDecision,
  followLandingTolerance,
  followToleranceFromFurther,
  followMovePlan,
  followPlanRefusal,
  followShiftEnough,
  followNeededOutBins,
  followOutBins,
  followTimeDue,
  followExpanderStopText,
  followingRange,
  holdsTokenX,
  type FollowSnapshot,
} from "./range-follow-policy";
import type DlmmClient from "@meteora-ag/dlmm";
import type { PositionData } from "@meteora-ag/dlmm";
import type { RangeFollowRule } from "./types";
import { followLimitReason } from "./range-follow-budget";
import { binPrice } from "./math";
import { QUOTE_NAME, USDC_MINT, quoteOf, type Quote } from "./quote";
import { SimulationRejected } from "./transaction-rpc";

/** The price moved between two reads of one build, so the move calculated
 * for the first read is not built: nothing exists to sign or send. A fresh
 * observation decides again (range-follow retries these by itself). */
export class PriceMovedDuringBuild extends Error {
  constructor(
    message: string,
    /** The builder's read found the price under every trigger (not two
     * reads of one build that differ). */
    readonly belowTrigger = false,
  ) {
    super(message);
    this.name = "PriceMovedDuringBuild";
  }
}
/** The follower's own redistribution under the floor was built and the
 * position is already in the grid's shape (nothing relevant would move): no
 * transaction exists, none is sent, and this exit counts as handled. */
export class BelowFloorAlreadyShaped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BelowFloorAlreadyShaped";
  }
}
export class BelowFloorLeftoverRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BelowFloorLeftoverRefused";
  }
}
const PRICE_MOVED_DURING_BUILD =
  "O preço mudou durante o cálculo. Aguarde uma nova observação.";
/** What an automatic reposition was built for: the active bin its
 * transaction carries, the bin drift it is signed with, and the top of the
 * range it leaves. */
export type FollowMoveBuilt = {
  activeId: number;
  maxActiveBinSlippage: number;
  previousMaxBin: number;
};
/** The simulation of an automatic reposition refused it before anything was
 * signed, carrying what the move was built for (execution.ts): range-follow
 * tells a refusal by the value tolerance (6003) of a pool that moved under
 * the build from one that stands (followAmountRefusalRaced). Still a
 * SimulationRejected, with the same message, code and logs, for everything
 * else that reads it. */
export class FollowMoveSimulationRejected extends SimulationRejected {
  constructor(
    cause: SimulationRejected,
    readonly built: FollowMoveBuilt,
  ) {
    super(cause.message, cause.err, cause.logs);
  }
}
export function followSnapshot(
  data: PositionData,
  activeId: number,
  binStep: number,
): FollowSnapshot {
  const hasRewards = [data.rewardOne, data.rewardTwo].some((v) => !v.isZero());
  return {
    activeId,
    binStep,
    minBin: data.lowerBinId,
    maxBin: data.upperBinId,
    amountX: data.totalXAmount,
    amountY: data.totalYAmount,
    hasEarnings: hasRewards || [data.feeX, data.feeY].some((v) => !v.isZero()),
    hasRewards,
  };
}
/** The mint of a world's quote token: wrapped SOL, or USDC. */
const quoteMintOf = (quote: Quote) =>
  quote === "USDC" ? USDC_MINT : NATIVE_MINT.toBase58();
/** A move needs the liquidity to be quote only (SOL, or USDC in the dollar
 * world), below the price. Fails closed: `quoteMint` (the pool's token_y as
 * read) has to be the mint of `expectedQuote` (the rule's world), so a USDC
 * rule never passes the SOL variant and a SOL rule never passes as USDC.
 * Accrued fees are claimed in the same rebalance. Farm rewards only by the
 * manual move (the automatic one refuses them); its receipt must then prove
 * the claimed reward amounts for the PnL (internal-liquidity-flows). The SOL
 * text is the one it always had. */
export function assertQuoteOnly(
  snapshot: FollowSnapshot,
  quoteMint: string,
  expectedQuote: Quote,
  options: { allowRewards?: boolean } = {},
) {
  if (
    quoteMint !== quoteMintOf(expectedQuote) ||
    holdsTokenX(snapshot.amountX) ||
    !new Decimal(snapshot.amountY).gt(0) ||
    snapshot.activeId <= snapshot.maxBin
  )
    throw new RefusalError(
      "market",
      options.allowRewards
        ? `Mover a faixa exige liquidez somente em ${QUOTE_NAME[expectedQuote]}, abaixo do preço atual.`
        : `O acompanhamento exige liquidez somente em ${QUOTE_NAME[expectedQuote]}, abaixo do preço atual.`,
    );
  if (snapshot.hasRewards && !options.allowRewards)
    throw new Error(
      "O acompanhamento não coleta recompensas de farm: colete-as antes de acompanhar.",
    );
}
/** `assertQuoteOnly` for a stored rule: the world it was written with
 * (`quote`, absent = SOL, never re-derived from its mints). */
export const assertRuleQuoteOnly = (
  rule: { quote?: Quote },
  snapshot: FollowSnapshot,
  quoteMint: string,
  options: { allowRewards?: boolean } = {},
) => assertQuoteOnly(snapshot, quoteMint, quoteOf(rule), options);
/** The SOL world's check, as it always was (a thin alias). */
export const assertSolOnly = (
  snapshot: FollowSnapshot,
  quoteMint: string,
  options: { allowRewards?: boolean } = {},
) => assertQuoteOnly(snapshot, quoteMint, "SOL", options);
/** How a follower can be armed on the position as it is now. "above": the
 * SOL-only position below the price that a move needs (assertSolOnly).
 * "in-range": the price is inside the range, so the position may hold token
 * X; the rule starts farming and a move still needs SOL only, above the
 * range. A price below the range is refused: the position is all token and
 * nothing says it comes back. */
export function followArmingMode(
  snapshot: FollowSnapshot,
  quoteMint: string,
  /** The world of the rule being armed (default SOL, as always). */
  expectedQuote: Quote = "SOL",
): "above" | "in-range" {
  if (quoteMint !== quoteMintOf(expectedQuote))
    assertQuoteOnly(snapshot, quoteMint, expectedQuote);
  if (!new Decimal(snapshot.amountY).gt(0) && !holdsTokenX(snapshot.amountX))
    throw new Error("A posição não tem liquidez para acompanhar.");
  if (snapshot.activeId > snapshot.maxBin) {
    assertQuoteOnly(snapshot, quoteMint, expectedQuote);
    return "above";
  }
  if (snapshot.activeId < snapshot.minBin)
    throw new Error(
      "O preço está abaixo da faixa. O acompanhamento só liga com o preço dentro da faixa ou acima dela.",
    );
  if (snapshot.hasRewards)
    throw new Error(
      "O acompanhamento não coleta recompensas de farm: colete-as antes de acompanhar.",
    );
  return "in-range";
}
/** SOL (atomic units) the liquidity becomes once the price is above the
 * whole range: the token X of each bin is sold at that bin's own price, and
 * fees accrue apart. It is the baseline of a follower armed with the price
 * in the range, so the exit above is checked against it like any other
 * round trip (followDecision). */
export function followExitAmountY(
  data: Pick<PositionData, "positionBinData">,
  binStep: number,
) {
  const step = new Decimal(1).plus(new Decimal(binStep).div(10000));
  let total = new Decimal(0);
  for (const bin of data.positionBinData) {
    total = total.plus(bin.positionYAmount);
    const x = new Decimal(bin.positionXAmount);
    if (x.gt(0)) total = total.plus(x.mul(step.pow(bin.binId)));
  }
  return total.toFixed(0, Decimal.ROUND_DOWN);
}
export function assertSelfFunded(
  result: {
    actualAmountXDeposited: BN;
    actualAmountXWithdrawn: BN;
    actualAmountYDeposited: BN;
    actualAmountYWithdrawn: BN;
  },
  options: { claimsFees?: boolean } = {},
) {
  // SDK 1.9.14 nets the internal withdrawal/redeposit before reporting these
  // fields. Any nonzero deposit here would debit the wallet, not reuse funds.
  // Claimed fees are reported as withdrawn (paid to the wallet), so a claiming
  // move may withdraw token X; it still never deposits it.
  if (
    !result.actualAmountXDeposited.isZero() ||
    (options.claimsFees
      ? result.actualAmountXWithdrawn.isNeg()
      : !result.actualAmountXWithdrawn.isZero()) ||
    !result.actualAmountYDeposited.isZero() ||
    result.actualAmountYWithdrawn.isNeg()
  )
    throw new Error(
      "Reposicionamento recusado: não pode comprar tokens nem utilizar capital adicional da carteira.",
    );
}
/** The least a withdrawal of `gross` raw units of this token may deliver to
 * the wallet, for the program's minimum-withdraw check. The SDK simulation
 * reports the amount leaving the pool (gross); a Token-2022 mint with a
 * transfer fee takes its fee on the way, so the wallet (and the program's
 * check) sees the amount net of it. A claimed fee of such a token (the
 * position holds none of it, but trading fees in it were pending) is the
 * case: a minimum set at the gross amount can never be met (DLMM 6003, every
 * attempt). The fee is read at the current epoch and, if the mint's schedule
 * changes at the next one, at the next epoch too; the lower net wins, so a
 * landing across the boundary still passes, and one raw unit less is asked
 * as a rounding margin. A token without a transfer fee keeps the exact gross
 * amount (no slippage is added for it). */
export function withdrawMinimum(
  gross: BN,
  token: { mint: Mint },
  epoch: BN | undefined,
) {
  if (gross.isZero() || !token.mint.tlvData) return gross;
  const fee = getTransferFeeConfig(token.mint);
  if (!fee) return gross;
  const now = new BN(reshapeResidualTransfer(gross, fee, epoch).netRaw);
  const next = new BN(
    reshapeResidualTransfer(gross, fee, epoch!.addn(1)).netRaw,
  );
  // One raw unit less as a rounding margin, in case the program moves the
  // liquidity and the claimed fee as separate transfers (each rounds its own
  // fee up). Never below zero.
  const net = BN.min(now, next);
  return net.isZero() ? net : net.subn(1);
}
type MoveTarget = Pick<
  RangeFollowRule,
  "wallet" | "pool" | "position" | "strategy"
>;
export function manualFollowingRange(snapshot: FollowSnapshot) {
  const range = followingRange(
    { width: snapshot.maxBin - snapshot.minBin + 1, gap: 1 },
    snapshot.activeId,
  );
  if (range.maxBin <= snapshot.maxBin)
    throw new Error(
      "A faixa já está junto ao preço atual. Aguarde o preço subir.",
    );
  return range;
}
type BuildOptions = {
  /** Client the caller already read (created with skipSolWrappingOperation). */
  client?: DlmmClient;
  /** Approved slippage of the move (bounds the active-bin tolerance). */
  slippageBps?: number;
};
export const buildFollowRebalance = (
  rule: RangeFollowRule,
  options: BuildOptions = {},
) => buildRebalance(rule, false, options);
export const buildManualRebalance = (
  target: MoveTarget,
  options: BuildOptions = {},
) => buildRebalance(target, true, options);
/** Active-bin drift a SOL-only move below the price may absorb: up to
 * `maxBins` (two for the manual move; FOLLOW_MAX_TOLERANCE_BINS for the
 * follower, which asks for it by the speed of the market), never more than
 * the landing check of range-follow accepts for the move's slippage, and
 * never so far that the old range could reach the active bin (its
 * withdrawal then stays SOL only). The deposit is relative to the active
 * bin, so a drift shifts the same-width range; reconcile and range-follow
 * accept that landed range. */
export function moveActiveBinSlippage(
  snapshot: Pick<FollowSnapshot, "activeId" | "maxBin" | "binStep">,
  slippageBps = 0,
  maxBins = MAX_MOVE_SLIPPAGE_BINS,
) {
  return Math.max(
    0,
    Math.min(
      maxBins,
      activeBinTolerance(slippageBps, snapshot.binStep),
      snapshot.activeId - snapshot.maxBin - 1,
    ),
  );
}
const MAX_MOVE_SLIPPAGE_BINS = FOLLOW_BASE_TOLERANCE_BINS;
/** The drift an automatic move is signed with, judged on the builder's own
 * read (`snapshot`, whose active bin is the one the transaction carries) for
 * the planned `range`: what the approved slippage asks for (the speed of the
 * market, up to FOLLOW_MAX_TOLERANCE_BINS), bounded by the range it leaves
 * (moveActiveBinSlippage, followLandingTolerance: from two bins beyond
 * in-place no landing reaches the old range's bins, and none ever goes below
 * them). What it adds over the calm market's two bins is granted only where
 * every landing it admits stays on the bin arrays the transaction carries
 * (followCoveredDrift); it is never less than what the calm market signed.
 * Undefined: the slippage was set from a reading where the price was
 * further (followToleranceFromFurther), nothing is signed. */
export function followSignedTolerance(
  snapshot: Pick<FollowSnapshot, "activeId" | "minBin" | "maxBin" | "binStep">,
  outBins: number,
  range: { minBin: number; maxBin: number },
  slippageBps = 0,
  /** The rule (its `solSide`): the snapshot and the range are in its view;
   * the bin arrays the transaction carries are the pool's real ones. */
  side?: SolSide,
) {
  const asked = moveActiveBinSlippage(
    snapshot,
    slippageBps,
    FOLLOW_MAX_TOLERANCE_BINS,
  );
  if (followToleranceFromFurther(asked, outBins)) return undefined;
  const calm = followLandingTolerance(
    moveActiveBinSlippage(snapshot, slippageBps),
    outBins,
  );
  const wide = followLandingTolerance(asked, outBins);
  if (wide <= calm) return calm;
  return Math.max(
    calm,
    followCoveredDrift(
      realRange(side, range),
      realRange(side, { minBin: snapshot.minBin, maxBin: snapshot.maxBin }),
      wide,
    ),
  );
}
/** Times one build of an automatic move takes the plan again from a newer
 * active bin when its reads disagree (each one a simulation of the
 * rebalance: a handful of RPC reads), before it gives up to the retries of
 * range-follow. */
export const FOLLOW_BUILD_REBUILDS = 3;
/** What a rebuild's refusal is: the price moved during the build (retried
 * in the episode of range-follow), never one of the failures that pause. */
const rebuildRefused = (error: unknown) =>
  error instanceof PriceMovedDuringBuild
    ? error
    : new PriceMovedDuringBuild(
        error instanceof Error && error.message
          ? error.message
          : PRICE_MOVED_DURING_BUILD,
        true,
      );
async function buildRebalance(
  target: RangeFollowRule | MoveTarget,
  manual: boolean,
  options: BuildOptions,
) {
  const rule = target as RangeFollowRule;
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
  /** Every check of the move against the position as read, with the price
   * at `activeId`: the client's read first, then each newer active bin a
   * rebuild takes the plan from. */
  // An Auto Grid of a SOL-TOKEN pool judges in its mirrored view
  // (grid-mirror.ts): the rule, the snapshot and the plan are mirrored; the
  // transaction is built on real bins and amounts. `side` is the rule.
  const side = manual ? undefined : rule;
  if (mirrored(side) && client.tokenX.publicKey.toBase58() !== SOL)
    throw new Error(
      "A regra espelhada (SOL-TOKEN) não confere com a pool: o SOL não é o primeiro token.",
    );
  const [viewTokenX, viewTokenY] = viewPair(side, client.tokenX, client.tokenY);
  const judge = (activeId: number) => {
    const snapshot = viewSnapshot(
      side,
      followSnapshot(position.positionData, activeId, client.lbPair.binStep),
    );
    assertRuleQuoteOnly(rule, snapshot, viewTokenY.publicKey.toBase58(), {
      allowRewards: manual,
    });
    if (manual) return snapshot;
    const limitReason = followLimitReason(
      rule,
      binPrice(
        snapshot.activeId,
        snapshot.binStep,
        viewTokenX.mint.decimals,
        viewTokenY.mint.decimals,
      ),
    );
    if (limitReason) throw new Error(limitReason);
    const decision = followDecision(rule, snapshot);
    // Due by the percent, or by the time trigger: its clock has run AND
    // this read still sees the price out (never on the clock alone).
    const byTime = decision === "wait" && followTimeDue(rule, snapshot);
    if (
      (decision !== "move" && !byTime) ||
      // On THIS read: a move by the time trigger, or after one that landed
      // on the range it left, needs the price two bins beyond in-place.
      // (Closer than in-place is the "only up" refusal further down.)
      ((decision === "wait" || decision === "move") &&
        followOutBins(rule, snapshot.activeId) >= 1 &&
        followOutBins(rule, snapshot.activeId) <
          followNeededOutBins(rule, decision !== "move"))
    ) {
      const message =
        "O preço ou a posição mudou. Aguarde uma nova observação.";
      // "wait": same position, the price fell back under the trigger since
      // the observation. Anything else is the position itself.
      throw decision === "wait" || decision === "move"
        ? new PriceMovedDuringBuild(message, true)
        : new Error(message);
    }
    return snapshot;
  };
  let snapshot = judge(client.lbPair.activeId);
  const claim = snapshot.hasEarnings;
  const claimRewards = manual && snapshot.hasRewards;
  // Fresh on-chain bin amounts avoid rounding the UI's token balance into a deposit.
  let rebalance = await RebalancePosition.create({
    program: client.program,
    pairAddress: client.pubkey,
    positionAddress: position.publicKey,
    positionData: position.positionData,
    shouldClaimFee: claim,
    shouldClaimReward: claimRewards,
  });
  let rebuilds = 0;
  for (;;) {
    // The real active bin (the transaction) and the rule's view of it.
    const active = rebalance.lbPair.activeId;
    const at = viewBin(side, active);
    if (at !== snapshot.activeId) {
      // The price moved between two reads of this build. The automatic
      // move takes its plan again from the newer read, every check
      // included, a bounded number of times; the manual one was reviewed
      // with its own read and is built again by the owner.
      if (manual || rebuilds >= FOLLOW_BUILD_REBUILDS)
        throw new PriceMovedDuringBuild(PRICE_MOVED_DURING_BUILD);
      rebuilds++;
      try {
        snapshot = judge(active);
      } catch (error) {
        // The newer read no longer allows the move (the price back in the
        // range or under the trigger, a limit, the position as read now):
        // still the price moving under one build, as before rebuilds
        // existed. Never a failure counted toward the pause; the next
        // observation decides on a read of its own.
        throw rebuildRefused(error);
      }
    }
    // An automatic move shifts the range (followingRange) or, with the
    // modo expander, widens it up to the price keeping its bottom
    // (followMovePlan; without the expander exactly followingRange).
    const plan = manual ? undefined : followMovePlan(rule, at);
    if (plan?.kind === "stop")
      // The observation pauses the follower before building (range-follow):
      // never signed, never a move.
      throw new RefusalError("market", followExpanderStopText(plan.maxBins));
    const expand = plan?.kind === "expand";
    const range = manual
      ? manualFollowingRange(snapshot)
      : plan && plan.kind === "expand"
        ? { minBin: plan.minBin, maxBin: plan.maxBin }
        : followingRange(rule, at);
    // An automatic move only ever takes the range up (the manual one checks
    // it in manualFollowingRange); an expansion also keeps its bottom.
    const notAbove = manual
      ? undefined
      : followPlanRefusal(
          { kind: expand ? "expand" : "shift", ...range },
          snapshot,
        );
    if (notAbove)
      throw rebuilds > 0
        ? rebuildRefused(new RefusalError("market", notAbove))
        : new RefusalError("market", notAbove);
    // The shift floor (FOLLOW_MIN_SHIFT_BINS) on the plan of THIS read: a
    // price that fell back is a price race, never a refusal that counts
    // toward a pause (the judge above already refuses it; kept as the last
    // check on the range actually built).
    if (!manual && !followShiftEnough(range, snapshot))
      throw new PriceMovedDuringBuild(
        "O preço recuou durante a montagem: o topo da faixa nova não ficaria 3 bins acima do atual. Aguarde uma nova observação.",
        true,
      );
    const [x, y] = rebalance.totalAmounts();
    const [feeX, feeY] = rebalance.totalFeeAmounts();
    // The token and SOL of the position (Y is the token in SOL-TOKEN).
    const [token, sol] = viewPair(side, x, y);
    const [, feeSol] = viewPair(side, feeX, feeY);
    if (
      !token.isZero() ||
      sol.isZero() ||
      (!claim && rebalance.totalFeeAmounts().some((v) => !v.isZero())) ||
      (!claimRewards && rebalance.totalRewardAmounts().some((v) => !v.isZero()))
    )
      throw new Error("A posição já negociou ou não possui SOL.");
    // The range in real bins (the plan above is in the rule's view).
    const realBins = viewRange(side, range);
    const deposits = (
      headroomEdge(manual ? undefined : rule)
        ? headroomDeposits
        : reshapeDeposits
    )(realBins, active, client.lbPair.binStep, x, y, followStrategy(rule));
    const response = await client.simulateRebalancePosition(
      position.publicKey,
      position.positionData,
      claim,
      claimRewards,
      deposits,
      [
        {
          minBinId: new BN(position.positionData.lowerBinId),
          maxBinId: new BN(position.positionData.upperBinId),
          bps: new BN(10000),
        },
      ],
    );
    if (response.rebalancePosition.lbPair.activeId !== active) {
      // The transaction would carry the newer active bin: never signed
      // with a plan of an older one. Taken again from it (above).
      rebalance = response.rebalancePosition;
      continue;
    }
    // In the rule's view: the token never deposited, SOL never added.
    const sim = response.simulationResult;
    const [depositedToken, depositedSol] = viewPair(
      side,
      sim.actualAmountXDeposited,
      sim.actualAmountYDeposited,
    );
    const [withdrawnToken, withdrawnSol] = viewPair(
      side,
      sim.actualAmountXWithdrawn,
      sim.actualAmountYWithdrawn,
    );
    assertSelfFunded(
      {
        actualAmountXDeposited: depositedToken,
        actualAmountXWithdrawn: withdrawnToken,
        actualAmountYDeposited: depositedSol,
        actualAmountYWithdrawn: withdrawnSol,
      },
      { claimsFees: claim },
    );
    // A wider position account costs rent (the program reallocates it in
    // the rebalance, paid by the wallet): known before signing, for the
    // daily budget. An expansion whose cost the simulation does not tell
    // is not built.
    let positionRentSol: number | undefined;
    if (expand) {
      const rent = (response.simulationResult as { rentalCostLamports?: BN })
        .rentalCostLamports;
      if (!BN.isBN(rent) || rent.isNeg())
        throw new Error(
          "Não foi possível estimar o aluguel do alargamento da posição.",
        );
      positionRentSol = rent.toNumber() / 1e9;
    }
    // Withdrawn Y includes claimed SOL fees; only the liquidity part must be
    // redeposited for the move to be meaningful.
    if (withdrawnSol.gte(claim ? sol.add(feeSol) : sol))
      throw new Error(
        "O valor é pequeno demais para reposicionar neste preset.",
      );
    // The move fires while the price rises: with zero tolerance one bin of
    // drift fails it. Amounts stay exact (slippage 0%).
    // An automatic move is signed with no more drift than leaves its worst
    // landing above the range it leaves, judged on the builder's own read
    // (the observation that asked for it may have seen the price further).
    const signed = manual
      ? moveActiveBinSlippage(snapshot, options.slippageBps)
      : followSignedTolerance(
          snapshot,
          // A partial expansion puts its top below where a shift would:
          // its landing is bounded by how far that top rises.
          expand ? range.maxBin - snapshot.maxBin : followOutBins(rule, at),
          range,
          options.slippageBps,
          rule,
        );
    if (signed === undefined)
      throw new PriceMovedDuringBuild(PRICE_MOVED_DURING_BUILD);
    // rebalancePosition derives the program's minimum withdrawals from the
    // simulated withdrawn amounts (slippage 0: exactly them). A fee token's
    // claimed fees reach the wallet net of its transfer fee: hand it that.
    const epoch = client.clock?.epoch;
    const minimumX = withdrawMinimum(
      response.simulationResult.actualAmountXWithdrawn,
      client.tokenX,
      epoch,
    );
    const minimumY = withdrawMinimum(
      response.simulationResult.actualAmountYWithdrawn,
      client.tokenY,
      epoch,
    );
    noteMark("follow-rebalance-minimums", {
      position: position.publicKey.toBase58(),
      pool: rule.pool,
      claim,
      active,
      range,
      maxActiveBinSlippage: signed,
      withdrawnXRaw:
        response.simulationResult.actualAmountXWithdrawn.toString(),
      withdrawnYRaw:
        response.simulationResult.actualAmountYWithdrawn.toString(),
      minWithdrawXRaw: minimumX.toString(),
      minWithdrawYRaw: minimumY.toString(),
      maxDepositXRaw:
        response.simulationResult.actualAmountXDeposited.toString(),
      maxDepositYRaw:
        response.simulationResult.actualAmountYDeposited.toString(),
      epoch: epoch?.toString(),
    });
    const instructions = await buildCheckedMove(
      client,
      position.positionData,
      {
        ...response,
        simulationResult: {
          ...response.simulationResult,
          actualAmountXWithdrawn: minimumX,
          actualAmountYWithdrawn: minimumY,
        },
      },
      new BN(signed),
      new PublicKey(rule.wallet),
      0,
    );
    // Accounts can be initialized separately; removing and redepositing liquidity
    // must always stay in the same final atomic transaction.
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
      // Real bins (the operation's); `view` is the rule's own.
      range: realBins,
      view: { active: at, range },
      active,
      previousMinBin: position.positionData.lowerBinId,
      previousMaxBin: position.positionData.upperBinId,
      // Nothing is created (above); the SDK's simulation also reports the
      // bitmap extension's rent for a pool that never needs it.
      rentEstimateSol: 0,
      binArrayCount: 0,
      bitmapExtensionCostSol: 0,
      claimsEarnings: claim,
      // The fees it collects to the wallet (the position's, read once):
      // told with the move (claimed-fees.ts).
      ...(claim
        ? { claimedFees: { x: feeX.toString(), y: feeY.toString() } }
        : {}),
      maxActiveBinSlippage: signed,
      ...(expand ? { expand: true as const, positionRentSol } : {}),
    };
  }
}
