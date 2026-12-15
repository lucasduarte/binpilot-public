import { ONE_TRANSACTION_REBALANCE_MAX_BINS } from "./compute-limit";
import { reshapeBlocksSeparate } from "./reshape-episode-view";
import type { WriteCommand } from "./telegram-commands";
import { rebalanceReviewLines, rebalanceNowRuleRefusal } from "./rebalance-now";
import { formatSolAmount } from "./telegram-format";
import {
  MENU_STRATEGY_LABELS,
  reshapeEpisodeReviewLines,
} from "./telegram-menu";
import {
  DUAL_NAME,
  dualAmountText,
  dualPreviewLines,
  dualReviewTriggerFacts,
  dualShapeOfChoice,
} from "./telegram-dual";
import { dualShapeText } from "./auto-grid-dual-policy";
import { dualCurrentShape } from "./auto-grid-dual-auto-rebalance";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { UserError } from "./telegram-bot-types";
import { limitsOf, costLines } from "./telegram-bot-lines";
import {
  positionLines,
  type Prepared,
  type PreparePosition,
} from "./telegram-bot-prepare-run";

/** The reviews that redistribute a position in place in the Telegram bot
 * (telegram-bot-prepare.ts): Rebalancear agora and Reshape. */

/** "Rebalancear agora": an Auto Grid dual's own rebalance, else the
 * grid's. */
export async function prepareRebalance(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "rebalancear" }>,
): Promise<Prepared> {
  const { bot, wallet, release, position, pair } = run;
  const { d } = bot;
  const dualRule =
    command.name === "rebalancear"
      ? await bot.dualOf(wallet, position.address)
      : null;
  if (command.name === "rebalancear" && dualRule) {
    // An Auto Grid dual: its own rebalance (the same band, the tokens taken
    // out and put in again at the shape picked, no swap). The engine reads
    // and simulates the preview; nothing is stored or sent until ✅ Executar.
    const duals = d.duals!;
    const shape = command.shape ? dualShapeOfChoice(command.shape) : undefined;
    await release();
    const preview = await duals.rebalancePreview(
      wallet,
      position.address,
      shape,
    );
    const dollar = worldOf(position) === "USDC";
    const sol = (lamports: string) =>
      String(Number((Number(lamports) / 1e9).toFixed(5)));
    const current = dualShapeText(dualCurrentShape(dualRule));
    return {
      review: {
        title: `Rebalancear agora · ${DUAL_NAME}`,
        emoji: "🔄",
        pair,
        lines: dualPreviewLines({
          world: dollar ? "dólar (USDC)" : "SOL",
          value: dollar
            ? usdText(position.valueUsd)
            : formatSolAmount(position.valueSol),
          shapeText: preview.shapeText,
          ...(preview.shapeText !== current
            ? { currentShapeText: current }
            : {}),
          mode: preview.mode,
          ...(preview.blocks !== undefined ? { blocks: preview.blocks } : {}),
          holds: {
            x: dualAmountText(position.amountX),
            y: dualAmountText(position.amountY),
            symbolX: position.pool.x.symbol,
            symbolY: position.pool.y.symbol,
          },
          costSol: sol(preview.cost.feesLamports),
          ...(preview.cost.rentSol > 0
            ? { rentSol: String(Number(preview.cost.rentSol.toFixed(5))) }
            : {}),
          ...(preview.cost.reservedLamports &&
          Number(preview.cost.reservedLamports) > 0
            ? { reservedSol: sol(preview.cost.reservedLamports) }
            : {}),
          ...dualReviewTriggerFacts(preview, {
            x: position.pool.x.symbol,
            y: position.pool.y.symbol,
          }),
        }),
      },
      pending: {
        kind: "rule",
        label: `Rebalancear agora ${pair}`,
        emoji: "🔄",
        position: position.address,
        apply: async () => {
          await duals.rebalance(wallet, position.address, {
            previewActive: preview.activeBin,
            ...(shape ? { shape } : {}),
          });
          return `✅ Rebalanceamento enviado a pedido seu.${
            preview.shapeText !== current
              ? ` A forma atual passa a ser ${preview.shapeText}.`
              : ""
          } O ${DUAL_NAME} avisa aqui quando a transação confirmar.`;
        },
      },
    };
  }
  const rule = (await d.followers.list(wallet)).find(
    (r) => r.position === position.address,
  );
  if (!d.followers.rebalancePreview || !d.followers.rebalanceNow)
    throw new UserError("Indisponível neste engine.");
  // The engine's refusals, said before any build: not a grid, paused,
  // an operation in flight.
  const refused = rebalanceNowRuleRefusal(rule);
  if (refused) throw new UserError(refused);
  await release();
  // The engine reads the position and simulates the rebalance at the
  // price now; nothing is stored, signed or sent until ✅ Executar.
  const preview = await d.followers.rebalancePreview(wallet, position.address);
  return {
    review: {
      title: `Rebalancear agora · ${preview.name}`,
      emoji: "🔄",
      pair,
      lines: rebalanceReviewLines(preview),
    },
    pending: {
      kind: "rule",
      label: `Rebalancear agora ${pair}`,
      emoji: "🔄",
      position: position.address,
      apply: async (grant) => {
        await d.followers.rebalanceNow!(wallet, grant, position.address, {
          actor: "manual_bot",
          previewActive: preview.activeBin,
        });
        return `✅ Rebalanceamento enviado a pedido seu. O ${preview.name} avisa aqui quando a transação confirmar.`;
      },
    },
  };
}

/** "Reshape": the same range, the strategy picked. */
export async function prepareReshape(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "reshape" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, position, pair } = run;
  const strategy = command.strategy ?? position.strategy ?? "bidask-spot";
  // Wider than one transaction: in blocks, with the one profile of the
  // whole range (reshape-episode.ts); otherwise the single transaction
  // of always. A token with a transfer fee setting, or one not
  // confirmed, keeps the single transaction too, as before (the engine
  // would plan separate ramps for it: the same rule).
  const inBlocks =
    position.maxBin - position.minBin + 1 >
      ONE_TRANSACTION_REBALANCE_MAX_BINS &&
    !reshapeBlocksSeparate([position.pool.x, position.pool.y]);
  await release();
  const [{ op, reviewHash }, cap] = await Promise.all([
    bot.planOperation(
      {
        action: "reshape",
        pool: position.pool.address,
        position: position.address,
        strategy,
        reshapeMode: inBlocks ? "blocks" : "full",
        minBin: position.minBin,
        maxBin: position.maxBin,
        ...limitsOf(prefs),
      },
      wallet,
      grant,
      id,
    ),
    bot.capOf(position.pool),
  ]);
  return {
    review: {
      title: "Reshape",
      emoji: "♻️",
      pair,
      lines: [
        ...positionLines(position, cap),
        `🧩 ${MENU_STRATEGY_LABELS[strategy]} · mesma faixa`,
        ...(op.input.reshapeMode === "blocks"
          ? reshapeEpisodeReviewLines(op)
          : []),
        ...costLines(op),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `Reshape ${pair}`,
      emoji: "♻️",
      position: position.address,
    },
  };
}
