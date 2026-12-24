import { splitLadderSolSide } from "./split-ladder-model";
import type { TokenValue } from "./market-cap-scale";
import {
  FEES_IN_RANGE_COOLDOWN_MS,
  feesInRangeOf,
  feesInRangeSolText,
  type FeesInRangeEstimate,
} from "./fees-in-range";
import {
  autoGridTriggerMarkers,
  autoGridTriggerShort,
  autoGridBlocksText,
} from "./auto-grid-policy";
import {
  accountLink,
  escapeHtml,
  feesAboveActive,
  followState,
  formatSolAmount,
  gmgnLink,
  pairName,
  pnlBothText,
  positionBlock,
  quote,
  type PositionRules,
} from "./telegram-format";
import {
  DUAL_ICON,
  DUAL_NAME,
  DUAL_SHAPE_CHOICES,
  dualChoiceText,
  dualRuleOf,
  dualShapeIsRule,
} from "./telegram-dual";
import { dualShapeText } from "./auto-grid-dual-policy";
import {
  dualAutoRebalanceOn,
  dualCurrentShape,
} from "./auto-grid-dual-auto-rebalance";
import { worldOf } from "./portfolio-world";
import {
  ENTRY_TPSL_NOTE,
  calculatedOf,
  entryAmountText,
  entryLine,
  type EntrySuggestion,
  type StoredEntry,
} from "./position-entry";
import { usdText } from "./portfolio-usd-totals";
import { FEES_IN_RANGE_CHOICES } from "./telegram-prefs";
import type { InlineButton } from "./telegram-api";
import { type SweepKeepToken } from "./wallet-sweep";
import type { Position } from "./types";
import { menuData } from "./telegram-menu-codec";
import {
  button,
  check,
  hideButton,
  menuButton,
  pairs,
} from "./telegram-menu-common";
import { gridOnOffered } from "./telegram-menu-grid";
import {
  cardFootLine,
  feesAboveSwitchLabel,
  keepSides,
} from "./telegram-menu-keep";
import type { Screen } from "./telegram-menu";

