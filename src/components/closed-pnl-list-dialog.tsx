"use client";
import { uiText } from "@/lib/i18n";
import { X } from "@phosphor-icons/react";
import { Modal } from "./modal";
import { SortHeader, useTableSort } from "./sort-header";
import type { SortColumns } from "@/lib/table-sort";
import { closedDate, storedSymbol } from "./closed-position-card";
import { cardAmount } from "@/lib/card-format";
import { percentText } from "@/lib/portfolio-pnl-totals";
import { usdText } from "@/lib/portfolio-usd-totals";
import type { ClosedPnlRow } from "@/lib/blue-chip-closed-rows";
import type { Quote } from "@/lib/quote";
import type { Operation, WalletHistoryPool } from "@/lib/types";

const VEIL = "••••••";

/** Sortable columns of the closed positions box. */
const CLOSED_COLUMNS = {
  name: { value: (r: ClosedPnlRow) => r.name, first: "asc" },
  deposited: { value: (r: ClosedPnlRow) => r.deposited, first: "desc" },
  withdrawn: { value: (r: ClosedPnlRow) => r.withdrawn, first: "desc" },
  pnl: { value: (r: ClosedPnlRow) => r.pnl, first: "desc" },
  closedAt: {
    value: (r: ClosedPnlRow) => (r.closedAt ? new Date(r.closedAt) : undefined),
    first: "desc",
  },
} satisfies SortColumns<ClosedPnlRow>;

export function closedPoolName(pool: WalletHistoryPool) {
  return pool.tokenX && pool.tokenY
    ? `${storedSymbol(pool.tokenX, pool.symbolX)}/${storedSymbol(pool.tokenY, pool.symbolY)}`
    : pool.name || "Posição";
}

export function closedOperationName(op: Operation) {
  const x = typeof op.details.tokenX === "string" ? op.details.tokenX : "";
  const y = typeof op.details.tokenY === "string" ? op.details.tokenY : "";
  if (x && y)
    return `${storedSymbol(x, op.details.symbolX)}/${storedSymbol(y, op.details.symbolY)}`;
  return typeof op.details.name === "string" && op.details.name
    ? op.details.name
    : "Posição";
}

/** The line "N posições fechadas" of a "PnL fechadas" card, as a link that
 * opens the box listing them. Plain text when there is nothing to list. */
export function ClosedCountLink({
  text,
  count,
  onOpen,
}: {
  text: string;
  count: number;
  onOpen: () => void;
}) {
  if (!count) return <span>{uiText(text)}</span>;
  return (
    <button
      type="button"
      className="text-button closed-count-link"
      onClick={onOpen}
    >
      {uiText(text)}
    </button>
  );
}

/** Read-only box of the closed positions a "PnL fechadas" card counts, in
 * the card's unit: what went in, what came out, the PnL and the close date.
 * Privacy mode veils the amounts. */
export function ClosedPnlListDialog({
  world,
  rows,
  hidden,
  onClose,
}: {
  world: Quote;
  rows: ClosedPnlRow[];
  hidden: boolean;
  onClose: () => void;
}) {
  // The rows come latest close first; a header click re-sorts (remembered).
  const table = useTableSort("closed-pnl", CLOSED_COLUMNS);
  const head = (
    key: keyof typeof CLOSED_COLUMNS,
    label: string,
    title?: string,
  ) => (
    <SortHeader
      column={key}
      sort={table.sort}
      onSort={table.toggle}
      title={uiText(title)}
    >
      {uiText(label)}
    </SortHeader>
  );
  const money = (value: number | undefined, signed = false) =>
    value === undefined
      ? "—"
      : hidden
        ? VEIL
        : world === "SOL"
          ? cardAmount(value, "sol", signed)
          : usdText(value, signed);
  return (
    <Modal
      className="closed-pnl-list-dialog"
      labelledBy="closed-pnl-list-title"
      onClose={onClose}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {uiText(world === "SOL" ? "PnL fechadas" : "PnL fechadas · USD")}
          </span>
          <h2 id="closed-pnl-list-title">
            {uiText(rows.length)}{" "}
            {rows.length === 1
              ? uiText("posição fechada")
              : uiText("posições fechadas")}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          data-autofocus
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      <div className="closed-pnl-list-scroll">
        <table className="closed-pnl-list-table">
          <thead>
            <tr>
              {uiText(head("name", "Par"))}
              {uiText(head("deposited", "Entrou"))}
              {uiText(
                head("withdrawn", "Saiu", "Resgates + taxas e recompensas"),
              )}
              {uiText(head("pnl", "PnL"))}
              {uiText(head("closedAt", "Fechada"))}
            </tr>
          </thead>
          <tbody>
            {table.apply(rows).map((row) => (
              <tr key={row.key}>
                <td>{row.name === "Posição" ? uiText(row.name) : row.name}</td>
                <td>{money(row.deposited)}</td>
                <td>{money(row.withdrawn)}</td>
                <td
                  className={
                    hidden || !row.pnl
                      ? undefined
                      : row.pnl < 0
                        ? "negative"
                        : "positive"
                  }
                >
                  {money(row.pnl, true)}
                  {row.pnl !== undefined && !hidden && (
                    <small> {uiText(percentText(row.percent))}</small>
                  )}
                </td>
                <td>{uiText(closedDate(row.closedAt) ?? "—")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
