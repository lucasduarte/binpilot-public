import type { ExitTriggerConfig } from "./types";

/** Take profit and stop loss at a level of the token's price, the way the
 * owner reads it: a market cap ("2M"), or a price in US$ on a pool whose
 * levels read in dollars. The rule keeps the pool's bin of each level (the
 * monitor compares bins of the account snapshot, position-exit-policy
 * positionLevelCrossed); this turns a typed value into that bin and back,
 * with the token's value at the active bin now. The supply does not move,
 * so a market cap scales with the token's price like the range's edges do
 * on the card (market-cap-scale.ts). Pure. */

/** The token's value now at the active bin, in the scale the card reads. */
export type LevelContext = {
  activeId: number;
  binStep: number;
  /** SOL is X and the token Y (token-side.ts): the token's price is 1 / the
   * pool price, so its rise runs down the bins. */
  inverted: boolean;
  valueNow: number;
  scale: "mc" | "usd";
};

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };
/** The number in "2", "1,5", "0.00031", "1.500.000", "1,234.56": a comma or
 * a dot is the decimal point, or groups thousands when it repeats or comes
 * before the other one. One separator before exactly three digits ("850.000",
 * "97,000", "1.234") is either: both readings, the decimal one first. */
function readingsOf(digits: string): number[] {
  if (/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(digits)) {
    const decimal = Number(digits.replace(",", "."));
    return /^[1-9]\d{0,2}[.,]\d{3}$/.test(digits)
      ? [decimal, decimal * 1000]
      : [decimal];
  }
  if (
    /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d*)?$/.test(digits) ||
    /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d*)?$/.test(digits)
  ) {
    const thousands = digits[digits.search(/[.,]/)];
    return [Number(digits.split(thousands).join("").replace(",", "."))];
  }
  return [];
}
/** Of two readings with the value now between them, the nearer one is taken
 * only this many times away from it, at the most. */
const GUESS_WITHIN = 10;
/** A typed level: "2M", "850k", "$1.2B", "0.00031", "1,5M" (comma decimal),
 * "1.500.000". "850.000" is 850 or 850 thousand: the reading nearer to the
 * token's value now (`near`) is the one meant, the two being a thousand
 * times apart. A stop loss read as $850 instead of $850K
 * would never fire. With a suffix it is always the
 * decimal one ("1.500M" is 1.5M). With the value now between the two and far
 * from both ("850.000" at $20K) neither is guessed: undefined, as for
 * anything that is not a positive number. */
export function parseLevelValue(
  text: string | undefined,
  near?: number,
): number | undefined {
  const t = (text ?? "")
    .trim()
    .replace(/^\$\s*/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  const match = /^([\d.,]+)([kmb])?$/.exec(t);
  if (!match) return undefined;
  const values = readingsOf(match[1])
    .map((n) => n * (match[2] ? SUFFIX[match[2]] : 1))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (match[2] || near === undefined || !(near > 0) || values.length < 2)
    return values[0];
  const away = (n: number) => Math.abs(Math.log(n / near));
  const [decimal, thousands] = values;
  if (
    decimal < near &&
    near < thousands &&
    Math.min(away(decimal), away(thousands)) > Math.log(GUESS_WITHIN)
  )
    return undefined;
  return away(thousands) < away(decimal) ? thousands : decimal;
}
/** A level as the form shows it again: "2M", "850K", "2.15M", "0.00031".
 * Up to 4 significant digits; parseLevelValue reads it back. */
export function levelValueText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  const scaled = (n: number, suffix: string) =>
    `${Number(n.toPrecision(4))}${suffix}`;
  if (value >= 1e9) return scaled(value / 1e9, "B");
  if (value >= 1e6) return scaled(value / 1e6, "M");
  if (value >= 1e3) return scaled(value / 1e3, "K");
  return value.toLocaleString("en-US", {
    useGrouping: false,
    maximumSignificantDigits: 4,
  });
}

