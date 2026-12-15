import type { MenuAction } from "./telegram-menu";
import { textScreen } from "./telegram-menu";
import { menuData } from "./telegram-menu-codec";
import { button, menuButton } from "./telegram-menu-common";
import {
  LIMIT_UNAVAILABLE,
  limitOrdersScreen,
  limitProblemScreen,
  limitReview,
  limitTokenScreen,
  limitTokensScreen,
  type LimitOrderRow,
  type LimitTokenRow,
  type LimitTokenView,
} from "./telegram-menu-limit";
import { LOCKED, NO_WALLET, PREPARING } from "./telegram-bot-texts";
import type { MenuRun } from "./telegram-bot-menu-run";
import type { Operation } from "./types";

/** "📈 Venda na rede" taps (telegram-menu-limit.ts): the token list, a
 * token's screen and its chips, "👀 Revisar venda" (a plan and its review,
 * the generic "✅ Executar"), "📋 Minhas ordens" and "↩ Resgatar" (a plan
 * of the redemption and its review). */

type LimitTap = Extract<
  MenuAction,
  {
    type:
      | "limitTokens"
      | "limitToken"
      | "limitPlan"
      | "limitOrders"
      | "limitRedeem";
  }
>;

/** What the engine gives the bot for it (telegram-bot.ts wires
 * limit-sale-io.ts). */
export type LimitSaleDeps = {
  tokens: (wallet: string) => Promise<LimitTokenRow[]>;
  choice: (wallet: string, mint: string) => Promise<LimitTokenView>;
  plan: (request: {
    wallet: string;
    grant: string;
    mint: string;
    targetPercent: number;
    sharePercent: number;
    priorityFeeLamports: number;
  }) => Promise<Operation>;
  orders: (wallet: string) => Promise<LimitOrderRow[]>;
  redeem: (request: {
    wallet: string;
    grant: string;
    order: string;
    priorityFeeLamports: number;
  }) => Promise<Operation>;
};

export async function runLimitTap(run: MenuRun, tap: LimitTap): Promise<void> {
  const { bot, chatId, render, data } = run;
  const limit = bot.d.limitSale;
  const wallet = bot.d.wallet();
  // A screen, not a toast: these taps are answered before they run.
  if (!limit || !wallet)
    return void (await render(
      textScreen(limit ? NO_WALLET : LIMIT_UNAVAILABLE, [
        [button("⬅ Ações", menuData.actions()), menuButton()],
      ]),
    ));
  if (tap.type === "limitTokens") {
    await render(textScreen("⏳ Lendo a carteira…", []));
    try {
      await render(limitTokensScreen(await limit.tokens(wallet)));
    } catch (error) {
      await render(limitProblemScreen(bot.failure(error)));
    }
    return;
  }
  if (tap.type === "limitToken") {
    await render(textScreen("⏳ Procurando a pool…", []));
    try {
      const view = await limit.choice(wallet, tap.mint);
      await render(
        limitTokenScreen(view, {
          ...(tap.target !== undefined ? { target: tap.target } : {}),
          ...(tap.share !== undefined ? { share: tap.share } : {}),
        }),
      );
    } catch (error) {
      await render(limitProblemScreen(bot.failure(error)));
    }
    return;
  }
  if (tap.type === "limitOrders") {
    await render(textScreen("⏳ Lendo as ordens…", []));
    try {
      await render(limitOrdersScreen(await limit.orders(wallet)));
    } catch (error) {
      await render(limitProblemScreen(bot.failure(error)));
    }
    return;
  }
  // A plan and its review: the vault signs only on its "✅ Executar".
  const engine = bot.d.vault();
  const back = [
    button(
      "⬅ Voltar",
      tap.type === "limitPlan"
        ? menuData.limitToken(tap.mint, tap.target, tap.share)
        : menuData.limitOrders(),
    ),
  ];
  if (!engine) return void (await render(textScreen(LOCKED, [back])));
  await bot.sweep();
  const messageId = await render(textScreen(PREPARING, []));
  await bot.replacePending(chatId, messageId);
  try {
    const prefs = await bot.prefsOf();
    const op =
      tap.type === "limitPlan"
        ? await limit.plan({
            wallet: engine.wallet,
            grant: engine.grant,
            mint: tap.mint,
            targetPercent: tap.target,
            sharePercent: tap.share,
            priorityFeeLamports: prefs.priorityFeeLamports,
          })
        : await limit.redeem({
            wallet: engine.wallet,
            grant: engine.grant,
            order: tap.order,
            priorityFeeLamports: prefs.priorityFeeLamports,
          });
    void bot.audit(
      `Telegram: ${tap.type === "limitPlan" ? "venda na rede" : "resgate da venda na rede"} preparada`,
      { operation: op.id },
      "info",
      engine.wallet,
    );
    await bot.register(
      chatId,
      messageId,
      {
        review: limitReview(op),
        pending: {
          kind: "operation",
          opId: op.id,
          reviewHash: bot.d.reviewHash(op),
          label:
            tap.type === "limitPlan"
              ? "Venda na rede"
              : "Resgatar venda na rede",
          emoji: tap.type === "limitPlan" ? "📈" : "↩",
        },
      },
      engine.wallet,
      undefined,
      { menu: true },
    );
  } catch (error) {
    await bot.show(
      chatId,
      messageId,
      textScreen(`❌ ${bot.failure(error)}`, [
        [button("🔁 Tentar de novo", data)],
        back,
      ]),
    );
  }
}