/** The position's buttons beyond the card's main ones. */
export type PositionSection = "fees" | "auto" | "more";
export function positionScreen(input: {
  /** Its number in the last list the chat was shown; absent: no number. */
  index?: number;
  position: Position;
  rules: PositionRules;
  ref: string;
  /** Ref of an earlier operation that still holds this position. */
  blocking?: string;
  /** The token's market cap now (USD), or its price in US$ (TokenValue);
   * undefined: prices. */
  marketCapUsd?: TokenValue;
  /** The owner's list of tokens no sweep sells; null: it could not be read
   * (the card never says nothing is marked then). */
  keep?: readonly SweepKeepToken[] | null;
  /** "💸 Taxas ao sair por cima" can be switched here (the engine has it). */
  feesAbove?: boolean;
  /** "💸 Coletar na faixa" can be set here (fees-in-range.ts). */
  feesInRange?: boolean;
  /** Which buttons: the card's main ones (absent), or one section. */
  section?: PositionSection;
  /** ⚡ Modo rápido on: its buttons send without a review. */
  fast?: boolean;
  /** "🔄 Rebalancear agora" can be asked here (the engine has it). */
  rebalanceNow?: boolean;
  /** "💱 Fechar e vender" can be asked here (the engine has it). */
  exitSell?: boolean;
  /** "🔁 Ativar Auto Grid" can be asked here (the engine has it). */
  gridActivation?: boolean;
  /** The dollar world's `sell` switch is on (usdc-flag.ts): a dollar
   * position offers the buttons that sell its token again (in USDC). */
  dollarSell?: boolean;
  /** "🪜 Próximo andar" can be asked here (the engine has it): drawn in
   * "⚙️ Mais" of a plain position in a pool with SOL (next-floor.ts). */
  nextFloor?: boolean;
}): Screen {
  const { position, ref } = input;
  const dollar = worldOf(position) === "USDC";
  // With the `sell` switch on, a dollar position sells again: Zap Out, TP/SL,
  // "Coletar + vender" and "Fechar e vender", all into USDC.
  const dollarSale = dollar && !!input.dollarSell;
  const sends = sendsOf(input.fast);
  const fees = feesAboveActive(position, input.rules);
  const follow = followState(
    input.rules.followers.find((r) => r.position === position.address),
  );
  const keepable = keepSides(position.pool, input.keep ?? []);
  const kept = keepable.filter((token) => token.kept);
  const operations = [
    input.blocking
      ? button("⚠️ Ver operação", menuData.opDetail(input.blocking))
      : button("⏳ Operações", menuData.ops()),
  ];
  // An Auto Grid dual owns the range too (it moves and redistributes it): no
  // plain follower and no reshape; its own buttons take their place. Closing,
  // collecting and selling stay exactly as for any position.
  const dualRule = dualRuleOf(input.rules, position.address);
  const gridRule = input.rules.followers.find(
    (r) => r.position === position.address && r.grid,
  );
  const grid = gridRule?.grid;
  // The two trigger bins of a running grid.
  const gridBins = (() => {
    const mk = gridRule
      ? autoGridTriggerMarkers(gridRule, position.pool.binStep)
      : undefined;
    const parts = [
      mk?.down ? `↓ bin ${mk.down.bin}` : undefined,
      mk?.up ? `↑ bin ${mk.up.bin}` : undefined,
    ].filter(Boolean);
    return parts.length ? ` · ${parts.join(" ")}` : "";
  })();
  // A grid wider than one transaction: its blocks, or the progress of the
  // rebalance in blocks under way (the same line: the card keeps its height).
  const gridBlocks = (() => {
    const text = gridRule ? autoGridBlocksText(gridRule, true) : undefined;
    return text ? ` · ${text}` : "";
  })();
  return {
    text: positionBlock(input.index, position, input.rules, {
      detail: true,
      marketCapUsd: input.marketCapUsd,
      extra: [
        ...(grid
          ? [
              // Bid-Ask + Spot said short, on the same line (the card
              // keeps its height); the Bid-Ask of always says nothing.
              `🧩 Auto Grid ${grid.settings.widthPercent}%${grid.settings.shape ? " · BA-Spot" : ""} · ${autoGridTriggerShort(grid.settings)}${gridBlocks}${gridBins}`,
            ]
          : []),
        cardFootLine({
          blocking: !!input.blocking,
          fast: input.fast,
          kept:
            input.keep === null && keepable.length
              ? null
              : kept.map((token) => token.symbol),
          links: `${gmgnLink(position.pool.x.mint)} · ${accountLink(position.address, "Solscan")}`,
        }),
      ],
    }),
    keyboard: !input.section
      ? [
          ...mainRows(
            ref,
            sends,
            !!grid,
            !!grid && !!input.rebalanceNow,
            !!grid && !!input.exitSell && (!dollar || dollarSale),
            dollar,
            dollarSale,
            dualRule,
            // The engine refuses a TP/SL on a dual position: the button is
            // drawn only for one armed before, to switch it off.
            !!dualRule &&
              !input.rules.exits.some((r) => r.position === position.address),
          ),
          // Always there, on one row: with an operation of the position
          // pending "⚠️" leads to it, without one "⏳" to the list. A row
          // that came and went with every operation moved the others under
          // the owner's thumb, wherever it was: a tap meant for "🔄" or
          // "➕ Adicionar" landed on the switch of taxas ao sair por cima.
          [
            button("🔄", menuData.refresh(menuData.position(ref))),
            input.blocking
              ? button("⚠️", menuData.opDetail(input.blocking))
              : button("⏳", menuData.ops()),
            button("⬅ Pools", menuData.pools()),
            hideButton(),
          ],
        ]
      : input.section === "auto"
        ? dualRule
          ? dualAutomationRows(ref, dualRule)
          : automationRows(input, ref, follow, fees, operations)
        : input.section === "more" && !grid && !dollar
          ? moreRows(
              ref,
              keepable,
              sends,
              operations,
              !!dualRule,
              !!input.nextFloor &&
                !dualRule &&
                splitLadderSolSide(position.pool) !== null,
            )
          : input.section === "fees" && dualRule
            ? dualFeeRows(
                input,
                ref,
                fees,
                feesRows(ref, sends, !!grid, dollar, dollarSale),
                operations,
              )
            : [
                ...(input.section === "fees"
                  ? feesRows(ref, sends, !!grid, dollar, dollarSale)
                  : limitedMoreRows(ref, !!grid, dollar)),
                // A section goes back to the card.
                [button("⬅ Posição", menuData.position(ref)), menuButton()],
                operations,
              ],
  };
}
/** The card's main buttons: leaving the position and the sections. Fixed
 * rows, so a tap never lands on a button that moved. ♻️ Reshape only opens
 * its strategies; a plain position's "⏹ Encerrar" is in ⚙️ Mais. An Auto Grid
 * dual has no Reshape: its "🔄 Rebalancear agora" has a row of its own, and
 * its switches are in its own "🤖 Automações". No button of the card changes
 * anything on its first tap: the card opens over the list, in its message,
 * and a second tap meant for a list button lands on one of its rows. */
