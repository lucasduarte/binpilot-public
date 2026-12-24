import { compactUsd, formatNumber } from "./display-format";
import { totalText } from "./dashboard";
import {
  escapeHtml,
  followState,
  formatSolAmount,
  pnlTotalDollarLine,
  pnlTotalLine,
  portfolioValue,
  listCell,
  LIST_CELL_WIDTH,
  padVisual,
  rangeButtonArrow,
  rangeButtonStyle,
  numberLabel,
  depegLine,
  totalsLine,
  tokenName,
  quote,
  usdPnlTotalLine,
  usdPortfolioValueText,
  type PositionRules,
} from "./telegram-format";
import type { Quote } from "./quote";
import { dualRuleOf } from "./telegram-dual";
import { filterWorld, worldOf } from "./portfolio-world";
import type { InlineButton } from "./telegram-api";
import type { Position } from "./types";
import { type ListMode, MENU_LIST_MAX, menuData } from "./telegram-menu-codec";
import {
  button,
  clip,
  hideButton,
  menuButton,
  pairs,
  refreshButton,
} from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";

export type HomeData = {
  solPriceUsd?: number;
  wallet?: string | null;
  balanceSol?: number;
  /** undefined: not read (no wallet or the read failed). */
  positions?: Position[];
  vaultUnlocked: boolean;
  transport?: string;
  automationPaused?: boolean;
};
/**
 *   <b>🛩 BinPilot</b> · SOL price
 *   <blockquote>balance, positions, vault/transport</blockquote>
 * The wallet's address is on 🩺 Status.
 */
