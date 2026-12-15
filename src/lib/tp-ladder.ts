import Decimal from "decimal.js";
import { z } from "zod";
import { binsToLevel } from "./exit-levels";
import { valueScaleLabel, valueScaleText } from "./market-cap-scale";
import { tokenIsInverted } from "./token-side";
import { SOL } from "./tokens";
import type { FeesAboveRule, Position, TpLadder } from "./types";

/** "TP em escada": take part of the profit at market cap levels. Each step
 * is a level of the token's price (a pool bin, typed as a market cap or a
 * US$ price like the TP/SL by level, exit-levels.ts) and the share of the
 * position, as it was when the ladder was armed, to sell there. When the
 * price stays 30 s at a step, the engine withdraws that share of the
 * liquidity and sells the token it brought for SOL; the rest of the
 * position stays, and the TP/SL goes on watching it. At most
 * TP_LADDER_MAX_TOTAL_PERCENT of the position: the ladder never closes it.
 *
 * It runs in the same service as the fees' claims (fees-above.ts): one
 * operation of the position at a time, the same pause, the same receipts,
 * the 🔒 list and the same sale. Pure, light enough for the panel. */

export const TP_LADDER_ORIGIN = "TP em escada";
export const TP_LADDER_MAX_STEPS = 4;
/** The ladder never sells the whole position: the rest is the TP/SL's. */
export const TP_LADDER_MAX_TOTAL_PERCENT = 90;
export const TP_LADDER_MIN_STEP_PERCENT = 5;
/** A step sells only after the price was seen at it this long, in readings
 * no further apart than TP_LADDER_MAX_GAP_MS (the levels' guard against a
 * pool price pushed for an instant, position-exit-policy LEVEL_PERSIST_MS). */
export const TP_LADDER_PERSIST_MS = 30_000;
export const TP_LADDER_MAX_GAP_MS = 120_000;
/** A failed step is tried again after this. */
export const TP_LADDER_RETRY_MS = 5 * 60_000;
/** A margin over the most a step's withdrawal can bring of the token
 * (tpLadderTokenCeiling). Anything above is not sold (fees-above.ts
 * sellFrom). */
export const TP_LADDER_RECEIPT_MARGIN = 1.05;

const stepSchema = z
  .object({
    bin: z.number().int().min(-500_000).max(500_000),
    value: z.number().positive().max(1e15),
    sellPercent: z
      .number()
      .int()
      .min(TP_LADDER_MIN_STEP_PERCENT)
      .max(TP_LADDER_MAX_TOTAL_PERCENT),
  })
  .strict();
/** The steps as the panel and the bot send them (bins already computed
 * from the typed values, exit-levels.ts). */
export const tpLadderInputSchema = z
  .object({
    steps: z.array(stepSchema).min(1).max(TP_LADDER_MAX_STEPS),
    scale: z.enum(["mc", "usd"]),
  })
  .strict()
  .refine(
    (input) =>
      input.steps.reduce((sum, step) => sum + step.sellPercent, 0) <=
      TP_LADDER_MAX_TOTAL_PERCENT,
    `A escada vende no máximo ${TP_LADDER_MAX_TOTAL_PERCENT}% da posição: o resto fica para o TP/SL.`,
  )
  .refine(
    (input) =>
      new Set(input.steps.map((step) => step.bin)).size === input.steps.length,
    "Dois degraus no mesmo nível: escolha valores diferentes.",
  );
export type TpLadderInput = z.infer<typeof tpLadderInputSchema>;

export const TP_LADDER_NOT_SOL =
  "A escada vende para SOL: só vale em pools com SOL.";
export const TP_LADDER_REACHED =
  "Um degrau já foi atingido: escolha valores acima do atual.";
export const TP_LADDER_ORDER = "Os degraus vão do menor para o maior valor.";
export const TP_LADDER_BUSY =
  "Um degrau da escada está sendo vendido agora: aguarde terminar para mudar a escada.";
export const TP_LADDER_FOLLOW_REFUSED =
  "Esta posição tem “TP em escada” ligado: desligue a escada antes de ligar o Acompanhar (ele move a liquidez que a escada retira).";
export const TP_LADDER_FOLLOWED =
  "A escada não vale numa faixa acompanhada: desligue o Acompanhar desta posição antes.";

/** Why these steps cannot be armed with the price at `activeId`, or
 * undefined. Each step is above the price now, in the token's direction,
 * and the steps climb in the order given. */
export function tpLadderProblem(
  steps: readonly { bin: number }[],
  ctx: { activeId: number; inverted: boolean },
) {
  let last = 0;
  for (const step of steps) {
    const ahead = binsToLevel(ctx, step.bin);
    if (ahead <= 0) return TP_LADDER_REACHED;
    if (ahead <= last) return TP_LADDER_ORDER;
    last = ahead;
  }
  return undefined;
}

/** A pool the ladder can sell for SOL: SOL on one side, a token on the
 * other (either side). */
export const tpLadderPool = (pool: Position["pool"]) =>
  (pool.x.mint === SOL) !== (pool.y.mint === SOL);

