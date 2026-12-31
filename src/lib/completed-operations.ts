import type { Operation } from "./types";

type Seen = Pick<Operation, "id" | "status" | "createdAt"> & {
  input: Pick<Operation["input"], "position">;
};

/** An operation first seen already done counts only while this young: an old
 * one (a list read again, "Carregar mais") changed nothing now. */
const JUST_DONE_MS = 2 * 60_000;

/** The operations that ended since the last look, and the positions they
 * changed. Nothing on the first list of a wallet. */
export function justCompleted(
  before: ReadonlyMap<string, string> | undefined,
  operations: readonly Seen[],
  now: number,
): { ids: string[]; positions: string[] } {
  const done = !before
    ? []
    : operations.filter((op) => {
        if (op.status !== "completed") return false;
        const was = before.get(op.id);
        if (was !== undefined) return was !== "completed";
        const age = now - Date.parse(op.createdAt);
        return age >= 0 && age <= JUST_DONE_MS;
      });
  return {
    ids: done.map((op) => op.id),
    positions: [...new Set(done.flatMap((op) => op.input.position ?? []))],
  };
}

export const operationStatuses = (operations: readonly Seen[]) =>
  new Map<string, string>(operations.map((op) => [op.id, op.status]));
