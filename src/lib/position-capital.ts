import { positionMetrics } from "./position-monitor";
import { quoteOfPool } from "./quote";
import type { Position } from "./types";

/** "Meu capital" of an open position: the whole sum the owner holds in it, the
 * same one the Telegram list header shows (telegram-format.ts totalsLine,
 * "placed + PnL"): what is in the pool now (liquidity) + the fees still
 * pending + the fees already collected + whatever else already went back to
 * the wallet (withdrawals, leftovers), valued exactly as the PnL values them.
 * By construction `total - placed = pnl` in the unit shown, so the figure says
 * at a glance how far above or below what was put in the position stands.
 * Pure: no I/O, no clock. World: both. */

export type CardUnit = "sol" | "usd";

export type PositionCapital = {
  unit: CardUnit;
  /** The whole sum. With `complete` false it is only pool + pending fees. */
  total: number;
  /** True when the PnL base is there: the sum also carries what already left
   * the position (collected fees, withdrawals), and `total - placed = pnl`. */
  complete: boolean;
  /** What was put in (the PnL base), in `unit`. Set with `complete`. */
  placed?: number;
  /** The position's PnL in `unit` (the very figure of the PnL field). */
  pnl?: number;
  /** In the pool now (liquidity). */
  pool?: number;
  /** Fees accrued in the pool, not yet collected. */
  pending?: number;
  /** Fees already collected to the wallet. */
  claimed?: number;
  /** The rest of the sum: leftovers/withdrawals already returned to the
   * wallet, pending rewards, and the price-of-the-day effect of valuing past
   * flows. With `claimed` unknown it also holds the collected fees. */
  other?: number;
};

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The SOL price (US$) the dollars of the SOL world were converted with. The
 * PnL in dollars IS the SOL PnL times that price (position-pnl.ts usdOfSol),
 * so the ratio of the two is the price itself, whatever the size of the
 * position. A flat PnL cannot give it: the USD value over the SOL value of the
 * pool (the same price, valueSol = principal / price) and then of the fees
 * stand in. */
export function solPriceOf(p: Position, valueSol?: number, feesSol?: number) {
  const pnl = p.pnl;
  if (pnl && known(pnl.usd) && known(pnl.sol) && Math.abs(pnl.sol) > 1e-6)
    return pnl.usd / pnl.sol;
  if (known(p.valueUsd) && known(valueSol) && valueSol > 0 && p.valueUsd > 0)
    return p.valueUsd / valueSol;
  if (known(p.feesUsd) && known(feesSol) && feesSol > 0 && p.feesUsd > 0)
    return p.feesUsd / feesSol;
  return undefined;
}

/** The PnL of an open position split in what the fees made (pending + already
 * collected) and the rest, the liquidity (price moves, rebalances), the words
 * of the closed PnL card ("TAXAS · LIQUIDEZ"). Only when the sum is whole and
 * both fee parts are known (otherwise the collected fees hide in `other` and
 * the split would lie); never over an "Entrada", whose base is not the
 * deposits. `fees + liquidity = pnl`. */
export function pnlSplit(
  capital: PositionCapital | undefined,
  entryApplied = false,
): { fees: number; liquidity: number } | undefined {
  if (
    entryApplied ||
    !capital?.complete ||
    !known(capital.pnl) ||
    !known(capital.pending) ||
    !known(capital.claimed)
  )
    return undefined;
  const fees = capital.pending + capital.claimed;
  return { fees, liquidity: capital.pnl - fees };
}

/** The capital of `position` in `unit`, or undefined when not even the pool
 * value is known. A dollar-world position only has US$. */
