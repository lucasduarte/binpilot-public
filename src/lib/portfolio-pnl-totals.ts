import { cardSol } from "./card-format";
import { formatNumber, formatUsd } from "./display-format";
import type { PortfolioTotal } from "./dashboard";
import type { Position } from "./types";
import { filterWorld } from "./portfolio-world";

/** Portfolio totals in SOL for the panel's "Colocado × agora" card and the
 * "Taxas a coletar" card. SOL is the unit the owner reads; the dollar value is
 * only that figure times the current SOL price. Pure: no I/O, no clock. */

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The SOL PnL of what was put into the pools, summed over the positions
 * that have it: pnl.sol over pnl.depositsSol (the external deposits in SOL,
 * the base of each position's own percent). A position without either is left
 * out, never counted as zero.
 * TODO: src/lib/telegram-format.ts keeps an identical copy (portfolioPnl);
 * point it at this function once that file is free of concurrent edits.
 * World: SOL only (dollar-world positions are neither summed nor counted in
 * `total`; portfolioUsdTotals is their counterpart). */
export function portfolioPnlTotals(allPositions: Position[]) {
  const positions = filterWorld(allPositions, "SOL");
  let sol = 0;
  let deposits = 0;
  let covered = 0;
  let claimed = 0;
  for (const { pnl, accounting } of positions) {
    if (
      !pnl ||
      pnl.status === "unavailable" ||
      !known(pnl.sol) ||
      !known(pnl.depositsSol) ||
      pnl.depositsSol <= 0
    )
      continue;
    sol += pnl.sol;
    deposits += pnl.depositsSol;
    if (known(accounting?.claimedSol)) claimed += accounting.claimedSol;
    covered++;
  }
  return {
    sol: covered ? sol : undefined,
    deposits: covered ? deposits : undefined,
    percent: covered ? (sol / deposits) * 100 : undefined,
    /** Fees already collected (now in the wallet), part of the PnL. */
    claimed: covered ? claimed : undefined,
    covered,
    total: positions.length,
  };
}

/** What the open positions are worth now in SOL: the liquidity PLUS the
 * pending fees (same definition as the Telegram /pools total). A position
 * without a SOL value is not counted; one without fees counts only its
 * liquidity and makes the total inexact. `complete` needs every position
 * with value and fees.
 * TODO: telegram-format.ts valueWithFeesTotal(positions, "sol") is the same
 * computation; share it once that file is free of concurrent edits.
 * World: SOL only (a dollar-world position is not counted). */
export function portfolioValueSol(allPositions: Position[]): PortfolioTotal {
  const positions = filterWorld(allPositions, "SOL");
  let sum = 0;
  let covered = 0;
  let exact = true;
  for (const p of positions) {
    if (!known(p.valueSol)) continue;
    covered++;
    if (known(p.feesSol)) sum += p.valueSol + p.feesSol;
    else {
      sum += p.valueSol;
      exact = false;
    }
  }
  return {
    value: !positions.length || covered ? sum : undefined,
    covered,
    complete: covered === positions.length && exact,
  };
}

/** The SOL price the positions were valued at: their USD value over their SOL
 * value (valueSol is the principal divided by this very price, position-pnl.ts
 * markPosition). The median of the positions that have both, so one odd row
 * cannot move it; undefined when no position has both. World: SOL only (a
 * dollar-world position has no SOL value, and is ignored anyway). */
export function solPriceUsd(positions: Position[]): number | undefined {
  const prices: number[] = [];
  for (const p of filterWorld(positions, "SOL"))
    if (
      known(p.valueUsd) &&
      known(p.valueSol) &&
      p.valueSol > 0 &&
      p.valueUsd > 0
    )
      prices.push(p.valueUsd / p.valueSol);
  if (!prices.length) return undefined;
  prices.sort((a, b) => a - b);
  const mid = prices.length >> 1;
  return prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
}

/** "+0.20%", "−1.50%", "0.00%": two decimals, the panel's minus sign, no sign
 * on a value that rounds to zero. World: both (formats a number only). */
export function percentText(value: number | undefined) {
  if (!known(value)) return "—";
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${/[1-9]/.test(text) ? (value < 0 ? "−" : "+") : ""}${text}%`;
}

/** "≥ " in front of a lower bound (some position is missing from the sum). */
const bound = (complete: boolean) => (complete ? "" : "≥ ");

export type PlacedNowCard = {
  /** Main figure: what the open positions are worth now, fees included. */
  value: string;
  /** Short note lines under it; they carry amounts, so privacy mode veils
   * them (see `veilLines`). */
  lines: string[];
  /** Hover text with the definitions; empty when there is nothing to say. */
  title: string;
  /** False for the loading / empty notes, which carry no amounts. */
  veilLines: boolean;
};

/** A position with a PnL in SOL but no SOL deposit base (left out of
 * portfolioPnlTotals, which needs the base). */
export const solPnlWithoutBasis = ({ pnl }: Position) =>
  !!pnl &&
  pnl.status !== "unavailable" &&
  known(pnl.sol) &&
  !(known(pnl.depositsSol) && pnl.depositsSol > 0);

/** The "Colocado × agora" card. Never invents a number: a figure that is
 * missing is "—", a sum over fewer positions than there are is marked.
 * `waiting`: the address is known and the positions are being read.
 * World: SOL only (the dollar world has placedNowUsdCard). */
export function placedNowCard(
  allPositions: Position[],
  loaded: boolean,
  waiting: boolean,
): PlacedNowCard {
  const positions = filterWorld(allPositions, "SOL");
  if (!loaded)
    return {
      value: "—",
      lines: waiting ? ["Consultando posições…"] : [],
      title: "",
      veilLines: false,
    };
  if (!positions.length)
    return {
      value: "—",
      lines: ["Sem posições abertas"],
      title: "",
      veilLines: false,
    };
  const now = portfolioValueSol(positions);
  const pnl = portfolioPnlTotals(positions);
  const price = solPriceUsd(positions);
  const lines: string[] = [];
  if (pnl.sol !== undefined && pnl.deposits !== undefined)
    lines.push(
      `colocado ${cardSol(pnl.deposits)} · taxas já coletadas ${cardSol(pnl.claimed ?? 0)}`,
    );
  else if (positions.some(solPnlWithoutBasis))
    // The PnL in SOL is there (the PnL card shows it); only its SOL base is
    // missing: after a redistribution moving both tokens (an Auto Grid dual
    // move), the deposit in SOL waits for the historical price
    // (internal-liquidity-flows.ts internalSolBasisReason).
    lines.push("colocado em SOL aguarda cotação histórica");
  else lines.push("PnL em SOL indisponível");
  const notes: string[] = [];
  if (now.value !== undefined && price !== undefined)
    notes.push(`≈ ${bound(now.complete)}${formatUsd(now.value * price, 0)}`);
  if (pnl.covered && pnl.covered < pnl.total)
    notes.push(`PnL de ${pnl.covered} de ${pnl.total} posições`);
  if (notes.length) lines.push(notes.join(" · "));
  return {
    value:
      now.value === undefined
        ? "—"
        : `${bound(now.complete)}${cardSol(now.value)}`,
    lines,
    title:
      "Agora: liquidez + taxas pendentes das posições abertas, em SOL. " +
      "Colocado: aportes externos em SOL (a base do PnL). " +
      "Taxas já coletadas estão na carteira e não entram no valor de agora; o PnL soma as duas coisas.",
    veilLines: true,
  };
}

export type FeesCard = { value: string; usd?: string };

/** "Taxas a coletar": SOL as the figure, the dollar value under it (SOL times
 * the current price). Without a SOL figure, the USD sum is the figure, as the
 * card was before. World: SOL only by its input (the totals come from
 * portfolioTotals, which counts SOL positions only). */
export function feesToCollectCard(
  fees: { sol: PortfolioTotal; usd: PortfolioTotal },
  price: number | undefined,
  loaded: boolean,
): FeesCard {
  if (!loaded) return { value: "—" };
  if (fees.sol.value !== undefined) {
    const mark = bound(fees.sol.complete);
    return {
      value: `${mark}${cardSol(fees.sol.value)}`,
      usd:
        price !== undefined
          ? `≈ ${mark}${formatUsd(fees.sol.value * price, 2)}`
          : undefined,
    };
  }
  return {
    value:
      fees.usd.value === undefined
        ? "—"
        : `${bound(fees.usd.complete)}${formatUsd(fees.usd.value, 2)}`,
  };
}

/** The PnL in USD shown next to the SOL one: the SOL PnL times the current SOL
 * price (the owner's rule). undefined when either is missing; the caller then
 * falls back to the plain USD sum. World: SOL (converts a SOL figure). */
export function pnlUsdFromSol(
  pnlSol: number | undefined,
  price: number | undefined,
) {
  return known(pnlSol) && known(price) && price > 0
    ? pnlSol * price
    : undefined;
}
