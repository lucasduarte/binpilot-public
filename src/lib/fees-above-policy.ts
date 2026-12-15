import Decimal from "decimal.js";
import { liveSignature } from "./operation-state";
import { SOL } from "./tokens";
import type { FeesAboveRule, Operation, Position } from "./types";

/** "Taxas ao sair por cima": when a SOL-only position is left behind by the
 * price (out of range above), its pending fees and rewards are collected and
 * what came in token is sold for SOL, so they are realized while the token
 * is high. Pure decisions and markers; the service is fees-above.ts. */

/** How the audit trail and the notices name this automation. */
export const FEES_ABOVE_ORIGIN = "taxas ao sair por cima";
/** Pending fees below this are left to accrue: a collection is a
 * transaction and a swap, and neither is worth paying for cents. */
export const FEES_ABOVE_FLOOR_LAMPORTS = 5_000_000n;
/** A collected token worth less than this at the pool price is not sold
 * (the manual "Coletar + vender" rule: below the sale's own cost). */
export const FEES_ABOVE_DUST_LAMPORTS = 500_000n;
/** Between two collections of one position, whatever a read says: fees only
 * accrue in range, so a second one this soon would be a stale read. */
export const FEES_ABOVE_COOLDOWN_MS = 10 * 60_000;
/** A failed collection is tried again after 5, 10, 20… minutes, up to 6 h. */
export const FEES_ABOVE_RETRY_MS = 5 * 60_000;
export const FEES_ABOVE_RETRY_MAX_MS = 6 * 60 * 60_000;
export const feesAboveRetryMs = (failures: number) =>
  Math.min(
    FEES_ABOVE_RETRY_MAX_MS,
    FEES_ABOVE_RETRY_MS * 2 ** Math.max(0, Math.min(failures, 12) - 1),
  );

export const feesAboveId = (wallet: string, position: string) =>
  `${wallet}:${position}`;
/** The rule of this position is on. */
export const feesAboveOn = (
  rules: readonly Pick<FeesAboveRule, "position" | "enabled" | "endedAt">[],
  position: string,
) =>
  rules.some(
    (rule) => rule.position === position && rule.enabled && !rule.endedAt,
  );
/** An operation this automation signs to bring tokens to sell: its claim
 * (an ordinary "Coletar"), or the withdrawal of a step of the TP em escada
 * (an ordinary "Retirar" of part of the liquidity, tp-ladder.ts). Both are
 * one round of signatures, never renewed, held by the global pause, settled
 * and sold by their rule, their token held from the sweeps until then. */
export const isFeesAboveClaim = (op: Pick<Operation, "input" | "details">) =>
  (op.input.action === "claim" &&
    !op.input.zapOut &&
    op.details.feesAbove === true) ||
  isTpLadderWithdrawal(op) ||
  isFeesReinvestDeposit(op);
/** The deposit that puts back into the position what a claim of "coletar
 * na faixa" brought, when its reinvest is on: an ordinary "Adicionar" of
 * this automation. Like its claim: one round of signatures, never renewed,
 * held by the global pause, settled by its rule. It brings nothing to sell. */
export const isFeesReinvestDeposit = (
  op: Pick<Operation, "input" | "details">,
) =>
  op.input.action === "add" &&
  !op.input.zapOut &&
  op.details.feesAbove === true &&
  op.details.feesReinvest === true;
/** The withdrawal of a step of the TP em escada. */
export const isTpLadderWithdrawal = (
  op: Pick<Operation, "input" | "details">,
) =>
  op.input.action === "remove" &&
  !op.input.zapOut &&
  op.details.feesAbove === true &&
  Number.isSafeInteger(op.details.tpLadderStep);
/** The sale of what one operation of this automation brought to the wallet
 * (its claim, or a move of the follower): no transaction of its own, only
 * the conversion, sized from that operation's receipts when it was created
 * and sold on the ladder like the tokens of an exit. */
