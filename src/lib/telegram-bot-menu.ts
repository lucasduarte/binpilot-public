import { helpText } from "./telegram-format";
import {
  collapsedScreen,
  menuOnly,
  openPromptScreen,
  withoutFast,
  positionBack,
  textScreen,
  type MenuTap,
  type Screen,
} from "./telegram-menu";
import { moreButton } from "./telegram-menu-common";
import type { Wizard, MenuTarget, MenuContext } from "./telegram-bot-types";
import { SOURCE_QUESTION, NO_WALLET } from "./telegram-bot-texts";
import { aboutMenu } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";
import type { MenuGuards, MenuRun } from "./telegram-bot-menu-run";
import { runOpsTap } from "./telegram-bot-menu-ops";
import { runPrefsTap } from "./telegram-bot-menu-prefs";
import { runPositionTap } from "./telegram-bot-menu-position";
import { runFollowTap } from "./telegram-bot-menu-follow";
import { runDualTap } from "./telegram-bot-menu-dual";
import { runLadderTap } from "./telegram-bot-menu-ladder";
import { runFloorTap } from "./telegram-bot-menu-floor";
import { runLimitTap } from "./telegram-bot-menu-limit";
import { runEntryTap } from "./telegram-bot-menu-entry";
import { runReminderTap } from "./telegram-bot-menu-reminder";
import { runSwitchTap } from "./telegram-bot-menu-switches";
import { runTpslTap } from "./telegram-bot-menu-tpsl";
import { runWizardTap } from "./telegram-bot-menu-wizard";

/** Every button of the Telegram menu (telegram-bot.ts, runMenu), from the
 * position card to Ajustes. */

