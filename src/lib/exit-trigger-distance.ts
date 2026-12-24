import {
  LEVEL_SL_MIN_SHARE,
  levelOffset,
  parseLevelValue,
  type LevelContext,
} from "./exit-levels";
import { valueScaleText } from "./market-cap-scale";

/** How far each TP/SL trigger is right now, under its field of the form
 * (position-exit-control.tsx): live, as the PnL the rule reads and the
 * token's value move. Pure; undefined when there is nothing to compare
 * (an empty or invalid field, no reading yet). */

const signed = (value: number, digits = 1) =>
  `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}`;
const points = (value: number) => Math.abs(value).toFixed(1);

/** A take profit or stop loss in percent of the PnL, against `pnlNow` (the
 * PnL in percent the rule last read, or the card's). */
export function percentTriggerDistance(
  kind: "take-profit" | "stop-loss",
  text: string | undefined,
  pnlNow: number | undefined,
) {
  const target = Number((text ?? "").trim().replace(",", "."));
  if (
    !(text ?? "").trim() ||
    !Number.isFinite(target) ||
    target <= 0 ||
    pnlNow === undefined ||
    !Number.isFinite(pnlNow)
  )
    return undefined;
  const now = `PnL agora ${signed(pnlNow)}%`;
  if (kind === "take-profit") {
    const gap = target - pnlNow;
    return gap <= 0
      ? `Já atingido (${now}): dispararia na próxima leitura.`
      : `Faltam ${points(gap)} pontos de alta · ${now}`;
  }
  const gap = pnlNow + target;
  return gap <= 0
    ? `Já atingido (${now}): dispararia na próxima leitura.`
    : `Faltam ${points(gap)} pontos de queda · ${now}`;
}

/** A take profit or stop loss at a level of the token's value (market cap,
 * or US$), against its value now: the value as it was read ("850.000" is
 * $850K), the move in percent and in bins of the pool (the bin it fires at,
 * as levelBin turns it). */
export function levelTriggerDistance(
  kind: "take-profit" | "stop-loss",
  text: string | undefined,
  level: LevelContext | undefined,
  /** The text is the saved level as the form writes it ("1.234" is never
   * 1234), not what the owner typed. */
  saved = false,
) {
  const target = parseLevelValue(text, saved ? undefined : level?.valueNow);
  if (target === undefined || !level) return undefined;
  const offset = levelOffset(level, target, kind);
  if (offset === undefined) return undefined;
  const move = (target / level.valueNow - 1) * 100;
  const reached = kind === "take-profit" ? offset <= 0 : offset >= 0;
  if (reached) return "Já atingido pelo valor agora: escolha outro nível.";
  const read = valueScaleText(target, level.scale);
  if (kind === "stop-loss" && target < level.valueNow * LEVEL_SL_MIN_SHARE)
    return `${read}: longe demais para proteger. Confira o número.`;
  const bins = Math.abs(offset);
  return `${read}: a ${signed(move)}% do valor agora · ${bins} ${bins === 1 ? "bin" : "bins"}`;
}
