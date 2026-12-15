import type { Position } from "./types";
import { filterWorld, type WorldCarrier } from "./portfolio-world";

/** Largest current value in SOL first (the panel's order; the Telegram bot
 * numbers by opening, see below). Positions without a SOL valuation go last; the address breaks ties so the
 * order is stable between reads. World: SOL only (a dollar-world position is
 * not in the result: `sortPositionsByUsd` orders a list that has them). */
export function sortPositionsBySol<
  T extends Pick<Position, "address" | "valueSol"> & WorldCarrier,
>(positions: readonly T[]) {
  const value = (p: T) =>
    typeof p.valueSol === "number" && Number.isFinite(p.valueSol)
      ? p.valueSol
      : -Infinity;
  return filterWorld(positions, "SOL").sort(
    (a, b) =>
      value(b) - value(a) ||
      (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
  );
}

/** The key that orders the one positions table when it holds both worlds: the
 * position's value in dollars (liquidity only, like the "Maior valor (USD)"
 * sort). Defined for EVERY position, SOL ones included, because it is only a
 * sort key and is never displayed as a total. World: both (sort key only). */
export function sortKeyUsd(
  position: Pick<Position, "valueUsd">,
): number | undefined {
  return typeof position.valueUsd === "number" &&
    Number.isFinite(position.valueUsd)
    ? position.valueUsd
    : undefined;
}

/** Largest value in dollars first, over positions of any world; the ones
 * without a dollar value go last and the address breaks ties. World: both
 * (the dollar value is a sort key here, never a total). */
export function sortPositionsByUsd<
  T extends Pick<Position, "address" | "valueUsd">,
>(positions: readonly T[]) {
  const value = (p: T) => sortKeyUsd(p) ?? -Infinity;
  return [...positions].sort(
    (a, b) =>
      value(b) - value(a) ||
      (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
  );
}

const byAddress = (a: { address: string }, b: { address: string }) =>
  a.address < b.address ? -1 : a.address > b.address ? 1 : 0;

/** The numbering order of a list that holds both worlds: the SOL-world
 * positions first, then the dollar-world ones, each keeping the order it came
 * in (a stable partition). The one place that puts the worlds apart: a wallet
 * with SOL positions only gets its list back unchanged, and a dollar position
 * always comes after every SOL one, so opening one never renumbers a SOL
 * position. World: both (order only). */
export function solFirst<T extends WorldCarrier>(positions: readonly T[]) {
  return [...filterWorld(positions, "SOL"), ...filterWorld(positions, "USDC")];
}

/** Oldest opening first within each world, the SOL positions then the dollar
 * ones (World: both, one numbering). `openedAt` is the app's verified opening
 * event or, for a position opened elsewhere, the creation time in the history
 * already read for its PnL. A position without that date goes last of its
 * world; the address breaks ties, so the order is the same on every read. */
export function sortPositionsByOpening<
  T extends Pick<Position, "address" | "openedAt"> & WorldCarrier,
>(positions: readonly T[]) {
  const opened = (p: T) => {
    const at = p.openedAt ? Date.parse(p.openedAt) : NaN;
    return Number.isFinite(at) ? at : Infinity;
  };
  return solFirst(
    [...positions].sort((a, b) => {
      const x = opened(a);
      const y = opened(b);
      return (x === y ? 0 : x < y ? -1 : 1) || byAddress(a, b);
    }),
  );
}

/** Addresses remembered per wallet; closed ones are dropped past this. */
export const POSITION_ORDER_LIMIT = 500;

/** The Telegram bot's numbering: opening order, SOL positions first and the
 * dollar ones after (`solFirst`), that never moves a position it has already
 * numbered within its world. `known` is the order numbered so far (oldest
 * first). A position seen for the first time enters at the end, the new
 * ones among themselves by opening; from then on its place is kept, whatever
 * its value does and even if its date only becomes known (or changes source)
 * later. A number only goes down, when an earlier position is gone. Closed
 * addresses stay in `known` (an address is never reused, and a read that
 * misses a position must not renumber it) up to POSITION_ORDER_LIMIT. */
export function stablePositionOrder<
  T extends Pick<Position, "address" | "openedAt"> & WorldCarrier,
>(known: readonly string[], positions: readonly T[]) {
  const rank = new Map(known.map((address, index) => [address, index]));
  const seen = positions.filter((p) => rank.has(p.address));
  const fresh = sortPositionsByOpening(
    positions.filter((p) => !rank.has(p.address)),
  );
  // `known` keeps the order positions were first seen in (both worlds); the
  // numbering is that order with the worlds set apart, SOL first.
  const ordered = solFirst([
    ...seen.sort((a, b) => rank.get(a.address)! - rank.get(b.address)!),
    ...fresh,
  ]);
  let next = [...known, ...fresh.map((p) => p.address)];
  if (next.length > POSITION_ORDER_LIMIT) {
    const open = new Set(positions.map((p) => p.address));
    let excess = next.length - POSITION_ORDER_LIMIT;
    next = next.filter((address) => open.has(address) || excess-- <= 0);
  }
  return { positions: ordered, known: next, changed: fresh.length > 0 };
}