export function createBotMenu(bot: BotContext) {
  const { d } = bot;
  /** Positions whose switch of taxas ao sair por cima was tapped for "on"
   * right after the owner's off, and answered "toque de novo": the instant
   * of that off (the rule's `switched.at`). */
  const feesAboveAsked = new Map<string, number>();
  /** The parts of an Auto Grid dual the owner switched off by a tap (paused
   * it, a direction or the automatic rebalance off), by position and part:
   * when, and whether the tap that would switch it on again inside
   * DUAL_REARM_MS was already answered "toque de novo". Lost with the
   * process: after a restart one tap is enough again. */
  const dualOffAt = new Map<string, { at: number; asked?: true }>();
  /** "⚙️ Mais" of a position card, by message: when it was last drawn by a
   * tap (opening the section, or a tap on "🔒 Não vender" / "🔓 Vender"),
   * and the token whose "🔒 Não vender" was answered "toque de novo" there
   * (and when it was first asked). A message not in here (drawn before a
   * restart) asks again: the safe side. */
  const keepGuard = new Map<
    string,
    { drawnAt: number; asked?: string; askedAt?: number }
  >();
  const noteKeepGuard = (
    chatId: number,
    messageId: number | undefined,
    asked?: { mint: string; at: number },
  ) => {
    if (messageId === undefined) return;
    const key = `${chatId}:${messageId}`;
    keepGuard.delete(key);
    keepGuard.set(key, {
      drawnAt: d.now(),
      ...(asked ? { asked: asked.mint, askedAt: asked.at } : {}),
    });
    while (keepGuard.size > 200)
      keepGuard.delete(keepGuard.keys().next().value!);
  };
  /** When the owner last released each token ("🔓 Vender"), by wallet and
   * mint: a "🔒 Não vender" right after it (the button flipped under the
   * thumb) is confirmed only once that is KEEP_CONFIRM_MS old. */
  const keepReleasedAt = new Map<string, number>();
  const guards: MenuGuards = {
    feesAboveAsked,
    dualOffAt,
    keepGuard,
    noteKeepGuard,
    keepReleasedAt,
  };
  /** One menu tap; resolves to a toast when the tap confirms itself. */
  async function runMenu(
    chatId: number,
    messageId: number | undefined,
    tap: MenuTap,
    wizard: Wizard | undefined,
    ctx: MenuContext,
    data: string,
  ): Promise<string | void> {
    const render = async (screen: Screen) => {
      // A tap on a position's screen draws that position's next screen.
      const shown = await bot.show(chatId, messageId, screen, aboutMenu(ctx));
      // Typed answers of this wizard render in the message it is drawn in.
      if (wizard) wizard.messageId = shown;
      return shown;
    };
    const ref = "ref" in tap ? tap.ref : "";
    // ⚡ Modo rápido: only a button drawn on a screen that said so. A retry
    // ("🔁 Tentar de novo") is drawn on an error screen: the review.
    const fast = !!tap.fast;
    data = withoutFast(data);
    const atPosition: MenuTarget = {
      messageId,
      back: positionBack(ref),
      retry: data,
      ...(fast ? { fast } : {}),
    };
    const located = ctx.located;
    const run: MenuRun = {
      bot,
      chatId,
      messageId,
      wizard,
      ctx,
      data,
      render,
      ref,
      fast,
      atPosition,
      located,
      guards,
    };
    switch (tap.type) {
      case "home":
        await render(await bot.homeView(chatId, 0, !!tap.refresh));
        return;
      case "collapse":
        await render(collapsedScreen());
        return;
      case "noop":
        // A blank cell of the two-column list: nothing to do.
        return;
      case "pools":
        await render(await bot.homeView(chatId, tap.page, !!tap.refresh));
        return;
      case "more":
        bot.noteFreshScreen(chatId, await render(await bot.moreView()));
        return;
      case "performance":
        if (bot.performanceReading(chatId)) return "Ainda lendo o histórico.";
        // Tens of seconds with many pools: off the update loop.
        bot.track(bot.sendPerformance(chatId));
        return;
      case "pick":
        await render(await bot.listView(chatId, tap.mode, tap.page));
        return;
      case "ops":
      case "opDetail":
      case "opCancel":
      case "opCancelGo":
      case "opResume":
      case "opReview":
      case "opReviewGo":
      case "opStatus":
      case "retry":
      case "slippage":
      case "undo":
        return runOpsTap(run, tap);
      case "status":
        await render(
          textScreen(await bot.statusText(chatId, bot.currentOwner!), [
            [moreButton()],
          ]),
        );
        return;
      case "help":
        await render(textScreen(helpText(), [[moreButton()]]));
        return;
      case "prefs":
      case "prefsSet":
      case "keepRemove":
      case "keepReset":
        return runPrefsTap(run, tap);
      case "actions":
        bot.noteFreshScreen(chatId, await render(await bot.actionsView()));
        return;
      case "bulk":
        await bot.writeBulk(chatId, tap.mode, {
          messageId,
          back: menuOnly(),
          retry: data,
          ...(fast ? { fast } : {}),
        });
        return;
      case "sweep":
        // Reading the wallet and quoting each token takes several seconds:
        // off the update loop, held by SWEEP_KEY from this very tick.
        bot.track(
          bot.writeWalletSweep(chatId, {
            messageId,
            back: menuOnly(),
            retry: data,
            ...(fast ? { fast } : {}),
          }),
        );
        return;
      case "limitTokens":
      case "limitToken":
      case "limitPlan":
      case "limitOrders":
      case "limitRedeem":
        return runLimitTap(run, tap);
      case "sweepForce":
        bot.track(
          bot.writeForcedSale(chatId, tap.mint, {
            messageId,
            back: menuOnly(),
            retry: data,
            ...(fast ? { fast } : {}),
          }),
        );
        return;
      case "pause": {
        const wallet = d.wallet();
        if (!wallet) return NO_WALLET;
        if (!d.pauseAutomations) return "Indisponível neste engine.";
        await d.pauseAutomations(wallet);
        void bot.audit("Telegram: pausa global", {}, "warning", wallet);
        // "▶️ Retomar automações" is drawn where "🛑 Pausar" was: a double
        // tap must not undo the pause.
        bot.noteFreshScreen(chatId, await render(await bot.moreView()));
        return "🛑 Automações pausadas.";
      }
      case "resume":
        await bot.reviewResume(chatId, {
          messageId,
          back: menuOnly(),
          ...(fast ? { fast } : {}),
        });
        return;
      case "reopen": {
        const refused = await bot.reopen(chatId, ctx.reopening!);
        if (refused) await render(textScreen(refused, menuOnly()));
        return;
      }
      case "resumeRules":
        await bot.reviewResumeRules(chatId, { messageId, back: menuOnly() });
        return;
      case "outside": {
        const theirs = await bot.outsideView(chatId, ref, !!tap.refresh);
        await render(theirs.screen);
        return theirs.toast;
      }
      case "position":
      case "positionSection":
      case "reshape":
      case "reshapeGo":
      case "add":
      case "addStrategy":
      case "addAmount":
      case "addMax":
      case "addType":
      case "addRest":
      case "exitSell":
      case "close":
      case "zapOut":
      case "claim":
      case "claimSell":
      case "removeHalf":
      case "moveRange":
      case "mute":
        return runPositionTap(run, tap);
      case "followOld":
      case "follow":
      case "followSet":
      case "followType":
      case "followSave":
      case "followStop":
      case "followOff":
      case "rebalanceNow":
      case "gridOn":
      case "gridOnSet":
      case "gridOnReview":
      case "gridOnGo":
        return runFollowTap(run, tap);
      case "dualRebalance":
      case "dualRebalanceGo":
      case "dualDirection":
      case "dualAuto":
      case "dualPause":
        return runDualTap(run, tap);
      case "ladders":
      case "ladder":
      case "ladderOpen":
      case "ladderPause":
      case "ladderEnd":
      case "ladderEndGo":
        return runLadderTap(run, tap);
      case "floor":
      case "floorOpen":
        return runFloorTap(run, tap);
      case "keep":
      case "feesAbove":
      case "feesInRange":
      case "feesInRangeSet":
      case "feesInRangeReinvest":
        return runSwitchTap(run, tap);
      case "entry":
      case "entryType":
      case "entryClear":
      case "entrySuggest":
        return runEntryTap(run, tap);
      case "remind":
      case "remindSet":
        return runReminderTap(run, tap);
      case "tpsl":
      case "tpChip":
      case "slChip":
      case "tpReal":
      case "tpMore":
      case "tpTrail":
      case "trailChip":
      case "timeChip":
      case "tpTrailType":
      case "tpType":
      case "tpOff":
      case "tpSave":
        return runTpslTap(run, tap);
      case "open": {
        const w = await bot.newWizard(chatId);
        w.messageId = await render(openPromptScreen(w.id));
        await bot.askFor(
          chatId,
          { kind: "source", wizard: w.id },
          SOURCE_QUESTION,
          "CA ou link",
        );
        return;
      }
      case "cancel": {
        const open = bot.wizards.get(chatId);
        // The first step has no choice to lose: its button is the way home.
        const first = open?.id === tap.wizard && open.step === "source";
        if (bot.pendingOf(chatId)?.wizard === tap.wizard)
          await bot.discard(bot.pendingOf(chatId)!);
        bot.endWizard(chatId, tap.wizard);
        await render(
          first
            ? await bot.homeView(chatId, 0)
            : textScreen("✖ Abertura cancelada.", menuOnly()),
        );
        return;
      }
    }
    return runWizardTap(run, tap);
  }
  return {
    runMenu,
  };
}
