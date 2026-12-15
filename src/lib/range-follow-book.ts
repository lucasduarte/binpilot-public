import { ruleQuote, toQuoteAtomic, type Quote } from "./quote";
import { list } from "./store";
import { type FollowSnapshot } from "./range-follow-policy";
import {
  bookOwnerDeposit,
  emptyBook,
  observeBook,
  payTransactionIn,
  type AutoGridState,
} from "./auto-grid-policy";
import Decimal from "decimal.js";
import { viewPair, type SolSide } from "./grid-mirror";
import type { Operation, RangeFollowRule } from "./types";
import {
  SOL_USD_MISSING_LANDED,
  SOL_USD_RETRY_MS,
  verifiedSolUsd,
} from "./range-follow-fees";
import { retryFailure } from "./range-follow";
import { followPaidLamports } from "./range-follow-notices";
import { type Job, stamp } from "./range-follow-state";

/** A rebalance of the grid landed: the position redistributed what the
 * book last saw, less the rounding remainder the operation sent to the
 * wallet (its `details`: not a trade). From that, the observation of the
 * landed position books the pool's trades since (as on any tick). */
export function gridAfterReshape(
  grid: AutoGridState,
  op: Operation,
  snapshot: FollowSnapshot,
  /** The rule's side: a SOL-TOKEN Auto Grid books in the mirrored view
   * (grid-mirror.ts), the token is the operation's real Y. */
  side?: SolSide,
): AutoGridState {
  if (grid.bookStoppedAt) return grid;
  const raw = (value: unknown, decimals: unknown) =>
    new Decimal(String(value ?? "0") || "0").mul(
      new Decimal(10).pow(Number(decimals ?? 0) || 0),
    );
  const [remainderToken, remainderSol] = viewPair(
    side,
    raw(op.details.remainderX, op.details.decimalsX),
    raw(op.details.remainderY, op.details.decimalsY),
  );
  const base = {
    ...grid.book,
    tokens: Decimal.max(
      0,
      new Decimal(grid.book.tokens).minus(remainderToken),
    ).toFixed(0),
    sol: Decimal.max(0, new Decimal(grid.book.sol).minus(remainderSol)).toFixed(
      0,
    ),
  };
  return gridObserved(
    { ...grid, book: base },
    snapshot.amountX,
    snapshot.amountY,
    gridDust(snapshot),
  );
}
/** A rebuild above the top landed: all SOL right after it, as much as the
 * landed liquidity is worth above its range (exitSol: a bin's value does
 * not depend on the path), then the trades since are booked. */
export function gridAfterRebuild(
  grid: AutoGridState,
  exitSol: string,
  snapshot: FollowSnapshot,
): AutoGridState {
  if (grid.bookStoppedAt) return grid;
  return gridObserved(
    { ...grid, book: { ...grid.book, tokens: "0", sol: exitSol } },
    snapshot.amountX,
    snapshot.amountY,
    gridDust(snapshot),
  );
}
/** An Auto Grid's book and first cycle when its opening is seen landing:
 * the opening deposited SOL only, worth what the landed liquidity is worth
 * above its range (exitSol: a bin's value does not depend on the path).
 * From that, the observation books what the pool already bought before
 * this read, at what it cost; never as token at no cost. */
export function gridStarted(
  grid: AutoGridState,
  exitSol: string,
  snapshot: FollowSnapshot,
): AutoGridState {
  const base: AutoGridState = {
    ...grid,
    bookStoppedAt: undefined,
    book: emptyBook("0", exitSol),
    cycle: { startedAt: stamp(), startSol: exitSol },
  };
  return gridObserved(
    base,
    snapshot.amountX,
    snapshot.amountY,
    gridDust(snapshot),
  );
}
/** The owner added to or withdrew from this position after `since`: the
 * average cost is no longer known (a claim changes no amount). */
export async function manualChangeSince(
  wallet: string,
  position: string,
  since: number,
) {
  return (await manualChangesSince(wallet, position, since)).length > 0;
}
/** The owner's adds and withdrawals of this position after `since`. */
async function manualChangesSince(
  wallet: string,
  position: string,
  since: number,
) {
  return (await list<Operation>("operation", wallet)).filter(
    (op) =>
      op.input.position === position &&
      !op.input.followRuleId &&
      (op.input.action === "add" || op.input.action === "remove") &&
      // Partial ones too: any part that confirmed changed the position.
      (op.status === "completed" ||
        op.steps.some((step) => step.status === "confirmed")) &&
      !(Date.parse(op.createdAt) < since),
  );
}
/** An add of the dollar world that landed whole: USDC only, every step
 * confirmed. Its amount is exactly what went into the position. */
const wholeUsdcAdd = (op: Operation) =>
  op.input.action === "add" &&
  op.status === "completed" &&
  !op.cancelledAt &&
  (op.quote ?? op.input.quote) === "USDC" &&
  op.steps.length > 0 &&
  op.steps.every((step) => step.status === "confirmed") &&
  !(Number(op.input.amountX) > 0) &&
  Number(op.input.amountY) > 0;
