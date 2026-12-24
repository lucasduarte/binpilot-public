import { logSwallowed } from "./diagnostic-log";
import type { WriteCommand } from "./telegram-commands";
import { autoGridTransitWarning } from "./auto-grid-policy";
import { exitSellReviewLines, exitSellRuleRefusal } from "./exit-and-sell";
import { hasClaimable } from "./claim-sale";
import { claimReviewLines, pnlBothText, zapExitMode } from "./telegram-format";
import { tokensStayLine } from "./telegram-menu";
import { usdText } from "./portfolio-usd-totals";
import { UserError } from "./telegram-bot-types";
import { TELEGRAM_DEFAULTS } from "./telegram-bot-texts";
import {
  limitsOf,
  ZAP_LIMITS,
  costLines,
  exitLines,
} from "./telegram-bot-lines";
import {
  positionLines,
  dollarCost,
  type Prepared,
  type PreparePosition,
} from "./telegram-bot-prepare-run";

/** The reviews that take capital out of a position in the Telegram bot
 * (telegram-bot-prepare.ts): close, Zap Out, Fechar e vender, claim. */

/** "Encerrar" and "Zap Out". */
export async function prepareClose(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "fechar" | "zapout" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, position, pair } = run;
  const { d } = bot;
  const zap = command.name === "zapout";
  await release();
  const [{ op, reviewHash }, cap] = await Promise.all([
    bot.planOperation(
      {
        action: "close",
        pool: position.pool.address,
        position: position.address,
        zapOut: zap,
        ...(zap ? ZAP_LIMITS : {}),
        ...limitsOf(prefs),
      },
      wallet,
      grant,
      id,
    ),
    bot.capOf(position.pool),
  ]);
  const pnl = pnlBothText(position);
  const mode = zapExitMode(op);
  // A wide Auto Grid left in the middle of a rebalance in blocks: what
  // its earlier blocks handed to the wallet stays there, said first.
  const gridRule = (
    await d.followers
      .list(wallet)
      .catch((error) => (logSwallowed("telegram-bot:closeTransit", error), []))
  ).find((r) => r.position === position.address && r.grid && !r.endedAt);
  const transit = gridRule
    ? autoGridTransitWarning(gridRule, "close", position.pool.x.symbol)
    : undefined;
  return {
    review: {
      title: zap ? "Zap Out" : "Encerrar posição",
      emoji: zap ? "⚡" : "⏹",
      pair,
      lines: [
        ...positionLines(position, cap),
        ...(transit ? [`⚠️ ${transit}`] : []),
        ...(zap
          ? [...exitLines(op), ...(mode ? [mode] : [])]
          : [
              tokensStayLine(await bot.stayPrefs(prefs, wallet), [
                position.pool.x.mint,
                position.pool.y.mint,
              ]),
            ]),
        ...costLines(op, dollarCost(position)),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `${zap ? "Zap Out" : "Encerrar"} ${pair}`,
      emoji: zap ? "⚡" : "⏹",
      position: position.address,
      ...(pnl !== "—" ? { pnl } : {}),
    },
  };
}

/** "Fechar e vender" of an Auto Grid position. */
export async function prepareExitSell(run: PreparePosition): Promise<Prepared> {
  const { bot, wallet, grant, prefs, release, position, pair } = run;
  const { d } = bot;
  const rule = (await d.followers.list(wallet)).find(
    (r) => r.position === position.address,
  );
  const exitSell = d.followers.exitSell;
  if (!exitSell) throw new UserError("Indisponível neste engine.");
  // The engine's refusals, said before any read: not a grid, a
  // rebalance in flight.
  const refused = exitSellRuleRefusal(rule ?? null);
  if (refused) throw new UserError(refused);
  await release();
  // The engine reads the position and quotes the sale at the price now;
  // nothing is signed or sent, and the rule stays, until ✅ Executar.
  const settings = limitsOf(prefs);
  const preview = await exitSell.preview(
    wallet,
    grant,
    position.address,
    settings,
  );
  return {
    review: {
      title: `Fechar e vender · ${preview.name}`,
      emoji: "💱",
      pair,
      lines: exitSellReviewLines(preview),
    },
    pending: {
      kind: "rule",
      label: `Fechar e vender ${pair}`,
      emoji: "💱",
      position: position.address,
      apply: async (approved) => {
        const result = await exitSell.run(wallet, approved, position.address, {
          actor: "manual_bot",
          token: preview.token,
          settings,
        });
        // A refusal or a failure is shown as one, with the engine's own
        // words (after the rule ended they say the position stays open
        // without its rule and that nothing was reopened).
        if (!result.ok && !result.pending) throw new Error(result.message);
        return `${result.ok ? "✅" : "⏳"} ${result.message}${
          result.ok && result.usdcReceived !== undefined
            ? ` Recebido: ${usdText(result.usdcReceived)}.`
            : result.ok && result.solReceived !== undefined
              ? ` Recebido: ${result.solReceived} SOL.`
              : ""
        }`;
      },
    },
  };
}

/** "Coletar" (and "Coletar + vender"). */
export async function prepareClaim(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "coletar" }>,
): Promise<Prepared> {
  const { bot, wallet, grant, id, prefs, release, position, pair } = run;
  const { d } = bot;
  const sell = command.sell;
  if (!hasClaimable(position)) return { info: "Sem taxas para coletar." };
  if (sell && !d.exitAvailable())
    throw new UserError(
      "Configure a chave Jupiter na mainnet para vender para SOL.",
    );
  await release();
  const { op, reviewHash } = await bot.planOperation(
    {
      action: "claim",
      pool: position.pool.address,
      position: position.address,
      ...(sell
        ? {
            zapOut: true,
            zapMaxPriceImpactBps: TELEGRAM_DEFAULTS.zapMaxPriceImpactBps,
          }
        : {}),
      ...limitsOf(prefs),
    },
    wallet,
    grant,
    id,
  );
  const rewards = [
    ...(op.exitPreview?.tokens ?? []),
    ...(position.rewards ?? []),
  ]
    .map((token) => token.mint)
    .filter(
      (mint) => mint !== position.pool.x.mint && mint !== position.pool.y.mint,
    );
  const title = sell ? "Coletar + vender" : "Coletar";
  const emoji = sell ? "💸" : "🪙";
  return {
    review: {
      title: `${title} · ${pair}`,
      emoji,
      lines: [
        ...claimReviewLines(
          op,
          position.pool,
          position,
          await bot.tickers(rewards),
          tokensStayLine(await bot.stayPrefs(prefs, wallet), [
            position.pool.x.mint,
            position.pool.y.mint,
            ...rewards,
          ]),
        ),
        ...costLines(op, dollarCost(position)),
      ],
    },
    pending: {
      kind: "operation",
      opId: op.id,
      reviewHash,
      label: `${title} ${pair}`,
      emoji,
      position: position.address,
    },
  };
}
