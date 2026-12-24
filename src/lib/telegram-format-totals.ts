import { compactUsd, formatNumber } from "./display-format";
import { totalText, type PortfolioTotal } from "./dashboard";
import { positionPnlPercent } from "./position-pnl-display";
import { filterWorld, worldOf } from "./portfolio-world";
import {
  depegWarning,
  portfolioUsdTotals,
  usdText,
} from "./portfolio-usd-totals";
import { rangeDirectionArrow, tokenRangeDirection } from "./range-direction";
import { DUAL_ICON, DUAL_LABEL, dualRuleOf } from "./telegram-dual";
import { resultPnl } from "./position-unit";
import type { Position } from "./types";
import {
  escapeHtml,
  dollarResultText,
  formatSignedSol,
  formatSolAmount,
  pairName,
  quote,
} from "./telegram-format-basics";
import { visualWidth } from "./telegram-format-list";
import { rangeDot } from "./telegram-format-range";
import {
  CARD_LINE_MAX,
  type PositionRules,
  followOn,
  known,
  ruleIcons,
} from "./telegram-format-rules";

/** Percent with two decimals for the lists: "+2.70%", "−1.50%", "0.00%" (a
 * value that rounds to zero carries no sign, never "−0.00%"). */
export function formatPnlPercent(value: number | undefined) {
  if (!known(value)) return "—";
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const zero = !/[1-9]/.test(text);
  return `${zero ? "" : value < 0 ? "−" : "+"}${text}%`;
}

/** What a position is worth now: the liquidity in its bins PLUS its pending
 * fees (the owner's "valor com taxas"), so a position in profit is worth
 * more than what was put in. `exact` is false when the pending fees are
 * unknown: the value is then only the liquidity, a lower bound. */
export function valueWithFees(
  position: Pick<Position, "valueSol" | "feesSol" | "valueUsd" | "feesUsd">,
  unit: "sol" | "usd" = "sol",
) {
  const value = unit === "sol" ? position.valueSol : position.valueUsd;
  const fees = unit === "sol" ? position.feesSol : position.feesUsd;
  if (!known(value)) return undefined;
  return known(fees)
    ? { value: value + fees, exact: true }
    : { value, exact: false };
}

/** A total of valueWithFees: positions without a value are not counted, and
 * the total is `complete` only when every position has value and fees. */
function valueWithFeesTotal(
  allPositions: Position[],
  unit: "sol" | "usd",
): PortfolioTotal {
  // World: SOL only (the dollar world has usdPortfolioValue).
  const positions = filterWorld(allPositions, "SOL");
  const parts = positions
    .map((p) => valueWithFees(p, unit))
    .filter((v) => v !== undefined);
  return {
    value:
      !positions.length || parts.length
        ? parts.reduce((sum, v) => sum + v.value, 0)
        : undefined,
    covered: parts.length,
    complete: parts.length === positions.length && parts.every((v) => v.exact),
  };
}

/** The SOL PnL of what was put into the pools, summed over the positions
 * that have it: pnl.sol (liquidity + pending fees + pending rewards + claimed
 * fees + withdrawals − deposits, all in SOL, from position-pnl.ts) over
 * pnl.depositsSol (the capital put in, the base of each position's own
 * percent). A position without either is left out, never counted as zero;
 * `usdOnly` counts those left out that the list still shows in USD (see
 * listPnl), so the inconsistency is said, not hidden. World: SOL only (a
 * dollar-world position is not counted, not even in `total` or `usdOnly`; it
 * has usdPortfolioPnl). */
export function portfolioPnl(allPositions: Position[]) {
  const positions = filterWorld(allPositions, "SOL");
  let sol = 0;
  let deposits = 0;
  let covered = 0;
  let usdOnly = 0;
  for (const position of positions) {
    const { pnl } = position;
    if (listPnl(position)?.usd) usdOnly++;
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
    covered++;
  }
  return {
    sol: covered ? sol : undefined,
    deposits: covered ? deposits : undefined,
    percent: covered ? (sol / deposits) * 100 : undefined,
    covered,
    usdOnly,
    total: positions.length,
  };
}
/** The same positions measured in dollars: the sum of their real results
 * (resultPnl) over the dollars put into them. World: SOL only. */
