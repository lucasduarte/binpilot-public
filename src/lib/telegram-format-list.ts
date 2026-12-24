import { totalText } from "./dashboard";
import { positionPnlPercent } from "./position-pnl-display";
import { filterWorld, worldOf } from "./portfolio-world";
import { depegWarning, portfolioUsdTotals } from "./portfolio-usd-totals";
import type { Position } from "./types";
import {
  TELEGRAM_MESSAGE_LIMIT,
  formatSignedUsd,
} from "./telegram-format-basics";
import { type PositionRules, known } from "./telegram-format-rules";
import {
  firstFit,
  listPnl,
  portfolioDollarPnl,
  portfolioPnl,
  portfolioValue,
  ptPercent,
  shortNumber,
  tokenName,
} from "./telegram-format-totals";

/** The header of the list, one short line per world:
 * "◎ SOL +0,90% · 9,08 de 9"
 * "💵 US$ +1,97% · 9.690 de 9.502"
 * (PnL percent · what the positions are worth plus what already left them
 * to the wallet / amount put in). The first number is placed + PnL, so
 * first - placed = PnL always. Without a PnL, or in the dollar world when
 * some position lacks its deposit base, it falls back to the current value
 * with pending fees. Same numbers and rules as `totalsCard`, computed over
 * the positions that have data (the list shows "—" for the others); the
 * worlds are never summed. "≥" marks a partial value; a PnL figure that
 * leaves positions of its world out says how many, in every form
 * ("◎ SOL +3,00% · 1,03 de 1 (1 sem PnL)"). The SOL line ends with the
 * same positions' result in real dollars, where it fits. Each line fits a phone line
 * by construction (`firstFit`). */
export function totalsLine(positions: Position[]) {
  const lines: string[] = [];
  const world = (
    head: string,
    worth: string,
    placed: string,
    percent?: number,
    /** Positions of the world the PnL figure leaves out. */
    left = 0,
    /** The same positions' result in dollars, where it fits. */
    dollars = "",
  ) => {
    const pct = percent === undefined ? "" : ` ${ptPercent(percent)}`;
    if (worth === "—" && !pct) return `${head} valor indisponível`;
    const of = placed ? ` de ${placed}` : "";
    const out = pct && left > 0 ? ` (${shortNumber(left)} sem PnL)` : "";
    // "◎ SOL +0,90% · 9,08 de 9"; without a percent "◎ SOL 3,12".
    const sep = pct ? `${pct} · ` : " ";
    return firstFit([
      ...(dollars && pct
        ? [
            `${head}${sep}${worth}${of}${out} · ${dollars}`,
            `${head}${sep}${worth}${out} · ${dollars}`,
          ]
        : []),
      `${head}${sep}${worth}${of}${out}`,
      `${head}${sep}${worth}${out}`,
      pct ? `${head}${pct}${out}` : `${head} ${worth}`,
    ]);
  };
  if (filterWorld(positions, "SOL").length) {
    const pnl = portfolioPnl(positions);
    const worth =
      pnl.sol !== undefined && pnl.deposits !== undefined
        ? shortNumber(pnl.deposits + pnl.sol)
        : totalText(portfolioValue(positions).sol, shortNumber);
    const placed = pnl.deposits === undefined ? "" : shortNumber(pnl.deposits);
    // Only over the same positions as the percent beside it.
    const dollars = portfolioDollarPnl(
      positions.filter((p) => known(p.pnl?.sol)),
    );
    lines.push(
      world(
        "◎ SOL",
        worth,
        placed,
        pnl.percent,
        pnl.total - pnl.covered,
        dollars.usd !== undefined && dollars.covered === pnl.covered
          ? formatSignedUsd(dollars.usd)
          : "",
      ),
    );
  }
  if (filterWorld(positions, "USDC").length) {
    const totals = portfolioUsdTotals(positions);
    const worth =
      totals.pnl !== undefined &&
      totals.deposits !== undefined &&
      totals.depositsComplete
        ? shortNumber(totals.deposits + totals.pnl)
        : totalText(totals.value, shortNumber);
    const placed =
      totals.deposits === undefined
        ? ""
        : `${totals.depositsComplete ? "" : "≥ "}${shortNumber(totals.deposits)}`;
    lines.push(
      world(
        "💵 USD",
        worth,
        placed,
        totals.percent,
        totals.total - totals.covered,
      ),
    );
  }
  // Some PnL above counts from the owner's "Entrada" (position-entry.ts).
  if (positions.some((p) => p.entry?.status === "applied"))
    lines.push("💵 base: entrada (onde informada)");
  return lines.join("\n");
}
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
const listPercent = (value: number | undefined) => {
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
/** One cell of the two-column list (plain text, the caller escapes it),
 * exactly LIST_CELL_WIDTH columns wide: number, token, percent.
 * The percent is the world's own: SOL, or the dollar world's US$ one; a SOL
 * position without a SOL base yet shows "—" (left out of the header sum). */
export function listCell(
  index: number,
  position: Position,
  _rules?: PositionRules,
) {
  const shown =
    worldOf(position) === "USDC"
      ? { percent: positionPnlPercent(position, "usd"), usd: false }
      : listPnl(position);
  const percent = shown && !shown.usd ? listPercent(shown.percent) : "—";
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
