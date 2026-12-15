import type { Position } from "./types";

/** Display only. Automatic exits still require the server's verified observation. */
export function positionPnlPercent(position: Position, unit: "sol" | "usd") {
  const pnl = position.pnl;
  if (!pnl || pnl.status === "unavailable") return undefined;
  const recorded = unit === "sol" ? pnl.solPercent : pnl.usdPercent;
  if (typeof recorded === "number" && Number.isFinite(recorded))
    return recorded;
  const profit = pnl[unit];
  const basis = unit === "sol" ? pnl.depositsSol : pnl.depositsUsd;
  if (
    typeof profit !== "number" ||
    !Number.isFinite(profit) ||
    typeof basis !== "number" ||
    !Number.isFinite(basis) ||
    basis <= 0
  )
    return undefined;
  const percent = (profit / basis) * 100;
  return Number.isFinite(percent) ? percent : undefined;
}

/** Display only: the percent a TP/SL rule in `unit` judges by (the
 * calculated base, never the "Entrada"). In USD that
 * is the real-dollar PnL, not the SOL percent every card shows in dollars;
 * without it, the card's SOL percent, labelled as the other unit. */
export function rulePnlPercent(shown: Position, unit: "sol" | "usd") {
  // A rule judges by the calculated PnL, never by the owner's "Entrada"
  // (position-entry.ts): the figure beside it is the one it acts on.
  const position = shown.entry?.calculated
    ? { ...shown, pnl: shown.entry.calculated }
    : shown;
  if (unit === "sol") return displayedPnlPercent(position, "sol");
  const pnl = position.pnl;
  const real =
    pnl && pnl.status !== "unavailable" ? pnl.usdHistoricalPercent : undefined;
  if (typeof real === "number" && Number.isFinite(real))
    return { percent: real, unit: "usd" as const };
  const sol = positionPnlPercent(position, "sol");
  return sol === undefined ? undefined : { percent: sol, unit: "sol" as const };
}

export function displayedPnlPercent(
  position: Position,
  preferred: "sol" | "usd",
) {
  for (const unit of [
    preferred,
    preferred === "sol" ? "usd" : "sol",
  ] as const) {
    const percent = positionPnlPercent(position, unit);
    if (percent !== undefined) return { percent, unit };
  }
  return undefined;
}