export function portfolioDollarPnl(allPositions: Position[]) {
  const positions = filterWorld(allPositions, "SOL");
  let usd = 0;
  let deposits = 0;
  let covered = 0;
  for (const position of positions) {
    const pnl = resultPnl(position);
    if (
      !pnl ||
      pnl.status === "unavailable" ||
      !known(pnl.usd) ||
      !known(pnl.depositsUsd) ||
      pnl.depositsUsd <= 0
    )
      continue;
    usd += pnl.usd;
    deposits += pnl.depositsUsd;
    covered++;
  }
  return {
    usd: covered ? usd : undefined,
    percent: covered ? (usd / deposits) * 100 : undefined,
    covered,
    total: positions.length,
  };
}
/** "💲 PnL em $ +$10.00 (+1.0%)", under pnlTotalLine; it says when it leaves
 * positions out, and is empty when it knows none. */
export function pnlTotalDollarLine(positions: Position[]) {
  const pnl = portfolioDollarPnl(positions);
  const text = dollarResultText(pnl.usd, pnl.percent);
  if (!text) return "";
  const left =
    pnl.covered < pnl.total ? ` · ${pnl.covered} de ${pnl.total} posições` : "";
  return `💲 PnL em $ ${text}${left}`;
}
/** What a list line shows as PnL: the SOL percent; when the position has
 * none but has a USD percent, that one with `usd: true` (marked "$", never
 * in the SOL total). */
export function listPnl(position: Position) {
  const sol = positionPnlPercent(position, "sol");
  if (sol !== undefined) return { percent: sol, usd: false };
  const usd = positionPnlPercent(position, "usd");
  return usd === undefined ? undefined : { percent: usd, usd: true };
}
export function pnlTotalLine(positions: Position[]) {
  const pnl = portfolioPnl(positions);
  const inUsd = pnl.usdOnly ? ` (${pnl.usdOnly} só em USD)` : "";
  if (pnl.sol === undefined || pnl.deposits === undefined)
    return `📈 PnL —${inUsd}`;
  const head =
    pnl.covered === pnl.total
      ? "PnL total"
      : `PnL em SOL de ${pnl.covered} de ${pnl.total} posições${inUsd}:`;
  return `📈 ${head} ${formatSignedSol(pnl.sol)} (${formatPnlPercent(pnl.percent)}) sobre ${formatSolAmount(pnl.deposits, 2)} colocados`;
}
/** The portfolio value, fees included, in SOL and in USD. World: SOL only. */
export function portfolioValue(positions: Position[]) {
  return {
    sol: valueWithFeesTotal(positions, "sol"),
    usd: valueWithFeesTotal(positions, "usd"),
  };
}

/** The dollar world's counterparts of the lines above: US$ over the
 * USDC-pool positions only (portfolio-usd-totals.ts), never a SOL figure and
 * never summed with the SOL ones. */
/** What the open dollar positions are worth, fees included ("$123,45";
 * "≥ " when a position lacks a figure; "—" when none has it). */
export function usdPortfolioValueText(positions: Position[]) {
  const total = portfolioUsdTotals(positions).value;
  return totalText(total, (value) => usdText(value));
}
/** "📈 PnL total +$1,23 (+0.08%) sobre $1.500,00 colocados"; with
 * positions missing it, "📈 PnL em US$ de 1 de 2 posições: …". */
