import { logSwallowed } from "./diagnostic-log";
import { gridName } from "./auto-grid-policy";
import { changeKeepList } from "./keep-list";
import {
  KEEP_FULL,
  KEEP_PROTECTED,
  KEEP_UNREADABLE_TOAST,
  keepToast,
  keepAlready,
  keepGridHeld,
  KEEP_CONFIRM,
  KEEP_CONFIRM_MS,
  KEEP_CONFIRM_GAP_MS,
  FEES_ABOVE_JUST_OFF,
  FEES_ABOVE_REARM_MS,
  feesAboveAlready,
  feesAboveToast,
  positionScreen,
  type MenuTap,
  FEES_IN_RANGE_SAME,
  FEES_IN_RANGE_REINVEST_FIRST,
  feesInRangeScreen,
  feesInRangeToast,
  feesInRangeReinvestToast,
} from "./telegram-menu";
import { FEES_IN_RANGE_CHOICES } from "./telegram-prefs";
import { dualRuleOf } from "./telegram-dual";
import {
  FEES_IN_RANGE_NOT_SOL,
  feesInRangeOf,
  feesInRangeOn,
} from "./fees-in-range";
import {
  keepSymbol,
  keepToken,
  releaseToken,
  sweepAlwaysProtected,
  type SweepKeepToken,
} from "./wallet-sweep";
import { SOL } from "./tokens";
import { usdcWorldState } from "./usdc-flag";
import { MENU_EXPIRED } from "./telegram-bot-texts";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";

type SwitchTap = Extract<
  MenuTap,
  {
    type:
      | "keep"
      | "feesAbove"
      | "feesInRange"
      | "feesInRangeSet"
      | "feesInRangeReinvest";
  }
>;

/** The switches of a position card: 🔒 Não vender / 🔓 Vender, taxas ao sair
 * por cima and 💸 Coletar na faixa. One tap of runMenu
 * (telegram-bot-menu.ts); resolves to a toast when the tap confirms itself. */
