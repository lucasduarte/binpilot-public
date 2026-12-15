import { logSwallowed } from "./diagnostic-log";
import {
  escapeHtml,
  operationSettled,
  progressText,
  quote,
  resultMessage,
  userErrorText,
} from "./telegram-format";
import {
  menuData,
  menuOnly,
  operationCancellable,
  operationPartlyDone,
  operationResumable,
  operationReviewable,
  operationsScreen,
  operationsView,
  resolveConfirmScreen,
  ARMING_MARK,
  textScreen,
  type MenuTap,
  type OperationButtons,
} from "./telegram-menu";
import { readCommands, type TelegramFollowUp } from "./telegram-store";
import { followerRecordFresh } from "./opening-reanchor";
import type { MenuTarget } from "./telegram-bot-types";
import {
  FOLLOWER_REDOES_TOAST,
  PREPARING,
  NO_WALLET,
} from "./telegram-bot-texts";
import {
  resultHead,
  operationLabel,
  operationEmoji,
} from "./telegram-bot-lines";
import type { MenuRun } from "./telegram-bot-menu-run";

type OpsTap = Extract<
  MenuTap,
  {
    type:
      | "ops"
      | "opDetail"
      | "opCancel"
      | "opCancelGo"
      | "opResume"
      | "opReview"
      | "opReviewGo"
      | "opStatus"
      | "retry"
      | "slippage"
      | "undo";
  }
>;

/** Operations: the list, one operation's detail, cancel, resume, review,
 * follow-up status, retry, slippage and undo. One tap of runMenu
 * (telegram-bot-menu.ts); resolves to a toast when the tap confirms itself. */
