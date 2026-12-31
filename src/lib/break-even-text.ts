import { cardAmount } from "./card-format";
import { priceBin } from "./math";
import {
  breakEven,
  poolPriceOf,
  positionOutcome,
  type Outcome,
} from "./position-outcome";
import { levelText, moveFromNow, signedPercent } from "./range-level";
import type { LevelScale } from "./range-level";
import type { Position } from "./types";

/** The break-even of an open position in the owner's words, the same in the
 * card, in its charts and in the bot. */
export type BreakEvenView = {
  /** "MC $3.2M (−4.1%)", or why there is no such price. */
  text: string;
  /** The level alone ("MC $3.2M") and its distance from the price now. */
  level?: string;
  fromNow?: number;
  /** The pool's price (Y per X) at the break-even and its bin, for the
   * charts' marks. */
  poolPrice?: number;
  bin?: number;
};

/** What the figure takes for granted, for its tooltip. */
export const BREAK_EVEN_NOTE =
  "Preço em que o valor da posição mais as taxas até agora iguala o que foi colocado. Desce conforme as taxas entram. Conta a posição como está, sem novos rebalanceamentos; custos de rede ficam fora, como no resultado do card.";

export function breakEvenView(
  position: Position,
  marketCap?: LevelScale,
  outcome: Outcome | undefined = positionOutcome(position),
): BreakEvenView | undefined {
  if (!outcome) return undefined;
  const even = breakEven(outcome);
  if (even.kind === "paid")
    return { text: "já pago, a posição não perde em nenhum preço" };
  if (even.kind === "short")
    return {
      text: `faltam ${cardAmount(even.missing, outcome.unit)} em taxas, mesmo com o preço acima da faixa`,
    };
  const poolPrice = poolPriceOf(position.pool, even.price);
  const level = levelText(position, poolPrice, marketCap);
  const fromNow = moveFromNow(position, poolPrice, marketCap);
  const { pool } = position;
  return {
    text: `${level}${fromNow === undefined ? "" : ` (${signedPercent(fromNow)})`}`,
    level,
    ...(fromNow === undefined ? {} : { fromNow }),
    poolPrice,
    bin: priceBin(
      poolPrice,
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
      "down",
    ),
  };
}
