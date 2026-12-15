import { zapInEligible } from "./zap-in";
import {
  DEFAULT_OPEN_FOLLOW,
  nextOpenFollow,
  menuData,
  openPromptScreen,
  textScreen,
  type MenuTap,
} from "./telegram-menu";
import type { Wizard } from "./telegram-bot-types";
import { choosePool } from "./telegram-bot-lines";
import type { MenuRun } from "./telegram-bot-menu-run";

/** The steps of the opening wizard (wizard and step validated by
 * menuCallback). One tap of runMenu (telegram-bot-menu.ts); resolves to a
 * toast when the tap confirms itself. */
export async function runWizardTap(
  run: MenuRun,
  tap: MenuTap,
): Promise<string | void> {
  const { bot, chatId, messageId, wizard, ctx, data, render } = run;
  const { d } = bot;
  // Wizard steps (wizard and step validated by menuCallback).
  const w = wizard!;
  switch (tap.type) {
    case "pickPool": {
      const pool = await bot.poolInfo(w.candidates![tap.index].address);
      if (!zapInEligible(pool))
        return void (await render(
          textScreen("Esta pool não é cotada em SOL.", [
            [{ text: "⬅ Voltar", callback_data: menuData.back(w.id) }],
          ]),
        ));
      choosePool(w, pool, w.candidateWarnings?.[tap.index] ?? []);
      bot.noteFreshScreen(chatId, await render(await bot.goTo(w, "preset")));
      return;
    }
    case "strategy":
      w.selection.strategy = tap.strategy;
      await render(await bot.goTo(w, "width"));
      return;
    case "width":
      w.selection.widthPercent = tap.widthPercent;
      bot.noteFreshScreen(chatId, await render(await bot.goTo(w, "amount")));
      return;
    case "widthType":
      await bot.askFor(
        chatId,
        { kind: "width", wizard: w.id },
        "Quanto abaixo do preço, em % (1 a 99):",
        "50",
      );
      return;
    case "amountType":
      await bot.askFor(
        chatId,
        { kind: "amount", wizard: w.id },
        "Valor em SOL (ex.: 0.3):",
        "Valor em SOL",
      );
      return;
    case "followToggle":
      w.selection.follow = !w.selection.follow;
      // Its chips row comes or goes: "Máx" moves under the thumb (edit()
      // notes it too, by the layout).
      bot.noteFreshScreen(chatId, await render(await bot.wizardView(w)));
      return;
    case "followPct":
    case "followMin":
    case "followGlue":
      w.selection.followTrigger = nextOpenFollow(
        w.selection.followTrigger ?? DEFAULT_OPEN_FOLLOW,
        tap.type,
      );
      await render(await bot.wizardView(w));
      return;
    case "tpslToggle":
      w.selection.tpsl = !w.selection.tpsl;
      await render(await bot.wizardView(w));
      return;
    case "feesToggle":
      w.selection.feesAbove = !w.selection.feesAbove;
      await render(await bot.wizardView(w));
      return;
    case "amount":
    case "amountMax":
    case "repeat":
    case "useDefault": {
      if (tap.type === "repeat") {
        const last = ctx.prefs!.lastOpen!;
        w.selection = {
          strategy: last.strategy,
          widthPercent: Math.min(last.widthPercent, w.maxWidth ?? 99),
          follow: last.follow,
          followTrigger: w.selection.followTrigger,
          tpsl: !!last.tpsl && d.exitAvailable(),
          // Not the last opening's: the Ajustes setting this wizard
          // started from (or this opening's own toggle).
          feesAbove: w.selection.feesAbove,
          amountSol: last.amountSol,
        };
      } else if (tap.type === "useDefault") {
        const open = ctx.prefs!.open;
        w.selection = {
          strategy: open.strategy,
          widthPercent: Math.min(open.widthPercent, w.maxWidth ?? 99),
          follow: open.follow,
          followTrigger: w.selection.followTrigger,
          tpsl: false,
          // The Ajustes setting this wizard started from (or this
          // opening's own toggle).
          feesAbove: w.selection.feesAbove,
          amountSol: ctx.amountSol,
        };
      } else w.selection.amountSol = ctx.amountSol;
      await bot.reviewOpen(chatId, w, messageId, data);
      return;
    }
    case "back": {
      const previous: Record<Wizard["step"], Wizard["step"]> = {
        review: "amount",
        amount: "width",
        width: "preset",
        preset: w.candidates && w.candidates.length > 1 ? "pools" : "source",
        pools: "source",
        source: "source",
      };
      if (w.step === "review") {
        const open = bot.pendingOf(chatId);
        if (open?.wizard === w.id) await bot.discard(open);
      }
      const target = previous[w.step];
      if (target === "source") {
        // The card itself asks for the CA (no question message).
        bot.prompts.set(chatId, { kind: "source", wizard: w.id });
        w.step = "source";
        await render(openPromptScreen(w.id));
        return;
      }
      bot.noteFreshScreen(chatId, await render(await bot.goTo(w, target)));
      return;
    }
  }
}
