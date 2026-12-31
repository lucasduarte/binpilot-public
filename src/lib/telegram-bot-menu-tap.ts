import { logSwallowed } from "./diagnostic-log";
import type { TelegramCallbackQuery } from "./telegram-auth";
import { formatLocalTime } from "./telegram-format";
import {
  FAST_TOO_SOON,
  INSTANT_TOO_SOON,
  isInstantTap,
  amountChoices,
  isMenuRender,
  isMenuWrite,
  USD_ADD_CHOICES,
  menuData,
  needsVault,
  withoutFast,
  prefsChipError,
  selectionEmpty,
  SELECTION_EMPTY,
  textScreen,
  trailingWith,
  zapAmountError,
  type MenuAction,
  type MenuTap,
  type Screen,
} from "./telegram-menu";
import { dualRuleOf } from "./telegram-dual";
import { trailingError } from "./telegram-trailing";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { usdcWorldState } from "./usdc-flag";
import { refusalKind } from "./refusal";
import type { Wizard, MenuContext, CardTap } from "./telegram-bot-types";
import {
  LOCKED,
  STALE_BUTTON,
  MENU_EXPIRED,
  STALE_TPSL_CARD,
  NO_TPSL_CARD,
  TPSL_CARD_LOST,
  TPSL_RULE_CHANGED,
  TPSL_RULE_UNREAD,
  GONE,
  BULK_KEY,
  USDC_UNAVAILABLE,
  DUAL_OWNS_POSITION,
} from "./telegram-bot-texts";
import { ruleMoved, aboutMenu } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** A tap on the Telegram menu (telegram-bot.ts) before runMenu: the checks
 * that answer it with a toast (precheck) and its handling (menuCallback). */

const POSITION_TAPS = new Set<MenuAction["type"]>([
  "position",
  "positionSection",
  "reshape",
  "reshapeGo",
  "rebalanceNow",
  "removeHalf",
  "moveRange",
  "exitSell",
  "dualRebalance",
  "dualRebalanceGo",
  "dualDirection",
  "dualPause",
  "dualAuto",
  "gridOn",
  "gridOnSet",
  "gridOnReview",
  "gridOnGo",
  "add",
  "follow",
  "followOld",
  "followOff",
  "followSet",
  "followType",
  "followSave",
  "followStop",
  "tpsl",
  "tpOff",
  "close",
  "zapOut",
  "claim",
  "claimSell",
  "mute",
  "keep",
  "feesAbove",
  "feesInRange",
  "feesInRangeSet",
  "feesInRangeReinvest",
  "entry",
  "entryType",
  "entryClear",
  "entrySuggest",
  "remind",
  "remindSet",
  "floor",
  "floorOpen",
]);
/** The taps that would put the plain follower or a manual reshape on an
 * Auto Grid dual's position: its own follower runs the range. */
const DUAL_REFUSED_TAPS = new Set<MenuAction["type"]>([
  // "🪜 Próximo andar" is for a plain SOL position (next-floor.ts).
  "floor",
  "floorOpen",
  "reshape",
  "reshapeGo",
  "moveRange",
  "gridOn",
  "gridOnSet",
  "gridOnReview",
  "gridOnGo",
  "follow",
  "followOld",
  "followSet",
  "followType",
  "followSave",
]);
/** The taps that would put another automation, a manual reshape or more
 * capital on a ladder's part (split-ladder-*.ts): the ladder draws its
 * shape over all of its parts. Closing, collecting and the TP/SL-free
 * switches stay. */
const LADDER_REFUSED_TAPS = new Set<MenuAction["type"]>([
  // "🪜 Próximo andar" is for a plain SOL position (next-floor.ts).
  "floor",
  "floorOpen",
  "reshape",
  "reshapeGo",
  "rebalanceNow",
  // The move of a part's range, like the engine (execution-build-guards.ts);
  // a withdrawal of a part of it stays, as there.
  "moveRange",
  "gridOn",
  "gridOnSet",
  "gridOnReview",
  "gridOnGo",
  "follow",
  "followOld",
  "followSet",
  "followType",
  "followSave",
  "tpsl",
  "add",
  "feesAbove",
  "feesInRangeSet",
  "feesInRangeReinvest",
]);
export const LADDER_OWNS_POSITION =
  "Esta posição é uma parte de uma escada: ela não recebe outra automação nem aporte. Use o card da escada (🪜).";
/** The taps of a position that the dollar world (TOKEN-USDC) does not have:
 * Zap Out, sell-and-close, TP/SL, the follower, reshape, fees-above,
 * fees-in-range and the keep switches. Their buttons are not drawn for such
 * a position; a tap on an old screen is answered, never executed. Closing,
 * collecting without a sale and "Rebalancear agora" stay. */
