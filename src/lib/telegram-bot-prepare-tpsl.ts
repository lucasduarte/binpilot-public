import { isExitActive } from "./rule-state";
import { logSwallowed } from "./diagnostic-log";
import type { WriteCommand } from "./telegram-commands";
import {
  exitExtras,
  exitLabel,
  exitRuleBase,
  exitUnitLabel,
  tpslText,
  userErrorText,
} from "./telegram-format";
import {
  appliedScreen,
  selectionBelowCost,
  selectionText,
  selectionTrailingLines,
} from "./telegram-menu";
import { tpslExitFee } from "./telegram-prefs";
import { trailingText } from "./telegram-trailing";
import { timeExitDue, timeExitLines } from "./telegram-time-exits";
import { worldOf } from "./portfolio-world";
import { formatNumber } from "./display-format";
import { realizableLoadNote } from "./realizable-pnl";
import type { ExitTriggerConfig, PositionExitRule } from "./types";
import { UserError } from "./telegram-bot-types";
import {
  telegramExitConfig,
  realizableStart,
  trailingStart,
  stableJson,
  undoBlocked,
} from "./telegram-bot-lines";
import type { Prepared, PreparePosition } from "./telegram-bot-prepare-run";
import {
  prepareTpLadder,
  prepareTpslLevels,
} from "./telegram-bot-prepare-levels";

/** TP/SL saved or switched off in the Telegram bot (telegram-bot-prepare.ts). */

