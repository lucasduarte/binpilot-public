import { entrySuggestion, type EntrySuggestion } from "./position-entry";
import {
  defaultEntryStore,
  readEntryBook,
  setPositionEntry,
} from "./position-entry-store";
import type { Operation, Position } from "./types";
import type { StoredEntry } from "./position-entry";
import type { EntryCurrency } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The panel's reads and writes of a position's "Entrada" (engine process:
 * terminal-handlers.ts). */

export type PositionEntryView = {
  entry: StoredEntry | null;
  /** The bot's own purchase of the token right before the opening
   * (entrySuggestion); the owner confirms it before anything is saved. */
  suggestion?: EntrySuggestion;
};

async function suggestionFor(
  wallet: string,
  address: string,
): Promise<EntrySuggestion | undefined> {
  try {
    const [{ portfolio }, { list }] = await Promise.all([
      import("./meteora"),
      import("./store"),
    ]);
    // The cached read of the panel (no new chain read when it is recent).
    const [snapshot, operations] = await Promise.all([
      portfolio(wallet, true, { maxAgeMs: 10 * 60_000 }),
      list<Operation>("operation", wallet),
    ]);
    const position = snapshot.positions.find(
      (p: Position) => p.address === address,
    );
    return position ? entrySuggestion(position, operations) : undefined;
  } catch (error) {
    // A suggestion is a convenience: never a reason to fail the screen.
    logSwallowed("position-entry:suggestion", error);
    return undefined;
  }
}

export async function positionEntryView(
  wallet: string,
  position: string,
): Promise<PositionEntryView> {
  const store = await defaultEntryStore();
  const [book, suggestion] = await Promise.all([
    readEntryBook(wallet, store),
    suggestionFor(wallet, position),
  ]);
  return {
    entry: book.entries[position] ?? null,
    ...(suggestion ? { suggestion } : {}),
  };
}

export async function changePositionEntry(
  wallet: string,
  pool: string,
  position: string,
  value: { amount: string; currency: EntryCurrency } | null,
) {
  const entry = await setPositionEntry(
    wallet,
    position,
    value ? { ...value, pool } : null,
    await defaultEntryStore(),
  );
  return { entry };
}
