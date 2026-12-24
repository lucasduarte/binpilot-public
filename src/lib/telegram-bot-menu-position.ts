import { logSwallowed } from "./diagnostic-log";
import { formatLocalTime, pairName } from "./telegram-format";
import {
  positionBack,
  positionScreen,
  reshapeScreen,
  type MenuTap,
} from "./telegram-menu";
import { MUTE_MS } from "./telegram-prefs";
import { SOL } from "./tokens";
import { usdcWorldState } from "./usdc-flag";
import Decimal from "decimal.js";
import type { MenuTarget, Located } from "./telegram-bot-types";
import { TELEGRAM_MENU_TTL_MS, REST_MIN_SOL, GONE } from "./telegram-bot-texts";
import { mutePrune, holdsX, inFlight, byAddress } from "./telegram-bot-lines";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";

type PositionTap = Extract<
  MenuTap,
  {
    type:
      | "position"
      | "positionSection"
      | "reshape"
      | "reshapeGo"
      | "add"
      | "addStrategy"
      | "addAmount"
      | "addMax"
      | "addType"
      | "addRest"
      | "exitSell"
      | "close"
      | "zapOut"
      | "claim"
      | "claimSell"
      | "mute";
  }
>;

/** A position's card and the actions on it: reshape, add, close, Zap Out,
 * claim and mute. One tap of runMenu (telegram-bot-menu.ts); resolves to a
 * toast when the tap confirms itself. */
