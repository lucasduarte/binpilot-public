import { logSwallowed } from "./diagnostic-log";
import type { EntryStore } from "./position-entry-store";
import {
  applyUnits,
  readUnitBook,
  UNIT_KIND,
  withUnit,
  type PositionUnit,
  type StoredUnit,
} from "./position-unit";
import type { Position } from "./types";

/** The unit each position counts in (position-unit.ts), kept in the records
 * store as the "Entrada" is: one record per wallet, so it survives restarts
 * and is the same in every browser. Display only. */

/** Saves the unit of `position`. A compare-and-swap when the store has one:
 * two screens changing two positions at once never drop each other. */
export async function setPositionUnit(
  wallet: string,
  change: { pool: string; position: string; unit: PositionUnit },
  store: EntryStore,
  now = () => new Date().toISOString(),
): Promise<StoredUnit> {
  const next = { unit: change.unit, pool: change.pool, setAt: now() };
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<unknown>(UNIT_KIND, wallet);
    const after = withUnit(readUnitBook(before), change.position, next);
    if (before === null && store.create) {
      if (await store.create(UNIT_KIND, wallet, wallet, after)) return next;
      continue;
    }
    if (before !== null && store.replace) {
      if (await store.replace(UNIT_KIND, wallet, wallet, before, after))
        return next;
      continue;
    }
    await store.put(UNIT_KIND, wallet, wallet, after);
    return next;
  }
  throw new Error(
    "A escolha mudou ao mesmo tempo em outro lugar. Tente de novo.",
  );
}

/** The panel's read of the owner's positions with their units laid over; a
 * book that cannot be read never fails the screen. */
export async function withPositionUnits<T extends { positions: Position[] }>(
  wallet: string,
  snapshot: T,
  store: EntryStore,
): Promise<T> {
  try {
    const book = readUnitBook(await store.get<unknown>(UNIT_KIND, wallet));
    if (!Object.keys(book.units).length) return snapshot;
    return { ...snapshot, positions: applyUnits(snapshot.positions, book) };
  } catch (error) {
    logSwallowed("position-unit:read", error);
    return snapshot;
  }
}