/** Dollar world: the grid of a rule after the owner touched the position
 * since `since`. His whole USDC adds are capital placed (bookOwnerDeposit:
 * the cycle's capital and the book's quote grow by them, the average cost
 * stays); anything else he did (a withdrawal, a partial or token add) leaves
 * the average cost unknown, so the book stops, as in the SOL world. An add
 * already counted (`addedOps`) is never counted twice. `action` is what the
 * caller knows was done: an "add" with nothing new to count changes nothing,
 * any other action stops the book. */
export async function dollarGridAfterOwnerChanges(
  rule: RangeFollowRule,
  since: number,
  action?: Operation["input"]["action"],
): Promise<AutoGridState> {
  const grid = rule.grid!;
  const counted = new Set(grid.addedOps ?? []);
  const fresh = (
    await manualChangesSince(rule.wallet, rule.position, since)
  ).filter((op) => !counted.has(op.id));
  const stop = (): AutoGridState =>
    grid.bookStoppedAt ? grid : { ...grid, bookStoppedAt: stamp() };
  if (!fresh.length)
    return action === undefined || action === "add" ? grid : stop();
  if (!fresh.every(wholeUsdcAdd)) return stop();
  const deposit = fresh
    .reduce(
      (sum, op) => sum.plus(toQuoteAtomic("USDC", op.input.amountY!)),
      new Decimal(0),
    )
    .toFixed(0);
  return bookOwnerDeposit(
    grid,
    deposit,
    fresh.map((op) => op.id),
  );
}
/** The Auto Grid's book after observing the position: trades only while it
 * is known; liquidity changed outside it stops the book for good (the
 * average cost would be wrong from then on). */
/** Atomic units of rounding a range's shares may move per bin
 * (FOLLOW_SHARE_DUST_PER_BIN): not a trade. */
export const gridDust = (range: { minBin: number; maxBin: number }) =>
  (range.maxBin - range.minBin + 1) * 32;
export function gridObserved(
  grid: AutoGridState,
  amountX: string,
  amountY: string,
  dust?: number,
): AutoGridState {
  if (grid.bookStoppedAt) return grid;
  const seen = observeBook(grid.book, amountX, amountY, dust);
  if (seen.changed) return { ...grid, bookStoppedAt: stamp() };
  return seen.book === grid.book ? grid : { ...grid, book: seen.book };
}
/** A transaction of the grid paid: into the book while it is kept. The cost
 * is SOL in both worlds: the SOL book takes the lamports as they are; the
 * dollar book takes them converted at `solUsd`, the SOL price of this moment
 * (payTransactionIn), and refuses (throws) without one: the caller has the
 * verified price BEFORE it books (costPrice). */
export function gridPaid(
  grid: AutoGridState,
  op: Operation,
  quote: Quote = "SOL",
  solUsd?: number,
): AutoGridState {
  const lamports = followPaidLamports(op);
  return grid.bookStoppedAt || lamports === "0"
    ? grid
    : {
        ...grid,
        book: payTransactionIn(quote, grid.book, lamports, solUsd),
      };
}
/** `costPrice` for the landing of an operation inside the tick: when the
 * dollar book cannot take the cost (no verified SOL price now), the booking
 * WAITS (the operation stays linked, nothing new is built or sent, the rule
 * says why) and this resolves to undefined; the next observation books it
 * with the price of that moment. Never skipped, never priced by default. */
export async function landingCost(
  job: Job,
  rule: RangeFollowRule,
  op: Operation,
  trace: Record<string, unknown>,
  reason = SOL_USD_MISSING_LANDED,
): Promise<{ solUsd?: number } | undefined> {
  const cost = await costPrice(rule, op);
  if (!("missing" in cost)) return cost;
  trace.outcome = "sol-usd-missing";
  trace.reason = reason;
  await retryFailure(job, rule, reason, SOL_USD_RETRY_MS, "sol-usd");
  return undefined;
}
/** The verified SOL price a booking of `op`'s network cost needs: nothing for
 * a SOL rule (its lamports go in as they are), the proven price for a rule
 * of the dollar world whose book is kept and whose operation paid something.
 * `missing`: the dollar book cannot take the cost now (no verified price),
 * and it must not be skipped or priced by default: the caller waits. */
export async function costPrice(
  rule: RangeFollowRule,
  op: Operation,
): Promise<{ solUsd?: number } | { missing: true }> {
  if (ruleQuote(rule) !== "USDC" || !rule.grid) return {};
  if (
    (rule.grid.bookStoppedAt && rule.state !== "arming") ||
    followPaidLamports(op) === "0"
  )
    return {};
  const solUsd = await verifiedSolUsd();
  return solUsd === undefined ? { missing: true } : { solUsd };
}