export const isFeesAboveSale = (op: Pick<Operation, "input" | "details">) =>
  op.input.action === "claim" &&
  !!op.input.zapOut &&
  typeof op.details.feesAboveSource === "string" &&
  !!op.details.feesAboveSource;
/** A transaction of the operation was SENT and may still land. Bytes the
 * vault signed and never sent cannot: a cancel keeps them from leaving. */
export const sentAndLive = (
  op: Pick<Operation, "steps" | "previousAttempts">,
) =>
  [...op.steps, ...(op.previousAttempts || [])].some(
    (step) => !!step.submittedAt && liveSignature(step),
  );
/** One sale per source operation, ever: the id is the lock. */
export const feesAboveSaleId = (sourceId: string) => `${sourceId}:fees`;
/** An operation whose receipts may size a sale: this automation's claim,
 * the withdrawal of a step of its TP em escada, or a move of the follower
 * (it collects the fees in its own transaction). */
export const feesAboveSource = (
  op: Pick<Operation, "input" | "details">,
): "collect" | "ladder" | "move" | undefined =>
  isTpLadderWithdrawal(op)
    ? "ladder"
    : isFeesReinvestDeposit(op)
      ? undefined
      : isFeesAboveClaim(op)
        ? "collect"
        : op.input.action === "reposition" &&
            !!op.input.followRuleId &&
            !op.input.manualReposition
          ? "move"
          : undefined;

export type FeesAboveVerdict = {
  /** `due`: out of range above, SOL only, fees at or above the floor. */
  why:
    | "due"
    | "in-range"
    | "below"
    | "holds-token"
    | "not-sol"
    | "not-owner"
    | "below-floor";
  /** Pending fees and rewards that can be valued at the pool price, in SOL
   * (a reward in a third token counts as zero: it is collected and sold
   * with the rest, but never opens a collection alone). */
  valueSol?: number;
};
/** Whether this position's pending fees are to be collected now. */
export function feesAboveVerdict(
  position: Pick<
    Position,
    | "pool"
    | "minBin"
    | "maxBin"
    | "activeId"
    | "amountX"
    | "feeX"
    | "feeY"
    | "feesOwnedByWallet"
    | "rewards"
  >,
  floorLamports: bigint = FEES_ABOVE_FLOOR_LAMPORTS,
): FeesAboveVerdict {
  const { pool } = position;
  if (pool.y.mint !== SOL || pool.x.mint === SOL) return { why: "not-sol" };
  if (position.activeId < position.minBin) return { why: "below" };
  if (position.activeId <= position.maxBin) return { why: "in-range" };
  // Above the range the liquidity is all SOL; anything else is not the
  // case this automation is for (as the follower: less than one atomic unit
  // of token is residue of the share arithmetic).
  const amount = (value: string) => {
    const parsed = new Decimal(value || "0");
    return parsed.isFinite() && parsed.gte(0) ? parsed : undefined;
  };
  const held = amount(position.amountX);
  if (!held || held.mul(new Decimal(10).pow(pool.x.decimals)).gte(1))
    return { why: "holds-token" };
  if (position.feesOwnedByWallet === false) return { why: "not-owner" };
  const value = pendingFeesValue(position);
  if (!value) return { why: "below-floor" };
  const valueSol = value.toNumber();
  return value.mul(1e9).gte(floorLamports.toString())
    ? { why: "due", valueSol }
    : { why: "below-floor", valueSol };
}
/** The position's pending fees and rewards at the pool price, in SOL: both
 * fees, and the rewards in SOL or in the pool's token (a reward in a third
 * token counts as zero). Undefined when the fees or the price are negative
 * or not finite; a malformed amount throws. Shared with "coletar na faixa"
 * (fees-in-range.ts). */
