import { toleranceLines } from "./opening-tolerance";
import type { WriteCommand } from "./telegram-commands";
import { MENU_STRATEGY_LABELS, zapAmountError } from "./telegram-menu";
import { worldOf } from "./portfolio-world";
import { RefusalError } from "./refusal";
import { UserError } from "./telegram-bot-types";
import { ADD_STRATEGY, FOLLOW_NAME } from "./telegram-bot-texts";
import { costLines, addBlocked } from "./telegram-bot-lines";
import {
  depositTolerance,
  positionLines,
  hookAck,
  hookLines,
  type Prepared,
  type PreparePosition,
} from "./telegram-bot-prepare-run";

/** The review of a deposit into a position in the Telegram bot
 * (telegram-bot-prepare.ts). */

/** "➕ Adicionar": in US$ for a dollar-world position
 * (prepareDollarAdd), else in SOL. */
export async function prepareAdd(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "adicionar" }>,
): Promise<Prepared> {
  const {
    bot,
    wallet,
    grant,
    id,
    prefs,
    release,
    position,
    pair,
    prepareDollarAdd,
  } = run;
  const blocked = addBlocked(position);
  if (blocked) throw new UserError(blocked);
  if (worldOf(position) === "USDC")
    return prepareDollarAdd(
      command,
      position,
      pair,
      wallet,
      grant,
      id,
      prefs,
      release,
    );
  if (command.amountUsd !== undefined)
    throw new RefusalError(
      "limit",
      "O valor em US$ só vale em posições de pools TOKEN-USDC. Esta posição é em SOL: informe o valor em SOL.",
    );
  const problem = zapAmountError(command.amountSol, await bot.balance());
  if (problem) throw new UserError(problem);
  // The distribution on record for the position, as the panel starts
  // from; the deposit never changes what is already there.
  const strategy = command.strategy ?? position.strategy ?? ADD_STRATEGY;
  const tolerance = depositTolerance(prefs, position.pool);
  const automations = bot.automationsOn(
    await bot.rulesFor(wallet),
    position.address,
  );
  const inRange =
    position.activeId >= position.minBin &&
    position.activeId <= position.maxBin;
  await release();
  // The panel's own plan of "Adicionar" (execution.ts, action "add"):
  // the position's range, the same validations, funding check and
  // automation pauses.
  const [{ op, reviewHash }, cap, warnings] = await Promise.all([
    bot.planOperation(
      {
        action: "add",
        pool: position.pool.address,
        position: position.address,
        strategy,
        minBin: position.minBin,
        maxBin: position.maxBin,
        amountX: "0",
        amountY: command.amountSol,
        slippageBps: tolerance.bps,
        priorityFeeLamports: prefs.priorityFeeLamports,
        ...hookAck(position.pool),
      },
      wallet,
      grant,
      id,
    ),
    bot.capOf(position.pool),
    bot.warningsFor(position.pool.address),
  ]);
  return {
    review: {
      title: "Adicionar liquidez",
      emoji: "➕",
      pair,
      lines: [
        ...hookLines(op),
        `💰 +${command.amountSol} SOL`,
        ...positionLines(position, cap),
        `🧩 ${MENU_STRATEGY_LABELS[strategy]} · mesma faixa${
          position.strategy && position.strategy !== strategy
            ? ` (a posição está em ${MENU_STRATEGY_LABELS[position.strategy]}: o que já entrou não muda)`
            : !position.strategy && !command.strategy
              ? " (padrão: a distribuição desta posição não está registrada)"
              : ""
        }`,
        ...(inRange
          ? ["🌾 Preço na faixa: o SOL entra só nos bins do preço para baixo"]
          : []),
        ...toleranceLines(tolerance, position.pool.binStep),
        ...(automations.length
          ? [
              `⏸ ${automations.join(" e ")}: ${automations.length > 1 ? "pausam" : "pausa"} durante o depósito e ${automations.length > 1 ? "voltam" : "volta"} ao concluir${automations.includes(FOLLOW_NAME) ? " (o acompanhamento volta pela posição como ficar, ou avisa se não puder)" : ""}`,
            ]
          : []),
        ...costLines(op),
        ...warnings,
        ...bot.checkLines(op),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `Adicionar ${pair}`,
      emoji: "➕",
      position: position.address,
    },
    // Price far from the market, a recent exit of the token, a pool
    // risk warning: read on the review, fast mode or not.
    ...(bot.attentionOf(op, warnings) ? { attention: true as const } : {}),
  };
}