const USDC_UNAVAILABLE_TAPS = new Set<MenuAction["type"]>([
  // "🪜 Próximo andar" is for a plain SOL position (next-floor.ts).
  "floor",
  "floorOpen",
  "reshape",
  "reshapeGo",
  "moveRange",
  "exitSell",
  "follow",
  "followOld",
  "followOff",
  "followSet",
  "followType",
  "followSave",
  "followStop",
  "tpsl",
  "tpOff",
  "zapOut",
  "claimSell",
  "keep",
  "feesAbove",
  "feesInRange",
  "feesInRangeSet",
  "feesInRangeReinvest",
]);
/** Of those, the ones that sell the token: allowed again while the dollar
 * world's `sell` switch is on (they sell in USDC). */
const USDC_SALE_TAPS = new Set<MenuAction["type"]>([
  "exitSell",
  "tpsl",
  "zapOut",
  "claimSell",
]);
// (Switching a dollar TP/SL off is never behind the switch: it is how the
// owner stops one that is armed.)
const USDC_ALWAYS_TAPS = new Set<MenuAction["type"]>(["tpOff"]);
/** Which taps the wizard accepts at its current step (stale chips of an
 * earlier step or message are refused). */
function wizardStepAllows(w: Wizard, action: MenuAction) {
  switch (action.type) {
    case "pickPool":
      return w.step === "pools" && !!w.candidates?.[action.index];
    case "strategy":
    case "repeat":
    case "useDefault":
      return w.step === "preset" && !!w.pool;
    case "width":
    case "widthType":
      return w.step === "width" && !!w.pool;
    case "amountMax":
      return w.step === "amount" && !!w.pool && !!w.maxSol;
    case "amount":
    case "amountType":
    case "followToggle":
    case "tpslToggle":
    case "feesToggle":
    case "aboveNext":
      return w.step === "amount" && !!w.pool;
    case "followPct":
    case "followMin":
    case "followGlue":
      return w.step === "amount" && !!w.pool && w.selection.follow;
    default:
      return true;
  }
}
/** A 🔄 whose read failed: the message stays as it was. */
const NOT_READ = "Não li agora. Toque de novo.";
const isCardTap = (tap: MenuTap): tap is CardTap =>
  isMenuRender(tap) || tap.type === "cardHide";

