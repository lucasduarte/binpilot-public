import { cardPrice } from "./card-format";
import { formatNumber } from "./display-format";
import {
  displayedPnlPercent,
  positionPnlPercent,
} from "./position-pnl-display";
import { isMintPrefixSymbol } from "./tokens";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { fmtQuoteAmount } from "./quote";
import { usage } from "./telegram-commands";
import type { Pool, Position, Strategy } from "./types";

export const TELEGRAM_MESSAGE_LIMIT = 4000;
export const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
export const shortAddress = (value: string) =>
  value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
/** A section: lines already escaped/HTML. */
export const quote = (lines: string[]) =>
  `<blockquote>${lines.filter(Boolean).join("\n")}</blockquote>`;
export const accountLink = (address: string, label = shortAddress(address)) =>
  `<a href="https://solscan.io/account/${encodeURIComponent(address)}">${escapeHtml(label)}</a>`;
export const gmgnLink = (mint: string) =>
  `<a href="https://gmgn.ai/sol/token/${encodeURIComponent(mint)}">GMGN</a>`;
export function solscanUrl(signature: string, network = "mainnet-beta") {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}${network === "devnet" ? "?cluster=devnet" : ""}`;
}
export const LOCAL_TIME_ZONE = "America/Sao_Paulo";
const stampFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: LOCAL_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const timeFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: LOCAL_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
/** "10/10 09:00" (São Paulo). */
export const formatLocalStamp = (ms: number) =>
  stampFormat.format(new Date(ms)).replace(",", "");
/** "12:03" (São Paulo). */
export const formatLocalTime = (ms: number) => timeFormat.format(new Date(ms));
const hourFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: LOCAL_TIME_ZONE,
  hour: "2-digit",
  hourCycle: "h23",
});
const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: LOCAL_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
/** Hour 0–23 and YYYY-MM-DD of an instant in São Paulo. */
export const localHour = (ms: number) =>
  Number(hourFormat.format(new Date(ms)));
export const localDayKey = (ms: number) => dayFormat.format(new Date(ms));
export const txLink = (
  signature: string,
  network: string,
  label = "Ver no Solscan",
) =>
  `<a href="${escapeHtml(solscanUrl(signature, network))}">${escapeHtml(label)}</a>`;

export function pairName(
  pool: Pick<Pool, "name"> & {
    x?: { mint: string; symbol: string };
    y?: { mint: string; symbol: string };
  },
) {
  const parts = pool.name.split(/\s*[-/]\s*/).filter(Boolean);
  const mintLike = (symbol: string, mint: string) =>
    isMintPrefixSymbol(mint, symbol);
  const side = (
    name: string | undefined,
    token?: { mint: string; symbol: string },
  ) => {
    if (token && !mintLike(token.symbol, token.mint)) {
      if (!name || mintLike(name, token.mint)) return token.symbol;
    }
    return name || token?.symbol || "?";
  };
  if (parts.length !== 2) {
    if (pool.x && pool.y)
      return `${side(undefined, pool.x)}/${side(undefined, pool.y)}`;
    return pool.name;
  }
  return `${side(parts[0], pool.x)}/${side(parts[1], pool.y)}`;
}
/** Pair names stored as plain strings (operations, notifications). */
export const pairLabel = (name: string) => pairName({ name });
/** The bot's strategy names: one short name each. */
export const STRATEGY_LABELS: Record<Strategy, string> = {
  spot: "Spot",
  curve: "Curve",
  bidask: "Bid-Ask",
  "bidask-spot": "Bid-Ask Spot",
};

export const helpText = () =>
  [
    "<b>❓ Comandos</b>",
    quote(Object.values(usage).map(escapeHtml)),
    `<i>${escapeHtml("<n> = número do /pools (cada mundo conta desde 1; dólar: d1, d2…; com os dois mundos, SOL: s1, s2…) ou endereço da posição (6+ caracteres).")}</i>`,
    "<i>Cole o CA de um token (ou um link) para abrir uma pool.</i>",
  ].join("\n");

/** Tiny prices need significant digits, not fixed decimals; below 0.01 the
 * leading zeros are a subscript, like the panel's cards (0.0₅6253). */
export function formatPrice(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 0.01) return cardPrice(value);
  return Math.abs(value) >= 1
    ? formatNumber(value, { maximumFractionDigits: 4 })
    : formatNumber(value, { maximumSignificantDigits: 4 });
}
export function formatSolAmount(value: number | undefined, digits = 4) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const smallest = 10 ** -digits;
  if (value !== 0 && Math.abs(value) < smallest)
    return `${value < 0 ? "−" : ""}<${smallest.toFixed(digits)} SOL`;
  return `${value < 0 ? "−" : ""}${formatNumber(Math.abs(value), { maximumFractionDigits: digits })} SOL`;
}
export function formatSignedPercent(value: number | undefined, fixed = false) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${formatNumber(Math.abs(value), { maximumFractionDigits: 1, ...(fixed ? { minimumFractionDigits: 1 } : {}) })}%`;
}
const sign = (value: number) => (value > 0 ? "+" : value < 0 ? "−" : "");
export const positionValueText = (
  position: Pick<Position, "valueSol" | "valueUsd" | "quote">,
) =>
  worldOf(position) === "USDC"
    ? usdText(position.valueUsd)
    : formatSolAmount(position.valueSol);
