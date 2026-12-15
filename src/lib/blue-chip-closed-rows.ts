import {
  BLUE_CHIP_CLOSED_SINCE,
  countedClosedPnl,
  inBlueChipEra,
  type ClosedRecord,
} from "./blue-chip-closed-pnl";
import { filterClosedWorld } from "./portfolio-world";
import type { Quote } from "./quote";

export type ClosedListRecord = ClosedRecord & { key?: string; name?: string };

/** One line of the "PnL fechadas" box, in the card's own unit (SOL for the
 * SOL card, US$ for the dollar one). A figure that is not known is
 * undefined (shown as "—"), never zero. */
export type ClosedPnlRow = {
  key: string;
  name: string;
  closedAt?: string;
  /** What went in: the deposits. */
  deposited?: number;
  /** What came out: withdrawals plus fees and rewards claimed. */
  withdrawn?: number;
  /** The position's PnL, only when the card sums it. */
  pnl?: number;
  percent?: number;
};

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * The closed positions the "PnL fechadas" card of `world` counts (its
 * `total`: same world filter and same blue-chip-era cutoff as
 * blueChipClosedPnl / blueChipClosedUsd), newest close first. The PnL of a
 * row is set only when the card sums it (its `covered`), so the rows' PnL
 * adds up to the card's figure. Pure: no I/O, no clock.
 */
export function blueChipClosedRows(
  allClosed: readonly ClosedListRecord[],
  world: Quote,
  since: string = BLUE_CHIP_CLOSED_SINCE,
): ClosedPnlRow[] {
  const cutoff = Date.parse(since);
  const rows: { row: ClosedPnlRow; ms: number; index: number }[] = [];
  filterClosedWorld(allClosed, world).forEach((record, index) => {
    if (!inBlueChipEra(record, cutoff)) return;
    const { pnl, closedAt } = record;
    const closedMs = closedAt ? Date.parse(closedAt) : NaN;
    const sol = world === "SOL";
    const value = countedClosedPnl(pnl, world);
    const deposited = sol ? pnl?.depositsSol : pnl?.depositsUsd;
    const withdrawals = sol ? pnl?.withdrawalsSol : pnl?.withdrawalsUsd;
    const fees = sol ? pnl?.feesSol : pnl?.feesUsd;
    const ownPercent = sol ? pnl?.solPercent : pnl?.usdPercent;
    rows.push({
      row: {
        key: record.key || `row:${index}`,
        name: record.name || "Posição",
        closedAt: closedAt || pnl?.closedAt,
        deposited: known(deposited) ? deposited : undefined,
        withdrawn: known(withdrawals)
          ? withdrawals + (known(fees) ? fees : 0)
          : undefined,
        pnl: value,
        percent:
          value === undefined
            ? undefined
            : known(ownPercent)
              ? ownPercent
              : known(deposited) && deposited > 0
                ? (value / deposited) * 100
                : undefined,
      },
      ms: Number.isFinite(closedMs) ? closedMs : -Infinity,
      index,
    });
  });
  return rows
    .sort((a, b) => b.ms - a.ms || a.index - b.index)
    .map(({ row }) => row);
}