export function positionCapital(
  position: Position,
  unit: CardUnit,
): PositionCapital | undefined {
  const dollar = (position.quote ?? quoteOfPool(position.pool)) === "USDC";
  if (dollar && unit === "sol") return undefined;
  const m = positionMetrics(position);
  const pnl = position.pnl;
  const usable = !!pnl && pnl.status !== "unavailable";
  const accounting = position.accounting;
  const price = dollar
    ? undefined
    : solPriceOf(position, m.valueSol, m.feesSol);

  let pool: number | undefined;
  let pending: number | undefined;
  let claimed: number | undefined;
  let placed: number | undefined;
  let profit: number | undefined;
  if (unit === "sol") {
    pool = m.valueSol;
    pending = m.feesSol;
    claimed = accounting?.claimedSol;
    if (
      usable &&
      known(pnl.sol) &&
      known(pnl.depositsSol) &&
      pnl.depositsSol > 0
    ) {
      placed = pnl.depositsSol;
      profit = pnl.sol;
    }
  } else {
    pool = position.valueUsd;
    pending = position.feesUsd;
    if (dollar) {
      claimed = accounting?.claimedUsd;
      if (
        usable &&
        known(pnl.usd) &&
        known(pnl.depositsUsd) &&
        pnl.depositsUsd > 0
      ) {
        placed = pnl.depositsUsd;
        profit = pnl.usd;
      }
    } else if (
      usable &&
      known(price) &&
      known(pnl.usd) &&
      known(pnl.sol) &&
      known(pnl.depositsSol) &&
      pnl.depositsSol > 0
    ) {
      // The SOL result in dollars (pnl.usd = pnl.sol x the SOL price now), so
      // what was put in is the SOL base at that same price.
      placed = pnl.depositsSol * price;
      profit = pnl.usd;
      claimed = known(accounting?.claimedSol)
        ? accounting.claimedSol * price
        : undefined;
    } else if (
      usable &&
      !known(pnl.sol) &&
      known(pnl.usd) &&
      known(pnl.depositsUsd) &&
      pnl.depositsUsd > 0
    ) {
      // No SOL result: the PnL is the real-dollar one, with its own base.
      placed = pnl.depositsUsd;
      profit = pnl.usd;
      claimed = accounting?.claimedUsd;
    }
  }

  if (placed !== undefined && profit !== undefined) {
    const total = placed + profit;
    const parts = [pool, pending].every(known);
    const other = !parts
      ? undefined
      : known(claimed)
        ? total - pool! - pending! - claimed
        : total - pool! - pending!;
    return {
      unit,
      total,
      complete: true,
      placed,
      pnl: profit,
      pool,
      pending,
      claimed: known(claimed) ? claimed : undefined,
      other,
    };
  }
  // No base: the sum of what is in the pool and its pending fees.
  if (!known(pool)) return undefined;
  return {
    unit,
    total: pool + (known(pending) ? pending : 0),
    complete: false,
    pool,
    pending: known(pending) ? pending : undefined,
  };
}

/** The sum of the cards' "Valor agora" (positionCapital) over `positions`,
 * so the summary band and the cards are the same figures to the cent: the
 * total, what was put in (only when every position has its base) and the
 * PnL split (only when every position has one). Undefined with no position
 * to sum. */
export function capitalSum(
  positions: readonly Position[],
  unit: CardUnit,
):
  | {
      total: number;
      placed?: number;
      complete: boolean;
      count: number;
      split?: { fees: number; liquidity: number };
    }
  | undefined {
  let total = 0,
    placed = 0,
    fees = 0,
    liquidity = 0,
    count = 0,
    complete = true,
    whole = true;
  for (const position of positions) {
    const capital = positionCapital(position, unit);
    if (!capital) {
      complete = false;
      whole = false;
      continue;
    }
    count += 1;
    total += capital.total;
    if (capital.complete && known(capital.placed)) placed += capital.placed;
    else complete = false;
    const split = pnlSplit(capital, position.entry?.status === "applied");
    if (split) {
      fees += split.fees;
      liquidity += split.liquidity;
    } else whole = false;
  }
  if (!count) return undefined;
  return {
    total,
    complete,
    count,
    ...(complete ? { placed } : {}),
    ...(whole ? { split: { fees, liquidity } } : {}),
  };
}
