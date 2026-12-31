import { binPrice } from "./math";
import { headroomBins, HEADROOM_CHOICES } from "./headroom";
import { positionOpenings } from "./performance-openings";
import { sameRef, telegramRef } from "./telegram-store";
import { fittingAbove, zapAmountError } from "./telegram-menu-open";
import { menuData } from "./telegram-menu";
import { choosePool } from "./telegram-bot-lines";
import { NO_WALLET } from "./telegram-bot-texts";
import { zapInEligible, zapInRange } from "./zap-in";
import type { BotContext } from "./telegram-bot-context";
import type { OpenSelection } from "./telegram-menu-open";
import type { Operation, OperationInput, Pool } from "./types";

/** "🔁 Abrir de novo" of a closed position (telegram-bot.ts): the ➕ Abrir
 * wizard with the pool, the shape, the width and the SOL it was opened with,
 * straight to the review. Nothing is sent without that review's ✅ Executar,
 * whatever the ⚡ Modo rápido says. */

export type Reopening = {
  ref: string;
  pool: string;
  /** What its opening chose; absent when this terminal did not open it (the
   * wizard then starts at the shape, in the same pool). */
  opened?: Pick<OperationInput, "minBin" | "maxBin"> & {
    activeId: number;
    strategy: OpenSelection["strategy"];
    follow: boolean;
    followTrigger?: OpenSelection["followTrigger"];
    tpsl: boolean;
    headroom: boolean;
    amountSol: string;
  };
};

export const REOPEN_GRID =
  "Auto Grid se abre de novo pelo painel, em Nova posição.";
export const REOPEN_PANEL = "Esta pool se abre de novo pelo painel.";
const REOPEN_UNKNOWN = "Encerramento não encontrado.";

const positionOf = (op: Operation) =>
  op.input.position ??
  (typeof op.details?.position === "string" ? op.details.position : undefined);

/** Pure: what "Abrir de novo" of `position` repeats, from the wallet's
 * operations; a string says why it cannot. */
export function reopeningOf(
  operations: readonly Operation[],
  position: string,
  ref: string,
): Reopening | string {
  const own = operations.filter(
    (op) => op.status === "completed" && positionOf(op) === position,
  );
  const open = own.find((op) => op.input.action === "open");
  const pool =
    open?.input.pool ??
    own.find((op) => op.input.action === "close" && op.input.pool)?.input.pool;
  if (!pool) return REOPEN_UNKNOWN;
  if (open?.input.autoGrid || open?.input.autoGridDual) return REOPEN_GRID;
  const input = open?.input;
  const activeId = Number(open?.details?.activeId ?? NaN);
  // A part of a ladder and a "próximo andar" were placed against another
  // position, and an opening with the token was not a SOL one: their numbers
  // mean nothing alone. The pool still opens in the wizard.
  if (
    !input ||
    input.splitLadderPart ||
    input.nextFloor ||
    Number(input.amountX ?? 0) > 0 ||
    !(Number(input.amountY) > 0) ||
    !Number.isSafeInteger(input.minBin) ||
    !Number.isSafeInteger(input.maxBin) ||
    !Number.isSafeInteger(activeId) ||
    input.minBin! >= activeId
  )
    return { ref, pool };
  // The shape it had last: a reshape may have changed it.
  const shape = positionOpenings(own).get(position)?.shape;
  const strategy =
    shape && shape !== "autogrid" && shape !== "dual" ? shape : input.strategy;
  if (!strategy) return { ref, pool };
  const trigger = input.followTrigger;
  return {
    ref,
    pool,
    opened: {
      minBin: input.minBin,
      maxBin: input.maxBin,
      activeId,
      strategy,
      follow: !!input.followRange,
      ...(trigger
        ? {
            followTrigger: {
              thresholdPercent: trigger.thresholdPercent ?? 0,
              outMinutes: trigger.outMinutes ?? 0,
              glued: trigger.gap === 1,
            },
          }
        : {}),
      tpsl: !!input.exitTrigger,
      headroom: !!input.headroom,
      amountSol: String(input.amountY),
    },
  };
}

/** The whole percent under the price that range was opened with: the one
 * whose bins are the same in this pool, else the closest one under it. */