function mainRows(
  ref: string,
  sends: (data: string) => string,
  grid = false,
  rebalanceNow = false,
  exitSell = false,
  dollar = false,
  dollarSale = false,
  dual?: ReturnType<typeof dualRuleOf>,
  noTpsl = false,
): InlineButton[][] {
  const plain = !grid && !dollar && !dual;
  const tpsl = !grid && !noTpsl && (dollar ? dollarSale : !!dual);
  return [
    dollar && !dollarSale
      ? [
          button(
            grid ? "⏹ Sacar e encerrar" : "⏹ Encerrar",
            sends(menuData.close(ref)),
          ),
        ]
      : grid
        ? [button("⏹ Sacar e encerrar", sends(menuData.close(ref)))]
        : dollar || dual
          ? [
              button("⚡ Zap Out", sends(menuData.zapOut(ref))),
              button("⏹ Encerrar", sends(menuData.close(ref))),
            ]
          : [
              button("⚡ Zap Out", sends(menuData.zapOut(ref))),
              button("♻️ Reshape", menuData.reshape(ref)),
            ],
    // Always a review (never `sends`): the preview is what the owner confirms.
    ...(rebalanceNow
      ? [[button("🔄 Rebalancear agora", menuData.rebalanceNow(ref))]]
      : []),
    // Always a review too: it ends the rule and sells the token.
    ...(exitSell
      ? [[button("💱 Fechar e vender", menuData.exitSell(ref))]]
      : []),
    // The dollar world has no plain follower: only its TP/SL. Nor has a dual
    // position (its own follower runs it): its TP/SL armed before shares the
    // dual's row, so the card has the same rows with it or without it.
    ...(dual
      ? [
          [
            // Asks the shape, then reviews.
            button("🔄 Rebalancear agora", menuData.dualRebalance(ref)),
            ...(tpsl ? [button("🎯 TP/SL", menuData.tpsl(ref))] : []),
          ],
        ]
      : tpsl
        ? [[button("🎯 TP/SL", menuData.tpsl(ref))]]
        : []),
    [
      button("💸 Taxas", menuData.positionSection(ref, "fees")),
      ...(plain || dual
        ? [button("🤖 Automações", menuData.positionSection(ref, "auto"))]
        : []),
      // "Mais" of a dollar position holds only "➕ Adicionar".
      button("⚙️ Mais", menuData.positionSection(ref, "more")),
    ],
  ].filter((row) => row.length > 0);
}
/** "🤖 Automações" of an Auto Grid dual: the two directions and the automatic
 * rebalance (each button says its state and asks for the opposite) and
 * pause/resume. They move no capital and apply on the tap (once the screen
 * has settled, `isInstantTap`; "⏸ Pausar" never waits, it is a brake).
 * Always the same rows, as many as the card's, so a state change never moves
 * a button under the thumb; its third row, under "🤖 Automações" of the card
 * (counted from the top or from the bottom), only goes back. */
