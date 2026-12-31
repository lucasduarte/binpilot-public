import type { RecentClosed } from "./recent-closed";
import type { ClosedPositionPnl } from "./types";
import type { SortColumns, TableSort } from "./table-sort";
import { SOL } from "./tokens";
import { closedResultPnl } from "./position-unit";

/** The closed positions as rows of a table (closed-positions-table.tsx):
 * what each source (a close of this terminal, the wallet's Meteora history)
 * says about it, in one shape. A dollar-world row (TOKEN-USDC pool) has only
 * its US$ side: in SOL it has no value and sinks in a sort. */
export interface ClosedRow {
  key: string;
  source: RecentClosed;
  position?: string;
  pool?: string;
  /** Name kept with the record, for a pool whose mints are unknown. */
  name: string;
  x?: { mint: string; symbol?: unknown };
  y?: { mint: string; symbol?: unknown };
  openedAt?: string;
  closedAt?: string;
  durationMs?: number;
  dollar: boolean;
  /** Closed outside this terminal (indexed Meteora history). */
  external: boolean;
  pnl?: ClosedPositionPnl;
}
export type ClosedUnit = "sol" | "usd";
export type ClosedResult = "all" | "gain" | "loss";

const word = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;

export function closedRow(source: RecentClosed): ClosedRow {
  const pnl =
    source.kind === "wallet" ? source.position.pnl : source.operation.closedPnl;
  const closedAt = word(pnl?.closedAt) ?? word(source.closedAt);
  const lasted =
    Date.parse(closedAt ?? "") - Date.parse(word(pnl?.openedAt) ?? "");
  const base = {
    key: source.key,
    source,
    closedAt,
    openedAt: word(pnl?.openedAt),
    durationMs: Number.isFinite(lasted) && lasted >= 0 ? lasted : undefined,
    dollar: pnl?.quote === "USDC",
    pnl,
  };
  if (source.kind === "wallet") {
    const { pool, address } = source.position;
    return {
      ...base,
      position: address,
      pool: pool.address,
      name: pool.name || "Posição",
      ...(pool.tokenX && pool.tokenY
        ? {
            x: { mint: pool.tokenX, symbol: pool.symbolX },
            y: { mint: pool.tokenY, symbol: pool.symbolY },
          }
        : {}),
      external: true,
    };
  }
  const { details, input } = source.operation;
  const tokenX = word(details.tokenX),
    tokenY = word(details.tokenY);
  return {
    ...base,
    position: input.position,
    pool: input.pool,
    name: word(details.name) ?? "Posição",
    ...(tokenX && tokenY
      ? {
          x: { mint: tokenX, symbol: details.symbolX },
          y: { mint: tokenY, symbol: details.symbolY },
        }
      : {}),
    external: false,
  };
}

const finite = (value?: number) =>
  value !== undefined && Number.isFinite(value) ? value : undefined;

/** The row's result, fees and percent in the screen's currency; a dollar
 * row always in US$ (the choice never converts it), a SOL one with its real
 * dollars (closedResultPnl). */
export function closedFigures(row: ClosedRow, unit: ClosedUnit) {
  const usd = row.dollar || unit === "usd";
  const pnl = row.pnl && closedResultPnl(row.pnl);
  return {
    pnl: finite(usd ? pnl?.usd : pnl?.sol),
    fees: finite(usd ? pnl?.feesUsd : pnl?.feesSol),
    percent: finite(usd ? pnl?.usdPercent : pnl?.solPercent),
  };
}

const plain = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s/·-]+/g, " ")
    .trim();

/** Rows with every word of `query` (a ticker, the pair, an address or a
 * mint) and the result asked for. `ticker` reads a mint's name as the screen
 * shows it. A row at zero or without a result is only under "Todas". */
export function filterClosedRows(
  rows: readonly ClosedRow[],
  query: string,
  result: ClosedResult,
  unit: ClosedUnit,
  ticker: (mint: string) => string | undefined = () => undefined,
): ClosedRow[] {
  const words = plain(query).split(" ").filter(Boolean);
  return rows.filter((row) => {
    if (result !== "all") {
      const value = closedFigures(row, unit).pnl ?? 0;
      if (result === "gain" ? value <= 0 : value >= 0) return false;
    }
    if (!words.length) return true;
    const text = plain(
      [
        row.name,
        ...[row.x, row.y].flatMap((token) =>
          token ? [String(token.symbol ?? ""), ticker(token.mint) ?? ""] : [],
        ),
        row.position ?? "",
        row.pool ?? "",
        row.x?.mint ?? "",
        row.y?.mint ?? "",
      ].join(" "),
    );
    return words.every((each) => text.includes(each));
  });
}

export type ClosedColumn =
  | "pool"
  | "closedAt"
  | "duration"
  | "fees"
  | "pnl"
  | "percent";
export const NEWEST_CLOSED: TableSort<ClosedColumn> = {
  key: "closedAt",
  dir: "desc",
};
/** The order in use on a screen that hides some columns (dashboard.css:
 * `closed-extra` up to 900 px, `closed-percent` too on a phone): by a hidden
 * one nothing would say why, so the newest come first. */
export function closedSortOn(
  sort: TableSort<ClosedColumn> | undefined,
  screen: "wide" | "narrow" | "phone",
) {
  const unseen: readonly ClosedColumn[] =
    screen === "wide"
      ? []
      : [
          "duration",
          "fees",
          ...(screen === "phone" ? ["percent" as const] : []),
        ];
  return sort && unseen.includes(sort.key) ? NEWEST_CLOSED : sort;
}

/** Sort keys. A dollar row has no SOL amount: in SOL it goes last. Names go
 * by the tickers on screen (`ticker`), not by what an old record kept. */
export const closedColumns = (
  unit: ClosedUnit,
  ticker: (mint: string) => string | undefined = () => undefined,
): SortColumns<ClosedRow, ClosedColumn> => {
  const symbol = (token: { mint: string; symbol?: unknown }) =>
    token.mint === SOL
      ? "SOL"
      : (ticker(token.mint) ?? String(token.symbol ?? ""));
  const figure =
    (key: "pnl" | "fees" | "percent") =>
    (row: ClosedRow): number | undefined =>
      row.dollar && unit === "sol" && key !== "percent"
        ? undefined
        : closedFigures(row, unit)[key];
  return {
    pool: {
      value: (row) =>
        row.x && row.y ? `${symbol(row.x)}/${symbol(row.y)}` : row.name,
      first: "asc",
    },
    closedAt: {
      value: (row) => (row.closedAt ? new Date(row.closedAt) : undefined),
      first: "desc",
    },
    duration: { value: (row) => row.durationMs, first: "desc" },
    fees: { value: figure("fees"), first: "desc" },
    pnl: { value: figure("pnl"), first: "desc" },
    percent: { value: figure("percent"), first: "desc" },
  };
};
