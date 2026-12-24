/** "Geral": the whole portfolio's PnL, over every type tab of both worlds,
 * in US$. Nothing is recomputed here: each (world, type) cell reads the very
 * functions behind that tab's cards (portfolioPnl / portfolioPnlTotals /
 * portfolioValueSol / portfolioTotals / blueChipClosedPnl for SOL,
 * portfolioUsdTotals / blueChipClosedUsd for the dollar world) over the
 * tab's own set (panelPositions / summaryClosed), and only ADDS the results.
 * An open SOL position enters with its own result in dollars (position-unit.ts
 * resultPnl, as its card says); what it is worth, its fees and the closed SOL
 * records are converted with the panel's SOL price (pnlUsdFromSol). The SOL
 * figure stays beside it. A missing figure is never counted as zero: the sum says
 * `partial`. Pure: no I/O, no clock. */
import { portfolioPnl, portfolioTotals } from "./dashboard";
import { pnlUsdFromSol, portfolioValueSol } from "./portfolio-pnl-totals";
import {
  blueChipClosedUsd,
  portfolioUsdTotals,
  type ClosedUsdRecord,
} from "./portfolio-usd-totals";
import {
  BLUE_CHIP_CLOSED_SINCE,
  blueChipClosedPnl,
  countedClosedPnl,
  inBlueChipEra,
} from "./blue-chip-closed-pnl";
import { filterClosedWorld } from "./portfolio-world";
import { dollarResultSum, resultPnl } from "./position-unit";
import { inRangeCard, summaryClosed } from "./panel-summary";
import { panelPositions, panelTabId, type PanelTabId } from "./world-panel";
import type { KindOf, PositionKind } from "./position-kind";
import type { Quote } from "./quote";
import type { Position } from "./types";

type ClosedRecord = ClosedUsdRecord & { key: string };

/** One sum in US$ (and its SOL-world part in SOL). */
export type OverallFigure = {
  /** US$: the SOL world's in dollars + the dollar world. */
  usd: number | undefined;
  /** The SOL world's part, in SOL (undefined: no SOL figure in it). */
  sol: number | undefined;
  /** Some position / record lacks the figure, or the SOL price is missing. */
  partial: boolean;
};

export type OverallRow = {
  /** The tab of the row ("manual": both worlds' manual positions; "all":
   * the whole portfolio). */
  id: PanelTabId | "all";
  open: OverallFigure;
  closed: OverallFigure;
  total: OverallFigure;
  /** Total over what was put in (open deposits + closed deposits, in US$);
   * only over a complete base. */
  percent: number | undefined;
  /** Open positions and closed records of the era in the row. */
  positions: number;
  closedCount: number;
};

export type OverallPnl = OverallRow & {
  /** "Colocado × agora" of everything, in US$. */
  now: OverallFigure;
  /** "Taxas a coletar" of everything, in US$. */
  fees: OverallFigure;
  /** "Dentro da faixa" of both worlds. */
  inRange: { inside: number; total: number };
};

const ZERO: OverallFigure = { usd: 0, sol: undefined, partial: false };

function add(a: OverallFigure, b: OverallFigure): OverallFigure {
  return {
    usd:
      a.usd === undefined ? b.usd : b.usd === undefined ? a.usd : a.usd + b.usd,
    sol:
      a.sol === undefined ? b.sol : b.sol === undefined ? a.sol : a.sol + b.sol,
    partial:
      a.partial ||
      b.partial ||
      (a.usd === undefined && b.usd !== undefined) ||
      (b.usd === undefined && a.usd !== undefined),
  };
}

/** A SOL figure as the panel shows it in US$: × price, else the positions'
 * own US$ sum (the PnL card's fallback). */
function fromSol(
  sol: number | undefined,
  ownUsd: number | undefined,
  price: number | undefined,
  partial: boolean,
): OverallFigure {
  const usd = sol === 0 ? 0 : (pnlUsdFromSol(sol, price) ?? ownUsd);
  return {
    usd,
    sol,
    partial: partial || (sol !== undefined && usd === undefined),
  };
}

