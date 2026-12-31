import Decimal from "decimal.js";
import type { WriteCommand } from "./telegram-commands";
import { escapeHtml, rangeText } from "./telegram-format";
import { MENU_STRATEGY_LABELS } from "./telegram-menu";
import { dualAmountText } from "./telegram-dual";
import { SOL } from "./tokens";
import { AUTO_GRID_OWNS_RANGE } from "./auto-grid-guard";
import { tpLadderOn } from "./tp-ladder";
import { DUAL_OWNS_POSITION, FOLLOW_NAME } from "./telegram-bot-texts";
import { UserError } from "./telegram-bot-types";
import { limitsOf, costLines, ticker } from "./telegram-bot-lines";
import {
  positionLines,
  type Prepared,
  type PreparePosition,
} from "./telegram-bot-prepare-run";
import type { Position } from "./types";

/** The reviews that take a part out of a position or move its range in the
 * Telegram bot (telegram-bot-prepare.ts): "➖ Tirar metade" and "↕️ Mover
 * faixa". Both are the engine's own operations, planned as the panel plans
 * them ("Retirar", "Mover faixa"): every refusal is the engine's, and
 * nothing is signed or sent before the review's ✅ Executar. */

/** "~617K ALFA + ~0.216 SOL": that part of what the position holds now, each
 * side it has. An estimate for the review (the transaction withdraws the
 * same part of every bin as the chain has it then). */
export function partText(position: Position, percent: number) {
  const part = (amount: string) => {
    try {
      return dualAmountText(
        new Decimal(amount).mul(percent).div(100).toFixed(),
      );
    } catch {
      return "0";
    }
  };
  const sides = [
    [part(position.amountX), position.pool.x.symbol],
    [part(position.amountY), position.pool.y.symbol],
  ]
    .filter(([text]) => text !== "0")
    .map(([text, symbol]) => `~${text} ${escapeHtml(ticker(symbol))}`);
  return sides.join(" + ");
}

/** A part taken out of an Auto Grid's or a dual's position changes what the
 * strategy keeps (the grid's average cost, the dual's own book) and pauses
 * the dual: the engine allows it, the bot does not offer it. */
export const GRID_PART_REFUSAL =
  "Posição em Auto Grid: tirar só uma parte muda o custo que o Auto Grid acompanha, e por aqui não é oferecido. Faça a retirada pelo painel, ou use ⏹ Encerrar.";

/** What else of this position an operation of the owner touches: the
 * strategy that owns it (Auto Grid, dual), the automations the engine pauses
 * while it runs, and the TP em escada, which a withdrawal stops. */
async function standing(run: PreparePosition) {
  const { bot, wallet, position } = run;
  const rules = await bot.rulesFor(wallet);
  const at = <T extends { position: string }>(list?: readonly T[]) =>
    list?.find((rule) => rule.position === position.address);
  const follower = at(rules.followers);
  return {
    grid: !!follower?.grid && !follower.endedAt,
    dual: !!at(rules.duals),
    automations: bot.automationsOn(rules, position.address),
    // A ladder with a step left (one done, or ended, has nothing to stop).
    tpLadder: !!rules.feesAbove?.some(
      (rule) => rule.position === position.address && tpLadderOn(rule),
    ),
  };
}
/** "⏸ 📈 Acompanhar e 🎯 TP/SL: pausam durante a retirada e voltam ao
 * concluir": as the deposit's review says it (telegram-bot-prepare-add.ts). */
const pauseLines = (automations: string[], during: string) =>
  automations.length
    ? [
        `⏸ ${automations.join(" e ")}: ${automations.length > 1 ? "pausam" : "pausa"} durante ${during} e ${automations.length > 1 ? "voltam" : "volta"} ao concluir${automations.includes(FOLLOW_NAME) ? " (o acompanhamento volta pela posição como ficar, ou avisa se não puder)" : ""}`,
      ]
    : [];

/** "➖ Tirar metade" / `/retirar <n> [%]`: part of the liquidity to the
 * wallet, the position open with the rest. */
