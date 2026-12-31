import { inEnglish } from "./i18n";
import { operationName } from "./operation-name";
import type { Operation } from "./types";

/** The periods of Histórico: "7d", "30d", "90d" or "all". */
export const LEDGER_WINDOWS = ["7d", "30d", "90d", "all"] as const;
export type LedgerWindow = (typeof LEDGER_WINDOWS)[number];

/** "7 dias", …, "Tudo": the filter's buttons. */
export const ledgerWindowLabel = (window: string) =>
  window === "all" ? "Tudo" : `${Number.parseInt(window)} dias`;

/** "últimos 30 dias" or "todo o histórico": said next to the numbers the
 * period filters. */
export const ledgerPeriodText = (window: string) =>
  window === "all"
    ? "todo o histórico"
    : `últimos ${Number.parseInt(window)} dias`;

/** An operation inside the chosen period (Histórico's numbers and table). */
export const inLedgerWindow = (op: Operation, window: string, now: number) =>
  window === "all" ||
  new Date(op.createdAt).getTime() > now - Number.parseInt(window) * 86_400_000;

/** An operation the search matches (Histórico's table and its CSV): its name
 * as the table shows it, in either language (the CSV is written by a server
 * that does not know which one is on screen), its summary, pool and id. */
export const matchesLedgerSearch = (op: Operation, search: string) => {
  const name = operationName(op) ?? "";
  return [name, inEnglish(name), op.summary, op.details?.name, op.id]
    .join(" ")
    .toLowerCase()
    .includes(search.trim().toLowerCase());
};

/** The operations the table shows: the period, then the search. The CSV
 * export reads the same, so the file holds what is on screen. */
export const filterLedger = (
  operations: readonly Operation[],
  window: string,
  search: string,
  now: number,
) =>
  operations.filter(
    (op) => inLedgerWindow(op, window, now) && matchesLedgerSearch(op, search),
  );

/** A period the export accepts ("all" for anything else). */
export const ledgerWindowParam = (value: string | null): LedgerWindow =>
  (LEDGER_WINDOWS as readonly string[]).includes(value ?? "")
    ? (value as LedgerWindow)
    : "all";
