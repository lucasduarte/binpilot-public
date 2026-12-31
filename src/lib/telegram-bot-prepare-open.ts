import { defaultFollowLimits } from "./range-follow-budget";
import { toleranceLines } from "./opening-tolerance";
import { followOpeningLines } from "./range-follow-trigger";
import type { WriteCommand } from "./telegram-commands";
import { pairName, rangeText } from "./telegram-format";
import {
  FEES_ABOVE_OFF_HERE,
  MENU_STRATEGY_LABELS,
  selectionEmpty,
  selectionText,
  selectionTrailingLines,
} from "./telegram-menu";
import { ROOM_ABOVE_REVIEW } from "./telegram-menu-open";
import { tpslExitFee } from "./telegram-prefs";
import { openingPicture } from "./range-picture";
import { quoteOfPool } from "./quote";
import { assertUsdcGridOpeningReview } from "./grid-opening";
import { RefusalError } from "./refusal";
import type { OperationInput } from "./types";
import { UserError } from "./telegram-bot-types";
import { openingContext } from "./telegram-bot-opening-context";
import {
  telegramExitConfig,
  openingExitCostLines,
  limitsOf,
  costLines,
} from "./telegram-bot-lines";
import {
  depositTolerance,
  hookAck,
  hookLines,
  type Prepared,
  type PrepareRun,
} from "./telegram-bot-prepare-run";

/** A typed /abrir on a dollar pool (pt-BR). */
export const USDC_TELEGRAM_PLAIN_OPEN =
  'No Telegram as pools em dólar (USDC) só abrem Auto Grid: abra pelo link "Abrir no Telegram" da Classificação. A posição comum, com os 2 tokens, abre pelo painel. Nada foi aberto.';

/** "/abrir": an Auto Grid opening (prepareGridOpening) or a Zap In,
 * with the dollar world's checks first. */