/** TP/SL: no capital moves, applied directly with an undo. */
export async function prepareTpsl(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "tpsl" }>,
): Promise<Prepared> {
  // The levels (`/tpsl <n> mc …`) keep everything else of the rule.
  if (command.levels !== undefined) return prepareTpslLevels(run, command);
  // The TP em escada (`/tpsl <n> escada …`) is a rule of its own.
  if (command.ladder !== undefined) return prepareTpLadder(run, command);
  const { bot, chatId, wallet, grant, prefs, position, pair, registerUndo } =
    run;
  const { d } = bot;
  // tpsl: no capital moves, applied directly with an undo.
  const ref = await bot.positionRef(chatId, position.address);
  // Switching off never depends on reading the rule first: with the
  // rules unreadable it is still asked of the engine (no "Desfazer",
  // there is nothing read to go back to). Saving does depend on it: it
  // builds on the stored rule.
  const listed = await d.exits.list(wallet).catch((error) => {
    if (!command.off) throw error;
    return undefined;
  });
  if (!listed) {
    await d.exits.disable(wallet, position.address);
    void bot.audit(
      `Telegram: TP/SL off ${pair}`,
      { position: position.address },
      "info",
      wallet,
    );
    return {
      applied: appliedScreen({
        title: `TP/SL ${pair}`,
        emoji: "🎯",
        lines: ["✅ TP/SL desligado."],
        notes: [
          "Não consegui ler a regra antes de desligar: sem Desfazer desta vez.",
        ],
        ref,
      }),
    };
  }
  const rule = listed.find((r) => r.position === position.address);
  const restore = isExitActive(rule) ? structuredClone(rule!.config) : null;
  const undoTo = async (grant: string) => {
    if (restore)
      await d.exits.configure(
        wallet,
        grant,
        position.pool.address,
        position.address,
        restore,
      );
    // A trigger that fires after the check below still wins: the switch
    // off is refused in the same compare-and-swap (configure refuses too).
    else await d.exits.disable(wallet, position.address, { onlyIdle: true });
  };
  /** Undo only the rule the bot left (same config, that state, nothing
   * fired): an exit already running is never stopped by it. Otherwise
   * the card says why and the toast repeats it. */
  const guardedUndo = (
    expected: { config: ExitTriggerConfig; state: PositionExitRule["state"] },
    done: string,
  ) =>
    registerUndo(chatId, async (grant, messageId) => {
      const now = (await d.exits.list(wallet)).find(
        (r) => r.position === position.address,
      );
      const intact =
        !!now &&
        now.state === expected.state &&
        !now.pendingOperation &&
        !now.trigger &&
        stableJson(now.config) === stableJson(expected.config);
      const lines = [intact ? done : undoBlocked(now)];
      if (intact)
        try {
          await undoTo(grant);
        } catch (error) {
          const reason = userErrorText(error, [bot.currentToken]);
          await bot.show(
            chatId,
            messageId,
            appliedScreen({
              title: `TP/SL ${pair}`,
              emoji: "🎯",
              lines: [`❌ ${reason}`],
              ref,
            }),
          );
          return reason.slice(0, 190);
        }
      await bot.show(
        chatId,
        messageId,
        appliedScreen({ title: `TP/SL ${pair}`, emoji: "🎯", lines, ref }),
      );
      if (!intact) return lines[0];
    });
  if (command.off) {
    if (!rule || rule.endedAt || ["completed", "disabled"].includes(rule.state))
      return { info: `TP/SL já está desligado em ${pair}.` };
    const previous = exitLabel(rule);
    await d.exits.disable(wallet, position.address);
    void bot.audit(
      `Telegram: TP/SL off ${pair}`,
      { position: position.address },
      "info",
      wallet,
    );
    const undo = restore
      ? guardedUndo(
          { config: restore, state: "disabled" },
          `↩ Restaurado: ${exitLabel({ ...rule, config: restore })}`,
        )
      : undefined;
    return {
      applied: appliedScreen({
        title: `TP/SL ${pair}`,
        emoji: "🎯",
        lines: [`✅ TP/SL desligado (era ${previous}).`],
        undo,
        ref,
      }),
    };
  }
  if (!d.exitAvailable())
    throw new UserError(
      "Configure a chave Jupiter na mainnet para usar a saída automática em SOL.",
    );
  const config = telegramExitConfig(
    rule,
    // A typed command states neither the option nor the trailing: a rule
    // it creates is born as Ajustes says, one it edits keeps what it has.
    {
      ...command,
      // (A dollar position has no realizable PnL: the reference price
      // judges it, in US$.)
      ...(command.realizablePnl === undefined
        ? {
            realizablePnl:
              worldOf(position) === "USDC"
                ? false
                : realizableStart(rule, prefs),
          }
        : {}),
      ...(command.trailing === undefined && !exitRuleBase(rule)
        ? { trailing: trailingStart(rule, prefs) }
        : {}),
    },
    // A new rule: the Ajustes setting; an edit keeps the rule's own.
    tpslExitFee(prefs),
    worldOf(position) === "USDC" ? "usd" : "sol",
  );
  // A stop loss the exit cost alone already crosses is saved only with
  // the confirmation the TP/SL screen asks for (a typed command has none).
  const belowCost = config.stopBelowCostConfirmed
    ? undefined
    : selectionBelowCost({
        selection: {
          stopLossPercent: config.stopLossPercent,
          realizablePnl: config.realizablePnl,
        },
        position,
        rule,
      });
  if (belowCost)
    throw new UserError(
      `O SL de ${formatNumber(config.stopLossPercent!)}% é menor ou igual ao custo de saída ${belowCost.measured ? "medido" : "estimado pela taxa da pool"} (~${formatNumber(belowCost.costPercent, { maximumFractionDigits: 1 })}%): pelo valor realizável ele dispararia logo na abertura. Abra 🎯 TP/SL na posição, toque em Salvar e confirme, ou escolha um SL maior.`,
    );
  // An exit by time that is already due would close the position on the
  // next reading: a save is never a close.
  const due = timeExitDue({ config, rule, position, now: d.now() });
  if (due) throw new UserError(due);
  const previous = isExitActive(rule) ? tpslText(rule!.config) : undefined;
  // The trailing this save stated (the TP/SL screen, or the Ajustes
  // default of a new rule) is said with what was saved; one it only
  // carried over from the rule is listed with what was kept.
  const statedTrailing = command.trailing !== undefined || !exitRuleBase(rule);
  const kept = exitExtras({
    ...config,
    ...(statedTrailing ? { trailing: undefined } : {}),
    // Stated by the TP/SL screen: said with what was saved.
    ...(command.outOfRange !== undefined ? { outOfRange: undefined } : {}),
    ...(command.maxAgeHours !== undefined ? { maxAgeHours: undefined } : {}),
  });
  const hadTrailing = isExitActive(rule) ? rule!.config.trailing : undefined;
  // Rules judging by the realizable PnL share one budget of quotes: say
  // what this one adds (the rules already on, plus this position).
  const realizableRules = config.realizablePnl
    ? (
        await d.exits
          .list(wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:prepare", error),
              [] as PositionExitRule[]
            ),
          )
      ).filter(
        (r) =>
          isExitActive(r) &&
          r.config.realizablePnl &&
          r.position !== position.address,
      ).length + 1
    : 0;
  await d.exits.configure(
    wallet,
    grant,
    position.pool.address,
    position.address,
    config,
  );
  void bot.audit(
    `Telegram: TP/SL ${pair}`,
    { position: position.address },
    "info",
    wallet,
  );
  const undo = guardedUndo(
    { config, state: "watching" },
    restore
      ? `↩ Restaurado: ${tpslText(restore) ?? exitExtras(restore).join(" · ")}`
      : "↩ TP/SL desligado de novo.",
  );
  return {
    applied: appliedScreen({
      title: `TP/SL ${pair}`,
      emoji: "🎯",
      lines: [
        `✅ ${selectionText({ ...command, trailing: statedTrailing ? (config.trailing ?? null) : undefined })} salvo · PnL em ${exitUnitLabel(config)}${config.realizablePnl ? " pelo valor realizável" : ""}.`,
      ],
      notes: [
        ...(statedTrailing && config.trailing
          ? selectionTrailingLines({
              takeProfitPercent: config.takeProfitPercent,
              trailing: config.trailing,
            })
          : []),
        ...(statedTrailing && !config.trailing && hadTrailing
          ? [`📈 Trailing desligado (era ${trailingText(hadTrailing)}).`]
          : []),
        ...timeExitLines(
          {
            ...(command.outOfRange ? { outOfRange: command.outOfRange } : {}),
            ...(typeof command.maxAgeHours === "number"
              ? { maxAgeHours: command.maxAgeHours }
              : {}),
          },
          position,
          d.now(),
        ),
        ...(previous ? [`↺ Substitui ${previous}`] : []),
        ...(kept.length ? [`Mantém: ${kept.join(" · ")}`] : []),
        ...(realizableRules
          ? [
              realizableLoadNote(
                realizableRules,
                d.jupiterLimit?.() ?? 60,
                d.jupiterWindowMs?.(),
              ),
            ]
          : []),
      ],
      undo,
      ref,
    }),
  };
}