export async function runPositionTap(
  run: MenuRun,
  tap: PositionTap,
): Promise<string | void> {
  const {
    bot,
    chatId,
    messageId,
    ctx,
    data,
    render,
    ref,
    atPosition,
    located,
  } = run;
  const { noteKeepGuard } = run.guards;
  const { d } = bot;
  switch (tap.type) {
    case "position":
    case "positionSection": {
      if (!located) return void (await render(goneScreen()));
      const [rules, blocking, marketCapUsd] = await Promise.all([
        bot.rulesFor(located.wallet),
        bot.blockingOf(located.wallet, located.position.address),
        bot.capOf(located.position.pool),
      ]);
      const shown = await render(
        positionScreen({
          index: located.index,
          position: located.position,
          rules,
          ref,
          marketCapUsd,
          // null: unreadable, said so on the card (never "nenhum").
          keep: await bot
            .keepOf(located.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:runMenu#2", error), null),
            ),
          feesAbove: !!d.feesAbove,
          feesInRange: !!d.feesInRange,
          rebalanceNow: !!d.followers.rebalanceNow,
          exitSell: !!d.followers.exitSell,
          gridActivation: !!d.followers.gridActivation,
          nextFloor: !!d.floors,
          ...(usdcWorldState().sell ? { dollarSell: true } : {}),
          ...((await bot.fastOpenOn(located.wallet)) ? { fast: true } : {}),
          ...(tap.type === "positionSection" ? { section: tap.section } : {}),
          ...(blocking
            ? { blocking: await bot.commandRef(chatId, blocking.id) }
            : {}),
        }),
      );
      bot.noteFreshScreen(chatId, shown);
      if (tap.type === "positionSection" && tap.section === "more")
        noteKeepGuard(chatId, shown);
      return;
    }
    case "reshape":
      bot.noteFreshScreen(
        chatId,
        await render(
          located
            ? reshapeScreen({
                position: located.position,
                ref,
                marketCapUsd: await bot.capOf(located.position.pool),
                ...((await bot.fastOpenOn(located.wallet))
                  ? { fast: true }
                  : {}),
              })
            : goneScreen(),
        ),
      );
      return;
    case "reshapeGo":
      await bot.writeCommand(
        chatId,
        {
          name: "reshape",
          position: byAddress(located!.position.address),
          strategy: tap.strategy,
        },
        atPosition,
      );
      return;
    case "add":
      bot.noteFreshScreen(
        chatId,
        await render(
          located ? await bot.addView(chatId, located, ref) : goneScreen(),
        ),
      );
      return;
    case "addStrategy":
      await render(await bot.addView(chatId, located!, ref, tap.strategy));
      return;
    case "addAmount":
    case "addMax":
      await bot.writeCommand(
        chatId,
        {
          name: "adicionar",
          position: byAddress(ctx.add!.address),
          amountSol: ctx.amountUsd !== undefined ? "0" : ctx.amountSol!,
          ...(ctx.amountUsd !== undefined ? { amountUsd: ctx.amountUsd } : {}),
          strategy: ctx.add!.strategy,
        },
        atPosition,
      );
      return;
    case "addType":
      await bot.askFor(
        chatId,
        {
          kind: "add",
          address: ctx.add!.address,
          expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
          card: messageId,
        },
        ctx.add!.dollar
          ? "Valor em USD (ex.: 10):"
          : "Valor em SOL (ex.: 0.3):",
        ctx.add!.dollar ? "Valor em USD" : "Valor em SOL",
      );
      return;
    case "addRest": {
      const found = ctx.command!;
      const op = await d.getOperation(found.id, found.wallet);
      const address = op?.input.position;
      if (
        !op ||
        !address ||
        op.input.action !== "open" ||
        !op.cancelledAt ||
        !op.steps.some((step) => step.status === "confirmed")
      )
        return "Nada a adicionar: esta abertura não ficou parcial.";
      const busy = bot.busyFor(address);
      if (busy) return busy.slice(0, 190);
      const position = (await bot.readPositions(found.wallet)).find(
        (p) => p.address === address,
      );
      if (!position) return GONE;
      const positionRefOf = await bot.positionRef(chatId, address);
      const at: MenuTarget = {
        messageId,
        back: positionBack(positionRefOf),
        retry: data,
      };
      const where: Located = { wallet: found.wallet, position };
      // What did not enter is what was asked minus what the position
      // holds, while it still holds only SOL (nothing traded through it).
      const rest =
        position.pool.y.mint === SOL &&
        !(Number(op.input.amountX) > 0) &&
        !holdsX(position)
          ? new Decimal(op.input.amountY || "0")
              .minus(position.amountY || "0")
              .toDecimalPlaces(9, Decimal.ROUND_DOWN)
          : undefined;
      // A deposit made after the opening already took its place.
      const later = (await bot.operationsOf(found.wallet, address)).some(
        (other) =>
          other.input.action === "add" &&
          Date.parse(other.createdAt) >= Date.parse(op.createdAt) &&
          (other.status === "completed" ||
            other.steps.some((step) => step.status === "confirmed") ||
            inFlight(other)),
      );
      if (!rest || later || !rest.gt(REST_MIN_SOL)) {
        bot.noteFreshScreen(
          chatId,
          await render(
            await bot.addView(chatId, where, positionRefOf, op.input.strategy),
          ),
        );
        return later
          ? "Já há um depósito depois desta abertura. Escolha o valor."
          : rest
            ? "Não faltou nada: a posição já tem o valor pedido."
            : "Não dá para calcular o que faltou (a posição já tem token). Escolha o valor.";
      }
      await bot.writeCommand(
        chatId,
        {
          name: "adicionar",
          position: byAddress(address),
          amountSol: rest.toFixed(),
          ...(op.input.strategy ? { strategy: op.input.strategy } : {}),
        },
        at,
      );
      return;
    }
    case "exitSell":
      await bot.writeCommand(
        chatId,
        {
          name: "fecharvender",
          position: byAddress(located!.position.address),
        },
        atPosition,
      );
      return;
    case "close":
    case "zapOut":
      await bot.writeCommand(
        chatId,
        {
          name: tap.type === "close" ? "fechar" : "zapout",
          position: byAddress(located!.position.address),
        },
        atPosition,
      );
      return;
    case "claim":
    case "claimSell":
      await bot.writeCommand(
        chatId,
        {
          name: "coletar",
          position: byAddress(located!.position.address),
          sell: tap.type === "claimSell",
        },
        atPosition,
      );
      return;
    case "mute": {
      const prefs = await bot.prefsOf();
      const until = d.now() + MUTE_MS;
      await bot.savePrefsOf({
        ...prefs,
        mutes: {
          ...mutePrune(prefs.mutes, d.now()),
          [located!.position.address]: until,
        },
      });
      return `🔕 ${pairName(located!.position.pool)} silenciada até ${formatLocalTime(until)}.`;
    }
  }
}