type Cell = {
  open: OverallFigure;
  closed: OverallFigure;
  now: OverallFigure;
  fees: OverallFigure;
  /** US$ put in; undefined: the base is not complete. */
  placed: number | undefined;
  positions: number;
  closedCount: number;
};

/** What the open positions put in, in dollars at the price of each deposit's
 * day; undefined unless every one with a result has it. */
function openDepositsUsd(open: readonly Position[]) {
  let sum = 0;
  for (const p of open) {
    const pnl = resultPnl(p);
    if (typeof pnl?.usd !== "number" || !Number.isFinite(pnl.usd)) continue;
    const usd = pnl.depositsUsd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
    sum += usd;
  }
  return sum;
}

/** What the SOL closed records of the era put in, in US$ at the time of each
 * deposit (their own `depositsUsd`), over the very records blueChipClosedPnl
 * sums; undefined unless every one has it. */
function closedDepositsUsd(closed: readonly ClosedRecord[]) {
  const cutoff = Date.parse(BLUE_CHIP_CLOSED_SINCE);
  let sum = 0;
  for (const record of filterClosedWorld(closed, "SOL")) {
    if (!inBlueChipEra(record, cutoff)) continue;
    if (countedClosedPnl(record.pnl, "SOL") === undefined) continue;
    const usd = record.pnl?.depositsUsd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
    sum += usd;
  }
  return sum;
}

/** One (world, type) cell: the tab's own card computations. `basePrice`:
 * the SOL price the base (what was put in) is converted with when the
 * panel's `price` is missing. */
function cell(
  world: Quote,
  positions: readonly Position[],
  closed: readonly ClosedRecord[],
  price: number | undefined,
  basePrice: number | undefined,
): Cell {
  if (world === "SOL") {
    const open = [...positions];
    const pnl = portfolioPnl(open, true);
    const value = portfolioValueSol(open);
    const fees = portfolioTotals(open);
    const done = blueChipClosedPnl([...closed]);
    // Open: the positions' own results in dollars (each deposit at the price
    // of its day), the ones their cards show; what was put in likewise.
    const result = dollarResultSum(open);
    const openPlaced = openDepositsUsd(open);
    // Without the panel's SOL price (no SOL position open), the closed base is
    // still known: at the dollar world's SOL price, else at the closed
    // records' own US$ deposits.
    const closedPlaced =
      done.covered === 0
        ? 0
        : done.deposits === undefined
          ? undefined
          : (pnlUsdFromSol(done.deposits, price ?? basePrice) ??
            closedDepositsUsd(closed));
    return {
      open: {
        usd: pnl.total === 0 ? 0 : result.value,
        sol: pnl.sol.value,
        partial: !result.complete || !pnl.sol.complete,
      },
      closed:
        done.total === 0
          ? ZERO
          : fromSol(done.sol, done.usd, price, done.covered < done.total),
      now: fromSol(value.value, undefined, price, !value.complete),
      fees:
        fees.feesSol.value !== undefined
          ? fromSol(
              fees.feesSol.value,
              undefined,
              price,
              !fees.feesSol.complete,
            )
          : {
              usd: fees.feesUsd.value,
              sol: undefined,
              partial: !fees.feesUsd.complete,
            },
      placed:
        openPlaced === undefined || closedPlaced === undefined
          ? undefined
          : openPlaced + closedPlaced,
      positions: pnl.total,
      closedCount: done.total,
    };
  }
  const open = portfolioUsdTotals(positions);
  const done = blueChipClosedUsd(closed);
  const figure = (usd: number | undefined, partial: boolean) => ({
    usd,
    sol: undefined,
    partial,
  });
  return {
    open: open.total === 0 ? ZERO : figure(open.pnl, open.covered < open.total),
    closed:
      done.total === 0 ? ZERO : figure(done.usd, done.covered < done.total),
    now: figure(open.value.value, !open.value.complete),
    fees: figure(open.fees.value, !open.fees.complete),
    placed:
      (open.covered === 0 || open.depositsComplete) &&
      (done.covered === 0 || done.deposits !== undefined)
        ? (open.deposits ?? 0) + (done.deposits ?? 0)
        : undefined,
    positions: open.total,
    closedCount: done.total,
  };
}

