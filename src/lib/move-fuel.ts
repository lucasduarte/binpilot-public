import { formatNumber } from "./display-format";
import type { LedgerEvent, Operation } from "./types";

/** How far the wallet's SOL goes in automatic moves: every one pays its
 * network fee, the tip and what rent it leaves behind in SOL, also in a pool
 * priced in dollars. The cost is what the last moves really paid, read from
 * their receipts; unknown stays unknown (no move counts as free). Pure. */

/** Fewer moves than this, or less SOL than this, is low: an exit pays in SOL
 * too, and the first thing to fail without it is the move that protects. */
export const FUEL_LOW_MOVES = 50;
export const FUEL_LOW_LAMPORTS = 20_000_000;
/** Above this, "mais de": the exact count says nothing more. */
export const FUEL_PLENTY = 1_000;
/** Told once; again only after the balance passed this much of both. */
export const FUEL_CLEAR = 1.5;
/** The last moves averaged, none older than this. */
export const FUEL_SAMPLES = 20;
export const FUEL_WINDOW_MS = 30 * 86_400_000;

export type MoveFuel = {
  lamports: number;
  /** About how many moves it pays; undefined without a measured one. */
  moves?: number;
  /** What one costs, on average, and how many were measured. */
  costLamports?: number;
  samples: number;
  low: boolean;
};

type Costed = Pick<Operation, "id" | "status" | "createdAt" | "input"> & {
  events?: LedgerEvent[];
};

/** A move an automation makes (the owner's "Rebalancear agora" is the same
 * transaction and costs the same). */
const automatic = (op: Costed) => {
  const dual = op.input?.autoGridDual;
  return !!op.input?.followRuleId || (!!dual && dual.kind !== "open");
};

/** What one operation paid, or undefined when any receipt leaves part of it
 * unsaid. Rent that came back is not a cost, nor a gain. */
function paid(op: Costed): number | undefined {
  if (!op.events?.length) return undefined;
  let fees = 0;
  let rent = 0;
  for (const event of op.events) {
    const { feeLamports, tipLamports, rentLockedLamports } = event;
    if (
      event.costsComplete === false ||
      !Number.isFinite(feeLamports) ||
      tipLamports === undefined ||
      rentLockedLamports === undefined ||
      event.rentReturnedLamports === undefined
    )
      return undefined;
    fees += feeLamports + tipLamports;
    rent += rentLockedLamports - event.rentReturnedLamports;
  }
  return fees > 0 ? fees + Math.max(0, rent) : undefined;
}

/** The cost of each of the last automatic moves, newest first. A wide grid
 * goes in blocks, one operation each: together they are one move. */
export function automaticMoveCosts(
  operations: readonly Costed[],
  now: number,
): number[] {
  const moves = new Map<string, { at: number; cost?: number }>();
  for (const op of operations) {
    const at = Date.parse(op.createdAt);
    if (
      op.status !== "completed" ||
      !automatic(op) ||
      !Number.isFinite(at) ||
      now - at > FUEL_WINDOW_MS
    )
      continue;
    const key = op.input.gridBlock?.episode ?? op.id;
    const cost = paid(op);
    const known = moves.get(key);
    moves.set(key, {
      at: Math.max(at, known?.at ?? 0),
      cost:
        cost === undefined || (known && known.cost === undefined)
          ? undefined
          : cost + (known?.cost ?? 0),
    });
  }
  return [...moves.values()]
    .sort((a, b) => b.at - a.at)
    .flatMap(({ cost }) => (cost === undefined ? [] : [cost]))
    .slice(0, FUEL_SAMPLES);
}

export function moveFuel(
  balanceSol: number | undefined,
  operations: readonly Costed[],
  now: number,
): MoveFuel | undefined {
  if (
    balanceSol === undefined ||
    !Number.isFinite(balanceSol) ||
    balanceSol < 0
  )
    return undefined;
  const lamports = Math.round(balanceSol * 1e9);
  const costs = automaticMoveCosts(operations, now);
  const costLamports = costs.length
    ? costs.reduce((sum, cost) => sum + cost, 0) / costs.length || undefined
    : undefined;
  const moves = !costLamports ? undefined : Math.floor(lamports / costLamports);
  return {
    lamports,
    ...(moves !== undefined ? { moves, costLamports } : {}),
    samples: costs.length,
    low:
      lamports < FUEL_LOW_LAMPORTS ||
      (moves !== undefined && moves < FUEL_LOW_MOVES),
  };
}

/** Enough again for the next shortage to be told. */
export const fuelCleared = (fuel: MoveFuel) =>
  fuel.lamports >= FUEL_LOW_LAMPORTS * FUEL_CLEAR &&
  (fuel.moves === undefined || fuel.moves >= FUEL_LOW_MOVES * FUEL_CLEAR);

/** "5.900" would promise a precision an average does not have: two digits. */
export function aboutMoves(moves: number) {
  if (moves < 20) return moves;
  const unit = 10 ** (Math.floor(Math.log10(moves)) - 1);
  return Math.floor(moves / unit) * unit;
}

const sol = (lamports: number, digits: number) =>
  `${formatNumber(lamports / 1e9, { maximumSignificantDigits: digits })} SOL`;
/** "1.77 SOL cobre cerca de 5,900 movimentos automáticos (0.0003 SOL cada,
 * pela média dos últimos 20)." Undefined when there is nothing to say. */
export function fuelText(fuel: MoveFuel | undefined): string | undefined {
  if (!fuel) return undefined;
  if (fuel.moves === undefined || fuel.costLamports === undefined)
    return fuel.low
      ? `${sol(fuel.lamports, 3)}: pouco SOL para as taxas.`
      : undefined;
  const covers =
    fuel.moves > FUEL_PLENTY
      ? `mais de ${formatNumber(FUEL_PLENTY)}`
      : `cerca de ${formatNumber(aboutMoves(fuel.moves))}`;
  return `${sol(fuel.lamports, 3)} cobre ${covers} ${fuel.moves === 1 ? "movimento automático" : "movimentos automáticos"} (${sol(fuel.costLamports, 2)} cada, ${fuel.samples === 1 ? "como o último" : `pela média dos últimos ${fuel.samples}`}).`;
}
