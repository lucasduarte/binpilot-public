import { isFollowActive } from "./rule-state";
import {
  followStartLines,
  followStartSettings,
  followTriggerSchema,
  type FollowTriggerSettings,
} from "./range-follow-trigger";
import type { WriteCommand } from "./telegram-commands";
import { isFollowFarming } from "./telegram-format";
import {
  appliedScreen,
  followOffScreen,
  followGuardsLine,
  followLimitsToEnable,
  FOLLOW_LIMITS_REFUSED,
  MENU_STRATEGY_LABELS,
  positionBack,
  textScreen,
} from "./telegram-menu";
import { formatNumber } from "./display-format";
import { countOf } from "./plural";
import { TELEGRAM_DEFAULTS } from "./telegram-bot-texts";
import { farmingPosition, byAddress } from "./telegram-bot-lines";
import type { Prepared, PreparePosition } from "./telegram-bot-prepare-run";

/** Acompanhar faixa on/off in the Telegram bot (telegram-bot-prepare.ts). */

/** "Acompanhar faixa": off applied now with an undo, on as a review. */
export async function prepareFollow(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "seguir" }>,
): Promise<Prepared> {
  const { bot, chatId, wallet, prefs, release, position, pair, registerUndo } =
    run;
  const { d } = bot;
  const rule = (await d.followers.list(wallet)).find(
    (r) => r.position === position.address,
  );
  const current = isFollowActive(rule);
  // The distribution on record for the position, then the one its
  // previous follower used (as the panel does), then the default.
  const followStrategy =
    position.strategy ?? rule?.strategy ?? TELEGRAM_DEFAULTS.followStrategy;
  const enable = command.enable ?? !current;
  if (enable === current)
    return {
      info: `Acompanhar faixa já está ${current ? "ligado" : "desligado"} em ${pair}.`,
    };
  const farming = isFollowFarming(rule) || farmingPosition(position);
  // With the price in the range "on" starts farming. It is refused
  // below the range, or above it while the position holds token X.
  const inRange =
    position.activeId >= position.minBin &&
    position.activeId <= position.maxBin;
  const blocked = farming && !inRange;
  if (!enable) {
    const ref = await bot.positionRef(chatId, position.address);
    // Once off it could not be turned on as the position is now.
    if (blocked && !command.confirmed)
      return { applied: followOffScreen({ pair, ref }) };
    // No capital moves: applied now; "↩ Desfazer" puts back this same
    // rule (no review, no move) while it is still the paused record.
    const paused = await d.followers.pause(wallet, position.address);
    const restorable =
      !!paused &&
      !!d.followers.restore &&
      rule!.state === "watching" &&
      !rule!.pendingOperation &&
      !paused.pendingOperation;
    const undo = registerUndo(chatId, async (grant, messageId) => {
      const back = positionBack(ref);
      if (!restorable) {
        if (blocked) {
          const text = "Não dá para desfazer: o acompanhamento mudou.";
          await bot.show(chatId, messageId, textScreen(text, back));
          return text;
        }
        // Re-baselined like the panel's "on" (a review: it moves capital).
        await bot.writeCommand(
          chatId,
          {
            name: "seguir",
            position: byAddress(position.address),
            enable: true,
          },
          { messageId, back },
        );
        return;
      }
      try {
        await d.followers.restore!(wallet, grant, paused!);
      } catch (error) {
        await bot.show(
          chatId,
          messageId,
          textScreen(`❌ ${bot.failure(error)}`, back),
        );
        return;
      }
      void bot.audit(
        `Telegram: Acompanhar religado ${pair}`,
        { position: position.address },
        "info",
        wallet,
      );
      await bot.show(
        chatId,
        messageId,
        appliedScreen({
          title: `Acompanhar ${pair}`,
          emoji: "📈",
          lines: ["↩ Acompanhamento religado."],
          ref,
        }),
      );
    });
    void bot.audit(
      `Telegram: Acompanhar off ${pair}`,
      { position: position.address },
      "info",
      wallet,
    );
    return {
      applied: appliedScreen({
        title: `Acompanhar off ${pair}`,
        emoji: "📈",
        lines: ["✅ Acompanhamento desligado. Nenhuma transação."],
        undo,
        ref,
      }),
    };
  }
  // The engine refuses it at Executar otherwise: say so now, no review.
  if (blocked)
    return {
      info: `Acompanhar não liga agora em ${pair}: só com o preço na faixa, ou acima dela só em SOL.`,
    };
  // What the follower's screen showed; typed as a command, what that
  // screen starts from. Sent whole, so what is reviewed is what is set.
  const trigger: FollowTriggerSettings = followTriggerSchema.parse(
    command.trigger ??
      followStartSettings(rule, false, inRange, prefs.followTrigger),
  ) as FollowTriggerSettings;
  // The limits the rule already has (the panel's budget, guards and
  // Modo expander): turning it on here never swaps them for defaults.
  const { limits, refused: limitsRefused } = followLimitsToEnable(rule);
  const guards = followGuardsLine(limits);
  // With the range where it is now: what comes first when that is not
  // what the rule does afterwards, then the rule (the limits have their
  // own lines below).
  const plan = followStartLines(
    trigger,
    position.activeId - position.maxBin,
    position.pool.binStep,
    limits,
  ).slice(0, -1);
  // The first thing that happens, then only a note or a warning.
  const notes = plan
    .slice(1)
    .filter((line) => !line.startsWith("•") && line !== "Depois disso:");
  await release();
  return {
    review: {
      title: "Ligar acompanhamento da faixa",
      emoji: "📈",
      pair,
      lines: [
        // The distribution of the position's latest opening, reshape or
        // reposition, so turning the follower on does not reshape it.
        `🧩 ${MENU_STRATEGY_LABELS[followStrategy]}${position.strategy || rule?.strategy ? "" : " (padrão: a distribuição desta posição não está registrada)"}: refeita a cada movimento`,
        ...plan.slice(0, 1),
        ...notes,
        ...(inRange
          ? [
              "🌾 preço na faixa agora: começa farmando e só move depois de sair por cima, só em SOL",
            ]
          : []),
        `🔁 até ${countOf(limits.maxMoves, "movimento", "movimentos")} · ${limits.dailyBudgetSol} SOL/dia · ${formatNumber(limits.durationMinutes / 60, { maximumFractionDigits: 2 })} h`,
        ...(guards ? [guards] : []),
        ...(limitsRefused ? [FOLLOW_LIMITS_REFUSED] : []),
      ],
    },
    pending: {
      kind: "rule",
      label: `Acompanhar on ${pair}`,
      emoji: "📈",
      position: position.address,
      apply: async (grant) => {
        await d.followers.enable(
          wallet,
          grant,
          position.pool.address,
          position.address,
          followStrategy,
          prefs.priorityFeeLamports,
          limits,
          trigger,
        );
        return "✅ Acompanhamento ligado.";
      },
    },
  };
}