export async function prepareOpen(
  run: PrepareRun,
  command: Extract<WriteCommand, { name: "abrir" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, replan, prepareGridOpening } =
    run;
  const { d } = bot;
  const [pool, warnings] = await Promise.all([
    bot.poolInfo(command.pool),
    bot.warningsFor(command.pool),
  ]);
  const dollarPool = quoteOfPool(pool) === "USDC";
  if (command.amountUsd !== undefined && !dollarPool)
    throw new RefusalError(
      "limit",
      "O valor em USD só vale em pools TOKEN-USDC. Esta pool não é em dólar (USDC): informe o valor em SOL.",
    );
  if (dollarPool) {
    // A SOL amount, or an amount without its unit, never opens a pool in
    // dollars (it would be read in the wrong currency).
    if (command.amountUsd === undefined)
      throw new RefusalError(
        "limit",
        command.grid
          ? "Este link é de uma pool em dólar (USDC), mas traz o valor em SOL. Nada foi aberto: gere o link de novo na Classificação."
          : "Esta pool é em dólar (USDC): informe o valor com a unidade, por exemplo /abrir <pool> 10 usdc. Valor sem unidade não é aceito. Nada foi aberto.",
      );
    // Only Auto Grid opens in this world from Telegram (a typed opening
    // has no grid); the plain position with both tokens opens in the panel.
    if (!command.grid)
      throw new RefusalError("limit", USDC_TELEGRAM_PLAIN_OPEN);
    // The world, its grid switch, the strategy and the per-opening cap
    // and the total cap (the engine checks them all again at the plan);
    // shared with the engine's open-position command (grid-opening.ts).
    const total = await assertUsdcGridOpeningReview(
      Number(command.amountUsd),
      wallet,
    );
    if (total.warning) warnings.push(total.warning);
    return prepareGridOpening(
      command,
      command.grid,
      pool,
      warnings,
      { wallet, grant, id, prefs, replan },
      release,
      command.amountUsd,
    );
  }
  if (command.grid)
    return prepareGridOpening(
      command,
      command.grid,
      pool,
      warnings,
      { wallet, grant, id, prefs, replan },
      release,
    );
  const tpsl =
    command.tpsl && !selectionEmpty(command.tpsl) ? command.tpsl : undefined;
  if (tpsl && !d.exitAvailable())
    throw new UserError(
      "Configure a chave Jupiter na mainnet para usar a saída automática em SOL.",
    );
  const tolerance = depositTolerance(prefs, pool);
  const planned = d.zapInInput(
    pool,
    {
      strategy: command.strategy,
      widthPercent: command.widthPercent,
      followRange: command.follow,
      ...(command.abovePercent ? { abovePercent: command.abovePercent } : {}),
    },
    command.amountSol,
    { ...limitsOf(prefs), slippageBps: tolerance.bps },
    { follow: command.follow },
  );
  // The follower of this opening: the chips of its wizard, else the
  // Ajustes defaults. Part of the reviewed plan (the review below says
  // what it does in this pool).
  const following = command.followTrigger ?? prefs.followTrigger;
  const input: OperationInput = {
    ...planned,
    ...(planned.followRange
      ? {
          followTrigger: {
            thresholdPercent: following.thresholdPercent,
            outMinutes: following.outMinutes,
            ...(following.glued ? { gap: 1 } : {}),
          },
        }
      : {}),
    ...(command.feesAbove && d.feesAbove ? { feesAbove: true } : {}),
    ...hookAck(pool),
    ...(tpsl
      ? {
          exitTrigger: telegramExitConfig(undefined, tpsl, tpslExitFee(prefs)),
        }
      : {}),
  };
  await release();
  // Asked now, collected after the plan: lines of the review, nothing else.
  const contextRead = openingContext(bot, wallet, pool);
  const [{ op, reviewHash }, cap] = await Promise.all([
    bot.planOperation(
      input,
      wallet,
      grant,
      id,
      replan ? { replan: true } : undefined,
    ),
    bot.capOf(pool),
  ]);
  const context = await contextRead;
  const pair = pairName(pool);
  return {
    review: {
      title: "Abrir posição (Zap In)",
      emoji: "➕",
      pair,
      lines: [
        ...hookLines(op),
        `💰 ${command.amountSol} SOL`,
        // The range the engine planned: with Acompanhar on it re-anchors
        // to the active bin it reads, not the one read above.
        `📏 ${command.widthPercent}% abaixo${input.headroom ? ` e ${command.abovePercent}% acima` : ""} · ${rangeText(
          {
            minBin: op.input.minBin ?? input.minBin!,
            maxBin: op.input.maxBin ?? input.maxBin!,
            activeId: Number(op.details.activeId ?? pool.activeId),
            pool,
          },
          cap,
        )}`,
        `🧩 ${MENU_STRATEGY_LABELS[command.strategy]}`,
        ...(input.headroom ? [ROOM_ABOVE_REVIEW] : []),
        `📈 Acompanhar: ${input.followRange ? "on" : "off"}`,
        ...(input.followRange
          ? followOpeningLines(
              following,
              Number(op.details.activeId ?? pool.activeId) -
                (op.input.maxBin ?? input.maxBin!),
              pool.binStep,
              input.followLimits ?? defaultFollowLimits,
            )
          : []),
        ...(tpsl
          ? [
              `🎯 ${selectionText(tpsl)}${tpsl.realizablePnl ? " · PnL realizável" : ""}`,
              ...selectionTrailingLines(tpsl),
              ...openingExitCostLines(pool, tpsl),
            ]
          : []),
        ...(input.feesAbove
          ? ["💸 Taxas ao sair por cima: on (coleta e vende o token das taxas)"]
          : // The Ajustes setting is on and this opening goes without
            // it: said before the owner confirms.
            prefs.feesAbove && d.feesAbove
            ? [FEES_ABOVE_OFF_HERE]
            : []),
        ...toleranceLines(tolerance, pool.binStep),
        ...costLines(op),
        ...context.lines,
        ...warnings,
        ...bot.checkLines(op),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `Abrir ${pair}`,
      emoji: "➕",
      picture: openingPicture({
        pool,
        minBin: op.input.minBin ?? input.minBin!,
        maxBin: op.input.maxBin ?? input.maxBin!,
        activeId: Number(op.details.activeId ?? pool.activeId),
        strategy: command.strategy,
        amount: `${command.amountSol} SOL`,
        value: cap,
        exits: input.exitTrigger,
      }),
    },
    ...(bot.attentionOf(op, warnings) || context.brake
      ? { attention: true as const }
      : {}),
  };
}
