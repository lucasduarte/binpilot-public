import { formatNumber } from "./display-format";
import { FAST_OPEN_LABEL } from "./opening-checks";
import {
  escapeHtml,
  followState,
  fitLine,
  formatSolAmount,
  positionPercent,
  rangeDot,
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
  tokenRangeSide,
  type PositionRules,
} from "./telegram-format";
import { aboutMoves, type MoveFuel } from "./move-fuel";
import type { Quote } from "./quote";
import { dualRuleOf } from "./telegram-dual";
import { worldOf } from "./portfolio-world";
import type { InlineButton } from "./telegram-api";
import type { Position } from "./types";
import { MENU_LIST_MAX, menuData, type PickMode } from "./telegram-menu-codec";
import {
  button,
  clip,
  menuButton,
  pairs,
  refreshButton,
} from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import {
  outsideLines,
  outsideRows,
  type OutsideHome,
} from "./telegram-menu-outside";

/** Out-of-range positions named on the home; the rest are counted. */
const HOME_OUT_MAX = 4;
export type HomeData = {
  /** The loose positions, in the order the bot numbers them (SOL first, then
   * the dollar world); undefined: not read (no wallet or the read failed). */
  positions?: Position[];
  /** Ref of each position, same order. */
  refs?: string[];
  page?: number;
  /** The ladders (split-ladder-*.ts), one button each: their parts are left
   * out of `positions` (one card per ladder). `parts`: the open ones, slices
   * of one range, so the price is out of it only when it is out of them all. */
  ladders?: {
    text: string;
    data: string;
    parts?: Position[];
  }[];
  /** Every open position, the ladders' parts included: the totals. */
  totalsOf?: Position[];
  /** How long each position has been out of its range ("há 2 dias"), by
   * address; absent when it is not known. */
  out?: ReadonlyMap<string, string>;
  /** The loose positions that could have a stop loss and have none in
   * effect, by address; absent when the rules could not be read (nothing
   * is said then: an unread rule is not a missing one). */
  noStop?: ReadonlySet<string>;
  solPriceUsd?: number;
  balanceSol?: number;
  /** How far that SOL goes in automatic moves (move-fuel.ts): said only when
   * it is running out. */
  fuel?: MoveFuel;
  /** When the positions were read ("14:32"): the message's own time is when
   * it was sent, and an old one keeps its numbers. */
  time?: string;
  /** The saved wallets shown beside his (telegram-menu-outside.ts), on the
   * first page: in none of the fields above. */
  outside?: OutsideHome[];
  /** No wallet to read yet: the vault was never opened here. */
  noWallet?: boolean;
  vaultUnlocked: boolean;
  automationPaused?: boolean;
  /** The pause holds the TP/SL too (the owner's; a pause by itself, after a
   * loss, leaves them on). */
  exitsPaused?: boolean;
};
/** What the global pause stopped: never says a TP/SL is held when it is on. */
const pausedLine = (exitsPaused?: boolean) =>
  exitsPaused
    ? "🛑 Automações pausadas, TP/SL também."
    : "🛑 Automações pausadas. O TP/SL segue ligado.";
/** `/menu` and `/pools`, one screen: how much there is and how it is doing
 * (each world on its own, never summed), what is out of its range, and each
 * position once, as a button that opens its card. The buttons are in the
 * order the typed commands count ("/zapout 1", "/encerrar d1"). The vault and
 * the global pause are said only when they stop something.
 *   <b>🛩 3 posições</b>
 *   <blockquote>◎ <b>42.08 SOL</b> · +2.08 (+5.2%)
 *   em dólar +$141 (+5.4%)
 *   💵 <b>$4,871</b> · −$125 (−2.5%)
 *   💳 8.41 SOL livres · SOL $65.52</blockquote>
 *   🔴 GAMA abaixo da faixa há 2 dias */
