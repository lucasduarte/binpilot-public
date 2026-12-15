import { logSwallowed } from "./diagnostic-log";
import { entrySuggestion, type StoredEntry } from "./position-entry";
import {
  readEntryBook,
  setPositionEntry,
  type EntryStore,
} from "./position-entry-store";
import { entryScreen, entrySavedToast, type MenuTap } from "./telegram-menu";
import { TELEGRAM_MENU_TTL_MS } from "./telegram-bot-texts";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";
import type { BotContext } from "./telegram-bot-context";
import type { Located } from "./telegram-bot-types";

type EntryTap = Extract<
  MenuTap,
  { type: "entry" | "entryType" | "entryClear" | "entrySuggest" }
>;

/** The bot's store as the entries' store (one record per wallet). */
export const entryStoreOf = (bot: BotContext): EntryStore => bot.d.store;

/** The "💵 Entrada" screen of `located`, read now. */
export async function entryView(
  bot: BotContext,
  located: Located,
  ref: string,
) {
  const { position, wallet } = located;
  const [book, operations] = await Promise.all([
    readEntryBook(wallet, entryStoreOf(bot)),
    bot.d
      .operations(wallet)
      .catch((error) => (logSwallowed("telegram-bot:entryView", error), [])),
  ]);
  return entryScreen({
    position,
    ref,
    entry: book.entries[position.address] ?? null,
    suggestion: entrySuggestion(position, operations),
  });
}

/** Saves (or clears) the entry, audits it and redraws the screen from a
 * fresh read (the PnL on it is the new one). */
export async function saveEntry(
  bot: BotContext,
  located: Located,
  ref: string,
  value: { amount: string; currency: "usd" | "sol" } | null,
  draw: (screen: Awaited<ReturnType<typeof entryView>>) => Promise<unknown>,
): Promise<StoredEntry | null> {
  const { position, wallet } = located;
  const saved = await setPositionEntry(
    wallet,
    position.address,
    value ? { ...value, pool: position.pool.address } : null,
    entryStoreOf(bot),
  );
  void bot.audit(
    `Telegram: Entrada ${saved ? `${saved.amount} ${saved.currency.toUpperCase()}` : "limpa"}`,
    { position: position.address, entry: saved },
    "info",
    wallet,
  );
  const fresh =
    (await bot.readPositions(wallet)).find(
      (p) => p.address === position.address,
    ) ?? position;
  await draw(await entryView(bot, { ...located, position: fresh }, ref));
  return saved;
}

/** "💵 Entrada" of a position (in ⚙️ Mais): its screen, the typed amount in
 * US$ or SOL, the suggestion and clearing it. Display only: no automation
 * reads it. One tap of runMenu (telegram-bot-menu.ts). */
export async function runEntryTap(
  run: MenuRun,
  tap: EntryTap,
): Promise<string | void> {
  const { bot, chatId, messageId, render, ref, located } = run;
  if (!located) return void (await render(goneScreen()));
  switch (tap.type) {
    case "entry":
      bot.noteFreshScreen(
        chatId,
        await render(await entryView(bot, located, ref)),
      );
      return;
    case "entryType":
      await bot.askFor(
        chatId,
        {
          kind: "entry",
          address: located.position.address,
          ref,
          currency: tap.currency,
          expiresAt: bot.d.now() + TELEGRAM_MENU_TTL_MS,
          card: messageId,
        },
        tap.currency === "usd"
          ? "Entrada em US$ (ex.: <code>2000</code>):"
          : "Entrada em SOL (ex.: <code>12.5</code>):",
        tap.currency === "usd" ? "Valor em US$" : "Valor em SOL",
      );
      return;
    case "entryClear":
      return entrySavedToast(await saveEntry(bot, located, ref, null, render));
    case "entrySuggest": {
      const operations = await bot.d.operations(located.wallet);
      const suggestion = entrySuggestion(located.position, operations);
      if (!suggestion) return "Sem sugestão para esta posição agora.";
      return entrySavedToast(
        await saveEntry(
          bot,
          located,
          ref,
          { amount: suggestion.amount, currency: suggestion.currency },
          render,
        ),
      );
    }
  }
}
