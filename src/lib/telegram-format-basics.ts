import { cardPrice } from "./card-format";
import { formatNumber, signOf } from "./display-format";
import {
  displayedPnlPercent,
  positionPnlPercent,
} from "./position-pnl-display";
import { isMintPrefixSymbol } from "./tokens";
import { worldOf } from "./portfolio-world";
import { closedResultPnl, resultPnl } from "./position-unit";
import { usdText } from "./portfolio-usd-totals";
import { fmtQuoteAmount } from "./quote";
import { usage } from "./telegram-commands";
import type { ClosedPositionPnl, Pool, Position, Strategy } from "./types";
import { currentLanguage } from "./i18n";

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
/** The same folded: Telegram shows its first lines and opens it on a tap.
 * For what explains a screen, never for what warns. */
export const quoteFold = (lines: string[]) =>
  `<blockquote expandable>${lines.filter(Boolean).join("\n")}</blockquote>`;
export const accountLink = (address: string, label = shortAddress(address)) =>
  `<a href="https://solscan.io/account/${encodeURIComponent(address)}">${escapeHtml(label)}</a>`;
export const gmgnLink = (mint: string) =>
  `<a href="https://gmgn.ai/sol/token/${encodeURIComponent(mint)}">GMGN</a>`;
export function solscanUrl(signature: string, network = "mainnet-beta") {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}${network === "devnet" ? "?cluster=devnet" : ""}`;
}
export const LOCAL_TIME_ZONE = "America/Sao_Paulo";
const stampFormat = (locale: string) =>
  new Intl.DateTimeFormat(locale, {
    timeZone: LOCAL_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
const stampFormats = {
  en: stampFormat("en-US"),
  "pt-BR": stampFormat("pt-BR"),
};
const timeFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: LOCAL_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
/** "24/12 09:00" (São Paulo), "12/24 09:00" in English. */
export const formatLocalStamp = (ms: number) =>
  stampFormats[currentLanguage()].format(new Date(ms)).replace(",", "");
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
    "<b>❓ Ajuda</b>",
    "/menu abre tudo · /panico pausa as automações",
    "Cole o endereço de um token para abrir uma pool.",
    quoteFold(
      [
        "Comandos para digitar; o número é a ordem da posição na tela inicial (em dólar: d1, d2…):",
        "/zapout 1 · /encerrar 1 · /coletar 1 · /reshape 1 bidask",
        "/tpsl 1 30 15 · /adicionar 1 2",
        "Todos, com o que cada um aceita:",
        ...Object.values(usage),
        "<n> = esse número (com posições em SOL e em dólar, SOL: s1, s2…) ou o endereço da posição (6+ caracteres).",
      ].map(escapeHtml),
    ),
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
  const text = formatNumber(Math.abs(value), {
    maximumFractionDigits: 1,
    ...(fixed ? { minimumFractionDigits: 1 } : {}),
  });
  return `${signOf(value, text)}${text}%`;
}
/** What a position holds now, in its own world's unit: SOL ("1.6 SOL") or US$
 * ("$12,34"); "—" when unknown. Never a SOL figure for a dollar position. */
export const positionValueText = (
  position: Pick<Position, "valueSol" | "valueUsd" | "quote">,
) =>
  worldOf(position) === "USDC"
    ? usdText(position.valueUsd)
    : formatSolAmount(position.valueSol);
const solCostFormat = new Intl.NumberFormat("en-US", {
  maximumSignificantDigits: 2,
});
/** A network cost, always in SOL, said in the dollar world's words:
 * "0,00007 SOL (≈ $0,01)" when the SOL price (US$ per SOL, only for this
 * conversion) is known, "0,00007 SOL" otherwise. Two significant digits, pt-BR. */
export function solCostText(sol: number, solUsd?: number) {
  if (!Number.isFinite(sol)) return "—";
  const base = `${solCostFormat.format(Math.max(0, sol))} SOL`;
  return typeof solUsd === "number" && Number.isFinite(solUsd) && solUsd > 0
    ? `${base} (≈ ${fmtQuoteAmount("USDC", Math.max(0, sol) * solUsd)})`
    : base;
}
/** A US$ amount typed or linked as a decimal string ("10", "25.5", "0.123456"):
 * "$10.00", "$25.50", and up to 6 decimals when it has them. */
export function usdAmountText(decimal: string) {
  const [whole, fraction = ""] = decimal.split(".");
  const grouped = new Intl.NumberFormat("en-US").format(Number(whole));
  return `$${grouped}.${fraction.padEnd(2, "0")}`;
}
export function formatSignedSol(value: number) {
  const abs = Math.abs(value);
  const text = formatNumber(
    abs,
    abs >= 1 || abs === 0
      ? { maximumFractionDigits: 4 }
      : { maximumSignificantDigits: 3 },
  );
  return `${signOf(value, text)}${text} SOL`;
}
/** "+$0.60". */
export function formatSignedUsd(value: number) {
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${signOf(value, text)}$${text}`;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
/** A result in dollars: "+$12.00 (+0.8%)"; undefined without the amount. */
export function dollarResultText(usd?: number, percent?: number) {
  if (!finite(usd)) return undefined;
  return `${formatSignedUsd(usd)}${finite(percent) ? ` (${formatSignedPercent(percent)})` : ""}`;
}
/** The dollars of a finished result after its SOL figure: " · +$5.00
 * (+2%)"; empty when they are not known. */
export function besideDollars(usd?: number, percent?: number) {
  const text = dollarResultText(usd, percent);
  return text ? ` · ${text}` : "";
}
/** What a realized exit (realizedExitPnl) gave in real dollars, over the
 * dollars put in: each receipt at the SOL price of its moment. */
export const realizedDollars = (realized: {
  usd?: number;
  basisUsd?: number;
}): [usd?: number, percent?: number] => [
  realized.usd,
  finite(realized.usd) && finite(realized.basisUsd) && realized.basisUsd > 0
    ? (realized.usd / realized.basisUsd) * 100
    : undefined,
];
/** The dollars of a closed SOL position beside its SOL result
 * (closedResultPnl): the real ones. */
export const closedDollars = (
  pnl: ClosedPositionPnl,
): [usd?: number, percent?: number] => {
  const { usd, usdPercent } = closedResultPnl(pnl);
  return [usd, usdPercent];
};
/** The result of a SOL-pool position in dollars, as the panel's "Resultado em
 * $" says it: against the dollars put in, each deposit at the price of its
 * day, never the SOL result at today's price. Undefined in the dollar world:
 * its PnL is that one already. */
export function positionDollarResult(
  position: Pick<Position, "pnl" | "quote" | "entry">,
) {
  const pnl = position.pnl;
  if (worldOf(position) === "USDC" || !pnl || pnl.status === "unavailable")
    return undefined;
  const real = resultPnl(position as Position);
  return dollarResultText(real?.usd, real?.usdPercent);
}
/** Both results in one text: "−0.1000 SOL (−0.5%) · +$12.00 (+0.8%)".
 * Without a SOL figure pnlText may be in dollars already: said once. */
export function pnlBothText(
  position: Pick<Position, "pnl" | "quote" | "entry">,
) {
  const dollars = finite(position.pnl?.sol)
    ? positionDollarResult(position)
    : undefined;
  return `${pnlText(position)}${dollars ? ` · ${dollars}` : ""}`;
}
/** PnL as the panel shows it (displayedPnlPercent: SOL first, then the USD
 * fallback), with the absolute value in the same unit:
 * "+0.0021 SOL (+0.4%)", "+$0.60 (+0.5%)"; "—" when nothing is known. */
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
