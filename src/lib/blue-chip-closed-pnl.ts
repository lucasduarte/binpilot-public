import { cardAmount } from "./card-format";
import { percentText } from "./portfolio-pnl-totals";
import type { Quote } from "./quote";
import type { ClosedPositionPnl } from "./types";
import { filterClosedWorld, type ClosedWorldCarrier } from "./portfolio-world";
import { closedResultPnl } from "./position-unit";

/** A closed record as the card reads it: its PnL and close time, plus what
 * says its world (`pnl.quote`, `quote` or `pool`; none = SOL). */
export type ClosedRecord = {
  pnl?: ClosedPositionPnl;
  closedAt?: string;
} & ClosedWorldCarrier;

/** Use all available history unless a caller requests a later start. */
export const BLUE_CHIP_CLOSED_SINCE = new Date(0).toISOString();

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function inBlueChipEra(
  { pnl, closedAt }: Pick<ClosedRecord, "pnl" | "closedAt">,
  cutoff: number,
): boolean {
  const closedMs = closedAt ? Date.parse(closedAt) : NaN;
  if (Number.isFinite(closedMs) && closedMs < cutoff) return false;
  const opened = pnl?.openedAt ? Date.parse(pnl.openedAt) : NaN;
  return !(Number.isFinite(opened) && opened < cutoff);
}

/** The PnL a "PnL fechadas" card sums for a record of the era, in the card's
 * world (SOL: `pnl.sol`; dollar: `pnl.usd`), or undefined when the card
 * leaves it out of the sums (its `covered`): no PnL, no open time (it cannot
 * be placed in the era), unavailable, or no figure in that unit. Pure. */
export function countedClosedPnl(
  pnl: ClosedPositionPnl | undefined,
  world: Quote,
): number | undefined {
  if (!pnl || pnl.status === "unavailable") return undefined;
  const opened = pnl.openedAt ? Date.parse(pnl.openedAt) : NaN;
  if (!Number.isFinite(opened)) return undefined;
  const value = world === "SOL" ? pnl.sol : pnl.usd;
  return known(value) ? value : undefined;
}

export function blueChipClosedPnl(
  allClosed: ClosedRecord[],
  since: string = BLUE_CHIP_CLOSED_SINCE,
) {
  const closed = filterClosedWorld(allClosed, "SOL");
  const cutoff = Date.parse(since);
  let sol = 0;
  let usd = 0;
  let usdCovered = 0;
  let deposits = 0;
  let withDeposits = 0;
  let covered = 0;
  let total = 0;
  for (const record of closed) {
    if (!inBlueChipEra(record, cutoff)) continue;
    total++;
    const value = countedClosedPnl(record.pnl, "SOL");
    if (value === undefined || !record.pnl) continue;
    const pnl = record.pnl;
    sol += value;
    if (known(pnl.depositsSol) && pnl.depositsSol > 0) {
      deposits += pnl.depositsSol;
      withDeposits++;
    }
    const dollars = closedResultPnl(pnl).usd;
    if (known(dollars)) {
      usd += dollars;
      usdCovered++;
    }
    covered++;
  }
  return {
    sol: covered ? sol : undefined,
    /** Sum of the positions' results in real dollars (closedResultPnl), only
     * when every covered position has one. */
    usd: covered && usdCovered === covered ? usd : undefined,
    /** The same over the `usdCovered` positions that have one. */
    usdKnown: usdCovered ? usd : undefined,
    usdCovered,
    deposits: covered && withDeposits === covered ? deposits : undefined,
    /** Only over a complete base: a percent over some of the positions would
     * not match the SOL figure beside it. */
    percent:
      covered && withDeposits === covered ? (sol / deposits) * 100 : undefined,
    covered,
    total,
  };
}

export type ClosedPnlCard = {
  value: string;
  tone?: "positive" | "negative";
  /** Carries amounts: veiled in privacy mode. */
  amountLine?: string;
  /** Only a count: shown even in privacy mode. */
  countLine: string;
  title: string;
};

const TITLE =
  "Resultado em SOL das posições encerradas com histórico disponível. O percentual usa o total aportado em SOL. O aluguel das contas fica fora da soma.";

/** The wallet's history did not answer (yet): the card counts only what the
 * bot closed, and says it. */
export const partialClosedCard = <C extends { countLine: string }>(
  card: C,
  partial: boolean,
): C =>
  partial ? { ...card, countLine: `${card.countLine} · parcial` } : card;

/** The "PnL fechadas" card. World: SOL only (the dollar world has
 * blueChipClosedUsdCard). */
export function blueChipClosedCard(
  closed: ClosedRecord[],
  loaded: boolean,
): ClosedPnlCard {
  if (!loaded) return { value: "—", countLine: "Consultando…", title: TITLE };
  const sum = blueChipClosedPnl(closed);
  if (!sum.total)
    return { value: "—", countLine: "Nenhuma fechada ainda", title: TITLE };
  if (sum.sol === undefined)
    return {
      value: "—",
      countLine: `0 de ${sum.total} com PnL`,
      title: TITLE,
    };
  return {
    value: cardAmount(sum.sol, "sol", true),
    tone: sum.sol === 0 ? undefined : sum.sol < 0 ? "negative" : "positive",
    amountLine: `${cardAmount(sum.usd, "usd", true)} · ${percentText(sum.percent)}`,
    countLine:
      sum.covered < sum.total
        ? `${sum.covered} de ${sum.total} com PnL`
        : `${sum.total} ${sum.total === 1 ? "posição fechada" : "posições fechadas"}`,
    title: TITLE,
  };
}