export function reopenedWidth(
  pool: Pick<Pool, "binStep" | "x" | "y">,
  opened: { minBin?: number; activeId: number },
) {
  const bins = opened.activeId - opened.minBin!;
  const about = (1 - (1 + pool.binStep / 10_000) ** -bins) * 100;
  const at = {
    ...pool,
    activeId: opened.activeId,
    price: binPrice(
      opened.activeId,
      pool.binStep,
      pool.x.decimals,
      pool.y.decimals,
    ),
  };
  const near = [
    Math.round(about),
    Math.ceil(about),
    Math.floor(about),
    Math.ceil(about) + 1,
  ].filter((width) => width >= 1 && width <= 99);
  return (
    near.find((widthPercent) => {
      try {
        const range = zapInRange(at, {
          strategy: "spot",
          widthPercent,
          followRange: false,
        });
        return range.minBin === opened.minBin;
      } catch {
        return false;
      }
    }) ?? Math.min(99, Math.max(1, Math.floor(about)))
  );
}
/** The room above the price it was opened with, as the choice that gives
 * those bins (the closest one when none does). */
export function reopenedAbove(
  binStep: number,
  opened: { maxBin?: number; activeId: number; headroom: boolean },
) {
  const bins = opened.maxBin! - opened.activeId;
  if (!opened.headroom || !(bins > 0)) return undefined;
  const far = (percent: number) =>
    Math.abs(headroomBins(percent, binStep) - bins);
  return [...HEADROOM_CHOICES].sort((a, b) => far(a) - far(b))[0];
}

export function createBotReopen(bot: BotContext) {
  const { d } = bot;
  /** The closed position behind `ref` and what it was opened with; a string
   * is the toast that says why not. */
  async function reopening(
    chatId: number,
    ref: string,
  ): Promise<Reopening | string> {
    const wallet = d.wallet();
    if (!wallet) return NO_WALLET;
    const [operations, secret] = await Promise.all([
      d.operations(wallet),
      bot.refSecret(),
    ]);
    const close = operations.find(
      (op) =>
        op.input.action === "close" &&
        op.status === "completed" &&
        !op.details?.zapParentId &&
        !!op.input.position &&
        sameRef(ref, telegramRef(secret, chatId, op.input.position)),
    );
    if (!close) return REOPEN_UNKNOWN;
    return reopeningOf(operations, close.input.position!, ref);
  }
  /** Its own message: the notice that brought it here stays as it is. */
  async function reopen(chatId: number, plan: Reopening) {
    const [pool, warnings] = await Promise.all([
      bot.poolInfo(plan.pool),
      bot.warningsFor(plan.pool),
    ]);
    if (!zapInEligible(pool)) return REOPEN_PANEL;
    const w = await bot.newWizard(chatId);
    w.reopened = true;
    const { opened } = plan;
    if (opened) w.selection.widthPercent = reopenedWidth(pool, opened);
    choosePool(w, pool, warnings);
    const draw = async (step: "preset" | "width" | "amount") => {
      w.messageId = await bot.show(chatId, undefined, await bot.goTo(w, step));
    };
    if (!opened) {
      await draw("preset");
      return undefined;
    }
    const above = fittingAbove(
      pool,
      w.selection.widthPercent,
      reopenedAbove(pool.binStep, opened),
    );
    w.selection = {
      ...w.selection,
      strategy: opened.strategy,
      follow: opened.follow && !above,
      ...(opened.followTrigger ? { followTrigger: opened.followTrigger } : {}),
      // As "⚡ Repetir": armed if it was, with the levels of Ajustes, which
      // the review says; "taxas ao sair por cima" is the Ajustes setting.
      tpsl: opened.tpsl && d.exitAvailable(),
      amountSol: opened.amountSol,
      ...(above ? { abovePercent: above } : {}),
    };
    if (bot.widthError(w, w.selection.widthPercent)) {
      await draw("width");
      return undefined;
    }
    w.balanceSol = await bot.balance();
    const problem = zapAmountError(opened.amountSol, w.balanceSol);
    if (problem) {
      // Not enough SOL for the same amount: everything else is kept and the
      // owner picks another.
      await draw("amount");
      return undefined;
    }
    w.step = "amount";
    await bot.reviewOpen(
      chatId,
      w,
      undefined,
      menuData.fresh(menuData.reopen(plan.ref)),
    );
    return undefined;
  }
  return { reopening, reopen };
}