export function dualAutomationRows(
  ref: string,
  rule: NonNullable<ReturnType<typeof dualRuleOf>>,
): InlineButton[][] {
  const way = (side: "up" | "down", arrow: string, label: string) =>
    button(
      `${arrow} ${label}: ${rule.settings[side].follow ? "on" : "off"}`,
      menuData.dualDirection(ref, side, !rule.settings[side].follow),
    );
  return [
    [way("up", "⬆️", "Cima"), way("down", "⬇️", "Baixo")],
    [
      button(
        `🔁 Rebalanceamento auto: ${dualAutoRebalanceOn(rule.settings) ? "on" : "off"}`,
        menuData.dualAuto(ref, !dualAutoRebalanceOn(rule.settings)),
      ),
    ],
    [button("⬅ Posição", menuData.position(ref)), menuButton()],
    [
      rule.state === "paused"
        ? button("▶️ Retomar", menuData.dualPause(ref, false))
        : button("⏸ Pausar", menuData.dualPause(ref, true)),
    ],
  ];
}
/** "🔄 Rebalancear agora" of an Auto Grid dual, step one: the shape. The
 * current one is first (the automatic rebalance's: the opening's until the
 * owner picks another here, and the one picked becomes the current one);
 * nothing is read or planned until one is tapped. */
export function dualShapeScreen(input: {
  position: Position;
  rule: NonNullable<ReturnType<typeof dualRuleOf>>;
  ref: string;
}): Screen {
  const { position, rule, ref } = input;
  const others = DUAL_SHAPE_CHOICES.filter(
    (choice) => !dualShapeIsRule(choice, rule),
  );
  return {
    text: [
      `<b>🔄 Rebalancear agora · ${escapeHtml(pairName(position.pool))}</b>`,
      quote([
        `${DUAL_ICON} ${DUAL_NAME}: tira os tokens e põe de novo na mesma faixa, sem swap.`,
        `Forma atual: ${escapeHtml(dualShapeText(dualCurrentShape(rule)))}.`,
        "Escolha a forma; a escolhida vira a atual. A prévia vem antes de qualquer envio.",
      ]),
    ].join("\n"),
    keyboard: [
      [
        button(
          `Forma atual: ${dualShapeText(dualCurrentShape(rule))}`,
          menuData.dualRebalanceGo(ref),
        ),
      ],
      ...pairs(
        others.map((choice) =>
          button(dualChoiceText(choice), menuData.dualRebalanceGo(ref, choice)),
        ),
      ),
      [button("⬅ Posição", menuData.position(ref)), menuButton()],
    ],
  };
}
/** "🤖 Automações" of a plain position: each one with how it is. Its second
 * row, under "🤖 Automações" of the card, only goes back or opens a screen
 * ("🔁 Ativar Auto Grid", beside "⬅ Posição", for a position whose pool and
 * range can be one: its chips are a screen away, its "✅ Ativar" two);
 * counted from the bottom, the card's row lands on "💸 Coletar na faixa",
 * which only opens its screen. The switch of taxas ao sair por cima is on the
 * last. "💸 Coletar na faixa" is on the third row of four, as the "⬅" of its
 * screen: a second tap meant for it never lands on a chip. */
