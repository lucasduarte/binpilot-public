import { binPrice } from "./math";
import { cardPrice } from "./card-format";
import {
  escapeHtml,
  formatSignedSol,
  formatSignedUsd,
  formatSolAmount,
  pnlBothText,
  quote,
} from "./telegram-format-basics";
import { portfolioDollarPnl } from "./telegram-format-totals";
import { menuData } from "./telegram-menu-codec";
import { button, menuButton, refreshButton } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import {
  ladderBin,
  ladderEdgePrice,
  ladderPriceSpan,
  ladderRange,
  splitLadderNextBin,
  splitLadderNextOpening,
  splitLadderShapeText,
  splitLadderWaitingLamports,
  type SplitLadderPart,
  type SplitLadderRule,
} from "./split-ladder-policy";
import type { Position } from "./types";

/** The ladder's short id (the end of its stored id): what its buttons carry. */
export const ladderRef = (rule: Pick<SplitLadderRule, "id">) =>
  rule.id.slice(rule.id.lastIndexOf(":") + 1);

const lamportsText = (lamports: bigint | string) =>
  formatSolAmount(Number(BigInt(lamports)) / 1e9);

const STATE_TEXT: Record<SplitLadderPart["state"], string> = {
  waiting: "⏳ esperando",
  opening: "🔄 abrindo",
  open: "✅ aberta",
  closing: "🔄 fechando",
  closed: "⬜ fechada",
};

export type LadderCardInput = {
  rule: SplitLadderRule;
  poolName: string;
  /** The pool's active bin now; undefined when it could not be read. */
  active?: number;
  binStep?: number;
  decimals?: { x: number; y: number };
  /** The wallet's open positions, by address (the parts that are open). */
  /** By address; null: they could not be read now. */
  positions: Map<string, Position> | null;
  /** The position card's ref of an address. */
  positionRef: (address: string) => string;
  tab: number;
};

function ladderStatus(rule: SplitLadderRule) {
  if (rule.state === "ended") return "⬜ encerrada";
  if (rule.ending) return "🛑 encerrando (fechando as partes)";
  if (rule.rebuilding) return "🔄 remontando abaixo do preço";
  if (rule.state === "paused") return "⏸ pausada";
  return "▶️ ativa";
}

function where(
  rule: SplitLadderRule,
  part: SplitLadderPart,
  active: number | undefined,
) {
  if (active === undefined) return "";
  // The token's price, so mirrored in a SOL-TOKEN pool (ladderBin).
  const own = ladderRange(rule, part);
  const at = ladderBin(rule, active);
  if (at > own.maxBin) return " · preço acima";
  if (at < own.minBin) return " · preço abaixo";
  return " · 🎯 preço dentro";
}

export const ladderNextOpening = splitLadderNextOpening;

