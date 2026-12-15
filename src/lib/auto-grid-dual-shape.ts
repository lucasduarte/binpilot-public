import BN from "bn.js";
import type { RebalanceWithDeposit } from "@meteora-ag/dlmm";
import { reshapeDeposits } from "./position-reshape";
import { dualStrategyOf, type DualShape } from "./auto-grid-dual-policy";

/** The deposits of the Auto Grid dual's band for the amounts it holds: the
 * ONE shape of the settings on both sides, the token X over the bins above
 * the active bin and the token Y over the bins from it downwards, each with
 * EXACTLY the amount it has (the SDK's two-sided parameters give every side
 * its own base and slope, so a side never borrows from the other and nothing
 * is swapped). The shape math is `reshapeDeposits` of the Auto Grid's
 * reshape, which the opening, the rebalance and the move all share; the
 * Bid-Ask + Spot split is its `bidaskPercent` (50 = the repo's 50/50).
 * An amount of zero on a side leaves that side EMPTY (the bins stay in the
 * band, with nothing in them). */
export function dualDeposits(
  range: { minBin: number; maxBin: number },
  active: number,
  binStep: number,
  x: BN,
  y: BN,
  shape: DualShape,
): RebalanceWithDeposit[] {
  return reshapeDeposits(
    range,
    active,
    binStep,
    x,
    y,
    dualStrategyOf(shape),
    shape.kind === "mix" ? shape.bidaskPercent : undefined,
  );
}

/** A deposit's leftover in the wallet may not pass this share of the token it
 * moves (0.1%), or two raw units a bin (the share arithmetic's rounding). */
export const DUAL_LEFTOVER_MAX_BPS = 10;
export function dualLeftoverTooBig(
  leftoverRaw: BN,
  totalRaw: BN,
  bins: number,
) {
  if (leftoverRaw.isNeg()) return true;
  const allowed = BN.max(
    totalRaw.muln(DUAL_LEFTOVER_MAX_BPS).divn(10_000),
    new BN(bins * 2),
  );
  return leftoverRaw.gt(allowed);
}