export async function runSwitchTap(
  run: MenuRun,
  tap: SwitchTap,
): Promise<string | void> {
  const { bot, chatId, messageId, render, ref, located } = run;
  const { feesAboveAsked, keepGuard, noteKeepGuard, keepReleasedAt } =
    run.guards;
  const { d } = bot;
  switch (tap.type) {
    case "keep": {
      // By mint, read from the position itself: the symbol only names it.
      const token = located!.position.pool[tap.side];
      // The list of this wallet, in its own record: the pairing only
      // says who may change it. Unreadable: nothing is changed.
      let listed: SweepKeepToken[];
      try {
        listed = await bot.keepOf(located!.wallet);
      } catch {
        return KEEP_UNREADABLE_TOAST;
      }
      // The token of an Auto Grid that still runs: marked until
      // that one ends, whichever card the tap comes from.
      if (!tap.on) {
        const grid = await bot.gridHolding(located!.wallet, token.mint);
        if (grid)
          return keepGridHeld(
            keepSymbol(token.symbol, token.mint),
            gridName(grid.grid),
          );
      }
      // The tap carries what it asks for: what is already so writes
      // nothing (a card drawn before another tap), and says so. A mint
      // protected for good is never in the list: refused as before.
      const already =
        !sweepAlwaysProtected(token.mint) &&
        listed.some((item) => item.mint === token.mint) === tap.on;
      const change = already
        ? ({ ok: false, reason: "already" } as const)
        : tap.on
          ? keepToken(listed, token)
          : releaseToken(listed, token.mint);
      if (!change.ok && !already)
        return change.reason === "full" ? KEEP_FULL : KEEP_PROTECTED;
      // "🔒 Não vender" stops every exit from selling the token: right
      // after "⚙️ Mais" was opened, or after the previous tap on this
      // section (KEEP_CONFIRM_MS), it takes a second tap (a tap meant for
      // the button that was there lands on it). "🔓 Vender" is never held.
      const guard =
        messageId === undefined
          ? undefined
          : keepGuard.get(`${chatId}:${messageId}`);
      // The confirming tap counts only if it is a tap of its own: at least
      // KEEP_CONFIRM_GAP_MS after the request, and KEEP_CONFIRM_MS after
      // the last "🔓 Vender" of this token (a triple tap on it never
      // marks it again).
      const releasedAt =
        keepReleasedAt.get(`${located!.wallet}:${token.mint}`) ?? -Infinity;
      const recentRelease = d.now() - releasedAt < KEEP_CONFIRM_MS;
      const askedFor = guard?.asked === token.mint;
      const confirmed =
        askedFor &&
        d.now() - (guard?.askedAt ?? d.now()) >= KEEP_CONFIRM_GAP_MS &&
        !recentRelease;
      if (
        change.ok &&
        tap.on &&
        (!guard ||
          d.now() - guard.drawnAt < KEEP_CONFIRM_MS ||
          recentRelease ||
          askedFor) &&
        !confirmed
      ) {
        // The first request's instant stays: asking again never resets it.
        noteKeepGuard(chatId, messageId, {
          mint: token.mint,
          at: askedFor ? (guard?.askedAt ?? d.now()) : d.now(),
        });
        void bot.audit(
          `Telegram: ${change.symbol} · toque para não vender não aplicado (confirmação)`,
          { mint: token.mint, kept: true, refused: KEEP_CONFIRM },
          "info",
          located!.wallet,
        );
        return KEEP_CONFIRM;
      }
      noteKeepGuard(chatId, messageId);
      let keep = change.ok ? change.list : listed;
      if (change.ok && !tap.on) {
        keepReleasedAt.set(`${located!.wallet}:${token.mint}`, d.now());
        while (keepReleasedAt.size > 200)
          keepReleasedAt.delete(keepReleasedAt.keys().next().value!);
      }
      if (change.ok) {
        // Atomic (changeKeepList): the same change on the list as it is
        // when written, never over a token another writer just added.
        const saved = await changeKeepList(
          located!.wallet,
          d.network(),
          (fresh) => {
            const again = tap.on
              ? keepToken(fresh, token)
              : releaseToken(fresh, token.mint);
            return again.ok ? again.list : undefined;
          },
          d.store,
        );
        // The card shows the list as written.
        keep = saved.tokens;
        // Filled by another writer between the read and the write: the
        // token was not marked, and the owner is told so.
        if (tap.on && !saved.tokens.some((t) => t.mint === token.mint))
          return KEEP_FULL;
        void bot.audit(
          `Telegram: ${change.symbol} ${tap.on ? "marcado para não vender" : "liberado para a varredura"}`,
          { mint: token.mint, kept: tap.on, tokens: saved.tokens.length },
          "info",
          located!.wallet,
        );
      }
      const [rules, blocking, marketCapUsd] = await Promise.all([
        bot.rulesFor(located!.wallet),
        bot.blockingOf(located!.wallet, located!.position.address),
        bot.capOf(located!.position.pool),
      ]);
      await render(
        positionScreen({
          index: located!.index,
          position: located!.position,
          rules,
          ref,
          marketCapUsd,
          keep,
          feesAbove: !!d.feesAbove,
          feesInRange: !!d.feesInRange,
          rebalanceNow: !!d.followers.rebalanceNow,
          exitSell: !!d.followers.exitSell,
          gridActivation: !!d.followers.gridActivation,
          nextFloor: !!d.floors,
          ...(usdcWorldState().sell ? { dollarSell: true } : {}),
          ...((await bot.fastOpenOn(located!.wallet)) ? { fast: true } : {}),
          section: "more",
          ...(blocking
            ? { blocking: await bot.commandRef(chatId, blocking.id) }
            : {}),
        }),
      );
      const symbol = keepSymbol(
        change.ok ? change.symbol : token.symbol,
        token.mint,
      );
      return change.ok
        ? keepToast(symbol, tap.on)
        : keepAlready(symbol, tap.on);
    }
    case "feesAbove": {
      if (!d.feesAbove) return MENU_EXPIRED;
      const { position, wallet: owner } = located!;
      if (tap.on && position.pool.y.mint !== SOL)
        return "Só para pools cotadas em SOL.";
      // The tap carries what it asks for ("on" or "off"), and the rule is
      // read now: a card drawn before another tap asks for what is already
      // so, and writes nothing. Unreadable, the tap is applied as asked
      // (an "off" is never refused for a read that failed).
      const live = await d.feesAbove.list(owner).then(
        (listed) => ({
          rule: listed.find(
            (rule) => rule.position === position.address && !rule.endedAt,
          ),
        }),
        () => undefined,
      );
      // Switched off by the owner moments ago: the card was redrawn with
      // "ligar" where "desligar" was, and a second tap lands on it. Only
      // this direction is held, only inside FEES_ABOVE_REARM_MS from his
      // off (read from the rule: a restart in between changes nothing),
      // and only once: the first such tap is answered "toque de novo se
      // quiser ligar" and remembered, and the next one is applied. What is
      // remembered is lost with the process, so after a restart the next
      // tap is the first again (the safe side).
      const offAt =
        live?.rule && !live.rule.enabled && live.rule.switched?.by === "owner"
          ? Date.parse(live.rule.switched.at)
          : NaN;
      const held = tap.on && Math.abs(d.now() - offAt) < FEES_ABOVE_REARM_MS;
      const asked = feesAboveAsked.get(position.address) === offAt;
      const refused =
        live && !!live.rule?.enabled === tap.on
          ? feesAboveAlready(tap.on)
          : held && !asked
            ? FEES_ABOVE_JUST_OFF
            : undefined;
      // Any other tap on the switch (an off, an on that is applied) ends
      // what was remembered.
      if (refused === FEES_ABOVE_JUST_OFF)
        feesAboveAsked.set(position.address, offAt);
      else feesAboveAsked.delete(position.address);
      while (feesAboveAsked.size > 200)
        feesAboveAsked.delete(feesAboveAsked.keys().next().value!);
      if (!refused)
        await d.feesAbove.set(
          owner,
          position.pool.address,
          position.address,
          tap.on,
        );
      // This position's rule only: the default of new openings is the
      // Ajustes setting, which a card never changes.
      void bot.audit(
        refused
          ? `Telegram: taxas ao sair por cima: toque para ${tap.on ? "ligar" : "desligar"} não aplicado`
          : `Telegram: taxas ao sair por cima ${tap.on ? "ligada" : "desligada"}`,
        {
          position: position.address,
          enabled: tap.on,
          ...(refused ? { refused } : {}),
        },
        "info",
        owner,
      );
      const [rules, blocking, marketCapUsd] = await Promise.all([
        bot.rulesFor(owner),
        bot.blockingOf(owner, position.address),
        bot.capOf(position.pool),
      ]);
      await render(
        positionScreen({
          index: located!.index,
          position,
          rules,
          ref,
          marketCapUsd,
          keep: await bot
            .keepOf(located!.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:runMenu#3", error), null),
            ),
          feesAbove: true,
          feesInRange: !!d.feesInRange,
          gridActivation: !!d.followers.gridActivation,
          ...(usdcWorldState().sell ? { dollarSell: true } : {}),
          ...((await bot.fastOpenOn(located!.wallet)) ? { fast: true } : {}),
          // The section the switch is in: "💸 Taxas" for an Auto Grid dual
          // (only to switch it off), "🤖 Automações" for any other.
          section: dualRuleOf(rules, position.address) ? "fees" : "auto",
          ...(blocking
            ? { blocking: await bot.commandRef(chatId, blocking.id) }
            : {}),
        }),
      );
      return refused ?? feesAboveToast(tap.on);
    }
    case "feesInRange":
    case "feesInRangeSet":
    case "feesInRangeReinvest": {
      // "💸 Coletar na faixa" (fees-in-range.ts): its own screen.
      const inRange = d.feesInRange;
      if (!inRange || !d.feesAbove) return MENU_EXPIRED;
      if (!located) return void (await render(goneScreen()));
      const { position, wallet: owner } = located;
      const draw = async () =>
        render(
          feesInRangeScreen({
            position,
            ref,
            rules: await bot.rulesFor(owner),
            // Unreadable: the screen says so and no chip is accepted.
            estimate: await inRange
              .estimate(owner, position)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:draw", error),
                  undefined
                ),
              ),
          }),
        );
      if (tap.type === "feesInRange") return void (await draw());
      if (tap.type === "feesInRangeReinvest") {
        const rule = (await bot.rulesFor(owner)).feesAbove?.find(
          (r) => r.position === position.address && feesInRangeOn(r),
        );
        if (!rule) return FEES_IN_RANGE_REINVEST_FIRST;
        if ((rule.inRange?.reinvest === true) === tap.on)
          return FEES_IN_RANGE_SAME;
        try {
          await inRange.set(owner, position, rule.inRange!.minSol, tap.on);
        } catch (error) {
          return error instanceof Error && error.message
            ? error.message
            : "Não foi possível mudar: nada mudou.";
        }
        void bot.audit(
          `Telegram: coleta na faixa ${tap.on ? "reinvestindo" : "vendendo"}`,
          { position: position.address, reinvest: tap.on },
          "info",
          owner,
        );
        await draw();
        return feesInRangeReinvestToast(tap.on);
      }
      const minSol =
        tap.index === null ? null : FEES_IN_RANGE_CHOICES[tap.index];
      if (minSol && position.pool.y.mint !== SOL) return FEES_IN_RANGE_NOT_SOL;
      // The tap says what it asks for: what is already so writes nothing.
      const current = feesInRangeOf(
        (await bot.rulesFor(owner)).feesAbove,
        position.address,
      );
      if ((current ?? null) === minSol) return FEES_IN_RANGE_SAME;
      try {
        await inRange.set(owner, position, minSol);
      } catch (error) {
        // Below the minimum for this position's cost, or no estimate:
        // nothing changed, and the toast says why.
        return error instanceof Error && error.message
          ? error.message
          : "Não foi possível mudar: nada mudou.";
      }
      void bot.audit(
        `Telegram: coleta na faixa ${minSol ? `a partir de ${minSol} SOL` : "desligada"}`,
        { position: position.address, minSol },
        "info",
        owner,
      );
      await draw();
      return feesInRangeToast(minSol);
    }
  }
}