export function ladderCardScreen(input: LadderCardInput): Screen {
  const { rule, active, binStep } = input;
  // Not read: its lines and buttons keep their place and say so.
  const unread = input.positions === null;
  const positions = input.positions ?? new Map<string, Position>();
  const ref = ladderRef(rule);
  const tab = Math.min(Math.max(0, input.tab), rule.parts.length);
  const decimals = input.decimals;
  const price =
    binStep !== undefined && decimals
      ? (bin: number) => binPrice(bin, binStep, decimals.x, decimals.y)
      : undefined;
  // The token's price in SOL at a ladder bin's lower edge (ladderBin).
  const priceText = (bin: number) =>
    price
      ? `${cardPrice(ladderEdgePrice(rule, bin, price))} SOL`
      : `bin ${ladderBin(rule, bin)}`;
  const spanText = (part: SplitLadderPart) => {
    if (!price) return `bins ${part.minBin} a ${part.maxBin}`;
    const [low, high] = ladderPriceSpan(rule, part, price);
    return `${cardPrice(low)} SOL – ${cardPrice(high)} SOL`;
  };
  const title = `<b>🪜 Escada ${escapeHtml(input.poolName)}</b>`;
  const tabs = [
    button(tab === 0 ? "• Geral •" : "Geral", menuData.ladder(ref, 0)),
    ...rule.parts.map((p) =>
      button(
        tab === p.index + 1 ? `• P${p.index + 1} •` : `P${p.index + 1}`,
        menuData.ladder(ref, p.index + 1),
      ),
    ),
  ];
  const footer = [
    refreshButton(menuData.ladder(ref, tab)),
    button("🪜 Escadas", menuData.ladders()),
    menuButton(),
  ];
  const open = rule.parts.filter((p) => p.state === "open" && p.position);
  const held = open
    .map((p) => positions.get(p.position!))
    .filter((p): p is Position => !!p);

  if (tab === 0) {
    const value = held.reduce((sum, p) => sum + (p.valueSol ?? 0), 0);
    const pnl = held.every((p) => p.pnl?.sol !== undefined)
      ? held.reduce((sum, p) => sum + p.pnl!.sol!, 0)
      : undefined;
    const dollars = pnl === undefined ? undefined : portfolioDollarPnl(held);
    const waiting = splitLadderWaitingLamports(rule);
    const next = ladderNextOpening(rule, active, binStep);
    const offer =
      rule.state === "active" ? splitLadderNextBin(rule, active) : undefined;
    const lines = [
      `${splitLadderShapeText(rule.settings.shape)} · ${rule.parts.length} partes · ${rule.settings.widthPercent}% abaixo · ${escapeHtml(rule.settings.totalSol)} SOL`,
      ladderStatus(rule),
      ...rule.parts.map(
        (p) =>
          `P${p.index + 1} ${STATE_TEXT[p.state]} · ${lamportsText(p.lamports)} SOL${p.state === "open" ? where(rule, p, active) : ""}`,
      ),
      held.length
        ? `💰 Nas partes abertas: <code>${formatSolAmount(value)}</code>${pnl !== undefined ? ` · PnL <code>${formatSignedSol(pnl)}</code>${dollars?.usd !== undefined && dollars.covered === held.length ? ` · <code>${formatSignedUsd(dollars.usd)}</code>` : ""}` : ""}`
        : unread && open.length
          ? "💰 Não li agora. Toque 🔄."
          : "",
      waiting > 0n
        ? `⏳ Esperando na carteira: <code>${lamportsText(waiting)}</code>`
        : "",
      offer
        ? `🔔 Aviso da P${offer.part.index + 1} quando o preço chegar a ${priceText(offer.atBin)}`
        : "",
      rule.rebuilds ? `🔁 Remontada ${rule.rebuilds}×` : "",
    ];
    const actions = [];
    if (next && !next.gone)
      actions.push([
        button(
          `🪜 Abrir P${next.part.index + 1} (${lamportsText(next.lamports)} SOL)`,
          menuData.ladderOpen(ref, rule.rebuilds ?? 0, next.part.index),
        ),
      ]);
    if (rule.state !== "ended" && !rule.ending)
      actions.push([
        rule.state === "paused"
          ? button("▶️ Retomar", menuData.ladderPause(ref, false))
          : button("⏸ Pausar", menuData.ladderPause(ref, true)),
        button("🛑 Encerrar", menuData.ladderEnd(ref)),
      ]);
    return {
      text: [title, quote(lines)].join("\n"),
      keyboard: [tabs, ...actions, footer],
    };
  }

  const part = rule.parts[tab - 1];
  const position = part.position ? positions.get(part.position) : undefined;
  const lines = [
    `Parte ${part.index + 1} de ${rule.parts.length} · ${STATE_TEXT[part.state]}${part.state === "open" ? where(rule, part, active) : ""}`,
    `Faixa ${spanText(part)} · ${part.maxBin - part.minBin + 1} bins`,
    `SOL da parte: <code>${lamportsText(part.lamports)}</code>`,
    position
      ? `💰 Agora: <code>${formatSolAmount(position.valueSol)}</code>${position.pnl?.sol !== undefined ? ` · PnL <code>${escapeHtml(pnlBothText(position))}</code>` : ""}`
      : unread && part.position
        ? "💰 Não li agora. Toque 🔄."
        : "",
  ];
  const actions = [];
  if ((position || unread) && part.position)
    actions.push([
      button(
        "📍 Card da posição",
        menuData.position(input.positionRef(part.position)),
      ),
    ]);
  const next = ladderNextOpening(rule, active, binStep);
  if (next && next.part.index === part.index && !next.gone)
    actions.push([
      button(
        `🪜 Abrir P${part.index + 1} (${lamportsText(next.lamports)} SOL)`,
        menuData.ladderOpen(ref, rule.rebuilds ?? 0, part.index),
      ),
    ]);
  return {
    text: [title, quote(lines)].join("\n"),
    keyboard: [tabs, ...actions, footer],
  };
}

/** "🛑 Encerrar": what it does, and the button that does it. */
export function ladderEndScreen(
  rule: SplitLadderRule,
  poolName: string,
): Screen {
  const ref = ladderRef(rule);
  const open = rule.parts.filter((p) => p.state === "open").length;
  return {
    text: [
      `<b>🛑 Encerrar a escada ${escapeHtml(poolName)}?</b>`,
      quote([
        open
          ? `Fecho ${open === 1 ? "a parte aberta" : `as ${open} partes abertas`}, uma por vez: SOL, tokens e taxas voltam para a carteira. Nada é vendido.`
          : "Nenhuma parte está aberta: a escada só deixa de existir.",
        "As partes que não entraram não usam nada: o SOL delas já está na carteira.",
      ]),
    ].join("\n"),
    keyboard: [
      [
        button("🛑 Sim, encerrar", menuData.ladderEndGo(ref)),
        button("⬅ Voltar", menuData.ladder(ref, 0)),
      ],
    ],
  };
}

/** "🪜 Escadas": one button per ladder still running. */
export function laddersScreen(
  ladders: { rule: SplitLadderRule; poolName: string }[],
): Screen {
  if (!ladders.length)
    return {
      text: "<b>🪜 Escadas</b>\nNenhuma escada. Crie uma pelo painel.",
      keyboard: [[menuButton()]],
    };
  return {
    text: `<b>🪜 ${ladders.length} ${ladders.length === 1 ? "escada" : "escadas"}</b>`,
    keyboard: [
      ...ladders.map(({ rule, poolName }) => {
        const opened = rule.parts.filter((p) => p.state === "open").length;
        return [
          button(
            `🪜 ${poolName} · ${opened}/${rule.parts.length}${rule.state === "paused" ? " ⏸" : ""}`,
            menuData.ladder(ladderRef(rule), 0),
          ),
        ];
      }),
      [refreshButton(menuData.ladders()), menuButton()],
    ],
  };
}