export function pendingFeesValue(
  position: Pick<Position, "pool" | "feeX" | "feeY" | "rewards">,
) {
  const { pool } = position;
  const amount = (value: string) => {
    const parsed = new Decimal(value || "0");
    return parsed.isFinite() && parsed.gte(0) ? parsed : undefined;
  };
  const feeX = amount(position.feeX),
    feeY = amount(position.feeY);
  const price = new Decimal(pool.price || 0);
  if (!feeX || !feeY || !price.isFinite() || price.lt(0)) return undefined;
  let value = feeY.plus(feeX.mul(price));
  for (const reward of position.rewards || []) {
    const pending = amount(reward.amount);
    if (!pending) continue;
    if (reward.mint === SOL) value = value.plus(pending);
    else if (reward.mint === pool.x.mint)
      value = value.plus(pending.mul(price));
  }
  return value;
}

/** THE reading of the owner's "🔒 Não vender" list for this automation: a
 * token on it is collected and kept, never sold (when the sale is created
 * and again before every attempt of it). */
export const feesAboveKeeps = (keepMints: readonly string[], mint: string) =>
  keepMints.includes(mint);
/** What a follower move may plausibly bring in fees, in token units: twice
 * the pending fees this rule last saw, or a tenth of the position's SOL at
 * the pool price (fees of a pass through the range no read saw), whichever
 * is larger. A move never returns token capital of a SOL-only position; a
 * receipt showing more than this is not sold. Undefined: nothing to judge
 * it by. */
export const FEES_ABOVE_MOVE_FEES_FACTOR = 2;
export const FEES_ABOVE_MOVE_CAPITAL_BPS = 1000;
export function feesAboveMoveCeiling(input: {
  seenFeeX?: string;
  capitalSol?: string;
  priceSol?: number;
}) {
  const bounds: Decimal[] = [];
  try {
    if (input.seenFeeX !== undefined) {
      const seen = new Decimal(input.seenFeeX);
      if (seen.isFinite() && seen.gte(0))
        bounds.push(seen.mul(FEES_ABOVE_MOVE_FEES_FACTOR));
    }
    if (input.capitalSol !== undefined && input.priceSol) {
      const capital = new Decimal(input.capitalSol);
      const price = new Decimal(input.priceSol);
      if (
        capital.isFinite() &&
        capital.gt(0) &&
        price.isFinite() &&
        price.gt(0)
      )
        bounds.push(
          capital.mul(FEES_ABOVE_MOVE_CAPITAL_BPS).div(10_000).div(price),
        );
    }
  } catch {
    return undefined;
  }
  return bounds.length ? Decimal.max(...bounds) : undefined;
}
export type FeesAboveToken = { mint: string; amount: string; decimals: number };
/** What of a collection is sold and what stays, and why. THE one place the
 * owner's "🔒 Não vender" list is consulted for this automation: a token on
 * it is collected and kept. */
export function feesAboveSplit(
  tokens: FeesAboveToken[],
  context: {
    keepMints: readonly string[];
    /** The pool's token and its price in SOL, when a read gave them: only
     * that token can be valued without asking Jupiter. */
    priced?: { mint: string; priceSol: number };
    dustLamports?: bigint;
  },
) {
  const dust = context.dustLamports ?? FEES_ABOVE_DUST_LAMPORTS;
  const sell: FeesAboveToken[] = [];
  const kept: (FeesAboveToken & { why: "marcado" | "valor pequeno" })[] = [];
  for (const token of tokens) {
    if (feesAboveKeeps(context.keepMints, token.mint)) {
      kept.push({ ...token, why: "marcado" });
      continue;
    }
    const price =
      context.priced?.mint === token.mint ? context.priced.priceSol : undefined;
    if (
      price !== undefined &&
      Number.isFinite(price) &&
      new Decimal(token.amount).mul(price).mul(1e9).lt(dust.toString())
    ) {
      kept.push({ ...token, why: "valor pequeno" });
      continue;
    }
    sell.push(token);
  }
  return { sell, kept };
}
