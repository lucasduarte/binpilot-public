import {
  positionBack,
  selectionBelowCost,
  selectionTimeDue,
  timeExitWith,
  trailingWith,
  type MenuTap,
} from "./telegram-menu";
import { exitRuleBase } from "./telegram-format";
import {
  TELEGRAM_MENU_TTL_MS,
  TPSL_CARD_LOST,
  TPSL_NOT_DRAWN,
} from "./telegram-bot-texts";
import { byAddress, aboutMenu } from "./telegram-bot-lines";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";

const tpDrawToast = (drawn: "shown" | "reverted" | "lost") =>
  drawn === "shown"
    ? undefined
    : drawn === "reverted"
      ? TPSL_NOT_DRAWN
      : TPSL_CARD_LOST;

type TpslTap = Extract<
  MenuTap,
  {
    type:
      | "tpsl"
      | "tpChip"
      | "slChip"
      | "tpReal"
      | "tpMore"
      | "tpTrail"
      | "trailChip"
      | "timeChip"
      | "tpTrailType"
      | "tpType"
      | "tpOff"
      | "tpSave";
  }
>;

/** The TP/SL screen: its chips, trailing, typed values, off and save. One tap
 * of runMenu (telegram-bot-menu.ts); resolves to a toast when the tap
 * confirms itself. */
export async function runTpslTap(
  run: MenuRun,
  tap: TpslTap,
): Promise<string | void> {
  const { bot, chatId, messageId, ctx, render, ref, atPosition, located } = run;
  const { d } = bot;
  switch (tap.type) {
    case "tpsl": {
      if (!located) return void (await render(goneScreen()));
      await bot.tpslView(chatId, located, ref);
      // Only the card this draw lands in acts on the new state.
      if (
        (await bot.drawTp(
          chatId,
          bot.tpStates.get(chatId)!,
          messageId,
          undefined,
          aboutMenu(ctx),
        )) !== "shown"
      )
        return "Não foi possível abrir o TP/SL. Tente de novo.";
      return;
    }
    case "tpChip":
    case "slChip": {
      const state = ctx.tp!;
      const before = {
        selection: { ...state.selection },
        confirmBelowCost: state.confirmBelowCost,
      };
      const revert = () => Object.assign(state, before);
      // Tapping the chosen chip again clears it.
      if (tap.type === "tpChip")
        state.selection.takeProfitPercent =
          state.selection.takeProfitPercent === tap.value
            ? undefined
            : tap.value;
      else
        state.selection.stopLossPercent =
          tap.value === null || state.selection.stopLossPercent === tap.value
            ? undefined
            : tap.value;
      state.confirmBelowCost = false;
      return tpDrawToast(
        await bot.drawTp(chatId, state, messageId, revert, aboutMenu(ctx)),
      );
    }
    case "tpReal": {
      const state = ctx.tp!;
      const before = {
        selection: { ...state.selection },
        confirmBelowCost: state.confirmBelowCost,
      };
      state.selection.realizablePnl = !state.selection.realizablePnl;
      state.confirmBelowCost = false;
      return tpDrawToast(
        await bot.drawTp(
          chatId,
          state,
          messageId,
          () => Object.assign(state, before),
          aboutMenu(ctx),
        ),
      );
    }
    case "tpMore": {
      const state = ctx.tp!;
      state.more = true;
      return tpDrawToast(
        await bot.drawTp(
          chatId,
          state,
          messageId,
          () => {
            state.more = false;
          },
          aboutMenu(ctx),
        ),
      );
    }
    case "tpTrail":
    case "trailChip": {
      const state = ctx.tp!;
      const before = {
        selection: { ...state.selection },
        confirmBelowCost: state.confirmBelowCost,
        trailingMemo: state.trailingMemo,
      };
      const current = state.selection.trailing;
      if (tap.type === "trailChip")
        state.selection.trailing = trailingWith(current!, tap.field, tap.value);
      else if (current) {
        // Off: its numbers come back if he switches it on again here.
        state.trailingMemo = current;
        state.selection.trailing = null;
      } else state.selection.trailing = { ...state.trailingMemo };
      state.confirmBelowCost = false;
      return tpDrawToast(
        await bot.drawTp(
          chatId,
          state,
          messageId,
          () => Object.assign(state, before),
          aboutMenu(ctx),
        ),
      );
    }
    case "timeChip": {
      const state = ctx.tp!;
      const before = {
        selection: { ...state.selection },
        confirmBelowCost: state.confirmBelowCost,
      };
      // Switched on again here: the numbers the rule has, when it has them.
      const base = exitRuleBase(state.rule)?.config;
      state.selection = timeExitWith(state.selection, tap.field, tap.value, {
        ...(base?.outOfRange
          ? {
              outOfRange: {
                minutes: base.outOfRange.minutes,
                downsideOnly: !!base.outOfRange.downsideOnly,
              },
            }
          : {}),
        ...(base?.maxAgeHours !== undefined
          ? { maxAgeHours: base.maxAgeHours }
          : {}),
      });
      state.confirmBelowCost = false;
      return tpDrawToast(
        await bot.drawTp(
          chatId,
          state,
          messageId,
          () => Object.assign(state, before),
          aboutMenu(ctx),
        ),
      );
    }
    case "tpTrailType":
      await bot.askFor(
        chatId,
        {
          kind: "trail",
          address: ctx.tp!.address,
          expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
          card: messageId,
        },
        "Digite o trailing em %: quando liga, quanto do pico devolve e a trava de lucro mínimo, ex.: <code>8 30 3</code> (use - para ficar sem trava).",
        "8 30 3",
      );
      return;
    case "tpType":
      await bot.askFor(
        chatId,
        {
          kind: "tpsl",
          address: ctx.tp!.address,
          expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
          card: messageId,
        },
        "Digite TP e SL em %, ex.: <code>30 15</code> (use - para pular).",
        "30 15",
      );
      return;
    case "tpOff":
      await bot.writeCommand(
        chatId,
        {
          name: "tpsl",
          position: byAddress(located!.position.address),
          off: true,
        },
        atPosition,
      );
      return;
    case "tpSave": {
      // A stop loss at or under the exit cost: the first tap shows what
      // it means, the second one is the confirmation.
      const state = ctx.tp!;
      // An exit by time already due would close the position at once: the
      // card stays, with its ⛔ line, and the toast says why.
      const due = selectionTimeDue({ ...state, now: d.now() });
      if (due) return due.slice(0, 190);
      const belowCost = selectionBelowCost(state);
      if (belowCost && !state.confirmBelowCost) {
        // The next tap confirms what this draw shows: only if it shows.
        state.confirmBelowCost = true;
        return tpDrawToast(
          await bot.drawTp(
            chatId,
            state,
            messageId,
            () => (state.confirmBelowCost = false),
            aboutMenu(ctx),
          ),
        );
      }
      await bot.writeCommand(
        chatId,
        {
          name: "tpsl",
          position: byAddress(ctx.tp!.address),
          off: false,
          ...ctx.tp!.selection,
          ...(belowCost ? { stopBelowCostConfirmed: true } : {}),
        },
        { ...atPosition, back: positionBack(ctx.tp!.ref) },
      );
      return;
    }
  }
}