/** The step the ladder waits for, or undefined when every step is done. */
export const nextTpLadderStep = (ladder: TpLadder | undefined) => {
  const index = ladder?.steps.findIndex((step) => !step.doneAt) ?? -1;
  return index >= 0 ? index : undefined;
};
/** The ladder is set on this rule and has a step left. */
export const tpLadderOn = (rule: Pick<FeesAboveRule, "ladder" | "endedAt">) =>
  !rule.endedAt && nextTpLadderStep(rule.ladder) !== undefined;

/** The share of the liquidity still in the position to withdraw at step
 * `index`, in basis points: its percent of the armed position over what of
 * it is left after the steps done (50% then 25%: 5000, then 5000). */
export function tpLadderRemoveBps(ladder: TpLadder, index: number) {
  const step = ladder.steps[index];
  if (!step) throw new Error("Degrau inexistente.");
  const sold = ladder.steps
    .slice(0, index)
    .reduce((sum, item) => sum + (item.doneAt ? item.sellPercent : 0), 0);
  const left = 100 - sold;
  if (!(left > 0)) throw new Error("Nada restou para a escada vender.");
  return Math.max(
    1,
    Math.min(10_000, Math.floor((step.sellPercent / left) * 10_000)),
  );
}

/** The price is at or past the next step (in the token's direction). */
export function tpLadderCrossed(
  ladder: TpLadder | undefined,
  position: Pick<Position, "activeId" | "pool">,
) {
  const index = nextTpLadderStep(ladder);
  if (index === undefined) return false;
  return (
    binsToLevel(
      { activeId: position.activeId, inverted: tokenIsInverted(position.pool) },
      ladder!.steps[index].bin,
    ) <= 0
  );
}

/** The watch of the next step after one reading at `now`: `since` is the
 * first reading of an unbroken run at it (readings no further apart than
 * TP_LADDER_MAX_GAP_MS). */
export function nextTpLadderWatch(
  ladder: Pick<TpLadder, "since" | "seenAt">,
  crossed: boolean,
  now: number,
): Pick<TpLadder, "since" | "seenAt"> {
  if (!crossed) return { since: undefined, seenAt: undefined };
  const since = Date.parse(ladder.since ?? "");
  const seen = Date.parse(ladder.seenAt ?? "");
  const unbroken =
    Number.isFinite(since) &&
    Number.isFinite(seen) &&
    now >= seen &&
    now - seen <= TP_LADDER_MAX_GAP_MS;
  const at = new Date(now).toISOString();
  return { since: unbroken ? ladder.since : at, seenAt: at };
}
/** The next step has held long enough to sell. */
export const tpLadderDue = (ladder: Pick<TpLadder, "since">, now: number) => {
  const since = Date.parse(ladder.since ?? "");
  return Number.isFinite(since) && now - since >= TP_LADDER_PERSIST_MS;
};

/** "50% em MC $2M ✓ · 25% em MC $3M": the steps, the done ones marked. */
export function tpLadderSummary(ladder: Pick<TpLadder, "steps" | "scale">) {
  return ladder.steps
    .map(
      (step) =>
        `${step.sellPercent}% em ${valueScaleLabel(ladder.scale)} ${valueScaleText(step.value, ladder.scale)}${step.doneAt ? " ✓" : ""}`,
    )
    .join(" · ");
}
/** "degrau 2 (25% em MC $3M)". */
export const tpLadderStepText = (
  ladder: Pick<TpLadder, "steps" | "scale">,
  index: number,
) => {
  const step = ladder.steps[index];
  return step
    ? `degrau ${index + 1} (${step.sellPercent}% em ${valueScaleLabel(ladder.scale)} ${valueScaleText(step.value, ladder.scale)})`
    : `degrau ${index + 1}`;
};

/** The most of the pool's token the withdrawal of `removeBps` of this
 * position can bring, in the token's units (what its receipt is held to):
 * the share as if all of it were the token, its SOL turned into the token
 * at the cheapest price of the range for the token (the price may move
 * between the read and the transaction, and a bin crossed turns SOL into
 * the token), with TP_LADDER_RECEIPT_MARGIN. Undefined when the amounts or
 * the price cannot be read. */
export function tpLadderTokenCeiling(
  position: Pick<
    Position,
    "amountX" | "amountY" | "activeId" | "minBin" | "maxBin" | "pool"
  >,
  removeBps: number,
): string | undefined {
  try {
    const price = new Decimal(position.pool.price);
    const x = new Decimal(position.amountX);
    const y = new Decimal(position.amountY);
    if (
      !price.isFinite() ||
      price.lte(0) ||
      !x.isFinite() ||
      x.lt(0) ||
      !y.isFinite() ||
      y.lt(0)
    )
      return undefined;
    // The pool price is Y per X at the active bin.
    const at = (bin: number) =>
      price.mul(
        new Decimal(1 + position.pool.binStep / 10_000).pow(
          bin - position.activeId,
        ),
      );
    const token =
      position.pool.x.mint === SOL
        ? // The token is Y: SOL (X) turns into at most X × the highest price.
          y.plus(x.mul(at(Math.max(position.maxBin, position.activeId))))
        : // The token is X: SOL (Y) turns into at most Y / the lowest price.
          x.plus(y.div(at(Math.min(position.minBin, position.activeId))));
    const ceiling = token
      .mul(removeBps)
      .div(10_000)
      .mul(TP_LADDER_RECEIPT_MARGIN);
    return ceiling.isFinite() ? ceiling.toFixed() : undefined;
  } catch {
    return undefined;
  }
}