function row(
  id: PanelTabId | "all",
  cells: readonly Cell[],
): OverallRow & Cell {
  const sum = (pick: (c: Cell) => OverallFigure) =>
    cells.map(pick).reduce(add, ZERO);
  const open = sum((c) => c.open);
  const closed = sum((c) => c.closed);
  const total = add(open, closed);
  const placed = cells.some((c) => c.placed === undefined)
    ? undefined
    : cells.reduce((s, c) => s + (c.placed ?? 0), 0);
  return {
    id,
    open,
    closed,
    total,
    now: sum((c) => c.now),
    fees: sum((c) => c.fees),
    placed,
    percent:
      placed && total.usd !== undefined && !total.partial
        ? (total.usd / placed) * 100
        : undefined,
    positions: cells.reduce((s, c) => s + c.positions, 0),
    closedCount: cells.reduce((s, c) => s + c.closedCount, 0),
  };
}

/** The whole portfolio and its rows, one per type tab: SOL · Auto Grid,
 * SOL · Auto Grid dual, Dólar · Auto Grid, Dólar · Auto Grid dual, Manuais
 * (both worlds). A row is listed while its tab is on the board (`tabs`) or
 * it has an open position or a closed record of the era, so the rows always
 * add up to the total. */
export function overallPnl(input: {
  positions: readonly Position[];
  closed: readonly ClosedRecord[];
  kindOf: KindOf;
  closedKindOf: KindOf;
  /** The panel's SOL price (solPriceUsd). */
  solUsd: number | undefined;
  /** A SOL price for the percent base only, used when `solUsd` is missing:
   * the dollar world's verified one (Position.costSolUsd, the terminal's
   * dollarSolUsd). */
  baseSolUsd?: number;
  /** The tabs on the board (worldTabs ids). */
  tabs?: readonly PanelTabId[];
}): { total: OverallPnl; rows: OverallRow[] } {
  const cellOf = (world: Quote, kind: PositionKind) =>
    cell(
      world,
      panelPositions(input.positions, world, kind, input.kindOf),
      summaryClosed(input.closed, kind, input.closedKindOf),
      input.solUsd,
      input.baseSolUsd,
    );
  const kinds: PositionKind[] = ["auto-grid", "dual", "manual"];
  const cells = new Map<string, Cell>();
  for (const world of ["SOL", "USDC"] as const)
    for (const kind of kinds)
      cells.set(`${world}:${kind}`, cellOf(world, kind));
  const rowOf = (id: PanelTabId) =>
    row(
      id,
      id === "manual"
        ? [cells.get("SOL:manual")!, cells.get("USDC:manual")!]
        : [cells.get(id)!],
    );
  const ids: PanelTabId[] = [
    panelTabId("SOL", "auto-grid"),
    panelTabId("SOL", "dual"),
    panelTabId("USDC", "auto-grid"),
    panelTabId("USDC", "dual"),
    "manual",
  ];
  const rows = ids
    .map(rowOf)
    .filter(
      (r) =>
        input.tabs?.includes(r.id as PanelTabId) ||
        r.positions > 0 ||
        r.closedCount > 0,
    );
  const all = row("all", [...cells.values()]);
  const inRange = (["SOL", "USDC"] as const)
    .map((world) => inRangeCard(input.positions, world))
    .reduce(
      (s, c) => ({ inside: s.inside + c.inside, total: s.total + c.total }),
      { inside: 0, total: 0 },
    );
  const strip = (r: OverallRow & Cell): OverallRow => ({
    id: r.id,
    open: r.open,
    closed: r.closed,
    total: r.total,
    percent: r.percent,
    positions: r.positions,
    closedCount: r.closedCount,
  });
  return {
    total: { ...strip(all), now: all.now, fees: all.fees, inRange },
    rows: rows.map(strip),
  };
}
