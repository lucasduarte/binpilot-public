import { operationTerminal } from "./operation-state";
import type { Operation, RangeFollowRule } from "./types";
import { logSwallowed } from "./diagnostic-log";

// Server-only (operation-state reads signed bytes): range-follow-budget stays
// importable by the panel.
/** What a finished move really cost, from its verified receipts: network fee
 * (priority included), Jito tip and net account rent of every signature that
 * landed. Undefined while anything can still land or a landed signature has
 * no complete receipt yet: the worst-case reservation then stays. */
export function followSettledCostLamports(op: Operation): bigint | undefined {
  if (!operationTerminal(op)) return undefined;
  const attempts = [...op.steps, ...(op.previousAttempts || [])];
  const signatures = new Set(
    attempts.flatMap((step) => (step.signature ? [step.signature] : [])),
  );
  const events = (op.events || []).filter((e) => signatures.has(e.signature));
  const landed = attempts.filter(
    (step) => !!step.signature && ["confirmed", "failed"].includes(step.status),
  );
  if (
    landed.some((step) => !events.some((e) => e.signature === step.signature))
  )
    return undefined;
  let total = 0n;
  for (const event of events) {
    const parts = [
      event.feeLamports,
      event.tipLamports ?? 0,
      event.rentLockedLamports ?? 0,
      event.rentReturnedLamports ?? 0,
    ];
    if (!parts.every((n) => Number.isSafeInteger(n) && n >= 0))
      return undefined;
    if (event.costsComplete === false) return undefined;
    const rent = BigInt(parts[2]) - BigInt(parts[3]);
    total += BigInt(parts[0]) + BigInt(parts[1]) + (rent > 0n ? rent : 0n);
  }
  return total;
}
/** Replace the worst-case reservation of every finished move with its real
 * cost, so the daily budget measures spending, not what a move could have
 * spent in its worst case. Returns the same array when nothing changed. */
export async function settleFollowBudget(
  rule: RangeFollowRule,
  load: (operationId: string) => Promise<Operation | null | undefined>,
): Promise<RangeFollowRule["budgetReservations"]> {
  const reservations = rule.budgetReservations;
  if (!reservations?.length) return reservations;
  let changed = false;
  const settled = await Promise.all(
    reservations.map(async (reservation) => {
      const op = await load(reservation.operationId).catch(
        (error) => (
          logSwallowed("range-follow-settle:settleFollowBudget", error),
          undefined
        ),
      );
      const cost = op ? followSettledCostLamports(op) : undefined;
      if (cost === undefined || cost.toString() === reservation.lamports)
        return reservation;
      changed = true;
      return { ...reservation, lamports: cost.toString() };
    }),
  );
  return changed ? settled : reservations;
}