const usable = (ctx: LevelContext) =>
  Number.isSafeInteger(ctx.activeId) &&
  Number.isFinite(ctx.binStep) &&
  ctx.binStep > 0 &&
  Number.isFinite(ctx.valueNow) &&
  ctx.valueNow > 0;

/** Bins from the active bin to a level, in the token's direction (positive:
 * the token's value rises). A take profit rounds up (it fires at the target
 * or one bin past it, never before); a stop loss rounds down. */
export function levelOffset(
  ctx: LevelContext,
  target: number,
  kind: "take-profit" | "stop-loss",
): number | undefined {
  if (!usable(ctx) || !Number.isFinite(target) || target <= 0) return undefined;
  const steps =
    Math.log(target / ctx.valueNow) / Math.log(1 + ctx.binStep / 10_000);
  if (!Number.isFinite(steps)) return undefined;
  const offset =
    kind === "take-profit" ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9);
  return Number.isSafeInteger(offset) ? offset : undefined;
}
/** The pool's bin of a level. */
export function levelBin(
  ctx: LevelContext,
  target: number,
  kind: "take-profit" | "stop-loss",
): number | undefined {
  const offset = levelOffset(ctx, target, kind);
  if (offset === undefined) return undefined;
  const bin = ctx.inverted ? ctx.activeId - offset : ctx.activeId + offset;
  return Number.isSafeInteger(bin) && Math.abs(bin) <= 500_000
    ? bin
    : undefined;
}
/** The token's value (in the context's scale) at a bin of the pool. */
export function levelValueAt(ctx: LevelContext, bin: number) {
  if (!usable(ctx) || !Number.isSafeInteger(bin)) return undefined;
  const offset = ctx.inverted ? ctx.activeId - bin : bin - ctx.activeId;
  const value = ctx.valueNow * (1 + ctx.binStep / 10_000) ** offset;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
/** Bins from the active bin to a saved level, in the token's direction. */
export const binsToLevel = (
  ctx: Pick<LevelContext, "activeId" | "inverted">,
  bin: number,
) => (ctx.inverted ? ctx.activeId - bin : bin - ctx.activeId);

export const LEVEL_TP_REACHED =
  "O nível do take profit já foi atingido: escolha um valor acima do atual.";
export const LEVEL_SL_REACHED =
  "O nível do stop loss já foi atingido: escolha um valor abaixo do atual.";
/** A stop loss typed under this share of the value now is a slip (a missing
 * "K", another unit), not a stop: it would never fire in time to protect. */
export const LEVEL_SL_MIN_SHARE = 0.01;
export const LEVEL_SL_TOO_FAR =
  "O stop loss por nível ficou a mais de 99% abaixo do valor de agora, e assim não protege. Confira o número: 850K é 850 mil, 2M é 2 milhões.";
/** Why a rule's levels cannot be saved with the price at `activeId`, or
 * undefined: a take profit at or under the price now (or a stop loss at or
 * over it) would fire right away. */
export function levelsProblem(
  levels: ExitTriggerConfig["levels"],
  ctx: Pick<LevelContext, "activeId" | "inverted">,
) {
  if (!levels || !Number.isSafeInteger(ctx.activeId)) return undefined;
  if (
    levels.takeProfitBin !== undefined &&
    binsToLevel(ctx, levels.takeProfitBin) <= 0
  )
    return LEVEL_TP_REACHED;
  if (
    levels.stopLossBin !== undefined &&
    binsToLevel(ctx, levels.stopLossBin) >= 0
  )
    return LEVEL_SL_REACHED;
  return undefined;
}
/** The saved level of one side, as `ctx` reads its bin now (another scale
 * than the one it was saved in included), or undefined. */
export function savedLevelValue(
  saved: ExitTriggerConfig["levels"],
  kind: "take-profit" | "stop-loss",
  ctx?: LevelContext,
): number | undefined {
  const bin =
    kind === "take-profit" ? saved?.takeProfitBin : saved?.stopLossBin;
  const value =
    kind === "take-profit" ? saved?.takeProfitValue : saved?.stopLossValue;
  if (bin === undefined || value === undefined) return undefined;
  if (!ctx || (saved?.scale ?? "mc") === ctx.scale) return value;
  return levelValueAt(ctx, bin);
}
/** The levels of a form: what is typed, turned into bins with the value
 * now. A level left as saved keeps the saved bin (the value now moved since
 * it was saved, the level did not): `keep` (a field the owner did not type
 * in, Telegram's "-"), or the same text typed again in the same scale. A
 * value typed in another scale than the saved one is a new level. Throws with the owner's words when a value is missing, unreadable or
 * already reached. Undefined when neither level is on. */
export function resolveLevels(input: {
  takeProfit?: string;
  stopLoss?: string;
  keep?: { takeProfit?: boolean; stopLoss?: boolean };
  saved?: ExitTriggerConfig["levels"];
  ctx?: LevelContext;
}): ExitTriggerConfig["levels"] {
  const { saved, ctx } = input;
  const savedScale = saved?.scale ?? "mc";
  const scale = ctx?.scale ?? savedScale;
  const name = scale === "usd" ? "o preço em USD" : "o market cap";
  const side = (
    text: string | undefined,
    kind: "take-profit" | "stop-loss",
    keep: boolean,
  ): { bin: number; value: number; kept: boolean } | undefined => {
    const label = kind === "take-profit" ? "take profit" : "stop loss";
    const savedBin =
      kind === "take-profit" ? saved?.takeProfitBin : saved?.stopLossBin;
    const savedValue =
      kind === "take-profit" ? saved?.takeProfitValue : saved?.stopLossValue;
    const kept =
      savedBin !== undefined && savedValue !== undefined
        ? { bin: savedBin, value: savedValue, kept: true }
        : undefined;
    if (keep) return kept;
    if (text === undefined) return undefined;
    const value = parseLevelValue(text, ctx?.valueNow);
    if (value === undefined)
      throw new Error(
        `Informe ${name} do ${label} por nível com um número, como ${scale === "usd" ? "0.0025" : "2M ou 850K"}.`,
      );
    // The same value typed again in the same scale: the saved level.
    if (
      kept &&
      savedScale === scale &&
      levelValueText(kept.value) === levelValueText(value)
    )
      return kept;
    if (!ctx)
      throw new Error(
        `Aguarde ${name} atual do token para salvar o ${label} por nível.`,
      );
    if (kind === "stop-loss" && value < ctx.valueNow * LEVEL_SL_MIN_SHARE)
      throw new Error(LEVEL_SL_TOO_FAR);
    const bin = levelBin(ctx, value, kind);
    if (bin === undefined)
      throw new Error(`Não foi possível situar o ${label} na pool.`);
    return { bin, value, kept: false };
  };
  const tp = side(input.takeProfit, "take-profit", !!input.keep?.takeProfit);
  const sl = side(input.stopLoss, "stop-loss", !!input.keep?.stopLoss);
  if (!tp && !sl) return undefined;
  // One scale for both sides: a level kept from the other scale is told in
  // this one (its bin does not change). Without the value now, only levels
  // kept as saved, in their own scale.
  const told = (level: { bin: number; value: number; kept: boolean }) =>
    level.kept && savedScale !== scale && ctx
      ? (levelValueAt(ctx, level.bin) ?? level.value)
      : level.value;
  const levels: NonNullable<ExitTriggerConfig["levels"]> = {
    ...(tp ? { takeProfitBin: tp.bin, takeProfitValue: told(tp) } : {}),
    ...(sl ? { stopLossBin: sl.bin, stopLossValue: told(sl) } : {}),
    scale,
  };
  if (ctx) {
    const problem = levelsProblem(levels, ctx);
    if (problem) throw new Error(problem);
  }
  return levels;
}
