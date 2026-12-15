import type { Operation, OperationInput } from "./types";

export interface TransactionNotice {
  key: string;
  wallet: string;
  label: string;
  operationId?: string;
  error?: string;
  // Only keep the intent for an initial, unsigned reshape preparation failure.
  retryInput?: OperationInput;
}
/** A notice's label with the balances hidden: its amounts veiled (a Zap In
 * names what it deposits, a restored notice shows the operation's summary).
 * Only numbers standing alone: a digit in a token's name stays. */
export const veiledNoticeLabel = (label: string) =>
  label.replace(/(?<![\w.,])\d+(?:[.,]\d+)*(?![\w])/g, "••••••");
export function needsTransactionNotice(op: Operation) {
  return (
    (!op.cancelledAt &&
      (op.status === "executing" ||
        op.status === "partial" ||
        op.recovery?.state === "running" ||
        (op.status === "completed" &&
          (!op.verified ||
            (op.input.zapOut && op.zapOut?.state !== "completed"))))) ||
    op.steps.some(
      (s) =>
        ["submitted", "unknown"].includes(s.status) ||
        (!op.cancelledAt && s.status === "signed"),
    )
  );
}
export function restoreTransactionNotices(
  items: TransactionNotice[],
  operations: Operation[],
  wallet: string,
) {
  const missing = operations.filter(
    (op) =>
      op.wallet === wallet &&
      needsTransactionNotice(op) &&
      !items.some((n) => n.operationId === op.id),
  );
  return missing.length
    ? [
        ...items,
        ...missing.map((op) => ({
          key: `restored:${op.id}`,
          wallet,
          operationId: op.id,
          label: op.summary,
        })),
      ]
    : items;
}
