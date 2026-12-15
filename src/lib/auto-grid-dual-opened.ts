import Decimal from "decimal.js";
import type { Operation } from "./types";

/** The FIXED MARK of the opening of an Auto Grid dual: the active bin (and its
 * price) at which the position was opened, `openedBin` / `openedPrice` /
 * `openedAt` on the rule. It never goes away and nothing rewrites it: not a
 * rebalance, not a move, not an adjustment, not a resume (the store keeps
 * them whatever a patch says, auto-grid-dual-store.ts). It tells the owner
 * how far the price is from where he entered, whatever the rebalances did to
 * the band. The price is the pool's own (`binPrice`: Y per X in whole tokens,
 * the opening operation's `details.price`).
 *
 * Pure: no network, no store. */
export type DualOpened = {
  openedBin: number;
  openedPrice?: number;
  /** Absent when the operation has no date: never made up. */
  openedAt?: string;
};

/** The mark an opening operation of the dual stands for, or undefined when it
 * does not say (an operation that is not a dual opening, no active bin). The
 * active bin is the one the plan was drawn at (`details.activeId`, the
 * `plannedActiveBin` of the logs); nothing is invented when it is missing. */
export function dualOpenedFromOperation(
  op: Pick<Operation, "input" | "details"> &
    Partial<Pick<Operation, "createdAt" | "steps">>,
  at?: string,
): DualOpened | undefined {
  if (op.input.autoGridDual?.kind !== "open" || op.input.action !== "open")
    return undefined;
  const bin = op.details?.activeId;
  if (typeof bin !== "number" || !Number.isSafeInteger(bin)) return undefined;
  const price = op.details?.price;
  const submitted = (op.steps ?? [])
    .map((step) => step.submittedAt)
    .filter((v): v is string => typeof v === "string" && !!Date.parse(v))
    .sort()[0];
  const openedAt =
    at ??
    submitted ??
    (op.createdAt && Date.parse(op.createdAt) ? op.createdAt : undefined);
  return {
    openedBin: bin,
    ...(typeof price === "number" && Number.isFinite(price) && price > 0
      ? { openedPrice: price }
      : {}),
    ...(openedAt ? { openedAt } : {}),
  };
}

/** How far the price now is from the opening, in % of the opening's price
 * (positive: above where it opened): (1 + binStep / 10000)^(active - opened) - 1.
 * Decimals do not matter: it is a ratio of two bins of the same pool. */
export function dualOpenedChangePercent(
  openedBin: number | undefined,
  activeId: number,
  binStep: number,
): number | undefined {
  if (
    openedBin === undefined ||
    !Number.isSafeInteger(openedBin) ||
    !Number.isSafeInteger(activeId) ||
    !(Number.isSafeInteger(binStep) && binStep > 0)
  )
    return undefined;
  const value = new Decimal(1)
    .plus(new Decimal(binStep).div(10_000))
    .pow(activeId - openedBin)
    .minus(1)
    .mul(100)
    .toNumber();
  return Number.isFinite(value) ? value : undefined;
}
