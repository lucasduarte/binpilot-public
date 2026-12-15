import { cardPrice } from "./card-format";
import { escapeHtml, formatSolAmount } from "./telegram-format-basics";
import { menuData } from "./telegram-menu-codec";
import { button, check, menuButton } from "./telegram-menu-common";
import { NEXT_FLOOR_MIN_BINS } from "./next-floor-limits";
import type { Screen } from "./telegram-menu";
import type { NextFloorPreview } from "./engine-next-floor";


const sol = (text: string) => formatSolAmount(Number(text));

/** The width chips: the position's own width, its half and its quarter
 * (fewer bins, less SOL), at least NEXT_FLOOR_MIN_BINS each. */
export function floorWidthChips(sourceWidth: number): number[] {
  const out: number[] = [];
  for (const w of [
    Math.round(sourceWidth / 4),
    Math.round(sourceWidth / 2),
    sourceWidth,
  ])
    if (w >= NEXT_FLOOR_MIN_BINS && !out.includes(w)) out.push(w);
  return out;
}

export function floorScreen(input: {
  ref: string;
  preview: NextFloorPreview;
}): Screen {
  const { ref, preview: p } = input;
  const shape = p.shape === "bidask" ? "Bid-Ask" : "Spot";
  const text = [
    `<b>🪜 Próximo andar</b> · ${escapeHtml(p.poolName)}`,
    `Faixa: ${cardPrice(p.minPrice)} – ${cardPrice(p.maxPrice)} SOL (${p.width} bins), logo abaixo ${p.belowPrice ? "do preço (o preço já saiu por baixo da posição)" : "da posição"}`,
    `SOL: <b>${sol(p.sol)}</b> · ${shape}: ${sol(p.firstBinSol)} no bin de cima → ${sol(p.lastBinSol)} no de baixo`,
    `Carteira: ${sol(p.balanceSol)}${p.missingSol ? ` · faltam ${sol(p.missingSol)} (fica uma reserva para taxas)` : ""}`,
    `<i>Uma posição separada, só em SOL, continuando a forma desta (começa com o SOL por bin do fundo dela e segue a mesma inclinação). Esta não muda. Menos bins, menos SOL.</i>`,
  ].join("\n");
  const chips = floorWidthChips(p.sourceWidth).map((w) =>
    button(check(w === p.width, `${w} bins`), menuData.floor(ref, w)),
  );
  return {
    text,
    keyboard: [
      [
        p.missingSol
          ? button(`💰 Faltam ${sol(p.missingSol)}`, menuData.noop())
          : button(
              `✅ Abrir andar (${sol(p.sol)})`,
              menuData.floorOpen(ref, p.width, p.range.minBin, p.lamports),
            ),
      ],
      chips,
      [button("⬅ Posição", menuData.position(ref)), menuButton()],
    ],
  };
}

/** The floor could not be drawn: the engine's words and the way back. */
export function floorProblemScreen(ref: string, message: string): Screen {
  return {
    text: `<b>🪜 Próximo andar</b>\n${escapeHtml(message)}`,
    keyboard: [[button("⬅ Posição", menuData.position(ref)), menuButton()]],
  };
}
