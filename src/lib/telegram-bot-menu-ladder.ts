import { logSwallowed } from "./diagnostic-log";
import type { MenuAction } from "./telegram-menu";
import { textScreen } from "./telegram-menu";
import { telegramRef } from "./telegram-store";
import { NO_WALLET } from "./telegram-bot-texts";
import type { MenuRun } from "./telegram-bot-menu-run";
import {
  ladderCardScreen,
  ladderEndScreen,
  ladderRef,
  laddersScreen,
} from "./telegram-menu-ladder";
import { menuData } from "./telegram-menu-codec";
import { button } from "./telegram-menu-common";
import type { SplitLadderRule } from "./split-ladder-policy";

/** The ladder's taps (telegram-menu-ladder.ts): its list, its card's tabs,
 * "🪜 Abrir P{n}", "⏸ Pausar" / "▶️ Retomar" and "🛑 Encerrar". Opening a
 * part signs with the vault: it runs in the background (it may take a few
 * minutes) and the card is drawn again with the result. */

type LadderTap = Extract<
  MenuAction,
  {
    type:
      | "ladders"
      | "ladder"
      | "ladderOpen"
      | "ladderPause"
      | "ladderEnd"
      | "ladderEndGo";
  }
>;

export const LADDER_GONE = "Escada não encontrada (encerrada ou removida).";
export const LADDER_REDRAWN =
  "Este botão é de antes da escada ser remontada. Abra o card de novo.";

export async function runLadderTap(
  run: MenuRun,
  tap: LadderTap & { refresh?: boolean },
): Promise<string | void> {
  const { bot, chatId, render } = run;
  const ladders = bot.d.ladders;
  const wallet = bot.d.wallet();
  if (!wallet) {
    await render(textScreen(NO_WALLET));
    return;
  }
  if (!ladders) return "A escada não está disponível neste bot.";
  const all = async () =>
    (await ladders.list(wallet)).filter((rule) => rule.state !== "ended");
  const find = async (ref: string) =>
    (await all()).find((rule) => ladderRef(rule) === ref) ?? null;
  const draw = async (rule: SplitLadderRule, tab: number) => {
    const [pool, positions, secret] = await Promise.all([
      ladders.pool(rule.pool).catch(() => undefined),
      bot.readPositions(wallet).catch((error) => {
        // A 🔄 keeps the card it was tapped on.
        if (tap.refresh) throw error;
        logSwallowed("telegram-bot:ladder", error);
        return null;
      }),
      bot.refSecret(),
    ]);
    return render(
      ladderCardScreen({
        rule,
        poolName: pool?.name ?? rule.pool.slice(0, 6),
        ...(pool
          ? {
              active: pool.activeId,
              binStep: pool.binStep,
              decimals: { x: pool.x.decimals, y: pool.y.decimals },
            }
          : {}),
        positions: positions && new Map(positions.map((p) => [p.address, p])),
        positionRef: (address) => telegramRef(secret, chatId, address),
        tab,
      }),
    );
  };
  switch (tap.type) {
    case "ladders": {
      const rules = await all();
      const names = await Promise.all(
        rules.map((rule) =>
          ladders
            .pool(rule.pool)
            .then((pool) => pool.name)
            .catch(() => rule.pool.slice(0, 6)),
        ),
      );
      await render(
        laddersScreen(rules.map((rule, i) => ({ rule, poolName: names[i] }))),
      );
      return;
    }
    case "ladder": {
      const rule = await find(tap.ladder);
      if (!rule) return LADDER_GONE;
      await draw(rule, tap.tab);
      return;
    }
    case "ladderPause": {
      const rule = await find(tap.ladder);
      if (!rule) return LADDER_GONE;
      const result = tap.on
        ? await ladders.pause(wallet, rule.id)
        : await ladders.resume(wallet, rule.id);
      void bot.audit(
        `Telegram: escada ${tap.on ? "pausada" : "retomada"}`,
        { ladder: rule.id, ok: result.ok },
        "info",
        wallet,
      );
      await draw(result.ladder ?? rule, 0);
      return result.message;
    }
    case "ladderEnd": {
      const rule = await find(tap.ladder);
      if (!rule) return LADDER_GONE;
      const pool = await ladders.pool(rule.pool).catch(() => undefined);
      await render(ladderEndScreen(rule, pool?.name ?? rule.pool.slice(0, 6)));
      return;
    }
    case "ladderEndGo": {
      const rule = await find(tap.ladder);
      if (!rule) return LADDER_GONE;
      const result = await ladders.end(wallet, rule.id);
      void bot.audit(
        "Telegram: escada encerrada pelo dono",
        { ladder: rule.id, ok: result.ok },
        "info",
        wallet,
      );
      await draw(result.ladder ?? rule, 0);
      return result.message;
    }
    case "ladderOpen": {
      const rule = await find(tap.ladder);
      if (!rule) return LADDER_GONE;
      if ((rule.rebuilds ?? 0) !== tap.rebuilds) return LADDER_REDRAWN;
      const part = tap.part;
      void bot.audit(
        `Telegram: abrir parte ${part + 1} da escada`,
        { ladder: rule.id, part: part + 1 },
        "info",
        wallet,
      );
      await render(
        textScreen(
          `🪜 Abrindo a parte ${part + 1} da escada… Pode levar alguns minutos; o card volta com o resultado.`,
          [[button("🪜 Ver escada", menuData.ladder(tap.ladder, 0))]],
        ),
      );
      // In the background: an opening waits for its landing.
      void (async () => {
        let message: string;
        try {
          const result = await ladders.openPart({ ladderId: rule.id, part });
          message = `${result.ok ? "✅" : result.pending ? "⏳" : "❌"} ${result.message}`;
        } catch (error) {
          message = `❌ ${bot.failure(error)}`;
        }
        const current = await find(tap.ladder).catch(() => null);
        await bot.send(chatId, message.slice(0, 900)).catch(() => undefined);
        if (current) await draw(current, 0).catch(() => undefined);
      })();
      return `Abrindo a P${part + 1}…`;
    }
  }
}
