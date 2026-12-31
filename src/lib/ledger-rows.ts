import type { Operation } from "./types";

/** One line of Histórico: an operation, or a rebalance in blocks with every
 * operation of it. */
export type LedgerRow = {
  key: string;
  /** What the line says: the plan of the blocks when it is one of them, else
   * the newest block. */
  op: Operation;
  /** The blocks, oldest first; empty for an operation of its own. */
  blocks: Operation[];
  /** All of it, for the sums. */
  ops: Operation[];
};

/** What the blocks of one rebalance share: the Auto Grid's episode
 * (input.gridBlock), or the plan operation of "Redistribuir por blocos" and
 * of the Auto Grid dual (input.reshapeBlock). */
const groupOf = (op: Operation) =>
  op.input.gridBlock
    ? `grid:${op.input.gridBlock.episode}`
    : op.input.reshapeBlock
      ? `plan:${op.input.reshapeBlock.operation}`
      : op.reshapeEpisode
        ? `plan:${op.id}`
        : `op:${op.id}`;

const createdAt = (op: Operation) => Date.parse(op.createdAt);

/** The operations as lines, each where its newest-first list has its first
 * one. */
export function ledgerRows(operations: readonly Operation[]): LedgerRow[] {
  const groups = new Map<string, Operation[]>();
  for (const op of operations) {
    const key = groupOf(op);
    const group = groups.get(key);
    if (group) group.push(op);
    else groups.set(key, [op]);
  }
  return [...groups].map(([key, ops]) => {
    if (ops.length === 1) return { key, op: ops[0], blocks: [], ops };
    const sorted = [...ops].sort((a, b) => createdAt(a) - createdAt(b));
    const plan = sorted.find((op) => op.reshapeEpisode);
    return {
      key,
      op: plan ?? sorted.at(-1)!,
      blocks: sorted.filter((op) => op !== plan),
      ops: sorted,
    };
  });
}

/** Net SOL the wallet moved, undefined without a receipt ("—"). */
export const ledgerSolFlow = (ops: readonly Operation[]) =>
  sumOf(ops, (event) => Number(event.solDelta));

/** What the network took: the fees and the tip of each transaction, in SOL
 * (rent comes back, so it is not a cost); undefined without a receipt. */
export const ledgerNetworkCost = (ops: readonly Operation[]) =>
  sumOf(ops, (event) => (event.feeLamports + (event.tipLamports ?? 0)) / 1e9);

function sumOf(
  ops: readonly Operation[],
  value: (event: NonNullable<Operation["events"]>[number]) => number,
) {
  const events = ops.flatMap((op) => op.events ?? []);
  return events.length
    ? events.reduce((sum, event) => sum + value(event), 0)
    : undefined;
}