function automationRows(
  input: {
    position: Position;
    rules: PositionRules;
    feesAbove?: boolean;
    feesInRange?: boolean;
    gridActivation?: boolean;
  },
  ref: string,
  follow: string,
  fees: boolean,
  operations: InlineButton[],
): InlineButton[][] {
  return [
    [
      button("🎯 TP/SL", menuData.tpsl(ref)),
      button(
        follow === "on 🌾" ? "📈 on · farmando 🌾" : `📈 Acompanhar: ${follow}`,
        menuData.follow(ref),
      ),
    ],
    [
      button("⬅ Posição", menuData.position(ref)),
      ...(input.gridActivation && gridOnOffered(input.position, input.rules)
        ? [button("🔁 Ativar Auto Grid", menuData.gridOn(ref))]
        : []),
    ],
    ...(input.feesInRange
      ? [
          [
            button(
              feesInRangeLabel(input.position, input.rules),
              menuData.feesInRange(ref),
            ),
          ],
        ]
      : []),
    input.feesAbove
      ? // The state and what the tap does: "off" alone was read as the
        // action, and the tap switched it on.
        [button(feesAboveSwitchLabel(fees), menuData.feesAbove(ref, !fees))]
      : operations,
  ];
}
/** "💸 Taxas": collecting them. */
function feesRows(
  ref: string,
  sends: (data: string) => string,
  grid = false,
  dollar = false,
  dollarSale = false,
): InlineButton[][] {
  // The dollar world only collects, unless its `sell` switch is on and the
  // position has no grid: then "Coletar + vender" sells into USDC. Never
  // fees-above or fees-in-range there.
  if (dollar && !(dollarSale && !grid))
    return [[button("🪙 Coletar", sends(menuData.claim(ref)))]];
  if (dollar)
    return [
      [
        button("💸 Coletar + vender", sends(menuData.claimSell(ref))),
        button("🪙 Coletar", sends(menuData.claim(ref))),
      ],
    ];
  // An Auto Grid only collects: a sale after the claim, "taxas ao sair por
  // cima" and "coletar na faixa" are refused for it (auto-grid-guard.ts).
  if (grid) return [[button("🪙 Coletar", sends(menuData.claim(ref)))]];
  return [
    [
      button("💸 Coletar + vender", sends(menuData.claimSell(ref))),
      button("🪙 Coletar", sends(menuData.claim(ref))),
    ],
  ];
}
/** "💸 Taxas" of an Auto Grid dual: collecting, and the two fee rules the
 * engine refuses arming beside it, so only one armed before is drawn, to
 * switch it off. Its third row, under "💸 Taxas" of the card (counted from the
 * top or from the bottom), never switches anything: "💸 Coletar na faixa"
 * (it only opens its screen, on the row of that screen's "⬅") or the way
 * back. */
function dualFeeRows(
  input: {
    position: Position;
    rules: PositionRules;
    feesAbove?: boolean;
    feesInRange?: boolean;
  },
  ref: string,
  fees: boolean,
  collect: InlineButton[][],
  operations: InlineButton[],
): InlineButton[][] {
  const { position, rules } = input;
  const back = [button("⬅ Posição", menuData.position(ref)), menuButton()];
  const above =
    input.feesAbove && fees
      ? [button(feesAboveSwitchLabel(fees), menuData.feesAbove(ref, false))]
      : undefined;
  const inRange =
    input.feesInRange && feesInRangeOf(rules.feesAbove ?? [], position.address)
      ? [button(feesInRangeLabel(position, rules), menuData.feesInRange(ref))]
      : undefined;
  return [
    ...collect,
    above ?? operations,
    inRange ?? back,
    ...(inRange ? [back] : above ? [operations] : []),
  ];
}
/** "⚙️ Mais" of a plain position: closing, adding, the PnL card, the
 * "💵 Entrada" (position-entry.ts) and what the sweep keeps. "🔒 Não vender" and "⏹ Encerrar" are never on the row under
 * "⚙️ Mais" of the card (the second of a plain card, the third of a dual's;
 * counted from the top or from the bottom): a double tap on it once switched
 * the token off every exit's sale. */
function moreRows(
  ref: string,
  keepable: ReturnType<typeof keepSides>,
  sends: (data: string) => string,
  operations: InlineButton[],
  dual = false,
  /** "🪜 Próximo andar" (it only opens its screen): on a row of its own
   * between the PnL card's and the keep switches', so a row of a switch never
   * moves up under "⚙️ Mais". */
  nextFloor = false,
): InlineButton[][] {
  const keep = keepable.length
    ? keepable.map((token) =>
        button(
          token.kept
            ? `🔒 Não vender ${token.symbol}: on`
            : `🔓 Não vender ${token.symbol}: off`,
          menuData.keep(ref, token.side, !token.kept),
        ),
      )
    : undefined;
  // "💵 Entrada" only opens its screen: safe on any row.
  const card = [
    button("🖼 Card PnL", menuData.card(ref)),
    button("💵 Entrada", menuData.entry(ref)),
    button("⬅ Posição", menuData.position(ref)),
  ];
  // A dual's "⏹ Encerrar" stays on its card: it has no Reshape to share the
  // row with.
  if (dual)
    return [
      [button("➕ Adicionar", menuData.add(ref))],
      keep ?? operations,
      card,
      ...(keep ? [operations] : []),
    ];
  return [
    [
      button("⏹ Encerrar", sends(menuData.close(ref))),
      button("➕ Adicionar", menuData.add(ref)),
    ],
    card,
    ...(nextFloor ? [[button("🪜 Próximo andar", menuData.floor(ref))]] : []),
    keep ?? operations,
  ];
}
/** "⚙️ Mais" of an Auto Grid or a dollar position. In the dollar world only
 * the add applies (USDC below the price): no keep switch or PnL card. The
 * grid's token is kept by the grid itself and let go only when it is ended:
 * a switch here would undo what the strategy depends on. */