export function createBotMenuTap(bot: BotContext) {
  const { d } = bot;
  /** The Auto Grid dual of a located position (null: none, or the strategy is
   * off). */
  async function dualOf(wallet: string, position: string) {
    if (!d.duals) return null;
    const rules = await d.duals.list(wallet).catch(() => []);
    return dualRuleOf({ duals: rules }, position) ?? null;
  }
  /** Checks that answer with a toast on the same screen (nothing changes). */
  async function precheck(
    chatId: number,
    tap: MenuTap,
    wizard: Wizard | undefined,
    ctx: MenuContext,
    messageId?: number,
  ): Promise<string | undefined> {
    // ⚡ Any button that sends without its review, right after its screen
    // was drawn: the second tap of a double tap on its opener. Nothing is
    // sent; the owner taps again.
    if (
      bot.fastTooSoon(
        chatId,
        messageId,
        !!tap.fast ||
          (!!wizard?.fast &&
            (tap.type === "amount" ||
              tap.type === "amountMax" ||
              tap.type === "repeat" ||
              tap.type === "useDefault")),
      )
    )
      return FAST_TOO_SOON;
    // The same for a button that changes something on its first tap (a
    // switch, a chip, "↩ Desfazer", a confirmation): nothing changes.
    if (bot.fastTooSoon(chatId, messageId, isInstantTap(tap)))
      return INSTANT_TOO_SOON;
    // A chip of Ajustes that would make a trailing the engine refuses: its
    // message, and nothing is saved.
    if (tap.type === "prefsSet") {
      const refused =
        tap.field === "ta" || tap.field === "tb" || tap.field === "tl"
          ? prefsChipError(await bot.prefsOf(), tap.field, tap.index)
          : undefined;
      if (refused) return refused;
    }
    if (POSITION_TAPS.has(tap.type)) {
      ctx.located = await bot.locate(chatId, (tap as { ref: string }).ref);
      if (!ctx.located)
        return isMenuWrite(tap) ||
          tap.type === "mute" ||
          tap.type === "keep" ||
          tap.type === "feesAbove" ||
          tap.type === "feesInRangeSet" ||
          tap.type === "feesInRangeReinvest" ||
          tap.type === "entryClear" ||
          tap.type === "entrySuggest"
          ? GONE
          : undefined;
      if (
        worldOf(ctx.located.position) === "USDC" &&
        USDC_UNAVAILABLE_TAPS.has(tap.type) &&
        !USDC_ALWAYS_TAPS.has(tap.type) &&
        // The taps that SELL exist with the dollar world's `sell` switch on.
        !(USDC_SALE_TAPS.has(tap.type) && usdcWorldState().sell)
      )
        return USDC_UNAVAILABLE;
      if (
        DUAL_REFUSED_TAPS.has(tap.type) &&
        (await dualOf(ctx.located.wallet, ctx.located.position.address))
      )
        return DUAL_OWNS_POSITION;
      if (
        LADDER_REFUSED_TAPS.has(tap.type) &&
        (await bot.d.ladders
          ?.list(ctx.located.wallet)
          .then((rules) =>
            rules.some(
              (rule) =>
                rule.state !== "ended" &&
                rule.parts.some(
                  (p) => p.position === ctx.located!.position.address,
                ),
            ),
          )
          .catch(() => false))
      )
        return LADDER_OWNS_POSITION;
      if (isMenuWrite(tap)) return bot.busyFor(ctx.located.position.address);
    }
    if (
      tap.type === "tpChip" ||
      tap.type === "slChip" ||
      tap.type === "tpReal" ||
      tap.type === "tpMore" ||
      tap.type === "tpType" ||
      tap.type === "tpTrail" ||
      tap.type === "tpTrailType" ||
      tap.type === "trailChip" ||
      tap.type === "timeChip" ||
      tap.type === "tpSave"
    ) {
      ctx.tp = bot.tpStateFor(chatId, tap.ref);
      if (!ctx.tp) return MENU_EXPIRED;
      // Never save (or build on) a selection this card is not showing.
      if (ctx.tp.card === NO_TPSL_CARD) return TPSL_CARD_LOST;
      if (ctx.tp.card !== undefined && messageId !== ctx.tp.card)
        return STALE_TPSL_CARD;
      const busy = isMenuWrite(tap) ? bot.busyFor(ctx.tp.address) : undefined;
      if (busy) return busy;
      if (tap.type === "tpSave" && selectionEmpty(ctx.tp.selection))
        return SELECTION_EMPTY;
      // The card was drawn from the rule as it was when the TP/SL was
      // opened. Changed since (on the panel, by another card, switched
      // off), what this card shows is no longer what Salvar would build
      // on: a trailing it never showed as on would be removed, for one.
      if (tap.type === "tpSave") {
        const wallet = d.wallet();
        const rules = wallet
          ? await d.exits
              .list(wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:precheck", error),
                  undefined
                ),
              )
          : undefined;
        // Not read: nothing is saved over a rule that could not be
        // compared (the tap can simply be repeated).
        if (wallet && !rules) return TPSL_RULE_UNREAD;
        if (
          rules &&
          ruleMoved(
            ctx.tp.rule,
            rules.find((r) => r.position === ctx.tp!.address),
          )
        )
          return TPSL_RULE_CHANGED;
      }
      // The trailing's chips and typed values only while it is on (as the
      // card that offers them shows).
      if (
        (tap.type === "trailChip" || tap.type === "tpTrailType") &&
        !ctx.tp.selection.trailing
      )
        return "Ligue o trailing primeiro.";
      // A chip the engine refuses: its message, and nothing changes.
      if (tap.type === "trailChip") {
        const refused = trailingError(
          trailingWith(ctx.tp.selection.trailing!, tap.field, tap.value),
        );
        if (refused) return refused;
      }
    }
    if (
      tap.type === "addStrategy" ||
      tap.type === "addAmount" ||
      tap.type === "addMax" ||
      tap.type === "addType"
    ) {
      // Chips of a screen that is gone (or of a position that is).
      ctx.located = await bot.locate(chatId, tap.ref);
      if (!ctx.located) return GONE;
      ctx.add = bot.addStateFor(chatId, tap.ref);
      if (!ctx.add || ctx.add.address !== ctx.located.position.address)
        return MENU_EXPIRED;
      const dollarAdd = worldOf(ctx.located.position) === "USDC";
      if (tap.type === "addAmount" || tap.type === "addMax") {
        const busy = bot.busyFor(ctx.add.address);
        if (busy) return busy;
        // The chip's own value (what it showed), checked on a fresh balance.
        if (dollarAdd) {
          const amount =
            tap.type === "addMax" ? ctx.add.maxUsd : USD_ADD_CHOICES[tap.index];
          if (!amount) return MENU_EXPIRED;
          const have = await bot.usdcBalance(ctx.located.wallet);
          if (have !== undefined && Number(amount) > have)
            return `Saldo de USDC insuficiente: ${usdText(have)}.`;
          ctx.amountUsd = amount;
        } else {
          const amount =
            tap.type === "addMax"
              ? ctx.add.maxSol
              : amountChoices()[tap.index]?.amountSol;
          if (!amount) return MENU_EXPIRED;
          const problem = zapAmountError(amount, await bot.balance());
          if (problem) return problem;
          ctx.amountSol = amount;
        }
      }
    }
    if (tap.type === "width") {
      const problem = bot.widthError(wizard!, tap.widthPercent);
      if (problem) return problem;
    }
    if (
      tap.type === "amount" ||
      tap.type === "amountMax" ||
      tap.type === "repeat" ||
      tap.type === "useDefault"
    ) {
      ctx.prefs = await bot.prefsOf();
      const last = ctx.prefs.lastOpen;
      if (tap.type === "repeat" && !last) return MENU_EXPIRED;
      // The chip's own value (what it showed), checked on a fresh balance.
      const amount =
        tap.type === "repeat"
          ? last!.amountSol
          : tap.type === "useDefault"
            ? ctx.prefs.open.amountSol
            : tap.type === "amountMax"
              ? wizard!.maxSol
              : amountChoices()[tap.index]?.amountSol;
      if (!amount) return MENU_EXPIRED;
      wizard!.balanceSol = (await bot.balance()) ?? wizard!.balanceSol;
      const problem = zapAmountError(amount, wizard!.balanceSol);
      if (problem) return problem;
      ctx.amountSol = amount;
    }
    if (
      tap.type === "opStatus" ||
      tap.type === "opDetail" ||
      tap.type === "opCancel" ||
      tap.type === "opCancelGo" ||
      tap.type === "opResume" ||
      tap.type === "opReview" ||
      tap.type === "opReviewGo" ||
      tap.type === "addRest" ||
      tap.type === "retry" ||
      tap.type === "slippage"
    ) {
      ctx.command = await bot.locateCommand(chatId, tap.ref);
      if (!ctx.command) return MENU_EXPIRED;
      if (tap.type === "retry" && !ctx.command.command) return MENU_EXPIRED;
    }
    if (tap.type === "undo") {
      const undo = bot.undos.get(tap.ref);
      if (!undo || undo.chatId !== chatId || d.now() > undo.expiresAt) {
        bot.undos.delete(tap.ref);
        return "Expirado: já passou o tempo de desfazer.";
      }
      bot.undos.delete(tap.ref);
      ctx.undo = undo;
    }
    if (tap.type === "reopen") {
      const found = await bot.reopening(chatId, tap.ref);
      if (typeof found === "string") return found;
      ctx.reopening = found;
    }
    if (tap.type === "bulk") {
      const busy = bot.busyFor(BULK_KEY);
      if (busy) return busy;
    }
    if (tap.type === "sweep" || tap.type === "sweepForce")
      return bot.sweepStarts();
    return undefined;
  }
  /** Read errors: the same tap again, plus a way back. */
  function errorScreen(error: unknown, data: string): Screen {
    return textScreen(`❌ ${bot.failure(error)}`, [
      // Repeating the tap only helps when the refusal can change by itself.
      ...(refusalKind(error)
        ? []
        : [[{ text: "🔁 Tentar de novo", callback_data: data }]]),
      [{ text: "📊 Início", callback_data: menuData.home() }],
    ]);
  }
  /** The toast of a 🔄: "Atualizado" only when the message shows it. */
  function refreshed(chatId: number, messageId: number) {
    const outcome = bot.drawOutcome(chatId, messageId);
    return outcome === "later"
      ? "O Telegram pediu uma pausa: a tela se atualiza sozinha em instantes."
      : outcome === "failed" || outcome === "unknown"
        ? "Não consegui redesenhar. Toque de novo."
        : `Atualizado ${formatLocalTime(d.now())}`;
  }
  async function menuCallback(
    query: TelegramCallbackQuery,
    tap: MenuTap | null,
  ) {
    const chatId = query.message!.chat.id;
    const messageId = query.message!.message_id;
    if (!tap) {
      await bot.answer(query.id, STALE_BUTTON);
      return;
    }
    const wizard =
      "wizard" in tap ? bot.activeWizard(chatId, tap.wizard) : undefined;
    if ("wizard" in tap && (!wizard || !wizardStepAllows(wizard, tap))) {
      await bot.answer(query.id, MENU_EXPIRED);
      return;
    }
    if (needsVault(tap) && !d.vault()) {
      await bot.answer(query.id, LOCKED);
      return;
    }
    // A PnL card renders and uploads an image: off the update loop, the
    // tap answered (or its failure toasted) once it is done.
    if (isCardTap(tap)) {
      bot.track(
        bot
          .cardTap(chatId, tap.fresh ? undefined : messageId, tap)
          .then((toast) => bot.answer(query.id, toast).then(() => undefined)),
      );
      return;
    }
    // Toasts that confirm the tap itself are sent after it ran.
    const late =
      !!tap.refresh ||
      tap.type === "mute" ||
      tap.type === "keep" ||
      tap.type === "feesAbove" ||
      tap.type === "feesInRangeSet" ||
      tap.type === "feesInRangeReinvest" ||
      // "⏰ Lembrar": what was set or taken off, in the toast.
      tap.type === "remindSet" ||
      // "💵 Entrada": what was saved or cleared, in the toast.
      tap.type === "entryClear" ||
      tap.type === "entrySuggest" ||
      // The dual's switches and pause: what changed, or why not, in the toast.
      tap.type === "dualDirection" ||
      tap.type === "dualPause" ||
      tap.type === "dualAuto" ||
      tap.type === "dualRebalance" ||
      tap.type === "keepRemove" ||
      tap.type === "keepReset" ||
      tap.type === "pause" ||
      tap.type === "undo" ||
      tap.type === "opCancel" ||
      tap.type === "opCancelGo" ||
      tap.type === "opResume" ||
      tap.type === "opReview" ||
      tap.type === "opReviewGo" ||
      tap.type === "addRest" ||
      // "Aplicar às regras abertas": what changed, in the toast.
      (tap.type === "prefsSet" && tap.field === "tz") ||
      // A TP/SL draw that did not land says so in the toast.
      tap.type === "tpsl" ||
      tap.type === "tpChip" ||
      tap.type === "slChip" ||
      tap.type === "tpReal" ||
      tap.type === "tpMore" ||
      tap.type === "tpTrail" ||
      tap.type === "trailChip" ||
      tap.type === "timeChip" ||
      tap.type === "tpSave" ||
      // "✅ Salvo", or why the rule could not be changed.
      tap.type === "followSave" ||
      // "🔁 Ativar Auto Grid": why the preview could not be read, or that
      // it is on.
      tap.type === "gridOnReview" ||
      tap.type === "gridOnGo" ||
      // The ladder's: its refusals, and a card of before it was rebuilt.
      tap.type === "ladder" ||
      tap.type === "ladderPause" ||
      tap.type === "ladderEnd" ||
      tap.type === "ladderEndGo" ||
      tap.type === "ladderOpen" ||
      // "Ainda lendo o histórico."
      tap.type === "performance" ||
      // A stale card's toggle: says the rule is still on.
      tap.type === "followOld";
    let answered = false;
    const ctx: MenuContext = {};
    const reply = async (text?: string) => {
      if (answered) return;
      answered = true;
      await bot.answer(query.id, text, aboutMenu(ctx));
    };
    bot.tapsInHand.set(chatId, (bot.tapsInHand.get(chatId) ?? 0) + 1);
    try {
      await bot.sweep();
      const refusal = await precheck(chatId, tap, wizard, ctx, messageId);
      if (refusal) {
        await reply(refusal);
        return;
      }
      bot.dropPrompt(chatId);
      if (!late) await reply();
      const toast = await bot.runMenu(
        chatId,
        tap.fresh ? undefined : messageId,
        tap,
        wizard,
        ctx,
        query.data || "",
      );
      await reply(
        toast ?? (tap.refresh ? refreshed(chatId, messageId) : undefined),
      );
    } catch (error) {
      // A 🔄 whose read failed leaves the message as it is: its numbers (with
      // their time) and its buttons are worth more than an error screen.
      if (tap.refresh && !refusalKind(error)) {
        logSwallowed("telegram-bot:refresh", error);
        await reply(NOT_READ);
        return;
      }
      await reply();
      await bot.show(
        chatId,
        tap.fresh ? undefined : messageId,
        errorScreen(error, withoutFast(query.data || "")),
      );
    } finally {
      const left = (bot.tapsInHand.get(chatId) ?? 1) - 1;
      if (left > 0) bot.tapsInHand.set(chatId, left);
      else bot.tapsInHand.delete(chatId);
    }
  }
  return {
    dualOf,
    menuCallback,
  };
}
