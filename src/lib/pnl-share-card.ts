import type { Operation, Position, WalletClosedPosition } from "./types";
import { weights } from "./math";
import { positionMetrics } from "./position-monitor";
import { formatNumber } from "./display-format";
import { isMintPrefixSymbol } from "./tokens";
import { closedResultPnl, resultPnl } from "./position-unit";
import type { PositionStory } from "./position-story";

export interface PnlShareModel {
  state: "open" | "closed" | "mixed";
  openedAt?: string;
  depositsUsd?: number;
  depositsSol?: number;
  consolidated?: {
    positions: number;
    pools: number;
    open: number;
    closed: number;
    day: string;
    coveredUsd: number;
    coveredSol: number;
    /** A calendar day's or week's closes ("10/10", "05/10–11/10"): the
     * card says the period instead of the opening day. */
    period?: string;
    /** A period's closes by their sign: what the winning ones made and what
     * the losing ones took (≤ 0). Their sum is the PnL. */
    gross?: Partial<Record<"usd" | "sol", { profit: number; loss: number }>>;
  };
  observedAt?: string;
  pnlStatus?: "ready" | "partial" | "unavailable";
  reason?: string;
  /** The PnL and the SOL capital come from the wallet's own receipts (a
   * Zap Out, realizedExitPnl): network fees, rent and the conversions are
   * IN them, unlike the history's LP PnL. */
  realized?: boolean;
  /** That realized result's cycle is known to be unproven (cycleUnproven):
   * liquidity moved outside the app would be missing from it. */
  unverified?: boolean;
  name: string;
  duration?: number;
  closedAt?: string;
  usd?: number;
  sol?: number;
  usdPercent?: number;
  solPercent?: number;
  /** A closed position's fees and rewards, in each currency: the part of the
   * PnL the fees made (the rest is the liquidity's own result). */
  feesUsd?: number;
  feesSol?: number;
  minPrice?: number;
  maxPrice?: number;
  entryPrice?: number;
  exitPrice?: number;
  priceUnit: string;
  bins?: number;
  binStep?: number;
  baseFee?: number;
  tvl?: number;
  tvlSol?: number;
  distribution: { minBin: number; maxBin: number; weight: number }[];
  distributionSource: "snapshot" | "planned" | "unavailable";
  position?: string;
  /** A closed position's life, for the card's price chart: the candles are
   * read only when the owner asks for it. */
  story?: PositionStory;
}
const finite = (n: unknown): number | undefined =>
  typeof n === "number" && Number.isFinite(n) ? n : undefined;
const positive = (n: unknown) => {
  const value = finite(n);
  return value !== undefined && value > 0 ? value : undefined;
};
const date = (n: unknown) =>
  typeof n === "string" && Number.isFinite(Date.parse(n))
    ? Date.parse(n)
    : undefined;

export function walletClosedShareModel(
  closedPosition: WalletClosedPosition,
): PnlShareModel {
  const p = { ...closedPosition, pnl: closedResultPnl(closedPosition.pnl) };
  const opened = date(p.pnl.openedAt),
    closed = date(p.pnl.closedAt);
  return {
    state: "closed",
    name: p.pool.name,
    position: p.address,
    pnlStatus: p.pnl.status,
    reason: p.pnl.reason,
    closedAt: p.pnl.closedAt,
    openedAt: p.pnl.openedAt,
    depositsUsd: finite(p.pnl.depositsUsd),
    depositsSol: finite(p.pnl.depositsSol),
    duration:
      opened !== undefined && closed !== undefined && closed >= opened
        ? (closed - opened) / 1000
        : undefined,
    usd: p.pnl.usd,
    sol: p.pnl.sol,
    usdPercent: p.pnl.usdPercent,
    solPercent: p.pnl.solPercent,
    feesUsd: finite(p.pnl.feesUsd),
    feesSol: finite(p.pnl.feesSol),
    priceUnit: `${p.pool.symbolY}/${p.pool.symbolX}`,
    binStep: p.pool.binStep,
    baseFee: p.pool.baseFee,
    tvl: finite(p.pnl.depositsUsd),
    tvlSol: finite(p.pnl.depositsSol),
    distribution: [],
    distributionSource: "unavailable",
  };
}

