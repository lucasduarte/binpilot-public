import { z } from "zod";
import { pnlDecomposition, totalApr } from "./position-performance";
import { quoteOfPool, type Quote } from "./quote";
import type { ClosedPositionPnl, Position } from "./types";

/** "Conta em SOL | USD": the unit the owner counts each position in,
 * per wallet and position, saved in the records store
 * (position-unit-store.ts). It decides what the position's card and row are
 * written in, the summary that sums it and the tab that lists it. Without a
 * choice a position counts in its pool's own unit: SOL, or USD in a
 * TOKEN-USDC pool.
 *
 * DISPLAY ONLY. `Position.unit` is laid over the panel's read alone, never
 * over what the engine or the bot read, and `Position.quote` (the pool's
 * world, what every control and rule goes by) is untouched: only the figures
 * go through `countedPosition`. Pure: no I/O, no clock. */
export type PositionUnit = "sol" | "usd";

export const UNIT_KIND = "position-unit";
/** Choices kept per wallet, the newest. */
export const UNITS_KEPT = 400;

export const positionUnitBodySchema = z
  .object({
    pool: z.string().max(44),
    position: z.string().max(44),
    unit: z.enum(["sol", "usd"]),
  })
  .strict();

const storedSchema = z.object({
  unit: z.enum(["sol", "usd"]),
  setAt: z.string(),
  pool: z.string(),
});
export type StoredUnit = z.infer<typeof storedSchema>;
/** One record per wallet: its choices by position address. */
export type UnitBook = { units: Record<string, StoredUnit> };

/** The stored record; an entry that does not read is left out. */
export function readUnitBook(value: unknown): UnitBook {
  const units: Record<string, StoredUnit> = {};
  const stored = (value as { units?: unknown } | null | undefined)?.units;
  if (stored && typeof stored === "object")
    for (const [address, entry] of Object.entries(stored)) {
      const read = storedSchema.safeParse(entry);
      if (read.success) units[address] = read.data;
    }
  return { units };
}

/** The book with `position` counted in `next.unit`. */
export function withUnit(
  book: UnitBook,
  position: string,
  next: StoredUnit,
): UnitBook {
  const units = Object.entries({ ...book.units, [position]: next })
    .sort(([, a], [, b]) => Date.parse(b.setAt) - Date.parse(a.setAt))
    .slice(0, UNITS_KEPT);
  return { units: Object.fromEntries(units) };
}

/** What a position counts in by the book: its own choice, or, opened after
 * a choice made for another position of the same pool, the latest of those
 * (a position the bot closed and opened again keeps its unit). A position
 * that was already open never follows another one's choice. */
function unitInBook(position: Position, book: UnitBook) {
  const own = book.units[position.address];
  if (own) return own.unit;
  const opened = Date.parse(position.openedAt ?? "");
  if (!Number.isFinite(opened)) return undefined;
  return Object.values(book.units)
    .filter(
      (u) => u.pool === position.pool.address && Date.parse(u.setAt) < opened,
    )
    .sort((a, b) => Date.parse(b.setAt) - Date.parse(a.setAt))[0]?.unit;
}

/** The positions with their units laid over (their reads untouched). */
export const applyUnits = (positions: Position[], book: UnitBook) =>
  positions.map((p) => {
    const unit = unitInBook(p, book);
    return unit ? { ...p, unit } : p;
  });

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const poolWorld = (position: Position): Quote =>
  position.quote ?? quoteOfPool(position.pool);
const poolUnit = (position: Position): PositionUnit =>
  poolWorld(position) === "USDC" ? "usd" : "sol";
/** The unit a position counts in: the owner's choice, or its pool's. */
export const countedUnit = (position: Position): PositionUnit =>
  position.unit ?? poolUnit(position);

/** The PnL of an open position with each unit's own result: SOL against the
 * SOL put in, dollars against the dollars put in, each deposit at the price
 * of its day, as Meteora does.
 * The reading's own
 * `pnl.usd` of a SOL pool is the SOL result at today's price, which a sum or
 * a rule may still want; no result on the screen does. Without the real
 * dollars there is no dollar figure, never the converted one. With an
 * "Entrada" applied the result is over what the owner typed, as it is. */
export function resultPnl(position: Position): Position["pnl"] {
  const { pnl } = position;
  if (
    !pnl ||
    poolWorld(position) === "USDC" ||
    position.entry?.status === "applied" ||
    // No SOL result: the dollars read are the real ones already.
    !known(pnl.sol)
  )
    return pnl;
  return {
    ...pnl,
    usd: pnl.usdHistorical,
    usdPercent: pnl.usdHistoricalPercent,
  };
}

/** resultPnl of a closed position: its dollars are the real ones, each
 * deposit and withdrawal at the price of its day, never its SOL result at the
 * price of the close (a close down in SOL can be up in dollars). One with a
 * SOL result and no real dollars has no dollar figure. */
export function closedResultPnl<
  T extends Pick<
    ClosedPositionPnl,
    | "quote"
    | "sol"
    | "usd"
    | "usdPercent"
    | "usdHistorical"
    | "usdHistoricalPercent"
    | "entry"
  >,