const solCostFormat = new Intl.NumberFormat("en-US", {
  maximumSignificantDigits: 2,
});
export function solCostText(sol: number, solUsd?: number) {
  if (!Number.isFinite(sol)) return "—";
  const base = `${solCostFormat.format(Math.max(0, sol))} SOL`;
  return typeof solUsd === "number" && Number.isFinite(solUsd) && solUsd > 0
    ? `${base} (≈ ${fmtQuoteAmount("USDC", Math.max(0, sol) * solUsd)})`
    : base;
}
/** A US$ amount typed or linked as a decimal string ("10", "25.5", "0.123456"):
 * "US$ 10.00", "US$ 25.50", and up to 6 decimals when it has them. */
export function usdAmountText(decimal: string) {
  const [whole, fraction = ""] = decimal.split(".");
  const grouped = new Intl.NumberFormat("en-US").format(Number(whole));
  return `US$ ${grouped}.${fraction.padEnd(2, "0")}`;
}
export function formatSignedSol(value: number) {
  const abs = Math.abs(value);
  return `${sign(value)}${formatNumber(
    abs,
    abs >= 1 || abs === 0
      ? { maximumFractionDigits: 4 }
      : { maximumSignificantDigits: 3 },
  )} SOL`;
}
/** "+$0.60". */
export const formatSignedUsd = (value: number) =>
  `${sign(value)}$${formatNumber(Math.abs(value), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export function pnlText(position: Pick<Position, "pnl" | "quote">) {
  const pnl = position.pnl;
  if (!pnl || pnl.status === "unavailable") return "—";
  // Dollar world: the PnL is in US$ (never a SOL figure, which it has none).
  if (worldOf(position) === "USDC") {
    const percent = positionPnlPercent(position as Position, "usd");
    if (!finite(pnl.usd))
      return percent === undefined ? "—" : formatSignedPercent(percent);
    return percent === undefined
      ? usdText(pnl.usd, true)
      : `${usdText(pnl.usd, true)} (${formatSignedPercent(percent)})`;
  }
  const shown = displayedPnlPercent(position as Position, "sol");
  if (shown) {
    const absolute = shown.unit === "sol" ? pnl.sol : pnl.usd;
    const percent = formatSignedPercent(shown.percent);
    if (!finite(absolute)) return percent;
    return `${shown.unit === "sol" ? formatSignedSol(absolute) : formatSignedUsd(absolute)} (${percent})`;
  }
  if (finite(pnl.sol)) return formatSignedSol(pnl.sol);
  if (finite(pnl.usd)) return formatSignedUsd(pnl.usd);
  return "—";
}
