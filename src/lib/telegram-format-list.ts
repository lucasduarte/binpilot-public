import { totalText } from "./dashboard";
import { positionPnlPercent } from "./position-pnl-display";
import { formatNumber } from "./display-format";
import { filterWorld, worldOf } from "./portfolio-world";
import { depegWarning, portfolioUsdTotals } from "./portfolio-usd-totals";
import type { Position } from "./types";
import {
  TELEGRAM_MESSAGE_LIMIT,
  formatSignedPercent,
} from "./telegram-format-basics";
import { type PositionRules, known } from "./telegram-format-rules";
import {
  firstFit,
  listPnl,
  portfolioDollarPnl,
  portfolioPnl,
  portfolioValue,
  shortNumber,
  tokenName,
} from "./telegram-format-totals";

/** The totals of the home, per world, never summed:
 * "◎ 42.08 SOL · +2.08 (+5.2%)" and, under it, the same positions in dollars
 * ("em dólar +$141 (+5.4%)"); "💵 $4,871 · −$125 (−2.5%)". The first figure,
 * in bold, is what was put in plus the result (what the positions are worth
 * plus what already went to the wallet), so it minus the result is what was
 * put in. Without the result of every position (one just opened has none yet),
 * it is the current value of all of them with the pending fees, so none is
 * left out of the figure; "≥" marks a
 * partial one. A result that leaves positions out says how many ("1 sem
 * PnL"). Each line fits a phone line by construction (`firstFit`). */
export function totalsLine(positions: Position[]) {
  const lines: string[] = [];
  const world = (
    head: string,
    worth: string,
    result: string,
    percent?: number,
    /** Positions of the world the result leaves out. */
    left = 0,
  ) => {
    if (worth === "—" && !result) return `${head} valor indisponível`;
    const out = result && left > 0 ? ` · ${left} sem PnL` : "";
    const pct =
      percent === undefined ? "" : ` (${formatSignedPercent(percent)})`;
    const line = firstFit([
      ...(result ? [`${head} ${worth} · ${result}${pct}${out}`] : []),
      ...(result ? [`${head} ${worth} · ${result}${out}`] : []),
      `${head} ${worth}`,
    ]);
    return line.replace(worth, `<b>${worth}</b>`);
  };
  if (filterWorld(positions, "SOL").length) {
    const pnl = portfolioPnl(positions);
    const worth =
      pnl.sol !== undefined &&
      pnl.deposits !== undefined &&
      pnl.covered === pnl.total
        ? shortNumber(pnl.deposits + pnl.sol)
        : totalText(portfolioValue(positions).sol, shortNumber);
    lines.push(
      world(
        "◎",
        worth === "—" ? worth : `${worth} SOL`,
        pnl.sol === undefined ? "" : signedShort(pnl.sol),
        pnl.percent,
        pnl.total - pnl.covered,
      ),
    );
    // Only over the same positions as the result above it.
    const dollars = portfolioDollarPnl(
      positions.filter((p) => known(p.pnl?.sol)),
    );
    if (dollars.usd !== undefined && dollars.covered === pnl.covered)
      lines.push(`em dólar ${shortDollars(dollars.usd, dollars.percent)}`);
  }
  if (filterWorld(positions, "USDC").length) {
    const totals = portfolioUsdTotals(positions);
    const worth =
      totals.pnl !== undefined &&
      totals.deposits !== undefined &&
      totals.depositsComplete &&
      totals.covered === totals.total
        ? shortUsd(totals.deposits + totals.pnl)
        : totalText(totals.value, shortUsd);
    lines.push(
      world(
        "💵",
        worth,
        totals.pnl === undefined
          ? ""
          : `${totals.pnl > 0 ? "+" : ""}${shortUsd(totals.pnl)}`,
        totals.percent,
        totals.total - totals.covered,
      ),
    );
  }
  // Some result above counts from the owner's "Entrada" (position-entry.ts).
  if (positions.some((p) => p.entry?.status === "applied"))
    lines.push("base: entrada (onde informada)");
  return lines.join("\n");
}
/** "+2.08", "−0.0312": two decimals from 1 up, four below. */
const signedShort = (value: number) => {
  const text = formatNumber(Math.abs(value), {
    maximumFractionDigits: Math.abs(value) >= 1 ? 2 : 4,
  });
  return `${/[1-9]/.test(text) ? (value < 0 ? "−" : "+") : ""}${text}`;
};
const shortDollars = (usd: number, percent?: number) =>
  `${usd > 0 ? "+" : ""}${shortUsd(usd)}${percent === undefined ? "" : ` (${formatSignedPercent(percent)})`}`;