export async function runOpsTap(
  run: MenuRun,
  tap: OpsTap,
): Promise<string | void> {
  const { bot, chatId, messageId, ctx, data, render, ref } = run;
  const { d } = bot;
  switch (tap.type) {
    case "ops": {
      const wallet = d.wallet();
      if (!wallet) return void (await render(textScreen(NO_WALLET)));
      const [operations, commands] = await Promise.all([
        d.operations(wallet),
        readCommands(d.store),
      ]);
      const view = operationsView(operations, d.now(), tap.page);
      const buttons = new Map<string, OperationButtons>();
      for (const op of [...view.attention, ...view.history])
        buttons.set(
          op.id,
          await bot.operationButtons(chatId, op, undefined, commands),
        );
      await render(
        operationsScreen({
          operations,
          now: d.now(),
          network: d.network(),
          page: view.page,
          buttons: (op) => buttons.get(op.id)!,
        }),
      );
      return;
    }
    case "opDetail":
      await render(await bot.operationDetail(chatId, ctx.command!));
      return;
    case "opCancel":
    case "opCancelGo": {
      const found = ctx.command!;
      const op = await d.getOperation(found.id, found.wallet);
      if (!op) return "Operação não encontrada.";
      const busy = bot.executingHere(op);
      if (busy) return busy.slice(0, 190);
      // The follower is redoing what the price refused: nothing for the
      // owner to resolve, and resolving would only pause the follower.
      // Only while it is fresh: a follower that has not taken it in two
      // minutes is not going to (a missing or invalid stamp counts as old),
      // and the owner may resolve it.
      if (
        !op.cancelledAt &&
        followerRecordFresh(op, d.now()) &&
        (await d.followerRedoes?.(op).catch(() => false))
      ) {
        await render(await bot.operationDetail(chatId, found));
        return FOLLOWER_REDOES_TOAST;
      }
      // Closed by the bot itself when the price moved: said as it is,
      // with how the opening stands now.
      const replaced = await bot
        .replacedOpening(chatId, op, found)
        .catch(
          (error) => (logSwallowed("telegram-bot:runMenu#1", error), undefined),
        );
      if (replaced) {
        await render(replaced.screen);
        return replaced.replaced
          ? "Nada a resolver: esta tentativa foi substituída."
          : "Nada a resolver: esta tentativa foi encerrada e nada foi depositado.";
      }
      let toast =
        op.cancelledAt || op.status === "cancelled"
          ? "Já resolvida: esta operação foi cancelada."
          : "Não dá para cancelar: uma assinatura ainda pode confirmar.";
      // Part of it went through (a confirmed step, a block of a reshape
      // in blocks): cancelling leaves the rest undone for good, so the
      // first tap only says what that means.
      if (
        tap.type === "opCancel" &&
        operationCancellable(op) &&
        operationPartlyDone(op)
      ) {
        await render(
          resolveConfirmScreen({
            label: found.label ?? operationLabel(op),
            op,
            ref,
            resumable: operationResumable(op),
          }),
        );
        return;
      }
      if (operationCancellable(op)) {
        // The engine proves on the record it replaces that nothing of it
        // (nor of a Zap Out's conversion swaps) can still land, and gives
        // back the automations its plan paused; else it says why.
        const after = await d.cancelIdle(op.id, found.wallet).catch((error) => {
          toast = userErrorText(error, [bot.currentToken]).slice(0, 190);
          return null;
        });
        if (after?.cancelledAt) {
          // A review of it left open in this chat can no longer execute.
          for (const entry of [...bot.pending.values()])
            if (entry.kind === "operation" && entry.opId === op.id)
              bot.pending.delete(entry.nonce);
          void bot.audit(
            `Telegram: ${found.label ?? operationLabel(op)} cancelada`,
            { operation: op.id, position: op.input.position },
            "info",
            found.wallet,
          );
          toast = "Cancelada.";
          // Part of it had gone through: say how the position stands now.
          if (operationPartlyDone(after)) {
            const view = await bot.resolvedView(after, found, chatId);
            await render(view);
            return view.text.includes(ARMING_MARK)
              ? "Pendência resolvida. As automações pedidas estão sendo ligadas sobre a posição parcial."
              : "Pendência resolvida.";
          }
        }
      }
      await render(await bot.operationDetail(chatId, found));
      return toast;
    }
    case "opResume": {
      const found = ctx.command!;
      const op = await d.getOperation(found.id, found.wallet);
      if (!op || !operationResumable(op)) return "Nada a retomar.";
      const busy = bot.busyFor(op.input.position);
      if (busy) return busy.slice(0, 190);
      await bot.reviewResumeOperation(chatId, messageId, op, found);
      return;
    }
    case "opReview":
    case "opReviewGo": {
      const found = ctx.command!;
      const op = await d.getOperation(found.id, found.wallet);
      if (!op || !operationReviewable(op)) return "Nada a revisar.";
      if (!d.reviewRemainingExit) return "Indisponível neste engine.";
      const busy = bot.executingHere(op);
      if (busy) return busy.slice(0, 190);
      // A sale the TP/SL owns is only taken over on a second, explicit tap.
      if (op.input.exitRuleId && tap.type === "opReview") {
        await render(
          textScreen(
            [
              `<b>💱 Revisar conversões · ${escapeHtml(found.label ?? operationLabel(op))}</b>`,
              quote([
                "⚠️ Esta venda é do TP/SL. Assumir desativa o TP/SL desta posição.",
                "Pede uma cotação nova no preço atual. Nada é vendido agora.",
              ]),
            ].join("\n"),
            [
              [
                {
                  text: "✅ Assumir e cotar",
                  callback_data: menuData.opReviewGo(ref),
                },
                {
                  text: "🔎 Ver operação",
                  callback_data: menuData.opDetail(ref),
                },
              ],
              ...menuOnly(),
            ],
          ),
        );
        return;
      }
      await bot.reviewRemaining(chatId, messageId, op, found, ref);
      return;
    }
    case "opStatus": {
      const found = ctx.command!;
      const op = await d.getOperation(found.id, found.wallet);
      if (!op)
        return void (await render(
          textScreen("Operação não encontrada.", menuOnly()),
        ));
      const record: TelegramFollowUp = {
        opId: op.id,
        chatId,
        messageId: messageId ?? 0,
        wallet: found.wallet,
        label: found.label ?? operationLabel(op),
        emoji: found.emoji ?? operationEmoji(op),
        startedAt:
          Date.parse(op.metrics?.workflowStartedAt || op.createdAt) || d.now(),
        ...(op.input.position ? { position: op.input.position } : {}),
        commandId: found.id,
      };
      const settled = operationSettled(op);
      await render({
        text: settled
          ? resultMessage(
              op,
              record.label,
              d.network(),
              d.now() - record.startedAt,
              false,
              record.emoji,
              await bot.resultExtras(op, record),
            )
          : `${resultHead(record)}\n${progressText(op)}`,
        keyboard: await bot.resultButtons(op, record, settled),
      });
      return;
    }
    case "retry": {
      const command = ctx.command!.command!;
      const target: MenuTarget = { messageId, back: menuOnly(), retry: data };
      if (command.name === "bulk")
        await bot.writeBulk(chatId, command.mode, target, command.positions);
      else if (command.name === "sweep") {
        const busy = bot.sweepStarts();
        if (busy) return busy;
        bot.track(bot.writeWalletSweep(chatId, target));
      } else if (command.name === "resume")
        await bot.reviewResume(chatId, target);
      else if (command.name === "resumeRules")
        await bot.reviewResumeRules(chatId, target);
      else await bot.writeCommand(chatId, command, target);
      return;
    }
    case "slippage":
      await bot.reviewSlippage(chatId, messageId, ctx.command!.id, data);
      return;
    case "undo": {
      const engine = d.vault()!;
      return await ctx.undo!.run(
        engine.grant,
        messageId ?? (await render(textScreen(PREPARING, []))),
      );
    }
  }
}