export function homeScreen(data: HomeData): Screen {
  const price =
    data.solPriceUsd !== undefined &&
    Number.isFinite(data.solPriceUsd) &&
    data.solPriceUsd > 0
      ? `$${formatNumber(data.solPriceUsd, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : "—";
  const positions = data.positions;
  // Same totals as /pools (value with the pending fees, PnL of what is in
  // the pools): missing values are never zero.
  const totals = positions && portfolioValue(positions);
  const usd = totals?.usd.covered
    ? `  (${totalText(totals.usd, compactUsd)})`
    : "";
  // Two worlds, two sets of lines, never summed: the SOL one (only the SOL
  // positions count in it) and, only with a USDC-pool position, the US$ one.
  const solOnes = positions ? filterWorld(positions, "SOL") : [];
  const dollarOnes = positions ? filterWorld(positions, "USDC") : [];
  const book =
    positions === undefined || !totals
      ? ["📊 Posições —"]
      : !positions.length
        ? ["📊 Nenhuma posição aberta"]
        : [
            ...(solOnes.length
              ? [
                  `📊 ${solOnes.length} ${solOnes.length === 1 ? "pool" : "pools"} · <code>${totalText(totals.sol, formatSolAmount)}</code>${usd}`,
                  pnlTotalLine(positions),
                  pnlTotalDollarLine(positions),
                ]
              : []),
            ...(dollarOnes.length
              ? [
                  `💵 ${dollarOnes.length} ${dollarOnes.length === 1 ? "pool" : "pools"} em dólar · <code>${usdPortfolioValueText(positions)}</code>`,
                  usdPnlTotalLine(positions),
                ]
              : []),
          ];
  return {
    text: [
      `<b>🛩 BinPilot</b> · SOL <code>${price}</code>`,
      quote([
        `💳 <code>${formatSolAmount(data.balanceSol)}</code> livres`,
        ...book,
        data.vaultUnlocked
          ? `🔐 Cofre aberto${data.transport ? ` · ${escapeHtml(data.transport)}` : ""}`
          : "🔒 Cofre travado",
        data.automationPaused ? "🛑 Automações pausadas" : "",
      ]),
    ].join("\n"),
    keyboard: [
      [
        button("📊 Minhas pools", menuData.pools()),
        button("➕ Abrir pool", menuData.open()),
      ],
      [
        button("⏳ Operações", menuData.ops()),
        button("⚙️ Ajustes", menuData.prefs()),
      ],
      [
        button("⚠️ Ações", menuData.actions()),
        button("✖ Ocultar", menuData.collapse()),
      ],
    ],
  };
}
export const collapsedScreen = (): Screen => ({
  text: "<i>Menu oculto. Envie /menu para abrir.</i>",
  keyboard: [],
});
/** Status, help, errors: text plus a way back. */
export const textScreen = (
  text: string,
  keyboard: InlineButton[][] = [[menuButton()]],
): Screen => ({ text, keyboard });

const listData = (mode: ListMode, page: number) =>
  mode === "pools" ? menuData.pools(page) : menuData.pick(mode, page);
/** How a list that holds a dollar-world position is titled: the SOL positions
 * come first and the dollar ones after (the numbering order, position-order.ts
 * `solFirst`, which the bot's list already has), each group under one title,
 * so a row's number is simply its place in the list. Without a dollar position
 * `grouped` is false: no titles, the screen stays what it was. */
export function worldGroups(positions: readonly { quote?: Quote }[]) {
  const dollar = positions.filter((p) => worldOf(p) === "USDC").length;
  return {
    grouped: dollar > 0,
    sol: positions.length - dollar,
    dollar,
  };
}
/** "≡ SOL · 3 posições" / "💵 Dólar (USDC) · 1 posição" (plain text);
 * `again`: the group began on an earlier page. */
export function worldTitle(world: Quote, count: number, again = false) {
  const noun = count === 1 ? "posição" : "posições";
  return `${world === "USDC" ? "💵 Dólar (USDC)" : "≡ SOL"} · ${count} ${noun}${again ? " (continua)" : ""}`;
}
/** Compact list: totals, then one line per position; tap for its card. */
export function poolsScreen(input: {
  positions: Position[];
  rules: PositionRules;
  /** Ref of each position, same order as `positions`. */
  refs: string[];
  page: number;
  mode: ListMode;
  /** The dollar world's `sell` switch is on: the TP/SL picker lists its
   * positions that have no grid (a grid refuses the TP/SL). */
  dollarSell?: boolean;
  /** The ladders (split-ladder-*.ts), one button each on the pools list:
   * their parts are left out of `positions` (one card per ladder). */
  ladders?: { text: string; data: string }[];
  /** Every open position, the ladders' parts included: the totals line. */
  totalsOf?: Position[];
}): Screen {
  const { positions, rules, refs, mode } = input;
  const ladderRows =
    mode === "pools"
      ? (input.ladders ?? []).map((l) => [button(l.text, l.data)])
      : [];
  const everything = input.totalsOf ?? positions;
  const title =
    mode === "pools"
      ? `<b>📊 ${positions.length} ${positions.length === 1 ? "posição" : "posições"}</b>`
      : mode === "tpsl"
        ? "<b>🎯 TP/SL</b> · escolha a posição"
        : "<b>📈 Acompanhar faixa</b> · escolha a posição";
  const footer = (page: number) => [
    refreshButton(listData(mode, page)),
    menuButton(),
    ...(mode === "pools" ? [hideButton()] : []),
  ];
  if (!positions.length)
    return {
      text: ladderRows.length
        ? [title, totalsLine(everything), "Todas as posições estão em escadas."]
            .filter(Boolean)
            .join("\n")
        : `${title}\nNenhuma posição aberta.`,
      keyboard: [...ladderRows, footer(0)],
    };
  const pages = Math.ceil(positions.length / MENU_LIST_MAX);
  const page = Math.min(Math.max(0, input.page), pages - 1);
  const start = page * MENU_LIST_MAX;
  // `at` is each shown row's index in the list as given (the list the bot
  // numbers): the number it prints (at + 1), the ref of its button and its
  // position all come from it.
  const at = positions
    .slice(start, start + MENU_LIST_MAX)
    .map((_, i) => start + i);
  const shown = at.map((index) => positions[index]);
  const target = (ref: string) =>
    mode === "pools"
      ? menuData.position(ref)
      : mode === "tpsl"
        ? menuData.tpsl(ref)
        : menuData.follow(ref);
  // The follow picker shows each rule's state on its button.
  const state = (position: Position) =>
    mode === "follow"
      ? ` · ${followState(rules.followers.find((r) => r.position === position.address))}`
      : "";
  // Each world numbers from 1 (SOL 1..n, dollar 1..m): the number printed is
  // the position's place in its own world; the ref of its button is still the
  // position's own (the global index below), so no callback is ambiguous.
  const worldNumber = new Map<number, number>();
  {
    const counters: Record<string, number> = { SOL: 0, USDC: 0 };
    positions.forEach((position, index) =>
      worldNumber.set(index, ++counters[worldOf(position)]),
    );
  }
  // The TP/SL and follower pickers have no button for a dollar-world position
  // (neither exists there); it keeps its number and its cell.
  const offered = shown
    .map((position, offset) => ({ position, offset }))
    .filter(
      ({ position }) =>
        mode === "pools" ||
        // The follower picker has no button for an Auto Grid dual: its own
        // follower runs it (its switches are in its card's "🤖 Automações").
        (worldOf(position) === "SOL" &&
          !(mode === "follow" && dualRuleOf(rules, position.address))) ||
        (mode === "tpsl" &&
          !!input.dollarSell &&
          !rules.followers.some(
            (r) => r.position === position.address && r.grid && !r.endedAt,
          )),
    )
    .map(({ position, offset }) => ({
      world: worldOf(position),
      // Colored only when the position asks for attention (glued: blue, out
      // of the range: red); in the range is the plain button.
      button: {
        ...button(
          // The number as a command takes it ("💵 d3": "3" alone is the SOL
          // world's).
          `${numberLabel(position, worldNumber.get(at[offset])!, true)} · ${clip(tokenName(position), 18)}${rangeButtonArrow(position)}${state(position)}`,
          target(refs[at[offset]]),
        ),
        ...(rangeButtonStyle(position)
          ? { style: rangeButtonStyle(position) }
          : {}),
      } as InlineButton,
    }));
  const leftButtons = offered.filter((o) => o.world === "SOL");
  const rightButtons = offered.filter((o) => o.world === "USDC");
  // Both worlds on the page: SOL buttons in the left column, dollar ones in
  // the right, row by row like the block above them; the shorter side is
  // filled with blank buttons. One world: two per row, as always.
  const blank = () => button("·", menuData.noop());
  const keyboard: InlineButton[][] =
    leftButtons.length && rightButtons.length
      ? Array.from(
          { length: Math.max(leftButtons.length, rightButtons.length) },
          (_, i) => [
            leftButtons[i]?.button ?? blank(),
            rightButtons[i]?.button ?? blank(),
          ],
        )
      : pairs(offered.map((o) => o.button));
  keyboard.unshift(...ladderRows);
  if (pages > 1)
    keyboard.push([
      ...(page > 0 ? [button("◀", listData(mode, page - 1))] : []),
      ...(page < pages - 1 ? [button("▶", listData(mode, page + 1))] : []),
    ]);
  keyboard.push(footer(page));
  // Two columns, SOL on the left and dollar on the right, in one monospaced
  // block; a column with fewer rows on this page leaves blanks. The numbers
  // are each world's own (from 1).
  const column = (world: Quote) =>
    shown
      .map((position, offset) => ({ position, offset }))
      .filter(({ position }) => worldOf(position) === world)
      .map(({ position, offset }) =>
        listCell(worldNumber.get(at[offset])!, position, rules),
      );
  const left = column("SOL");
  const right = column("USDC");
  const rows = [
    [left.length ? "≡ SOL" : "", right.length ? "💵 USDC" : ""],
    ...Array.from({ length: Math.max(left.length, right.length) }, (_, i) => [
      left[i] ?? "",
      right[i] ?? "",
    ]),
  ];
  const block = rows
    .map(([l, r]) =>
      (left.length && right.length
        ? `${padVisual(l, LIST_CELL_WIDTH)} ${r}`
        : l || r
      ).trimEnd(),
    )
    .join("\n");
  return {
    text: [
      mode === "pools"
        ? [title, totalsLine(everything), depegLine(everything)]
            .filter(Boolean)
            .join("\n")
        : title,
      `<pre>${escapeHtml(block)}</pre>`,
      ...(pages > 1 ? [`<i>Página ${page + 1}/${pages}</i>`] : []),
    ].join("\n"),
    keyboard,
  };
}