export async function prepareRemove(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "retirar" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, position, pair } = run;
  const { percent } = command;
  if (!Number.isInteger(percent) || percent < 1 || percent > 99)
    throw new UserError("Informe de 1 a 99%. Para tirar tudo, use Encerrar.");
  const state = await standing(run);
  if (state.grid || state.dual) throw new UserError(GRID_PART_REFUSAL);
  await release();
  const [{ op, reviewHash }, cap] = await Promise.all([
    bot.planOperation(
      {
        action: "remove",
        pool: position.pool.address,
        position: position.address,
        removeBps: percent * 100,
        ...limitsOf(prefs),
      },
      wallet,
      grant,
      id,
    ),
    bot.capOf(position.pool),
  ]);
  const part = partText(position, percent);
  return {
    review: {
      title: `Retirar ${percent}%`,
      emoji: "➖",
      pair,
      lines: [
        ...positionLines(position, cap),
        ...(part ? [`➖ Sai da posição: ${part}`] : []),
        "👛 Vai para a carteira, sem vender. A posição continua aberta com o resto, na mesma faixa.",
        ...pauseLines(state.automations, "a retirada"),
        ...(state.tpLadder
          ? [
              "🪜 O TP em escada desta posição para depois da retirada: os degraus eram da posição como estava. Arme de novo se quiser.",
            ]
          : []),
        ...costLines(op),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `Retirar ${percent}% ${pair}`,
      emoji: "➖",
      position: position.address,
    },
  };
}

/** The manual move exists only where SOL is the pool's second token: the
 * engine reads the position's quote as token Y and wants it to be SOL
 * (follow-rebalance.ts assertQuoteOnly), so any other pool is always
 * refused there, in words that would read wrong here. */
export const MOVE_ONLY_TOKEN_SOL =
  "Mover faixa vale só para pools TOKEN-SOL (o SOL como segundo token da pool). Nesta pool ele não existe: nada foi feito.";

/** Why "Mover faixa" cannot apply to the position as it was read: the pool
 * is not a TOKEN-SOL one, or the price has not left the range above (the
 * position still holds the token). Said before anything is planned; the
 * engine judges again on the chain. */
export function moveRefusal(position: Position) {
  if (position.pool.y.mint !== SOL) return MOVE_ONLY_TOKEN_SOL;
  if (position.activeId > position.maxBin) return undefined;
  return `Mover faixa vale para a posição que o preço deixou para trás subindo: ela fica só em SOL e a faixa desce para logo abaixo do preço. Esta está ${position.activeId < position.minBin ? "abaixo da faixa, só em token" : "na faixa"}: nada a mover. Para mudar a forma na mesma faixa, use ♻️ Reshape.`;
}

/** "↕️ Mover faixa" / `/mover <n>`: the owner's manual move to right under
 * the price, with the position's own shape. */
export async function prepareMove(
  run: PreparePosition,
  _command: Extract<WriteCommand, { name: "mover" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, position, pair } = run;
  // The strategy that owns the range says so first, in the engine's own
  // words: "use Reshape" would send its owner to another refusal.
  const state = await standing(run);
  if (state.grid) throw new UserError(AUTO_GRID_OWNS_RANGE);
  if (state.dual) throw new UserError(DUAL_OWNS_POSITION);
  const refused = moveRefusal(position);
  if (refused) throw new UserError(refused);
  const strategy = position.strategy ?? "bidask-spot";
  await release();
  const [{ op, reviewHash }, cap] = await Promise.all([
    bot.planOperation(
      {
        action: "reposition",
        manualReposition: true,
        pool: position.pool.address,
        position: position.address,
        strategy,
        ...limitsOf(prefs),
      },
      wallet,
      grant,
      id,
    ),
    bot.capOf(position.pool),
  ]);
  // The range the engine planned, said in the scale of the card.
  const { minBin, maxBin } = op.input;
  const planned =
    Number.isSafeInteger(minBin) && Number.isSafeInteger(maxBin)
      ? rangeText({ ...position, minBin: minBin!, maxBin: maxBin! }, cap)
      : undefined;
  return {
    review: {
      title: "Mover faixa",
      emoji: "↕️",
      pair,
      lines: [
        ...positionLines(position, cap),
        ...(planned ? [`↕️ Nova faixa: ${planned}`] : []),
        `🧩 ${MENU_STRATEGY_LABELS[strategy]} · a mesma posição e o mesmo SOL, logo abaixo do preço de agora. Nada é vendido.`,
        ...(op.details?.claimsEarnings === true
          ? [
              "💸 As taxas acumuladas são coletadas para a carteira na mesma transação.",
            ]
          : []),
        ...pauseLines(state.automations, "o movimento"),
        ...costLines(op),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `Mover faixa ${pair}`,
      emoji: "↕️",
      position: position.address,
    },
  };
}