function limitedMoreRows(ref: string, grid: boolean, dollar: boolean) {
  return [
    [
      button("➕ Adicionar", menuData.add(ref)),
      button("💵 Entrada", menuData.entry(ref)),
    ],
    ...(grid && !dollar ? [[button("🖼 Card PnL", menuData.card(ref))]] : []),
  ];
}
/** The callback data of a button that sends: marked when the screen says
 * ⚡ Modo rápido is on (`menuData.fast`). */
export const sendsOf = (fast: boolean | undefined) => (data: string) =>
  fast ? menuData.fast(data) : data;
// ---- "💸 Coletar na faixa" (fees-in-range.ts) -------------------------------
export const feesInRangeLabel = (position: Position, rules: PositionRules) => {
  const minSol = feesInRangeOf(rules.feesAbove ?? [], position.address);
  return `💸 Coletar na faixa: ${minSol ? `≥ ${minSol} SOL${reinvestOf(rules, position) ? " ♻️" : ""}` : "off"}`;
};
/** "Coletar na faixa" of this position puts the claim back (reinvest). */
const reinvestOf = (rules: PositionRules, position: Position) =>
  (rules.feesAbove ?? []).some(
    (rule) =>
      rule.position === position.address &&
      !rule.endedAt &&
      !!rule.inRange &&
      rule.inRange.reinvest === true,
  );
export const feesInRangeReinvestToast = (on: boolean) =>
  on
    ? "♻️ Reinvestir ligado: o que a coleta trouxer volta para a posição."
    : "♻️ Reinvestir desligado: o token coletado é vendido para SOL.";
export const FEES_IN_RANGE_REINVEST_FIRST =
  "Escolha antes o valor a partir do qual coletar.";
export const feesInRangeToast = (minSol: string | null) =>
  minSol
    ? `💸 Coleta na faixa a partir de ${minSol} SOL.`
    : "💸 Coleta na faixa desligada.";
export const FEES_IN_RANGE_SAME = "Já está assim: nada mudou.";
/** Its screen: what is set, the pending fees, the estimated cost of one
 * claim + sale and the lowest X it allows (`estimate` undefined: the cost
 * could not be read, and no chip is accepted). */
