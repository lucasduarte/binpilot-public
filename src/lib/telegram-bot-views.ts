import { isFollowActive } from "./rule-state";
import type { CardAbout } from "./telegram-log";
import { logSwallowed } from "./diagnostic-log";
import {
  followStartSettings,
  type FollowTriggerSettings,
} from "./range-follow-trigger";
import { errorText, exitRuleBase, formatLocalTime } from "./telegram-format";
import {
  actionsScreen,
  addScreen,
  followScreen,
  followLimitsToEnable,
  homeScreen,
  maxChipSol,
  maxChipUsd,
  menuData,
  moreScreen,
  positionScreen,
  tpslScreen,
  type PositionSection,
  type Screen,
} from "./telegram-menu";
import { tpslExitFee, trailingSuggestion } from "./telegram-prefs";
import {
  readCommands,
  readFollowUps,
  sameRef,
  telegramRef,
} from "./telegram-store";
import { worldOf } from "./portfolio-world";
import { calculatedOf } from "./position-entry";
import { usdcWorldState } from "./usdc-flag";
import type { Strategy } from "./types";
import type {
  StoredCommand,
  Located,
  TpState,
  AddState,
} from "./telegram-bot-types";
import {
  TELEGRAM_DEFAULTS,
  TELEGRAM_MENU_TTL_MS,
  ADD_STRATEGY,
  NO_TPSL_CARD,
  TELEGRAM_EXIT_COST_WAIT_MS,
} from "./telegram-bot-texts";
import {
  realizableStart,
  trailingStart,
  aboutArgs,
  addBlocked,
  commandFor,
  bounded,
} from "./telegram-bot-lines";
import type { SweepKeepToken } from "./wallet-sweep";
import { ladderRef } from "./telegram-menu-ladder";
import { moveFuel } from "./move-fuel";
import type { BotContext } from "./telegram-bot-context";

/** Less SOL than this may be running out (move-fuel.ts). */
const LITTLE_SOL = 1;
/** The home never waits long for a detail. */
const HOME_FUEL_WAIT_MS = 1_500;

/** Screens of the Telegram menu (telegram-bot.ts): home, ⚠️ Ações, TP/SL,
 * the follower and ➕ Adicionar, and the command an operation's button
 * refers to. */