>(pnl: T): T {
  if (
    pnl.quote === "USDC" ||
    pnl.entry?.status === "applied" ||
    // No SOL result: the dollars read are the real ones already.
    !known(pnl.sol)
  )
    return pnl;
  return {
    ...pnl,
    usd: pnl.usdHistorical,
    usdPercent: pnl.usdHistoricalPercent,
  };
}

/** The sum of the open positions' results in dollars (resultPnl), over those
 * that have one; undefined when none has. */
export function dollarResultSum(positions: readonly Position[]) {
  const values = positions.map((p) => resultPnl(p)?.usd).filter(known);
  return {
    value: values.length ? values.reduce((s, v) => s + v, 0) : undefined,
    covered: values.length,
    complete: values.length === positions.length,
  };
}

/** The figures of `position` in the unit it counts in, for a card, a row or
 * a sum: the very object when that is its pool's unit, else one that reads
 * as a position of the other world (`quote`). Never for the range, the
 * prices or a control, which go by the pool.
 *
 * A SOL pool in USD: the real-dollar result (resultPnl). A USDC pool in SOL:
 * its dollars at the SOL price now (Meteora keeps no SOL history of one);
 * without a SOL price it stays in USD. */
export function countedPosition(position: Position): Position {
  const unit = countedUnit(position);
  if (unit === poolUnit(position)) return position;
  return unit === "usd" ? inDollars(position) : inSol(position);
}
/** The figures of `position` in `unit`, whatever it counts in. */
export const positionIn = (position: Position, unit: PositionUnit): Position =>
  countedPosition({ ...position, unit });
/** The world a position's figures are summed and listed in. */
export const countedQuote = (position: Position): Quote =>
  poolWorld(countedPosition(position));

function inDollars(position: Position): Position {
  const { performance, accounting: a } = position;
  const result = resultPnl(position);
  // The performance never follows an "Entrada": its result is the read one.
  const read = resultPnl({
    ...position,
    pnl: position.entry?.calculated ?? position.pnl,
    entry: undefined,
  });
  const split =
    performance?.feeApr &&
    pnlDecomposition({
      totalUsd: read?.usd,
      claimedUsd: a?.claimedUsd,
      pendingUsd:
        known(a?.pendingFeesUsd) && known(a?.pendingRewardsUsd)
          ? a.pendingFeesUsd + a.pendingRewardsUsd
          : undefined,
      hodlUsd: a?.hodl?.status === "ready" ? a.hodl.valueUsd : undefined,
      depositsUsd: read?.depositsUsd,
      reason: read?.reason,
    });
  if (split && split.totalUsd !== undefined) {
    // Whole in dollars alone, as in the dollar world (position-pnl.ts).
    split.status = "ready";
    delete split.reason;
  }
  return {
    ...position,
    quote: "USDC",
    valueSol: undefined,
    feesSol: undefined,
    ...(result
      ? {
          pnl: {
            ...result,
            sol: undefined,
            solPercent: undefined,
            depositsSol: undefined,
          },
        }
      : {}),
    ...(performance && split
      ? {
          performance: {
            ...performance,
            decomposition: split,
            totalApr: totalApr(performance.feeApr, split, true),
          },
        }
      : {}),
  };
}

function inSol(position: Position): Position {
  const price = position.costSolUsd;
  if (!known(price) || price <= 0) return position;
  const sol = (usd: number | undefined) =>
    known(usd) ? usd / price : undefined;
  const { pnl, accounting, performance: perf } = position;
  const {
    feeApr,
    decomposition: split,
    totalEarned24h: day,
    feeEarned24h: farmed,
  } = perf ?? {};
  return {
    ...position,
    quote: "SOL",
    valueSol: sol(position.valueUsd),
    feesSol: sol(position.feesUsd),
    ...(pnl
      ? {
          pnl: {
            ...pnl,
            sol: sol(pnl.usd),
            solPercent: pnl.usdPercent,
            depositsSol: sol(pnl.depositsUsd),
          },
        }
      : {}),
    ...(accounting
      ? {
          accounting: { ...accounting, claimedSol: sol(accounting.claimedUsd) },
        }
      : {}),
    ...(perf && feeApr && split
      ? {
          performance: {
            ...perf,
            feeApr: {
              ...feeApr,
              sol: feeApr.usd,
              incomeSol: sol(feeApr.incomeUsd),
              capitalSol: sol(feeApr.capitalUsd),
            },
            decomposition: {
              ...split,
              feesSol: sol(split.feesUsd),
              priceSol: sol(split.priceUsd),
              totalSol: sol(split.totalUsd),
              marketSol: sol(split.marketUsd),
              impermanentSol: sol(split.impermanentUsd),
            },
            ...(perf.totalApr
              ? { totalApr: { ...perf.totalApr, sol: perf.totalApr.usd } }
              : {}),
            ...(day
              ? {
                  totalEarned24h: {
                    ...day,
                    sol: day.usd,
                    gainSol: sol(day.gainUsd),
                  },
                }
              : {}),
            ...(farmed
              ? {
                  feeEarned24h: {
                    ...farmed,
                    sol: farmed.usd,
                    incomeSol: sol(farmed.incomeUsd),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}