// Restrict historical matching to the exact position, pool, wallet and network.
// A prepared but never confirmed opening cannot supply share-card statistics.
export function pnlShareModel(
  op: Operation,
  operations: Operation[],
): PnlShareModel {
  const opening = operations
    .filter(
      (candidate) =>
        !!op.input.position &&
        !!op.input.pool &&
        candidate.wallet === op.wallet &&
        candidate.network === op.network &&
        candidate.input.pool === op.input.pool &&
        candidate.input.position === op.input.position &&
        candidate.input.action === "open" &&
        candidate.steps.some((s) => s.status === "confirmed") &&
        date(candidate.createdAt) !== undefined &&
        date(candidate.createdAt)! <= (date(op.createdAt) ?? 0),
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  const data = { ...opening?.details, ...op.details };
  const prefixSymbol = (mint: unknown, symbol: unknown) =>
    typeof mint === "string" && isMintPrefixSymbol(mint, symbol);
  if (
    opening &&
    typeof opening.details.name === "string" &&
    (prefixSymbol(op.details.tokenX, op.details.symbolX) ||
      prefixSymbol(op.details.tokenY, op.details.symbolY))
  )
    data.name = opening.details.name;
  const minBin = finite(data.minBin),
    maxBin = finite(data.maxBin);
  const bins =
    minBin !== undefined &&
    maxBin !== undefined &&
    Number.isSafeInteger(minBin) &&
    Number.isSafeInteger(maxBin) &&
    maxBin >= minBin &&
    maxBin - minBin < 1400
      ? maxBin - minBin + 1
      : undefined;
  const opened =
    date(op.closedPnl?.openedAt) ??
    opening?.events
      ?.filter((e) => e.action === "open")
      .map((e) => date(e.timestamp))
      .filter((n): n is number => n !== undefined)
      .sort((a, b) => a - b)[0];
  const closed =
    date(op.closedPnl?.closedAt) ??
    op.events
      ?.filter((e) => e.action === "close")
      .map((e) => date(e.timestamp))
      .filter((n): n is number => n !== undefined)
      .sort((a, b) => b - a)[0];
  let distribution: PnlShareModel["distribution"] = [];
  let distributionSource: PnlShareModel["distributionSource"] = "unavailable";
  const snapshot = op.pnlCardSnapshot?.distribution;
  if (
    bins &&
    snapshot?.length &&
    snapshot.length <= 70 &&
    snapshot.every(
      (b) =>
        Number.isSafeInteger(b.minBin) &&
        Number.isSafeInteger(b.maxBin) &&
        b.minBin >= minBin! &&
        b.maxBin <= maxBin! &&
        b.minBin <= b.maxBin &&
        finite(b.weight) !== undefined &&
        b.weight >= 0,
    )
  ) {
    distribution = snapshot;
    distributionSource = "snapshot";
  } else if (
    bins &&
    opening &&
    minBin === opening.details.minBin &&
    maxBin === opening.details.maxBin
  ) {
    const active = finite(opening.details.activeId);
    if (active !== undefined) {
      const raw = weights(
        opening.input.strategy || "spot",
        bins,
        maxBin! < active ? "bid" : minBin! > active ? "ask" : "both",
        positive(opening.details.binStep) ?? 100,
      );
      const size = Math.ceil(bins / 70);
      for (let i = 0; i < bins; i += size)
        distribution.push({
          minBin: minBin! + i,
          maxBin: Math.min(maxBin!, minBin! + i + size - 1),
          weight: raw.slice(i, i + size).reduce((sum, n) => sum + n, 0),
        });
      distributionSource = "planned";
    }
  }
  const lower = positive(data.minPrice),
    upper = positive(data.maxPrice);
  const pnl =
    op.input.action === "close" && op.status === "completed" && op.closedPnl
      ? closedResultPnl(op.closedPnl)
      : undefined;
  return {
    state: "closed",
    pnlStatus: pnl?.status,
    reason: pnl?.reason,
    name: typeof data.name === "string" ? data.name : "POSIÇÃO DLMM",
    position: op.input.position,
    duration:
      opened !== undefined && closed !== undefined && closed >= opened
        ? (closed - opened) / 1000
        : undefined,
    closedAt: closed !== undefined ? new Date(closed).toISOString() : undefined,
    openedAt: opened !== undefined ? new Date(opened).toISOString() : undefined,
    depositsUsd: finite(pnl?.depositsUsd),
    depositsSol: finite(pnl?.depositsSol),
    usd: finite(pnl?.usd),
    sol: finite(pnl?.sol),
    usdPercent: finite(pnl?.usdPercent),
    solPercent: finite(pnl?.solPercent),
    feesUsd: finite(pnl?.feesUsd),
    feesSol: finite(pnl?.feesSol),
    minPrice: lower && upper && lower <= upper ? lower : undefined,
    maxPrice: lower && upper && lower <= upper ? upper : undefined,
    entryPrice: positive(opening?.details.price),
    exitPrice: positive(op.details.price),
    priceUnit:
      typeof data.symbolX === "string" && typeof data.symbolY === "string"
        ? `${data.symbolY} / ${data.symbolX}`
        : "Token Y / Token X",
    bins,
    binStep: positive(data.binStep),
    baseFee: finite(data.baseFeePercent),
    tvl: finite(pnl?.depositsUsd),
    tvlSol: finite(pnl?.depositsSol),
    distribution,
    distributionSource,
  };
}

// Reuse the dashboard's valuation and each currency's own result (resultPnl).
// An open position is a snapshot of current PnL, never a synthetic closing
// operation.
export function openPnlShareModel(
  p: Position,
  observedAt: string,
): PnlShareModel {
  const observed = date(observedAt),
    opened = date(p.openedAt);
  const pnl = p.pnl?.status !== "unavailable" ? resultPnl(p) : undefined;
  const bins =
    Number.isSafeInteger(p.minBin) &&
    Number.isSafeInteger(p.maxBin) &&
    p.maxBin >= p.minBin &&
    p.maxBin - p.minBin < 1400
      ? p.maxBin - p.minBin + 1
      : undefined;
  return {
    state: "open",
    name: p.pool.name,
    position: p.address,
    openedAt: p.openedAt,
    depositsUsd: finite(pnl?.depositsUsd),
    depositsSol: finite(pnl?.depositsSol),
    observedAt:
      observed !== undefined ? new Date(observed).toISOString() : undefined,
    duration:
      opened !== undefined && observed !== undefined && observed >= opened
        ? (observed - opened) / 1000
        : undefined,
    pnlStatus: p.pnl?.status || "unavailable",
    reason: p.pnl?.reason || p.valuation?.message,
    usd: finite(pnl?.usd),
    sol: finite(pnl?.sol),
    usdPercent: finite(pnl?.usdPercent),
    solPercent: finite(pnl?.solPercent),
    priceUnit: `${p.pool.y.symbol} / ${p.pool.x.symbol}`,
    bins,
    binStep: positive(p.pool.binStep),
    baseFee: finite(p.pool.fee),
    tvl: finite(p.valueUsd),
    tvlSol: finite(positionMetrics(p).valueSol),
    distribution: [],
    distributionSource: "unavailable",
  };
}
export function pnlDuration(seconds?: number) {
  if (seconds === undefined) return "—";
  const s = Math.floor(seconds),
    days = Math.floor(s / 86400);
  const h = Math.floor(s / 3600) % 24,
    m = Math.floor(s / 60) % 60;
  return `${days ? `${days}d ` : ""}${[h, m, s % 60].map((n) => String(n).padStart(2, "0")).join(":")}`;
}
export function pnlPrice(value?: number) {
  return value === undefined
    ? "—"
    : formatNumber(value, { maximumSignificantDigits: 7 });
}
export function pnlPercent(value?: number) {
  if (value === undefined) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return value !== 0 && Math.abs(value) < 0.01
    ? `${sign}<0.01%`
    : `${sign}${formatNumber(Math.abs(value), { maximumFractionDigits: 2 })}%`;
}
