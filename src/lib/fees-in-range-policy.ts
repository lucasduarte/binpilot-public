import Decimal from "decimal.js";
import {
  FEES_ABOVE_DUST_LAMPORTS,
  feesAboveKeeps,
  pendingFeesValue,
} from "./fees-above-policy";
import {
  FEES_IN_RANGE_COST_MULTIPLE,
  feesInRangeLamports,
  type FeesInRangeEstimate,
} from "./fees-in-range";
import { exitNetworkFeeLamports } from "./realizable-pnl";
import { SOL } from "./tokens";
import type { Position } from "./types";

/** "Coletar taxas na faixa a partir de X" (fees-in-range.ts): the pure
 * decisions of the engine. When a claim is due, what it would sell and what
 * it costs; the 🔒 list is read as taxas ao sair por cima reads it
 * (feesAboveKeeps). The service is fees-above.ts. */

export type FeesInRangeVerdict = {
  /** `due`: in the range, the fees this rule's wallet owns at or above X. */
  why: "due" | "below" | "out-of-range" | "not-sol" | "not-owner";
  valueSol?: number;
};
export function feesInRangeVerdict(
  position: Pick<
    Position,
    | "pool"
    | "minBin"
    | "maxBin"
    | "activeId"
    | "feeX"
    | "feeY"
    | "feesOwnedByWallet"
    | "rewards"
  >,
  minSol: string,
): FeesInRangeVerdict {
  const { pool } = position;
  if (pool.y.mint !== SOL || pool.x.mint === SOL) return { why: "not-sol" };
  if (
    position.activeId < position.minBin ||
    position.activeId > position.maxBin
  )
    return { why: "out-of-range" };
  if (position.feesOwnedByWallet === false) return { why: "not-owner" };
  let value: Decimal | undefined;
  try {
    value = pendingFeesValue(position);
  } catch {
    /* an unreadable amount is not a fee */
  }
  if (!value) return { why: "below" };
  const valueSol = value.toNumber();
  return value.mul(1e9).gte(feesInRangeLamports(minSol).toString())
    ? { why: "due", valueSol }
    : { why: "below", valueSol };
}

export type FeesInRangeSale = {
  mint: string;
  amountAtomic: string;
  /** Its value at the pool price. */
  referenceLamports: bigint;
};
/** What a claim of this position now brings that would be sold
 * (feesAboveSplit's rule): the pool's token, fees and rewards in it, unless
 * it is on the 🔒 list or worth less than the dust; a reward in a third
 * token is one more sale, of a value nobody can state without asking. */
export function feesInRangeSales(
  position: Pick<Position, "pool" | "feeX" | "rewards">,
  keepMints: readonly string[],
) {
  const { pool } = position;
  let amount = new Decimal(position.feeX || "0");
  const others = new Set<string>();
  for (const reward of position.rewards || []) {
    const pending = new Decimal(reward.amount || "0");
    if (!pending.isFinite() || pending.lte(0) || reward.mint === SOL) continue;
    if (reward.mint === pool.x.mint) amount = amount.plus(pending);
    else if (!feesAboveKeeps(keepMints, reward.mint)) others.add(reward.mint);
  }
  if (!amount.isFinite() || amount.lt(0))
    throw new Error("Taxas pendentes ilegíveis.");
  const atomic = amount
    .mul(new Decimal(10).pow(pool.x.decimals))
    .toDecimalPlaces(0, Decimal.ROUND_DOWN);
  const reference = amount
    .mul(new Decimal(pool.price || 0))
    .mul(1e9)
    .toDecimalPlaces(0, Decimal.ROUND_DOWN);
  const token: FeesInRangeSale | undefined =
    atomic.gt(0) &&
    reference.isFinite() &&
    !feesAboveKeeps(keepMints, pool.x.mint) &&
    reference.gte(FEES_ABOVE_DUST_LAMPORTS.toString())
      ? {
          mint: pool.x.mint,
          amountAtomic: atomic.toFixed(0),
          referenceLamports: BigInt(reference.toFixed(0)),
        }
      : undefined;
  return { token, sales: (token ? 1 : 0) + others.size };
}

/** One claim of this position and `sales` sales, in lamports: the exit's
 * own estimate (exitNetworkFeeLamports: one claim transaction per 70 bins
 * with the priority fee ceiling and the tip, one transaction per sale). */
export const feesInRangeNetworkLamports = (
  position: Pick<Position, "minBin" | "maxBin">,
  sales: number,
  priorityFeeLamports: number,
  tipLamports: number,
) => exitNetworkFeeLamports(position, sales, priorityFeeLamports, tipLamports);

/** What the setting shows and enforces. */
export function feesInRangeEstimate(
  position: Pick<Position, "pool" | "minBin" | "maxBin" | "rewards">,
  input: {
    priorityFeeLamports: number;
    tipLamports: number;
    keepMints?: readonly string[];
  },
): FeesInRangeEstimate {
  const keep = input.keepMints ?? [];
  const others = new Set(
    (position.rewards || [])
      .filter(
        (reward) =>
          reward.mint !== SOL &&
          reward.mint !== position.pool.x.mint &&
          !feesAboveKeeps(keep, reward.mint) &&
          Number(reward.amount) > 0,
      )
      .map((reward) => reward.mint),
  );
  const sales =
    (feesAboveKeeps(keep, position.pool.x.mint) ? 0 : 1) + others.size;
  const costLamports = feesInRangeNetworkLamports(
    position,
    sales,
    input.priorityFeeLamports,
    input.tipLamports,
  );
  return {
    costLamports,
    minimumLamports: costLamports * FEES_IN_RANGE_COST_MULTIPLE,
    multiple: FEES_IN_RANGE_COST_MULTIPLE,
  };
}