/** "$4,871", "−$12.40": no cents from a hundred dollars up. */
const shortUsd = (value: number) => {
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: Math.abs(value) >= 100 ? 0 : 2,
    maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2,
  });
  return `${value < 0 && /[1-9]/.test(text) ? "−" : ""}$${text}`;
};
/** The dollar world's depeg warning (empty when there is none). */
export function depegLine(positions: Position[]) {
  const depeg = portfolioUsdTotals(positions).depeg;
  return depeg ? `⚠️ ${depegWarning(depeg)}` : "";
}

/** Visible columns of a text in a monospaced block: emoji and CJK take 2, a
 * variation selector, joiner or combining mark takes 0, the rest 1. */
export function visualWidth(text: string) {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code === 0xfe0f || code === 0x200d || /\p{M}/u.test(char)) continue;
    const wide =
      /\p{Emoji_Presentation}/u.test(char) ||
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}
/** Pads `text` with spaces on the right up to `width` visible columns. */
export const padVisual = (text: string, width: number) =>
  text + " ".repeat(Math.max(0, width - visualWidth(text)));

/** Visible width of one list cell: "10 ZEC      +0.4%". */
export const LIST_CELL_WIDTH = 15;
const TOKEN_WIDTH = 6;
const PERCENT_WIDTH = 5;
/** The token cut to `width` visible columns ("…" included), by columns,
 * never by characters: a wide glyph (CJK, emoji) takes 2. */
const clipToken = (name: string, width = TOKEN_WIDTH) => {
  if (visualWidth(name) <= width) return name;
  let cut = "";
  for (const char of name) {
    if (visualWidth(cut + char) > width - 1) break;
    cut += char;
  }
  return `${cut}…`;
};
/** The PnL percent, pt-BR ("+0,4%", "−9,9%", "+12%", "−100%"), in
 * PERCENT_WIDTH columns or fewer; "+999+" past 999. */
export const listPercent = (value: number | undefined) => {
  if (!known(value)) return "—";
  const abs = Math.abs(value);
  const digits = abs >= 10 ? 0 : 1;
  const text = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(abs);
  const sign = /[1-9]/.test(text) ? (value < 0 ? "−" : "+") : "";
  const full = `${sign}${text}%`;
  return visualWidth(full) <= PERCENT_WIDTH ? full : `${sign}999+`;
};
/** A position's result in the lists, "+4.7%": its world's own percent (SOL,
 * or the dollar world's US$ one); "—" for a SOL position without a SOL base
 * yet (it is left out of the totals too). */
export function positionPercent(position: Position) {
  const shown =
    worldOf(position) === "USDC"
      ? { percent: positionPnlPercent(position, "usd"), usd: false }
      : listPnl(position);
  return shown && !shown.usd ? listPercent(shown.percent) : "—";
}
/** One cell of the two-column list (plain text, the caller escapes it),
 * exactly LIST_CELL_WIDTH columns wide: number, token, percent.
 * The percent is the world's own: SOL, or the dollar world's US$ one; a SOL
 * position without a SOL base yet shows "—" (left out of the header sum). */
export function listCell(
  index: number,
  position: Position,
  _rules?: PositionRules,
) {
  const percent = positionPercent(position);
  const token = padVisual(clipToken(tokenName(position)), TOKEN_WIDTH);
  return `${String(index).padStart(2)} ${token} ${" ".repeat(Math.max(0, PERCENT_WIDTH - visualWidth(percent)))}${percent}`;
}

/** Split on block, then line boundaries (each line keeps its tags balanced);
 * a single over-long line is cut as a last resort. */
export function splitMessage(text: string, limit = TELEGRAM_MESSAGE_LIMIT) {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let current = "";
  const push = (piece: string, separator: string) => {
    if (!current) current = piece;
    else if (current.length + separator.length + piece.length <= limit)
      current += separator + piece;
    else {
      parts.push(current);
      current = piece;
    }
  };
  for (const block of text.split("\n\n")) {
    if (block.length <= limit) {
      push(block, "\n\n");
      continue;
    }
    // A <blockquote> spans lines: close it on every line it covers and reopen
    // it on the next, so each line stays balanced wherever the cut falls.
    let quoted = false;
    for (let line of block.split("\n")) {
      const opened = quoted || line.startsWith("<blockquote>");
      quoted =
        line.lastIndexOf("<blockquote>") > line.lastIndexOf("</blockquote>") ||
        (quoted && !line.includes("</blockquote>"));
      if (opened && !line.startsWith("<blockquote>"))
        line = `<blockquote>${line}`;
      if (quoted) line += "</blockquote>";
      if (line.length <= limit) {
        push(line, "\n");
        continue;
      }
      for (let i = 0; i < line.length; i += limit)
        push(line.slice(i, i + limit), "\n");
    }
  }
  if (current) parts.push(current);
  return parts;
}