export function feesInRangeScreen(input: {
  position: Position;
  rules: PositionRules;
  ref: string;
  estimate?: FeesInRangeEstimate;
}): Screen {
  const { position, ref, estimate } = input;
  const minSol = feesInRangeOf(input.rules.feesAbove ?? [], position.address);
  const reinvest = !!minSol && reinvestOf(input.rules, position);
  return {
    text: [
      `<b>💸 Coletar na faixa</b> · ${escapeHtml(pairName(position.pool))}`,
      `Atual: ${minSol ? `a partir de ${minSol} SOL` : "off"}`,
      `♻️ Reinvestir: ${reinvest ? "on — o SOL e o token coletados voltam para a faixa, nada é vendido" : "off — o token coletado é vendido para SOL"}`,
      `Taxas a coletar: ${worldOf(position) === "USDC" ? usdText(position.feesUsd) : formatSolAmount(position.feesSol)}`,
      estimate
        ? `Custo estimado: ${feesInRangeSolText(estimate.costLamports)} SOL${reinvest ? " (coleta + depósito, sem venda)" : " + impacto da venda"}`
        : "Custo estimado: indisponível",
      estimate
        ? `Mínimo: ${feesInRangeSolText(estimate.minimumLamports)} SOL (${estimate.multiple}× o custo)`
        : "Mínimo: —",
      `Intervalo: ${FEES_IN_RANGE_COOLDOWN_MS / 3_600_000} h entre coletas`,
    ].join("\n"),
    // Opened from the third row of four ("🤖 Automações", or "💸 Taxas" of an
    // Auto Grid dual): its third row only goes back, counted from the top or
    // from the bottom, so a second tap meant for the opener never arms it.
    keyboard: [
      ...[0, 3].map((start) =>
        FEES_IN_RANGE_CHOICES.slice(start, start + 3).map((value, offset) =>
          button(
            check(minSol === value, `${value} SOL`),
            menuData.feesInRangeSet(ref, start + offset),
          ),
        ),
      ),
      // Back to the section it was opened from.
      dualRuleOf(input.rules, position.address)
        ? [
            button("⬅ Taxas", menuData.positionSection(ref, "fees")),
            menuButton(),
          ]
        : [
            button("⬅ Automações", menuData.positionSection(ref, "auto")),
            menuButton(),
          ],
      [
        button(
          minSol ? "⏹ Desligar" : "✓ Desligado",
          menuData.feesInRangeSet(ref, null),
        ),
        button(
          reinvest ? "♻️ Reinvestir: on" : "♻️ Reinvestir: off",
          menuData.feesInRangeReinvest(ref, !reinvest),
        ),
      ],
    ],
  };
}
// ---- "💵 Entrada" (position-entry.ts) --------------------------------------
/** Its screen: what is set, the base the bot worked out, the PnL each way,
 * what TP/SL uses and, when there is one, the suggestion from the bot's own
 * purchase before the opening. Nothing changes until a button is tapped. */
export function entryScreen(input: {
  position: Position;
  ref: string;
  entry?: StoredEntry | null;
  suggestion?: EntrySuggestion;
}): Screen {
  const { position, ref, entry, suggestion } = input;
  const dollar = worldOf(position) === "USDC";
  const shown = position.entry;
  // Without its entry: the result below is the calculated one in both units.
  const calculated = calculatedOf(position);
  const lines = [
    `<b>💵 Entrada</b> · ${escapeHtml(pairName(position.pool))}`,
    entry
      ? escapeHtml(
          shown
            ? entryLine(shown)
            : `Entrada (informada) ${entryAmountText(Number(entry.amount), entry.currency)}`,
        )
      : "Entrada: não informada (PnL pelo colocado calculado)",
    ...(entry && shown?.status === "applied"
      ? [`📈 PnL pela Entrada: ${pnlBothText(position)}`]
      : []),
    `📈 PnL calculado: ${pnlBothText(calculated)}`,
    `🎯 ${ENTRY_TPSL_NOTE}`,
    ...(suggestion
      ? [
          `💡 Sugestão: ${escapeHtml(entryAmountText(Number(suggestion.amount), "usd"))} (${escapeHtml(suggestion.text)})`,
        ]
      : []),
    dollar
      ? "Digite o valor em USD ou em SOL (convertido pelo preço do SOL)."
      : "Digite o valor em USD (convertido pelo preço do SOL) ou em SOL.",
  ];
  return {
    text: lines.join("\n"),
    keyboard: [
      [
        button("✏️ Em USD", menuData.entryType(ref, "usd")),
        button("✏️ Em SOL", menuData.entryType(ref, "sol")),
      ],
      ...(suggestion
        ? [[button("✅ Usar sugestão", menuData.entrySuggest(ref))]]
        : []),
      [
        button("⬅ Mais", menuData.positionSection(ref, "more")),
        button("⬅ Posição", menuData.position(ref)),
      ],
      ...(entry
        ? [[button("🧹 Limpar Entrada", menuData.entryClear(ref))]]
        : []),
    ],
  };
}
export const entrySavedToast = (entry: StoredEntry | null) =>
  entry
    ? `💵 Entrada: ${entryAmountText(Number(entry.amount), entry.currency)}.`
    : "💵 Entrada limpa: PnL pelo colocado calculado.";
