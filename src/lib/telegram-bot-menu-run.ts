import { menuData, textScreen, type Screen } from "./telegram-menu";
import type {
  Wizard,
  MenuTarget,
  Located,
  MenuContext,
} from "./telegram-bot-types";
import { GONE } from "./telegram-bot-texts";
import type { BotContext } from "./telegram-bot-context";

/** What one tap of runMenu (telegram-bot-menu.ts) hands its handlers
 * (telegram-bot-menu-*.ts): the tap's message and context, and the values
 * runMenu worked out from it before dispatching. Built per tap. */
export type MenuRun = {
  bot: BotContext;
  chatId: number;
  messageId: number | undefined;
  wizard: Wizard | undefined;
  ctx: MenuContext;
  /** The tap's data without the ⚡ mark (withoutFast). */
  data: string;
  /** Draws a screen in the tap's message (bot.show), and points the
   * wizard's typed answers at it. */
  render: (screen: Screen) => ReturnType<BotContext["show"]>;
  ref: string;
  fast: boolean;
  atPosition: MenuTarget;
  located: Located | undefined;
  guards: MenuGuards;
};

/** The double-tap guards of createBotMenu: kept for the life of the bot
 * (never per tap), shared by every tap. */
export type MenuGuards = {
  feesAboveAsked: Map<string, number>;
  dualOffAt: Map<string, { at: number; asked?: true }>;
  keepGuard: Map<string, { drawnAt: number; asked?: string; askedAt?: number }>;
  noteKeepGuard: (
    chatId: number,
    messageId: number | undefined,
    asked?: { mint: string; at: number },
  ) => void;
  keepReleasedAt: Map<string, number>;
};

export const goneScreen = () =>
  textScreen(GONE, [
    [
      { text: "⬅ Pools", callback_data: menuData.pools() },
      { text: "🏠 Menu", callback_data: menuData.home() },
    ],
  ]);
