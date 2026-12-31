import type { WalletClosedPosition } from "./types";
import type { Quote } from "./quote";
import { filterClosedWorld } from "./portfolio-world";
import { closedResultPnl } from "./position-unit";

/** Realized performance over closed positions (Meteora history). Only
 * positions with an indexed absolute PnL count; the others are reported as
 * pending, never as zero. Every function takes the `world` it reads (default
 * "SOL", the one every existing caller means): the closes of the other world
 * are not counted at all, not even as pending, so a net or a win rate never
 * mixes SOL and dollar results. The dollar world's unit is "usd"; a SOL close
 * read in "usd" gives its real dollars (closedResultPnl). */
export type PnlUnit = "sol" | "usd";
export const PERFORMANCE_TIME_ZONE = "America/Sao_Paulo";

export interface PerformanceStats {
  closes: number;
  pending: number;
  wins: number;
  losses: number;
  net: number;
  /** Percent of decided closes (wins + losses) that won. */
  winRate?: number;
  /** Gross profit / gross loss; undefined without losses. */
  profitFactor?: number;
  avgWin?: number;
  avgLoss?: number;
}

type Close = { value: number; closedAt: string };
function ready(positions: WalletClosedPosition[], unit: PnlUnit, world: Quote) {
  const closes: Close[] = [];
  let pending = 0;
  const seen = new Set<string>();
  for (const p of filterClosedWorld(positions, world)) {
    if (seen.has(p.address)) continue;
    seen.add(p.address);
    const value = unit === "sol" ? p.pnl.sol : closedResultPnl(p.pnl).usd;
    if (
      // "partial" still carries the absolute PnL (only deposits/percentages
      // await review), which is all these stats use.
      p.pnl.status === "unavailable" ||
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !p.pnl.closedAt ||
      !Number.isFinite(Date.parse(p.pnl.closedAt))
    ) {
      pending++;
      continue;
    }
    closes.push({ value, closedAt: p.pnl.closedAt });
  }
  return { closes, pending };
}

/** World: the one asked for (default SOL). */
export function performanceStats(
  positions: WalletClosedPosition[],
  unit: PnlUnit,
  world: Quote = "SOL",
): PerformanceStats {
  const { closes, pending } = ready(positions, unit, world);
  const wins = closes.filter((c) => c.value > 0);
  const losses = closes.filter((c) => c.value < 0);
  const gain = wins.reduce((s, c) => s + c.value, 0);
  const loss = -losses.reduce((s, c) => s + c.value, 0);
  const decided = wins.length + losses.length;
  return {
    closes: closes.length,
    pending,
    wins: wins.length,
    losses: losses.length,
    net: closes.reduce((s, c) => s + c.value, 0),
    winRate: decided ? (wins.length / decided) * 100 : undefined,
    profitFactor: loss > 0 ? gain / loss : undefined,
    avgWin: wins.length ? gain / wins.length : undefined,
    avgLoss: losses.length ? -loss / losses.length : undefined,
  };
}

const dayKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: PERFORMANCE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
/** YYYY-MM-DD of an instant in the São Paulo calendar. World: both (a date,
 * no amounts). */
export const localDay = (iso: string) => dayKey.format(new Date(iso));

/** Realized PnL per local day. World: the one asked for (default SOL). */
export function dailyPnl(
  positions: WalletClosedPosition[],
  unit: PnlUnit,
  world: Quote = "SOL",
) {
  const days = new Map<string, { pnl: number; count: number }>();
  for (const c of ready(positions, unit, world).closes) {
    const key = localDay(c.closedAt);
    const day = days.get(key) ?? { pnl: 0, count: 0 };
    day.pnl += c.value;
    day.count++;
    days.set(key, day);
  }
  return days;
}

/** Running total after each close, in close order. World: the one asked for
 * (default SOL). */
export function cumulativePnl(
  positions: WalletClosedPosition[],
  unit: PnlUnit,
  world: Quote = "SOL",
) {
  let total = 0;
  return ready(positions, unit, world)
    .closes.sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt))
    .map((c) => ({ at: c.closedAt, value: (total += c.value) }));
}

/** Weeks (Sunday first) of a month as YYYY-MM-DD cells; null outside it.
 * World: both (a calendar, no amounts). */
export function monthGrid(year: number, month: number) {
  const first = new Date(Date.UTC(year, month, 1));
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: (string | null)[] = Array(first.getUTCDay()).fill(null);
  for (let d = 1; d <= days; d++)
    cells.push(
      `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    );
  while (cells.length % 7) cells.push(null);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** The closed positions of each local day (São Paulo), newest first; a close
 * whose PnL is still pending is listed too (its day total leaves it out, as
 * dailyPnl). World: the one asked for (default SOL). */
export function closesByDay(
  positions: WalletClosedPosition[],
  world: Quote = "SOL",
) {
  const days = new Map<string, WalletClosedPosition[]>();
  const seen = new Set<string>();
  for (const p of filterClosedWorld(positions, world)) {
    const at = p.pnl.closedAt;
    if (seen.has(p.address) || !at || !Number.isFinite(Date.parse(at)))
      continue;
    seen.add(p.address);
    const key = localDay(at);
    days.set(key, [...(days.get(key) ?? []), p]);
  }
  for (const list of days.values())
    list.sort(
      (a, b) => Date.parse(b.pnl.closedAt!) - Date.parse(a.pnl.closedAt!),
    );
  return days;
}