export function createBotViews(bot: BotContext) {
  const { d } = bot;
  // ---- menu --------------------------------------------------------------------
  /** `/menu` and `/pools`. A read that fails is said or left out; the home
   * never fails, but for a 🔄 (`strict`): the positions not read, the screen
   * of before stays. */
  async function homeView(
    chatId: number,
    page: number,
    strict = false,
  ): Promise<Screen> {
    const wallet = d.wallet();
    const [status, price, book, out, outside] = await Promise.all([
      Promise.resolve()
        .then(() => d.status())
        .catch((error) => {
          logSwallowed("telegram-bot:homeView#1", error);
        }),
      d.solPrice().catch((error) => {
        logSwallowed("telegram-bot:homeView#2", error);
      }),
      wallet
        ? bot.readBook(chatId, wallet).catch((error) => {
            if (strict) throw error;
            logSwallowed("telegram-bot:homeView#3", error);
          })
        : undefined,
      wallet ? bot.outOf(wallet) : undefined,
      // Never fails and never holds the home for long.
      page === 0 ? bot.outsideHome(chatId) : [],
    ]);
    // Only with little SOL: the operations are not read for a home that has
    // nothing to say of it.
    const fuel =
      wallet && book?.balanceSol !== undefined && book.balanceSol < LITTLE_SOL
        ? moveFuel(
            book.balanceSol,
            await bounded(d.operations(wallet), HOME_FUEL_WAIT_MS, []).catch(
              (error) => (logSwallowed("telegram-bot:homeView#4", error), []),
            ),
            d.now(),
          )
        : undefined;
    const names = new Map(
      (book?.every ?? []).map((p) => [p.pool.address, p.pool.name]),
    );
    // The loose positions only: a ladder has its own card and its own stop.
    // Never holds the home: late or unread, the line is not said.
    const noStop =
      wallet && book?.positions.length
        ? await bounded(
            bot.noStopOf(wallet, book.positions),
            HOME_FUEL_WAIT_MS,
            undefined,
          )
        : undefined;
    return homeScreen({
      page,
      vaultUnlocked: !!d.vault(),
      automationPaused: !!status?.automationPaused,
      exitsPaused: !!(status?.exitsPaused ?? status?.automationPaused),
      ...(wallet ? {} : { noWallet: true }),
      ...(price !== undefined ? { solPriceUsd: price } : {}),
      ...(out ? { out } : {}),
      ...(noStop ? { noStop } : {}),
      ...(outside.length ? { outside } : {}),
      ...(book
        ? {
            positions: book.positions,
            refs: book.refs,
            totalsOf: book.every,
            balanceSol: book.balanceSol,
            ...(fuel ? { fuel } : {}),
            ...(book.readAt !== undefined
              ? { time: formatLocalTime(book.readAt) }
              : {}),
            ladders: book.running.map((rule) => ({
              text: `🪜 ${names.get(rule.pool) ?? rule.pool.slice(0, 6)} · escada ${rule.parts.filter((p) => p.state === "open").length}/${rule.parts.length}${rule.state === "paused" ? " ⏸" : ""}`,
              data: menuData.ladder(ladderRef(rule), 0),
              parts: book.every.filter((position) =>
                rule.parts.some((part) => part.position === position.address),
              ),
            })),
          }
        : {}),
    });
  }
  /** "☰ Mais". */
  async function moreView(): Promise<Screen> {
    const wallet = d.wallet();
    const status = await Promise.resolve()
      .then(() => d.status())
      .catch(
        (error) => (logSwallowed("telegram-bot:moreView", error), undefined),
      );
    return moreScreen({
      paused: !!status?.automationPaused,
      exitsPaused: !!(status?.exitsPaused ?? status?.automationPaused),
      performance: !!d.performance,
      ...(wallet && (await bot.fastOpenOn(wallet)) ? { fast: true } : {}),
    });
  }
  /** "⚠️ Ações em todas". */
  async function actionsView(): Promise<Screen> {
    const wallet = d.wallet();
    const positions = wallet
      ? await bot
          .readPositions(wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:actionsView", error),
              undefined
            ),
          )
      : undefined;
    return actionsScreen({
      positions,
      ...(wallet && (await bot.fastOpenOn(wallet)) ? { fast: true } : {}),
      ...(usdcWorldState().sell ? { dollarSell: true } : {}),
    });
  }
  /** A position's card, or one of its sections: the same reads and the same
   * switches wherever it is drawn from (a tap on it, or a switch redrawn).
   * `keep`: the list just saved, when the tap changed it. */
  async function positionView(
    chatId: number,
    located: Located,
    ref: string,
    options: {
      section?: PositionSection;
      keep?: readonly SweepKeepToken[];
    } = {},
  ): Promise<Screen> {
    const { wallet, position } = located;
    const [rules, blocking, marketCapUsd, keep, fast, out] = await Promise.all([
      bot.rulesFor(wallet),
      bot.blockingOf(wallet, position.address),
      bot.capOf(position.pool),
      // null: unreadable, said so on the card (never "nenhum").
      options.keep ??
        bot
          .keepOf(wallet)
          .catch(
            (error) => (logSwallowed("telegram-bot:positionView", error), null),
          ),
      bot.fastOpenOn(wallet),
      bot.outOf(wallet),
    ]);
    const since = out.get(position.address);
    const readAt = bot.readAtOf(position);
    return positionScreen({
      position,
      ...(readAt !== undefined ? { time: formatLocalTime(readAt) } : {}),
      rules,
      ref,
      marketCapUsd,
      keep,
      feesAbove: !!d.feesAbove,
      feesInRange: !!d.feesInRange,
      rebalanceNow: !!d.followers.rebalanceNow,
      exitSell: !!d.followers.exitSell,
      gridActivation: !!d.followers.gridActivation,
      nextFloor: !!d.floors,
      ...(located.around ? { around: located.around } : {}),
      ...(since ? { out: since } : {}),
      now: d.now(),
      ...(usdcWorldState().sell ? { dollarSell: true } : {}),
      ...(fast ? { fast } : {}),
      ...(options.section ? { section: options.section } : {}),
      ...(blocking
        ? { blocking: await bot.commandRef(chatId, blocking.id) }
        : {}),
    });
  }
  /** Chats whose 90 days are being read: a second tap adds nothing. */
  const reading = new Set<number>();
  const performanceReading = (chatId: number) => reading.has(chatId);
  /** "/desempenho" and "📅 Desempenho": in a new message, since reading the
   * history of 90 days takes tens of seconds with many pools. */
  async function sendPerformance(chatId: number) {
    const wallet = d.wallet();
    if (!wallet || !d.performance)
      return void (await bot.send(
        chatId,
        "Sem carteira para ler o histórico. Abra o cofre no painel.",
      ));
    if (reading.has(chatId))
      return void (await bot.send(chatId, "Ainda lendo o histórico."));
    reading.add(chatId);
    try {
      await bot.send(chatId, "📊 Lendo o histórico de 90 dias na Meteora…");
      await bot.send(chatId, await d.performance(wallet));
    } catch (error) {
      await bot.send(chatId, `❌ ${bot.failure(error)}`);
    } finally {
      reading.delete(chatId);
    }
  }
  /** The TP/SL screen; chip taps reuse the stored state (no reads). */
  async function tpslView(
    chatId: number,
    located: Located,
    ref: string,
  ): Promise<Screen> {
    const rules = await bot.rulesFor(located.wallet);
    const rule = rules.exits.find(
      (r) => r.position === located.position.address,
    );
    // Start from the rule the save builds on (active, paused or switched
    // off), so Salvar without changes keeps its TP and SL, and a card
    // opened during a pause never drops the stop loss by starting blank.
    const base = exitRuleBase(rule)?.config;
    const config = base;
    // The option starts as the rule has it; without a rule, as Ajustes says
    // new rules are born.
    const prefs = await bot
      .prefsOf()
      .catch(
        (error) => (logSwallowed("telegram-bot:tpslView", error), undefined),
      );
    // (A dollar position has no realizable PnL, and no SOL exit cost to quote.)
    const dollarPosition = worldOf(located.position) === "USDC";
    const realizablePnl = dollarPosition
      ? false
      : realizableStart(rule, base ? undefined : prefs);
    // The trailing the same way: the rule's (kept unless he changes it
    // here), or the Ajustes default of a new rule.
    const trailing = trailingStart(rule, prefs);
    // One sale quote per opening of the screen. A failure, or an answer
    // that takes too long, only shows the cost as unavailable: the screen
    // never waits on Jupiter.
    const exitCost =
      d.exitCost && d.exitAvailable() && !dollarPosition
        ? await bounded(
            (async () =>
              // The rule's base, never the "Entrada" (position-entry.ts):
              // realizable PnL and "% do aporte" are the calculated ones.
              d.exitCost!(calculatedOf(located.position), {
                unit: base?.unit ?? "sol",
                slippageBps:
                  base?.slippageBps ?? TELEGRAM_DEFAULTS.exitSlippageBps,
                priorityFeeLamports:
                  base?.priorityFeeLamports ?? tpslExitFee(prefs),
              }))().then(
              (cost) => cost ?? null,
              () => null,
            ),
            d.exitCostWaitMs ?? TELEGRAM_EXIT_COST_WAIT_MS,
            null,
          )
        : undefined;
    const state: TpState = {
      address: located.position.address,
      ref,
      index: located.index,
      position: located.position,
      rule,
      selection: {
        ...(config?.takeProfitPercent !== undefined
          ? { takeProfitPercent: config.takeProfitPercent }
          : {}),
        ...(config?.stopLossPercent !== undefined
          ? { stopLossPercent: config.stopLossPercent }
          : {}),
        realizablePnl,
        trailing,
        // Stated like the trailing: what the rule has, or off.
        outOfRange: config?.outOfRange
          ? {
              minutes: config.outOfRange.minutes,
              downsideOnly: !!config.outOfRange.downsideOnly,
            }
          : null,
        maxAgeHours: config?.maxAgeHours ?? null,
      },
      trailingMemo: trailing ?? trailingSuggestion(prefs),
      exitCost,
      // What a save gives each exit: the rule's own, or the Ajustes
      // setting for a new rule.
      priorityFeeLamports: base?.priorityFeeLamports ?? tpslExitFee(prefs),
      readAt: bot.readAtOf(located.position) ?? d.now(),
      expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
    };
    bot.tpStates.set(chatId, state);
    return renderTpState(state);
  }
  /** The follower's screen of a position. `draft`: the choice a chip or a
   * typed value carries; absent, the rule's own while it is on, else what
   * turning it on starts from (followStartSettings). */
  async function followView(
    located: Located,
    ref: string,
    draft?: FollowTriggerSettings,
  ): Promise<Screen> {
    const { position } = located;
    const [rules, prefs] = await Promise.all([
      bot.rulesFor(located.wallet),
      bot.prefsOf(),
    ]);
    const rule = rules?.followers.find((r) => r.position === position.address);
    const on = isFollowActive(rule);
    return followScreen({
      position,
      rule,
      ref,
      // A choice in hand: the chips it came from stay open.
      adjust: draft !== undefined,
      draft:
        draft ??
        followStartSettings(
          rule,
          on,
          position.activeId >= position.minBin &&
            position.activeId <= position.maxBin,
          prefs.followTrigger,
        ),
      // Turning it on from the bot keeps the rule's limits (the review
      // says them all).
      limits:
        on && rule?.limits ? rule.limits : followLimitsToEnable(rule).limits,
    });
  }
  const tpStateFor = (chatId: number, ref: string) => {
    const state = bot.tpStates.get(chatId);
    if (!state || state.ref !== ref || d.now() > state.expiresAt)
      return undefined;
    state.expiresAt = d.now() + TELEGRAM_MENU_TTL_MS;
    return state;
  };
  const addStateFor = (chatId: number, ref: string) => {
    const state = bot.addStates.get(chatId);
    if (!state || state.ref !== ref || d.now() > state.expiresAt)
      return undefined;
    state.expiresAt = d.now() + TELEGRAM_MENU_TTL_MS;
    return state;
  };
  /** The "➕ Adicionar" screen of a position; `strategy` keeps a choice
   * already made on it. */
  async function addView(
    chatId: number,
    located: Located,
    ref: string,
    strategy?: Strategy,
  ): Promise<Screen> {
    const { position } = located;
    const dollar = worldOf(position) === "USDC";
    const [rules, balanceSol, marketCapUsd, balanceUsdc] = await Promise.all([
      bot.rulesFor(located.wallet),
      bot.balance(),
      bot
        .capOf(position.pool)
        .catch(
          (error) => (logSwallowed("telegram-bot:addView", error), undefined),
        ),
      dollar ? bot.usdcBalance(located.wallet) : undefined,
    ]);
    const chosen = strategy ?? position.strategy ?? ADD_STRATEGY;
    const blocked = addBlocked(position);
    const state: AddState = {
      address: position.address,
      ref,
      strategy: chosen,
      ...(dollar
        ? { dollar: true as const, maxUsd: maxChipUsd(balanceUsdc) }
        : { maxSol: maxChipSol(balanceSol) }),
      expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
    };
    if (blocked) bot.addStates.delete(chatId);
    else bot.addStates.set(chatId, state);
    return addScreen({
      position,
      ref,
      strategy: chosen,
      strategyUnknown: !strategy && !position.strategy,
      balanceSol,
      marketCapUsd,
      automations: bot.automationsOn(rules, position.address),
      ...(dollar ? { dollar: true, balanceUsdc } : {}),
      ...(blocked ? { blocked } : {}),
      // Never ⚡ in the dollar world: its review is always shown.
      ...(!dollar && (await bot.fastOpenOn(located.wallet))
        ? { fast: true }
        : {}),
    });
  }
  const renderTpState = (state: TpState) => {
    // Once open the options stay open: rows that went away with the last of
    // them would put "🗑 Desligar" or "✅ Salvar" under the thumb.
    state.more ||=
      !!state.selection.realizablePnl ||
      !!state.selection.trailing ||
      !!state.selection.outOfRange ||
      typeof state.selection.maxAgeHours === "number";
    return tpslScreen({
      position: state.position,
      rule: state.rule,
      ref: state.ref,
      selection: state.selection,
      exitCost: state.exitCost,
      confirmBelowCost: state.confirmBelowCost,
      priorityFeeLamports: state.priorityFeeLamports,
      more: state.more,
      readAt: state.readAt,
      now: d.now(),
    });
  };
  /** Draw the TP/SL state where the owner sees it, and record which card
   * shows it: "✅ Salvar" and the confirmation of a stop under the exit
   * cost write the STATE, so it must be what a card shows. The edit in
   * place; when it does not land, a new card (the old one goes). When no
   * card goes out either: if Telegram refused the edit the card still
   * shows the state of before, and `revert` puts the state back to it
   * ("reverted"); if the edit's outcome is unknown (timeout, network, 5xx:
   * it may have been applied) or there is nothing to go back to, no card
   * is known to show the state and nothing can be saved from one ("lost")
   * until the TP/SL is opened again. */
  async function drawTp(
    chatId: number,
    state: TpState,
    messageId: number | undefined,
    revert?: () => void,
    about?: CardAbout,
  ): Promise<"shown" | "reverted" | "lost"> {
    const screen = renderTpState(state);
    const edited =
      messageId === undefined
        ? "gone"
        : await bot.edit(
            chatId,
            messageId,
            screen.text,
            screen.keyboard,
            "never",
            about,
          );
    if (edited === "ok") {
      state.card = messageId;
      return "shown";
    }
    try {
      state.card = (
        await bot.api!.sendMessage(
          chatId,
          screen.text,
          { inline_keyboard: screen.keyboard },
          ...aboutArgs(about),
        )
      ).message_id;
    } catch (error) {
      d.log(
        `[telegram] Cartão de TP/SL não enviado: ${errorText(error, [bot.currentToken])}`,
      );
      if (edited === "failed" && revert) {
        revert();
        // A card that went out unseen (a send that timed out) is not it.
        state.card = messageId;
        return "reverted";
      }
      state.card = NO_TPSL_CARD;
      return "lost";
    }
    // The card left behind shows (or may show) another state: it goes.
    if (edited !== "gone") bot.forget(chatId, messageId);
    return "shown";
  }
  /** A command/operation ref against the persisted commands and
   * follow-ups, then the wallet's operations (the status of an operation
   * started elsewhere, e.g. one still in flight). */
  async function locateCommand(
    chatId: number,
    ref: string,
  ): Promise<
    | {
        id: string;
        wallet: string;
        command?: StoredCommand;
        label?: string;
        emoji?: string;
      }
    | undefined
  > {
    const [commands, followUps, secret] = await Promise.all([
      readCommands(d.store),
      readFollowUps(d.store),
      bot.refSecret(),
    ]);
    const match = (id: string) =>
      sameRef(ref, telegramRef(secret, chatId, `op:${id}`));
    const command = [...commands].reverse().find((c) => match(c.id));
    if (command)
      return {
        id: command.id,
        wallet: command.wallet,
        command: command.command as StoredCommand,
        label: command.label,
        emoji: command.emoji,
      };
    const followUp = followUps.find((f) => match(f.opId));
    if (followUp) {
      const op = await d
        .getOperation(followUp.opId, followUp.wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:locateCommand#1", error),
            null
          ),
        );
      return {
        id: followUp.opId,
        wallet: followUp.wallet,
        label: followUp.label,
        emoji: followUp.emoji,
        ...(op && commandFor(op) ? { command: commandFor(op) } : {}),
      };
    }
    const wallet = d.wallet();
    const known = bot.drawnRefs.get(`${chatId}:${ref}`);
    const op = !wallet
      ? undefined
      : known && match(known)
        ? ((await d
            .getOperation(known, wallet)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:locateCommand#2", error),
                null
              ),
            )) ?? undefined)
        : (
            await d
              .operations(wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:locateCommand#3", error),
                  []
                ),
              )
          ).find((o) => match(o.id));
    return op
      ? {
          id: op.id,
          wallet: wallet!,
          ...(commandFor(op) ? { command: commandFor(op) } : {}),
        }
      : undefined;
  }
  return {
    homeView,
    performanceReading,
    moreView,
    actionsView,
    positionView,
    sendPerformance,
    tpslView,
    followView,
    tpStateFor,
    addStateFor,
    addView,
    drawTp,
    locateCommand,
  };
}
