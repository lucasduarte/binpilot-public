import { logSwallowed } from "./diagnostic-log";
import {
  DUAL_REARM_MS,
  dualJustOff,
  positionScreen,
  type MenuTap,
  dualShapeScreen,
} from "./telegram-menu";
import { DUAL_NAME, dualPercentText } from "./telegram-dual";
import {
  dualAutoRebalanceOf,
  dualAutoRebalanceOn,
} from "./auto-grid-dual-auto-rebalance";
import { usdcWorldState } from "./usdc-flag";
import { byAddress } from "./telegram-bot-lines";
import type { MenuRun } from "./telegram-bot-menu-run";

const DUAL_GONE = "Esta posição não tem Auto Grid dual ativo.";

type DualTap = Extract<
  MenuTap,
  {
    type:
      | "dualRebalance"
      | "dualRebalanceGo"
      | "dualDirection"
      | "dualAuto"
      | "dualPause";
  }
>;

/** An Auto Grid dual: rebalance now, its directions, automatic rebalance and
 * pause. One tap of runMenu (telegram-bot-menu.ts); resolves to a toast when
 * the tap confirms itself. */
export async function runDualTap(
  run: MenuRun,
  tap: DualTap,
): Promise<string | void> {
  const { bot, chatId, render, ref, atPosition, located } = run;
  const { dualOffAt } = run.guards;
  const { d } = bot;
  switch (tap.type) {
    case "dualRebalance": {
      // Step one of the dual's "Rebalancear agora": the shape. Nothing is
      // read from the chain or planned here.
      const rule = located
        ? await bot.dualOf(located.wallet, located.position.address)
        : null;
      if (!located || !rule) return DUAL_GONE;
      bot.noteFreshScreen(
        chatId,
        await render(
          dualShapeScreen({ position: located.position, rule, ref }),
        ),
      );
      return;
    }
    case "dualRebalanceGo":
      // Always the review with the preview (writeCommand never sends a
      // rebalance from a ⚡ tap).
      await bot.writeCommand(
        chatId,
        {
          name: "rebalancear",
          position: byAddress(located!.position.address),
          ...(tap.shape ? { shape: tap.shape } : {}),
        },
        atPosition,
      );
      return;
    case "dualDirection":
    case "dualAuto":
    case "dualPause": {
      // The switches and the pause of the dual move no capital and sign
      // nothing: applied at once, the card redrawn, the answer a toast.
      // The tap carries what it asks for (never a toggle); one that asks
      // for what the rule already has (an old screen, a second tap) changes
      // nothing and says so.
      const { position, wallet: owner } = located!;
      const duals = d.duals;
      const rule = await bot.dualOf(owner, position.address);
      if (!duals || !rule) return DUAL_GONE;
      const way =
        tap.type === "dualDirection" && tap.side === "up" ? "cima" : "baixo";
      const autoAlready =
        tap.type === "dualAuto" &&
        dualAutoRebalanceOn(rule.settings) === tap.on;
      // Switched off by the owner moments ago: the section was redrawn
      // with the opposite button in the same place, and a tap meant for the
      // first lands on it (past the first-tap wait). The tap that would
      // switch it on again (resume, a direction or the automatic rebalance
      // on) inside DUAL_REARM_MS is answered "toque de novo" once; the next
      // one is applied. Switching off is never held.
      const part =
        tap.type === "dualDirection"
          ? tap.side
          : tap.type === "dualAuto"
            ? "auto"
            : "pause";
      const rearms = tap.type === "dualPause" ? !tap.on : tap.on;
      const already =
        tap.type === "dualDirection"
          ? rule.settings[tap.side].follow === tap.on
          : tap.type === "dualAuto"
            ? autoAlready
            : (rule.state === "paused") === tap.on;
      const offKey = `${position.address}:${part}`;
      const off = dualOffAt.get(offKey);
      if (
        rearms &&
        !already &&
        off &&
        !off.asked &&
        Math.abs(d.now() - off.at) < DUAL_REARM_MS
      ) {
        dualOffAt.set(offKey, { ...off, asked: true });
        const refused = dualJustOff(part);
        void bot.audit(
          `Telegram: Auto Grid dual: toque para ${part === "pause" ? "retomar" : "ligar"} não aplicado`,
          { position: position.address, part, refused },
          "info",
          owner,
        );
        return refused;
      }
      try {
        if (tap.type === "dualDirection")
          await duals.direction(owner, position.address, tap.side, tap.on);
        else if (tap.type === "dualAuto") {
          if (!autoAlready)
            await duals.autoRebalance(owner, position.address, tap.on);
        } else if (tap.on) await duals.pause(owner, position.address);
        else await duals.resume(owner, position.address);
      } catch (error) {
        return `❌ ${bot.failure(error)}`.slice(0, 190);
      }
      // A tap that changed this part ends what was remembered, and an off
      // starts the hold (one that asked for what already was, an old
      // screen, changes neither).
      if (!already) {
        dualOffAt.delete(offKey);
        if (!rearms) dualOffAt.set(offKey, { at: d.now() });
        while (dualOffAt.size > 200)
          dualOffAt.delete(dualOffAt.keys().next().value!);
      }
      if (!autoAlready)
        void bot.audit(
          tap.type === "dualDirection"
            ? `Telegram: Auto Grid dual: acompanhar para ${way} ${tap.on ? "ligado" : "desligado"}`
            : tap.type === "dualAuto"
              ? `Telegram: Auto Grid dual: rebalanceamento automático ${tap.on ? "ligado" : "desligado"}`
              : `Telegram: Auto Grid dual ${tap.on ? "pausado" : "retomado"}`,
          { position: position.address },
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
            .keepOf(owner)
            .catch(
              (error) => (logSwallowed("telegram-bot:runMenu#5", error), null),
            ),
          feesAbove: !!d.feesAbove,
          feesInRange: !!d.feesInRange,
          rebalanceNow: !!d.followers.rebalanceNow,
          exitSell: !!d.followers.exitSell,
          gridActivation: !!d.followers.gridActivation,
          ...(usdcWorldState().sell ? { dollarSell: true } : {}),
          ...((await bot.fastOpenOn(owner)) ? { fast: true } : {}),
          // Its switches live in its own section ("🤖 Automações").
          section: "auto",
          ...(blocking
            ? { blocking: await bot.commandRef(chatId, blocking.id) }
            : {}),
        }),
      );
      if (tap.type === "dualAuto")
        return autoAlready
          ? `🔁 Rebalanceamento automático já estava ${tap.on ? "ligado" : "desligado"}.`
          : tap.on
            ? `🔁 Rebalanceamento automático: ligado, gatilho ${dualPercentText(dualAutoRebalanceOf(rule.settings).triggerPercent)}%. Se o preço já passou dele, espero o próximo.`
            : "🔁 Rebalanceamento automático: desligado. Nada é fechado nem movido; a posição fica como está.";
      return tap.type === "dualDirection"
        ? tap.on
          ? `${tap.side === "up" ? "⬆️" : "⬇️"} Acompanhar para ${way}: ligado. Se o preço já está fora por esse lado, espero o próximo gatilho.`
          : `${tap.side === "up" ? "⬆️" : "⬇️"} Acompanhar para ${way}: desligado. Nada é fechado; a faixa só deixa de ser movida por esse lado.`
        : tap.on
          ? `⏸ ${DUAL_NAME} pausado. A posição fica como está.`
          : `▶️ ${DUAL_NAME} retomado.${
              // Resumed with a direction ON and the price already out of the
              // band, it may move at once.
              (position.activeId < position.minBin &&
                rule.settings.down.follow) ||
              (position.activeId > position.maxBin && rule.settings.up.follow)
                ? " O preço está fora da faixa e essa direção está ligada: ele pode mover agora."
                : ""
            }`;
    }
  }
}
