import {
  ENTRY_KIND,
  isCanonicalEntryAmount,
  applyClosedEntry,
  applyEntries,
  readBook,
  type EntryBook,
  type StoredEntry,
} from "./position-entry";
import { logSwallowed } from "./diagnostic-log";
import type { EntryCurrency, Operation, Position } from "./types";

/** The owner's "Entrada" of each position (position-entry.ts), kept in the
 * records store: one record per wallet (`position-entry`, id = the wallet),
 * so it survives restarts, is read once per screen and is shared by the
 * panel and the bot. Only that wallet's sessions and its paired bot reach
 * it. Display only: the engine's automations never read it. */

/** The store calls it needs (the records store, or the bot's TelegramStore). */
export type EntryStore = {
  get: <T>(kind: string, id: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
  create?: <T>(
    kind: string,
    id: string,
    wallet: string,
    value: T,
  ) => Promise<boolean>;
  replace?: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
    after: T,
  ) => Promise<boolean>;
};

export async function defaultEntryStore(): Promise<EntryStore> {
  const store = await import("./store");
  return {
    get: (kind, id) => store.get(kind, id),
    put: (kind, id, wallet, value) => store.put(kind, id, wallet, value),
    create: (kind, id, wallet, value) => store.create(kind, id, wallet, value),
    replace: (kind, id, wallet, before, after) =>
      store.replace(kind, id, wallet, before, after),
  };
}

export async function readEntryBook(
  wallet: string,
  store: EntryStore,
): Promise<EntryBook> {
  return readBook(await store.get<unknown>(ENTRY_KIND, wallet));
}

/** The book, or an empty one when it cannot be read: a screen never fails
 * over an entry (it shows the calculated PnL then). */
export async function entryBookOrEmpty(
  wallet: string,
  store: EntryStore,
): Promise<EntryBook> {
  try {
    return await readEntryBook(wallet, store);
  } catch (error) {
    logSwallowed("position-entry:read", error);
    return { entries: {} };
  }
}

/** Sets (or, with `value` null, clears) the entry of `position`. A
 * compare-and-swap when the store has one: a change from the bot and one
 * from the panel at the same moment never drop each other. */
export async function setPositionEntry(
  wallet: string,
  position: string,
  value: { amount: string; currency: EntryCurrency; pool?: string } | null,
  store: EntryStore,
  now = () => new Date().toISOString(),
): Promise<StoredEntry | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await store.get<unknown>(ENTRY_KIND, wallet);
    const book = readBook(before);
    const entries = { ...book.entries };
    let entry: StoredEntry | null = null;
    if (value) {
      // Only the canonical form is stored (a typed "1.234" must have been
      // parsed where it was typed).
      if (!isCanonicalEntryAmount(value.amount))
        throw new Error(`Entrada fora do formato: ${value.amount}`);
      entry = {
        amount: value.amount,
        currency: value.currency,
        setAt: now(),
        ...(value.pool ? { pool: value.pool } : {}),
      };
      entries[position] = entry;
    } else delete entries[position];
    const after: EntryBook = { entries };
    if (before === null && store.create) {
      if (await store.create(ENTRY_KIND, wallet, wallet, after)) return entry;
      continue;
    }
    if (before !== null && store.replace) {
      if (await store.replace(ENTRY_KIND, wallet, wallet, before, after))
        return entry;
      continue;
    }
    await store.put(ENTRY_KIND, wallet, wallet, after);
    return entry;
  }
  throw new Error(
    "A Entrada mudou ao mesmo tempo em outro lugar. Tente de novo.",
  );
}

/** The owner's positions with their entries laid over (new objects). */
export async function withPositionEntries<T extends { positions: Position[] }>(
  wallet: string,
  snapshot: T,
  store: EntryStore,
): Promise<T> {
  const book = await entryBookOrEmpty(wallet, store);
  if (!Object.keys(book.entries).length) return snapshot;
  return { ...snapshot, positions: applyEntries(snapshot.positions, book) };
}

/** Operations with the closed result of each one's position re-based on its
 * entry (new objects; the rest as they were). */
export async function withOperationEntries(
  wallet: string,
  operations: Operation[],
  store: EntryStore,
): Promise<Operation[]> {
  const book = await entryBookOrEmpty(wallet, store);
  if (!Object.keys(book.entries).length) return operations;
  return operations.map((op) => withOperationEntry(op, book));
}
export function withOperationEntry(op: Operation, book: EntryBook) {
  const entry = op.input.position ? book.entries[op.input.position] : undefined;
  return entry && op.closedPnl
    ? { ...op, closedPnl: applyClosedEntry(op.closedPnl, entry) }
    : op;
}
