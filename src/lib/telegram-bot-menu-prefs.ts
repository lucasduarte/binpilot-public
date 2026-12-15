import { logSwallowed } from "./diagnostic-log";
import { gridName } from "./auto-grid-policy";
import { changeKeepList, resetKeepList } from "./keep-list";
import { readVolumeAlert, saveVolumeAlert } from "./volume-alert";
import {
  KEEP_PROTECTED,
  KEEP_UNREADABLE_TOAST,
  keepToast,
  keepGridHeld,
  keepResetToast,
  applyPrefsChip,
  applyVolumeAlertChip,
  isVolumeAlertField,
  applyOpeningChip,
  prefsSectionOf,
  type MenuTap,
} from "./telegram-menu";
import { tpslExitFee } from "./telegram-prefs";
import { releaseToken, type SweepKeepToken } from "./wallet-sweep";
import {
  TELEGRAM_MENU_TTL_MS,
  LOCKED,
  MENU_EXPIRED,
  TPSL_FEE_QUESTION,
  NO_WALLET,
} from "./telegram-bot-texts";
import type { MenuRun } from "./telegram-bot-menu-run";

type PrefsTap = Extract<
  MenuTap,
  { type: "prefs" | "prefsSet" | "keepRemove" | "keepReset" }
>;

/** Ajustes: its sections, its chips, and the list of tokens marked to keep.
 * One tap of runMenu (telegram-bot-menu.ts); resolves to a toast when the tap
 * confirms itself. */
export async function runPrefsTap(
  run: MenuRun,
  tap: PrefsTap,
): Promise<string | void> {
  const { bot, chatId, messageId, render } = run;
  const { d } = bot;
  switch (tap.type) {
    case "prefs":
      await render(
        bot.prefsView(
          await bot.prefsOf(),
          tap.section,
          await bot.keepShown(),
          await bot.volumeShown(),
          await bot.openingShown(),
        ),
      );
      return;
    case "prefsSet": {
      if (isVolumeAlertField(tap.field)) {
        // The wallet's record, not the owner's preferences.
        const wallet = d.wallet();
        if (!wallet) return NO_WALLET;
        const volume = await saveVolumeAlert(
          wallet,
          applyVolumeAlertChip(
            await readVolumeAlert(wallet, d.store),
            tap.field,
            tap.index,
          ),
          d.store,
        );
        await render(
          bot.prefsView(
            await bot.prefsOf(),
            "d",
            await bot.keepShown(),
            volume,
            await bot.openingShown(),
          ),
        );
        return;
      }
      if (
        tap.field === "ox" ||
        tap.field === "or" ||
        tap.field === "oq" ||
        tap.field === "om" ||
        tap.field === "et" ||
        tap.field === "ef" ||
        tap.field === "ea" ||
        tap.field === "eh" ||
        tap.field === "eu"
      ) {
        // The wallet's own record, which the panel edits as well.
        const wallet = d.wallet();
        if (!wallet) return NO_WALLET;
        if (!d.openingSettings) return MENU_EXPIRED;
        const saved = await d.openingSettings.save(
          wallet,
          applyOpeningChip(
            await d.openingSettings.get(wallet),
            tap.field,
            tap.index,
          ),
        );
        await render(
          bot.prefsView(
            await bot.prefsOf(),
            prefsSectionOf(tap.field),
            await bot.keepShown(),
            await bot.volumeShown(),
            saved,
          ),
        );
        return;
      }
      if (tap.field === "ty") {
        await bot.askFor(
          chatId,
          {
            kind: "tpslFee",
            expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
            card: messageId,
          },
          TPSL_FEE_QUESTION,
          "0.0005",
        );
        return;
      }
      if (tap.field === "tz") {
        const engine = d.vault();
        if (!engine) return LOCKED;
        return bot.applyTpslFee(
          engine.wallet,
          engine.grant,
          tpslExitFee(await bot.prefsOf()),
        );
      }
      const next = applyPrefsChip(await bot.prefsOf(), tap.field, tap.index);
      await bot.savePrefsOf(next);
      await render(
        bot.prefsView(
          next,
          prefsSectionOf(tap.field),
          await bot.keepShown(),
          await bot.volumeShown(),
          await bot.openingShown(),
        ),
      );
      return;
    }
    case "keepRemove": {
      const prefs = await bot.prefsOf();
      const wallet = d.wallet();
      if (!wallet) return NO_WALLET;
      let listed: SweepKeepToken[];
      try {
        listed = await bot.keepOf(wallet);
      } catch {
        await render(bot.prefsView(prefs, "v", null));
        return KEEP_UNREADABLE_TOAST;
      }
      const change = releaseToken(listed, tap.mint);
      if (!change.ok) {
        await render(bot.prefsView(prefs, "v", listed));
        return change.reason === "protected"
          ? KEEP_PROTECTED
          : "Esse token já não estava marcado.";
      }
      // An Auto Grid that still runs keeps its token marked.
      const grid = await bot.gridHolding(wallet, tap.mint);
      if (grid) {
        await render(bot.prefsView(prefs, "v", listed));
        return keepGridHeld(change.symbol, gridName(grid.grid));
      }
      const saved = await changeKeepList(
        wallet,
        d.network(),
        (fresh) => {
          const again = releaseToken(fresh, tap.mint);
          return again.ok ? again.list : undefined;
        },
        d.store,
      );
      void bot.audit(
        `Telegram: ${change.symbol} liberado para a varredura`,
        { mint: tap.mint, kept: false, tokens: saved.tokens.length },
        "info",
        wallet,
      );
      await render(bot.prefsView(prefs, "v", saved.tokens));
      return keepToast(change.symbol, false);
    }
    case "keepReset": {
      // Only the way out of a list that cannot be read: a list that
      // reads is changed token by token, never emptied by one tap.
      const prefs = await bot.prefsOf();
      const wallet = d.wallet();
      if (!wallet) return NO_WALLET;
      const readable = await bot
        .keepOf(wallet)
        .catch(
          (error) => (logSwallowed("telegram-bot:runMenu#4", error), null),
        );
      if (readable) {
        await render(bot.prefsView(prefs, "v", readable));
        return "A lista está legível: nada foi apagado.";
      }
      // It starts over with the token of each live Auto Grid.
      const kept = await resetKeepList(
        wallet,
        d.network(),
        d.store,
        d.followers.list,
      );
      void bot.audit(
        "Telegram: lista de tokens marcados para não vender refeita (estava ilegível)",
        { tokens: kept.length },
        "warning",
        wallet,
      );
      await render(bot.prefsView(prefs, "v", kept));
      return keepResetToast(kept.length);
    }
  }
}