export function usdPnlTotalLine(positions: Position[]) {
  const totals = portfolioUsdTotals(positions);
  if (totals.pnl === undefined || totals.deposits === undefined)
    return "📈 PnL em USD —";
  const head =
    totals.covered === totals.total
      ? "PnL total"
      : `PnL em USD de ${totals.covered} de ${totals.total} posições:`;
  return `📈 ${head} ${usdText(totals.pnl, true)} (${formatPnlPercent(totals.percent)}) sobre ${totals.depositsComplete ? "" : "≥ "}${usdText(totals.deposits)} colocados`;
}
/** The dollar world's totals card: its own blockquote, in US$. */
export function usdTotalsCard(positions: Position[]) {
  const totals = portfolioUsdTotals(positions);
  return quote([
    `💵 ${usdPortfolioValueText(positions)} · com taxas (USDC)`,
    usdPnlTotalLine(positions),
    ...(totals.depeg ? [`⚠️ ${depegWarning(totals.depeg)}`] : []),
  ]);
}
/** A missing value is "—" or "≥ X", never 0. The value includes the pending
 * fees, so it moves with the PnL line under it. Two worlds, two cards: the
 * SOL one (unchanged) and, only when the list has a USDC-pool position, a
 * US$ one under it; nothing is ever summed across them. A list with only
 * dollar positions has only the dollar card. */
export function totalsCard(positions: Position[]) {
  const dollar = filterWorld(positions, "USDC");
  const solCard = () => {
    const value = portfolioValue(positions);
    const usd = value.usd.covered
      ? `  (${totalText(value.usd, compactUsd)})`
      : "";
    return quote([
      `💰 ${totalText(value.sol, formatSolAmount)}${usd} · com taxas`,
      pnlTotalLine(positions),
      pnlTotalDollarLine(positions),
    ]);
  };
  if (!dollar.length) return solCard();
  return dollar.length === positions.length
    ? usdTotalsCard(positions)
    : `${solCard()}\n${usdTotalsCard(positions)}`;
}
export function strategyLabel(position: Position, rules: PositionRules) {
  const follower = rules.followers.find((r) => r.position === position.address);
  return follower?.grid
    ? "🧩 Auto Grid"
    : follower
      ? "⚡ Farm rápido"
      : dualRuleOf(rules, position.address)
        ? DUAL_LABEL
        : "";
}
/** The legend of the mode icons shown in a list ("🧩 Auto Grid · ⚡ Farm rápido"). */
export function modeLegend(positions: Position[], rules: PositionRules) {
  const names: Record<string, string> = {
    "🧩": "Auto Grid",
    "⚡": "Farm rápido",
    [DUAL_ICON]: "Auto Grid dual",
  };
  const seen = new Set(
    positions.map((p) => strategyLabel(p, rules).split(" ")[0]).filter(Boolean),
  );
  return Object.entries(names)
    .filter(([icon]) => seen.has(icon))
    .map(([icon, name]) => `${icon} ${name}`)
    .join(" · ");
}
/** The dollar world's compact line: "2 🟢 ECHO/USDC  $12,34 · +2.70% · 📦".
 * The value carries its "US$" (the small tag that tells the world apart); the
 * percent is the real-dollar one, without the SOL list's "$" marker. */
function usdPositionLine(
  index: number,
  position: Position,
  rules: PositionRules,
) {
  const worth = valueWithFees(position, "usd");
  const value = worth
    ? `${worth.exact ? "" : "≥ "}${usdText(worth.value)}`
    : "$—";
  const percent = positionPnlPercent(position, "usd");
  const mode = strategyLabel(position, rules).split(" ")[0];
  // No TP/SL or fees-above icon in this world: only the follower's mode.
  const tail =
    mode ||
    (followOn(rules.followers.find((r) => r.position === position.address))
      ? "📈"
      : "");
  return `${index} ${rangeDot(position)} ${escapeHtml(pairName(position.pool))}  ${value} · ${formatPnlPercent(percent)}${tail ? ` · ${tail}` : ""}`;
}
export function positionLine(
  index: number,
  position: Position,
  rules: PositionRules,
) {
  if (worldOf(position) === "USDC")
    return usdPositionLine(index, position, rules);
  // The value with the pending fees and the PnL in SOL tell the same story
  // (the liquidity alone is less than the PnL says once fees are earned).
  const worth = valueWithFees(position);
  const value = worth
    ? `${worth.exact ? "" : "≥"}${formatNumber(worth.value, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`
    : "—";
  // No SOL percent but a USD one: shown with a "$" (never silently "—").
  const shown = listPnl(position);
  const pnl = shown
    ? `${formatPnlPercent(shown.percent)}${shown.usd ? "$" : ""}`
    : "—";
  // One short line (it wraps on a phone): the mode is only its icon (the
  // list ends with a legend) and replaces 📈, which every mode already says.
  const mode = strategyLabel(position, rules).split(" ")[0];
  const icons = ruleIcons(position, rules).replace("📈", mode ? "" : "📈");
  const tail = `${icons}${mode}`;
  return `${index} ${rangeDot(position)} ${escapeHtml(pairName(position.pool))}  ${value} · ${pnl}${tail ? ` · ${tail}` : ""}`;
}