export function homeScreen(data: HomeData): Screen {
  const positions = data.positions;
  const everything = data.totalsOf ?? positions;
  const refs = data.refs ?? [];
  const price = data.solPriceUsd;
  const count = everything?.length ?? 0;
  const pages = Math.max(
    1,
    Math.ceil((positions?.length ?? 0) / MENU_LIST_MAX),
  );
  const page = Math.min(Math.max(0, data.page ?? 0), pages - 1);
  const start = page * MENU_LIST_MAX;
  const names = homeNames(positions ?? []);
  const others = page === 0 ? (data.outside ?? []) : [];
  const isOut = (p: Position) => rangeDot(p) === "🔴";
  const outside = [
    ...(positions ?? []).flatMap((position, i) => {
      if (!isOut(position)) return [];
      const since = data.out?.get(position.address);
      return [
        `${names[i]} ${tokenRangeSide(position)} da faixa${since ? ` ${since}` : ""}`,
      ];
    }),
    ...(data.ladders ?? []).flatMap(({ parts = [] }) => {
      const sides = new Set(parts.map((p) => isOut(p) && tokenRangeSide(p)));
      const [side] = sides;
      return side && sides.size === 1
        ? [`${clip(tokenName(parts[0]), 12)} (escada) ${side} da faixa`]
        : [];
    }),
  ];
  const bare = (positions ?? []).flatMap((position, i) =>
    data.noStop?.has(position.address) ? [names[i]] : [],
  );
  const rows = pairs(
    (positions ?? []).slice(start, start + MENU_LIST_MAX).map((position, i) =>
      button(
        // The same mark as the card's title; no color besides (red is what
        // closes a position).
        `${rangeDot(position)} ${names[start + i]} ${positionPercent(position)}`,
        menuData.position(refs[start + i]),
      ),
    ),
  );
  return {
    text: [
      everything === undefined
        ? "<b>🛩 BinPilot</b>"
        : count
          ? `<b>🛩 ${count} ${count === 1 ? "posição" : "posições"}</b>`
          : "<b>🛩 Nenhuma posição aberta</b>",
      quote([
        everything === undefined
          ? data.noWallet
            ? "Sem carteira para ler ainda."
            : "Não consegui ler as posições agora."
          : totalsLine(everything),
        everything ? depegLine(everything) : "",
        fitLine("", [
          ...(data.balanceSol === undefined
            ? []
            : [
                [
                  `💳 ${freeSol(data.balanceSol)} livres`,
                  `💳 ${freeSol(data.balanceSol)}`,
                ],
              ]),
          ...(price !== undefined && Number.isFinite(price) && price > 0
            ? [
                [
                  `SOL $${formatNumber(price, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                ],
              ]
            : []),
          ...(data.time && everything ? [[data.time]] : []),
        ]),
      ]),
      ...(data.vaultUnlocked
        ? []
        : ["🔒 Cofre travado: nada é enviado até você abrir no painel."]),
      ...(data.automationPaused ? [pausedLine(data.exitsPaused)] : []),
      ...(data.fuel?.low
        ? [
            data.fuel.moves === undefined
              ? "⛽ Pouco SOL para as taxas."
              : `⛽ SOL para cerca de ${aboutMoves(data.fuel.moves)} ${data.fuel.moves === 1 ? "movimento" : "movimentos"}.`,
          ]
        : []),
      ...outside
        .slice(0, outside.length > HOME_OUT_MAX ? HOME_OUT_MAX - 1 : undefined)
        .map((line) => `🔴 ${escapeHtml(line)}`),
      ...(outside.length > HOME_OUT_MAX
        ? [`🔴 e mais ${outside.length - HOME_OUT_MAX + 1} fora da faixa`]
        : []),
      ...noStopLines(bare, positions?.length ?? 0),
      ...(pages > 1 ? [`<i>Página ${page + 1}/${pages}</i>`] : []),
      ...outsideLines(others),
    ].join("\n"),
    keyboard: [
      ...(data.ladders ?? []).map((l) => [button(l.text, l.data)]),
      ...rows,
      ...(pages > 1
        ? [
            [
              ...(page > 0 ? [button("◀", menuData.pools(page - 1))] : []),
              ...(page < pages - 1
                ? [button("▶", menuData.pools(page + 1))]
                : []),
            ],
          ]
        : []),
      ...outsideRows(others),
      [
        refreshButton(menuData.pools(page)),
        button("➕ Abrir", menuData.open()),
        button("☰ Mais", menuData.more()),
      ],
    ],
  };
}
/** Names said one by one in "sem stop loss"; past them, two and a count. */
const HOME_NO_STOP_MAX = 3;
/** One line, only when a position that could have a stop loss has none:
 *   🎯 Sem stop loss: ALFA, GAMA
 *   🎯 Sem stop loss: ALFA, GAMA e mais 3
 *   🎯 Nenhuma das 6 posições tem stop loss */
function noStopLines(names: string[], total: number) {
  if (!names.length) return [];
  if (names.length === total && total > HOME_NO_STOP_MAX)
    return [`🎯 Nenhuma das ${total} posições tem stop loss`];
  const shown =
    names.length > HOME_NO_STOP_MAX
      ? names.slice(0, HOME_NO_STOP_MAX - 1)
      : names;
  const more = names.length - shown.length;
  return [
    `🎯 Sem stop loss: ${escapeHtml(shown.join(", "))}${more ? ` e mais ${more}` : ""}`,
  ];
}
/** "8.41 SOL": two decimals from 1 SOL up, four below. */
const freeSol = (value: number) =>
  formatSolAmount(value, Math.abs(value) >= 1 ? 2 : 4);
/** What each position is called on the home, short; two of the same token
 * are told apart by a count ("ALFA", "ALFA 2"). */
function homeNames(positions: Position[]) {
  const seen = new Map<string, number>();
  return positions.map((position) => {
    const name = clip(tokenName(position), 10);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n > 1 ? `${name} (${n})` : name;
  });
}
/** "☰ Mais": everything that is not a position. "🛑 Pausar" never waits (it
 * is a brake), so it is never where a second tap can land: the home's "☰ Mais"
 * is on the right third of its row, and every "⬅ Mais" is a last row or the
 * only one (telegram-double-tap-layout.test.ts). */
export function moreScreen(input: {
  paused: boolean;
  /** As on the home. */
  exitsPaused?: boolean;
  /** ⚡ Modo rápido on: "▶️ Retomar" sends without a review. */
  fast?: boolean;
  /** The performance of the closed positions can be read here. */
  performance?: boolean;
}): Screen {
  const { paused, fast } = input;
  return {
    text: [
      "<b>☰ Mais</b>",
      ...(paused
        ? [
            pausedLine(input.exitsPaused),
            ...(fast ? [`${FAST_OPEN_LABEL}: retomar envia direto`] : []),
          ]
        : []),
    ].join("\n"),
    keyboard: [
      [
        button("⏳ Operações", menuData.ops()),
        ...(input.performance
          ? [button("📅 Desempenho", menuData.performance())]
          : []),
      ],
      [
        paused
          ? button(
              "▶️ Retomar automações",
              fast ? menuData.fast(menuData.resume()) : menuData.resume(),
            )
          : button("🛑 Pausar automações", menuData.pause()),
        button("⚠️ Ações em todas", menuData.actions()),
      ],
      [
        button("⚙️ Ajustes", menuData.prefs()),
        button("🩺 Status", menuData.status()),
      ],
      [menuButton(), button("❓ Ajuda", menuData.help())],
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
/** The pickers of a TP/SL and of a follower: one line per position, tap for
 * its screen. */
export function poolsScreen(input: {
  positions: Position[];
  rules: PositionRules;
  /** Ref of each position, same order as `positions`. */
  refs: string[];
  page: number;
  mode: PickMode;
  /** The dollar world's `sell` switch is on: the TP/SL picker lists its
   * positions that have no grid (a grid refuses the TP/SL). */
  dollarSell?: boolean;
}): Screen {
  const { positions, rules, refs, mode } = input;
  const title =
    mode === "tpsl"
      ? "<b>🎯 TP/SL</b> · escolha a posição"
      : "<b>📈 Acompanhar faixa</b> · escolha a posição";
  const footer = (page: number) => [
    refreshButton(menuData.pick(mode, page)),
    menuButton(),
  ];
  if (!positions.length)
    return {
      text: `${title}\nNenhuma posição aberta.`,
      keyboard: [footer(0)],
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
    mode === "tpsl" ? menuData.tpsl(ref) : menuData.follow(ref);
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
  if (pages > 1)
    keyboard.push([
      ...(page > 0 ? [button("◀", menuData.pick(mode, page - 1))] : []),
      ...(page < pages - 1
        ? [button("▶", menuData.pick(mode, page + 1))]
        : []),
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
      title,
      `<pre>${escapeHtml(block)}</pre>`,
      ...(pages > 1 ? [`<i>Página ${page + 1}/${pages}</i>`] : []),
    ].join("\n"),
    keyboard,
  };
}