/** The color of a numbered list button, only when the position asks for
 * attention: blue ("primary") glued to the price, red ("danger") out of the
 * range (the `rangeDot` rule). In the range: undefined, the neutral button
 * (green is never used). Telegram has no yellow, so glued is blue. */
export function rangeButtonStyle(
  position: Position,
): "primary" | "danger" | undefined {
  const dot = rangeDot(position);
  return dot === "🟢" ? undefined : dot === "🟡" ? "primary" : "danger";
}
/** " ↑" / " ↓" after a red (out of the range) list button or name: the price
 * above or below the range in the token's price (an inverted pool flips, as
 * its card's "acima/abaixo", with or without a market cap: token-side.ts),
 * the panel's arrow (range-direction). Empty in the range, glued (blue,
 * already "above" by construction) or when unknown. */
export function rangeButtonArrow(position: Position): string {
  if (rangeButtonStyle(position) !== "danger") return "";
  const arrow = rangeDirectionArrow(tokenRangeDirection(position));
  return arrow ? ` ${arrow}` : "";
}
/** The label of a position's number: "◎ 3" in the SOL world, "💵 3" in the
 * dollar world, where the numbering restarts at 1. `typed`: as a command
 * takes it ("💵 d3", the list's buttons). */
export const numberLabel = (position: Position, n: number, typed = false) =>
  `${worldOf(position) === "USDC" ? (typed ? "💵 d" : "💵 ") : "◎ "}${n}`;
export function tokenName(position: Position) {
  const parts = pairName(position.pool).split("/");
  const quote = worldOf(position) === "USDC" ? /^USDC$/i : /^W?SOL$/i;
  const token = parts.find((part) => !quote.test(part));
  return !token || /^(?:USDC|USDT|PYUSD|USDS)$/i.test(token)
    ? parts.join("/")
    : token;
}
/** pt-BR numbers for the /pools message ("9.731", "9,09", "+1,00%"): the
 * rest of the bot keeps its dot decimals; this message is read as prose. */
const ptBr = new Map<string, Intl.NumberFormat>();
const ptNumber = (value: number, options: Intl.NumberFormatOptions) => {
  const key = JSON.stringify(options);
  let format = ptBr.get(key);
  if (!format) {
    format = new Intl.NumberFormat("en-US", options);
    ptBr.set(key, format);
  }
  return format.format(value);
};
export const shortNumber = (value: number) =>
  ptNumber(value, {
    maximumFractionDigits: Math.abs(value) >= 1000 ? 0 : 2,
  });
/** "+1,00%" / "−2,10%" / "0,00%" (formatPnlPercent in pt-BR). */
export const ptPercent = (value: number) => {
  const text = ptNumber(Math.abs(value), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${/[1-9]/.test(text) ? (value < 0 ? "−" : "+") : ""}${text}%`;
};
/** Columns a header line takes: its UTF-16 length (CARD_LINE_MAX's unit)
 * or its visible width, whichever is larger. */
const headerWidth = (text: string) => Math.max(text.length, visualWidth(text));
/** The first form that fits a phone line (CARD_LINE_MAX). The forms end
 * with short ones that fit any real figure; should even the last one not,
 * it is cut with "…", so the line never wraps, by construction. */
export const firstFit = (forms: string[]) => {
  const fit = forms.find((form) => headerWidth(form) <= CARD_LINE_MAX);
  if (fit !== undefined) return fit;
  let cut = forms[forms.length - 1];
  while (headerWidth(`${cut}…`) > CARD_LINE_MAX)
    cut = [...cut].slice(0, -1).join("");
  return `${cut}…`;
};
