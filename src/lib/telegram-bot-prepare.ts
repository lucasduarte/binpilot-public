import { logSwallowed } from "./diagnostic-log";
import { toleranceLines } from "./opening-tolerance";
import type { WriteCommand } from "./telegram-commands";
import {
  autoGridCostEstimateText,
  autoGridOpeningTip,
  autoGridWide,
  autoGridWideWarning,
  autoGridRebuildText,
  autoGridAboveText,
  autoGridTriggerCaveat,
  autoGridTriggerLabel,
  gridName,
  type AutoGridSettings,
} from "./auto-grid-policy";
import {
  OPEN_LINK_ACUMULA_NOTICE,
  OPEN_LINK_NOT_RECOMMENDED,
} from "./telegram-open-link";
import {
  errorText,
  linkOpeningIdentity,
  pairName,
  rangeText,
  reviewMessage,
  solCostText,
  usdAmountText,
  type Review,
} from "./telegram-format";
import {
  menuData,
  MENU_STRATEGY_LABELS,
  textScreen,
  type Screen,
} from "./telegram-menu";
import type { TelegramPrefs } from "./telegram-prefs";
import { rememberNotRecommended, rememberCommand } from "./telegram-store";
import { FAST_OPEN_LABEL } from "./opening-checks";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { QUOTE_DECIMALS, USDC_MINT } from "./quote";
import { openingPicture } from "./range-picture";
import { assertUsdcWorldEnabled, usdcWorldState } from "./usdc-flag";
import { assertUsdcOpenAmount, usdcCapsLine } from "./usdc-limits";
import { usdcTotalAtReview } from "./auto-grid-guard";
import { gridOpeningInput } from "./grid-opening";
import { RefusalError } from "./refusal";
import type { OperationInput, Pool, Position } from "./types";
import {
  type StoredCommand,
  type Pending,
  type MenuTarget,
  type Undo,
  UserError,
  BusyError,
} from "./telegram-bot-types";
import {
  TELEGRAM_UNDO_MS,
  ADD_STRATEGY,
  FOLLOW_NAME,
  DOLLAR_ADD_UNIT,
} from "./telegram-bot-texts";
import {
  dollarCommandRefusal,
  resultHead,
  limitsOf,
  networkSol,
  costLines,
  aboutPending,
  expiredCard,
  byAddress,
} from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";
import {
  depositTolerance,
  positionLines,
  hookAck,
  hookLines,
  type PendingSpec,
  type Prepared,
  type PrepareRun,
  type PreparePosition,
} from "./telegram-bot-prepare-run";
import { LADDER_OWNS_POSITION } from "./telegram-bot-menu-tap";
import { prepareOpen } from "./telegram-bot-prepare-open";
import {
  prepareClose,
  prepareExitSell,
  prepareClaim,
} from "./telegram-bot-prepare-exit";
import { prepareRebalance, prepareReshape } from "./telegram-bot-prepare-shape";
import { prepareMove, prepareRemove } from "./telegram-bot-prepare-part";
import { openingContext } from "./telegram-bot-opening-context";
import { prepareAdd } from "./telegram-bot-prepare-add";
import { prepareFollow } from "./telegram-bot-prepare-follow";
import { prepareTpsl } from "./telegram-bot-prepare-tpsl";
import { prepareEdgeFlip } from "./telegram-bot-prepare-levels";

/** A command's review in the Telegram bot (telegram-bot.ts): prepare
 * turns a command into its review card (or applies one that moves no
 * capital), register keeps it until ✅ Executar, and an open review is
 * replaced, discarded or expired. */

export function createBotPrepare(bot: BotContext) {
  const { d } = bot;
  async function prepareGridOpening(
    command: Extract<WriteCommand, { name: "abrir" }>,
    grid: AutoGridSettings,
    pool: Pool,
    warnings: string[],
    run: {
      wallet: string;
      grant: string;
      id: string;
      prefs: TelegramPrefs;
      replan: boolean;
    },
    release: () => Promise<void>,
    dollarAmount?: string,
  ): Promise<Prepared> {
    const dollar = dollarAmount !== undefined;
    const name = gridName({ settings: grid });
    // The input is built by the shared opening (grid-opening.ts), the same
    // one the engine's open-position command uses.
    const opening = gridOpeningInput(
      pool,
      grid,
      {
        dollar,
        value: dollar ? dollarAmount : command.amountSol,
        name,
      },
      limitsOf(run.prefs),
      (p) => depositTolerance(run.prefs, p),
    );
    if (!opening.ok) throw new UserError(opening.problem);
    const { settings, tolerance } = opening;
    const input: OperationInput = { ...opening.input, ...hookAck(pool) };
    await release();
    // Asked now, collected after the plan: lines of the review only.
    const contextRead = openingContext(bot, run.wallet, pool);
    const [{ op, reviewHash }, cap] = await Promise.all([
      bot.planOperation(
        input,
        run.wallet,
        run.grant,
        run.id,
        run.replan ? { replan: true } : undefined,
      ),
      bot.capOf(pool),
    ]);
    // On the operation's id too: a review rebuilt from the operation alone
    // (the slippage retry, after the command list rolled over) keeps it.
    if (command.notRecommended) await rememberNotRecommended(op.id, d.store);
    const context = await contextRead;
    const pair = pairName(pool);
    const bins = Number(op.details.autoGridBins);
    // The dollar world's review: the network cost stays in SOL (fees and rent
    // are always SOL) and says what it is in US$; the caps are shown.
    const solUsd = dollar
      ? await d
          .solPrice()
          .catch(
            (error) => (
              logSwallowed("telegram-bot:prepareGridOpening", error),
              undefined
            ),
          )
      : undefined;
    const rent = Number(op.details.rentEstimateSol);
    const world = dollar ? usdcWorldState() : undefined;
    const capsLine = world && usdcCapsLine(world.maxOpenUsd, world.maxTotalUsd);
    return {
      review: {
        title: `Abrir ${name}`,
        emoji: "🔁",
        pair,
        // A grid opening only comes from the link: the pool by address.
        identity: linkOpeningIdentity(pool),
        lines: [
          ...hookLines(op),
          ...(command.legacyAcumula ? [`ℹ️ ${OPEN_LINK_ACUMULA_NOTICE}`] : []),
          dollar
            ? `💰 Capital: ${usdAmountText(dollarAmount)} (USDC)`
            : `💰 ${command.amountSol} SOL`,
          ...(command.notRecommended
            ? [`⚠️ ${OPEN_LINK_NOT_RECOMMENDED}`]
            : []),
          ...(dollar
            ? ["💵 Pool em dólar (USDC): tudo em USD, nunca misturado com SOL"]
            : []),
          `📏 ${settings.widthPercent}% abaixo${autoGridAboveText(settings)}${
            Number.isFinite(bins) && bins > 0 ? ` · ${bins} bins` : ""
          } · ${rangeText(
            {
              minBin: op.input.minBin ?? input.minBin!,
              maxBin: op.input.maxBin ?? input.maxBin!,
              activeId: Number(op.details.activeId ?? pool.activeId),
              pool,
            },
            cap,
          )}`,
          ...(opening.note ? [`✂️ ${opening.note}`] : []),
          dollar
            ? "🧩 Bid-Ask · todo o USDC abaixo do preço"
            : "🧩 Bid-Ask · todo o SOL abaixo do preço",
          // The rebuild this pool's bin step really gives (the engine's
          // minimum shift may set it, not the percent or the minutes).
          `🎯 Gatilho em preço: ${autoGridTriggerLabel(settings)} · ${autoGridRebuildText(settings, pool.binStep)}`,
          ...(autoGridTriggerCaveat(settings)
            ? [`⚠️ ${autoGridTriggerCaveat(settings)}`]
            : []),
          // What the chosen trigger may cost a day (its fees, the spacing of
          // a small one, the fixed budget).
          // Wider than one transaction: its rebalance goes in blocks, and
          // the warning carries the cost of all of them.
          // At the transport's tip the engine reserves (stored when the
          // opening was planned): a wide grid's budget warning too.
          Number.isFinite(bins) && autoGridWide(bins)
            ? `🧱 ${autoGridWideWarning(bins, settings, op.input.priorityFeeLamports, autoGridOpeningTip(op.details))}`
            : `💸 ${autoGridCostEstimateText(settings, op.input.priorityFeeLamports, 1, autoGridOpeningTip(op.details))}`,
          "🔁 O token entra na lista 🔒 Não vender. Sem TP/SL nem Zap Out: sair é só sacar.",
          ...toleranceLines(tolerance, pool.binStep),
          ...(dollar
            ? [
                `⛽ Taxas/aluguel: ~${solCostText(networkSol(op) + (Number.isFinite(rent) ? rent : 0), solUsd)}`,
                ...costLines(op, { solUsd }).slice(1),
                ...(capsLine ? [`🧮 ${capsLine}`] : []),
              ]
            : costLines(op)),
          ...context.lines,
          ...warnings,
          ...bot.checkLines(op),
        ],
      },
      pending: {
        kind: "operation",
        opId: op.id,
        reviewHash,
        label: `Abrir ${name} ${pair}`,
        emoji: "🔁",
        picture: openingPicture({
          pool,
          minBin: op.input.minBin ?? input.minBin!,
          maxBin: op.input.maxBin ?? input.maxBin!,
          activeId: Number(op.details.activeId ?? pool.activeId),
          strategy: op.input.strategy ?? "bidask",
          amount: dollar
            ? usdAmountText(dollarAmount)
            : `${command.amountSol} SOL`,
          value: cap,
          name,
        }),
      },
      ...(bot.attentionOf(op, warnings) ||
      command.notRecommended ||
      context.brake
        ? { attention: true as const }
        : {}),
    };
  }
  /** The USDC balance of the wallet in US$ (its associated account), or
   * undefined when it cannot be read (fail-soft: the plan's simulation and
   * the send check it again). */
  async function usdcBalance(wallet: string): Promise<number | undefined> {
    if (!d.sweep) return undefined;
    const read = await d.sweep
      .tokens(wallet)
      .catch(
        (error) => (logSwallowed("telegram-bot:usdcBalance", error), undefined),
      );
    if (!read) return undefined;
    const found = read.holdings.filter((h) => h.mint === USDC_MINT);
    if (!found.length) return 0;
    return found.reduce(
      (sum, h) =>
        sum +
        Number(h.amountAtomic) / 10 ** (h.decimals ?? QUOTE_DECIMALS.USDC),
      0,
    );
  }
  /** "➕ Adicionar" in US$ to a position of the dollar world: the same plan
   * as the panel's add (action "add", the position's own range, only USDC
   * below the price), the world's checks at review time (the engine checks
   * them again at the plan and at the send) and a review in US$. */
  async function prepareDollarAdd(
    command: Extract<WriteCommand, { name: "adicionar" }>,
    position: Position,
    pair: string,
    wallet: string,
    grant: string,
    id: string,
    prefs: TelegramPrefs,
    release: () => Promise<void>,
  ): Promise<Prepared> {
    const amountText = command.amountUsd;
    if (amountText === undefined)
      throw new RefusalError("limit", DOLLAR_ADD_UNIT);
    const amountUsd = Number(amountText);
    // The world, its grid switch and the optional caps (also checked by the
    // engine at the plan and at the send).
    assertUsdcWorldEnabled("grid");
    const world = usdcWorldState();
    assertUsdcOpenAmount(amountUsd, world.maxOpenUsd, "add");
    const warnings: string[] = [];
    const total = await usdcTotalAtReview(amountUsd, wallet, world.maxTotalUsd);
    if (total.warning) warnings.push(total.warning);
    const have = await usdcBalance(wallet);
    if (have !== undefined && amountUsd > have)
      throw new UserError(
        `Saldo de USDC insuficiente: a carteira tem ${usdText(have)} e o depósito é de ${usdAmountText(amountText)}.`,
      );
    const strategy = command.strategy ?? position.strategy ?? ADD_STRATEGY;
    const tolerance = depositTolerance(prefs, position.pool);
    const automations = bot.automationsOn(
      await bot.rulesFor(wallet),
      position.address,
    );
    const inRange =
      position.activeId >= position.minBin &&
      position.activeId <= position.maxBin;
    await release();
    const [{ op, reviewHash }, cap, poolWarnings, solUsd] = await Promise.all([
      bot.planOperation(
        {
          action: "add",
          pool: position.pool.address,
          position: position.address,
          strategy,
          minBin: position.minBin,
          maxBin: position.maxBin,
          amountX: "0",
          amountY: amountText,
          slippageBps: tolerance.bps,
          priorityFeeLamports: prefs.priorityFeeLamports,
          ...hookAck(position.pool),
        },
        wallet,
        grant,
        id,
      ),
      bot.capOf(position.pool),
      bot.warningsFor(position.pool.address),
      d
        .solPrice()
        .catch(
          (error) => (
            logSwallowed("telegram-bot:prepareDollarAdd", error),
            undefined
          ),
        ),
    ]);
    warnings.push(...poolWarnings);
    const rent = Number(op.details.rentEstimateSol);
    const capsLine = usdcCapsLine(world.maxOpenUsd, world.maxTotalUsd);
    return {
      review: {
        title: "Adicionar liquidez",
        emoji: "➕",
        pair,
        lines: [
          ...hookLines(op),
          `💰 +${usdAmountText(amountText)} (USDC)`,
          "💵 Pool em dólar (USDC): tudo em USD, nunca misturado com SOL",
          ...positionLines(position, cap),
          `🧩 ${MENU_STRATEGY_LABELS[strategy]} · mesma faixa${
            position.strategy && position.strategy !== strategy
              ? ` (a posição está em ${MENU_STRATEGY_LABELS[position.strategy]}: o que já entrou não muda)`
              : !position.strategy && !command.strategy
                ? " (padrão: a distribuição desta posição não está registrada)"
                : ""
          }`,
          ...(inRange
            ? [
                "🌾 Preço na faixa: o USDC entra só nos bins do preço para baixo",
              ]
            : []),
          "ℹ️ O valor entra como capital colocado: o PnL e o ciclo do Auto Grid contam este aporte, sem virar lucro.",
          ...toleranceLines(tolerance, position.pool.binStep),
          ...(automations.length
            ? [
                `⏸ ${automations.join(" e ")}: ${automations.length > 1 ? "pausam" : "pausa"} durante o depósito e ${automations.length > 1 ? "voltam" : "volta"} ao concluir${automations.includes(FOLLOW_NAME) ? " (o acompanhamento volta pela posição como ficar, ou avisa se não puder)" : ""}`,
              ]
            : []),
          `⛽ Taxas/aluguel: ~${solCostText(networkSol(op) + (Number.isFinite(rent) ? rent : 0), solUsd)}`,
          ...costLines(op, { solUsd }).slice(1),
          ...(capsLine ? [`🧮 ${capsLine}`] : []),
          ...warnings,
          ...bot.checkLines(op),
        ],
      },
      pending: {
        kind: "operation",
        opId: op.id,
        reviewHash,
        label: `Adicionar ${pair}`,
        emoji: "➕",
        position: position.address,
      },
      ...(bot.attentionOf(op, warnings) ? { attention: true as const } : {}),
    };
  }
  async function prepare(
    chatId: number,
    command: WriteCommand,
    wallet: string,
    grant: string,
    id: string,
    prefs: TelegramPrefs,
    /** Frees the chat's open review right before a new one is planned. */
    release: () => Promise<void> = async () => undefined,
    /** Filled with the position the command resolved to. */
    seen: { position?: string } = {},
    /** The automatic re-plan of a refused opening (planOpeningAgain): its
     * review checks wait for nothing. */
    replan = false,
  ): Promise<Prepared> {
    const run: PrepareRun = {
      bot,
      chatId,
      wallet,
      grant,
      id,
      prefs,
      release,
      replan,
      prepareGridOpening,
      prepareDollarAdd,
      registerUndo,
    };
    if (command.name === "abrir") return prepareOpen(run, command);
    const position = await bot.resolvePosition(
      chatId,
      wallet,
      command.position,
      // What the dollar world never takes (a follower, a reshape, a sale
      // with its switch off): a plain number can only be the SOL one.
      command.name === "seguir" ||
        command.name === "reshape" ||
        command.name === "mover" ||
        ((command.name === "zapout" || command.name === "fecharvender") &&
          !usdcWorldState().sell),
    );
    seen.position = position.address;
    // The dollar world only closes (withdraws), collects without a sale and
    // rebalances its grid: the engine's own refusal texts, said before any
    // plan or read.
    const dollarRefusal =
      worldOf(position) === "USDC"
        ? dollarCommandRefusal(command, usdcWorldState().sell)
        : undefined;
    if (dollarRefusal) throw new RefusalError("limit", dollarRefusal);
    const busy = bot.busyFor(position.address);
    if (busy) throw new BusyError(busy);
    const pair = pairName(position.pool);
    const at: PreparePosition = { ...run, position, pair };
    if (command.name === "fechar" || command.name === "zapout")
      return prepareClose(at, command);
    if (command.name === "rebalancear") return prepareRebalance(at, command);
    if (command.name === "fecharvender") return prepareExitSell(at);
    if (command.name === "retirar") return prepareRemove(at, command);
    // A ladder's part takes no follower, no TP/SL and no move of its range
    // (split-ladder-*.ts): the typed commands too, like the panel and the
    // taps. Its own refusal comes first: "use ♻️ Reshape" would send the
    // owner to another one.
    const refuseLadderPart = async () => {
      const ladders = (await bot.d.ladders?.list(wallet)) ?? [];
      if (
        ladders.some(
          (rule) =>
            rule.state !== "ended" &&
            rule.parts.some((part) => part.position === position.address),
        )
      )
        throw new RefusalError("limit", LADDER_OWNS_POSITION);
    };
    if (command.name === "mover") {
      await refuseLadderPart();
      return prepareMove(at, command);
    }
    if (command.name === "coletar") return prepareClaim(at, command);
    if (command.name === "reshape" && command.edgeFlip !== undefined)
      return prepareEdgeFlip(at, command);
    if (command.name === "reshape") return prepareReshape(at, command);
    if (command.name === "adicionar") return prepareAdd(at, command);
    await refuseLadderPart();
    if (command.name === "seguir") return prepareFollow(at, command);
    return prepareTpsl(at, command);
  }
  function registerUndo(chatId: number, run: Undo["run"]) {
    const id = bot.nonce();
    const now = d.now();
    for (const [key, value] of bot.undos)
      if (value.expiresAt < now) bot.undos.delete(key);
    bot.undos.set(id, { chatId, expiresAt: now + TELEGRAM_UNDO_MS, run });
    return id;
  }
  /** Register a prepared review and show its card (in place). `fast` (the
   * ⚡ Modo rápido, as decided by the caller: a tap on a screen that said
   * so, the switch still on, no warning in the plan): the review is
   * approved by the tap that asked for it; no card waits for "✅ Executar",
   * it runs right away (the same run as that tap) on a card without
   * buttons. With `deferFast` it is not run here: the caller runs the
   * returned `runFast` once it let go of what it holds (the sweep's lock,
   * which the run takes itself). */
  async function register(
    chatId: number,
    messageId: number | undefined,
    prepared: { review: Review; pending: PendingSpec },
    wallet: string,
    /** What "🔁 Revisar de novo" re-plans; absent = nothing to redo. */
    command: StoredCommand | undefined,
    options: {
      menu: boolean;
      wizard?: string;
      /** The card of a review that draws its own (the sweep's, with its
       * dust list), given the review's id. */
      card?: (id: string) => Screen;
      fast?: boolean;
      deferFast?: boolean;
    },
  ): Promise<{ entry: Pending; runFast?: () => Promise<void> }> {
    const id = bot.nonce();
    const fast = !!options.fast;
    const sending = fast ? reviewMessage(prepared.review, FAST_OPEN_LABEL) : "";
    // No button: nothing on it waits for a tap.
    const card: Screen = fast
      ? textScreen(`${sending}\n⏳ Enviando…`, [])
      : (options.card?.(id) ?? {
          text: reviewMessage(prepared.review),
          keyboard: [
            [
              { text: "✅ Executar", callback_data: `x:${id}` },
              { text: "✖ Cancelar", callback_data: `c:${id}` },
            ],
            ...(options.wizard
              ? [
                  [
                    {
                      text: "⬅ Voltar",
                      callback_data: menuData.back(options.wizard),
                    },
                  ],
                ]
              : []),
          ],
        });
    const shown = await bot.show(
      chatId,
      messageId,
      card,
      aboutPending(prepared.pending),
    );
    const commandId =
      prepared.pending.kind === "operation" ? prepared.pending.opId : id;
    const entry = {
      ...prepared.pending,
      nonce: id,
      chatId,
      messageId: shown,
      expiresAt: d.now() + bot.reviewTtlMs,
      wallet,
      commandId,
      ...(command ? { redo: await bot.commandRef(chatId, commandId) } : {}),
      ...(prepared.pending.position
        ? { ref: await bot.positionRef(chatId, prepared.pending.position) }
        : {}),
      ...(options.menu ? { menu: true } : {}),
      ...(options.wizard ? { wizard: options.wizard } : {}),
    } as Pending;
    bot.pending.set(id, entry);
    // Stored by address: "🔁 Revisar de novo" never targets another
    // position if the list order changed.
    const stored =
      command && "position" in command && prepared.pending.position
        ? { ...command, position: byAddress(prepared.pending.position) }
        : command;
    if (stored)
      await rememberCommand(
        {
          id: commandId,
          wallet,
          command: stored,
          label: prepared.pending.label,
          ...(prepared.pending.emoji ? { emoji: prepared.pending.emoji } : {}),
          at: d.now(),
        },
        d.store,
      ).catch((error) =>
        d.log(`[telegram] Comando não registrado: ${errorText(error)}`),
      );
    await bot.audit(
      `Telegram: revisão de ${prepared.pending.label}`,
      { command: command?.name, position: prepared.pending.position },
      "info",
      wallet,
    );
    // ⚡ Modo rápido: the tap that asked for it approved it, single use like
    // its "✅ Executar".
    const runFast = async () => {
      if (bot.pending.get(id) !== entry) return;
      bot.pending.delete(id);
      await bot.runApproved(entry, "x", async () => undefined, { sending });
    };
    if (!fast) {
      bot.track(bot.showPicture(entry));
      return { entry };
    }
    if (options.deferFast) return { entry, runFast };
    await runFast();
    return { entry };
  }
  /** ⚡ Modo rápido for a tap: its button was drawn on a screen that said
   * so (`target.fast`) and the switch is still on. */
  const fastTap = async (wallet: string, target?: MenuTarget) =>
    !!target?.fast && (await bot.fastOpenOn(wallet));
  /** A new review replaces the chat's open one: its plan is released first
   * (the position's reservation is then free) and its card says so. */
  async function replacePending(chatId: number, messageId?: number) {
    const previous = bot.pendingOf(chatId);
    if (previous)
      await discard(
        previous,
        previous.messageId === messageId
          ? undefined
          : textScreen(`${resultHead(previous)}\n↺ Substituída`, []),
      );
  }
  // ---- confirmation --------------------------------------------------------
  /** Release a review (its plan cancelled); `screen` replaces the card. */
  async function discard(entry: Pending, screen?: Screen) {
    bot.pending.delete(entry.nonce);
    bot.dropPicture(entry);
    if (entry.kind === "operation" && !entry.keep)
      await d
        .cancel(entry.opId, entry.wallet)
        .catch((error) =>
          d.log(`[telegram] Cancelamento falhou: ${errorText(error)}`),
        );
    if (screen)
      await bot.show(
        entry.chatId,
        entry.messageId,
        screen,
        aboutPending(entry),
      );
  }
  async function sweep() {
    const now = d.now();
    for (const entry of [...bot.pending.values()])
      if (now > entry.expiresAt) await discard(entry, expiredCard(entry));
    for (const [key, value] of bot.undos)
      if (now > value.expiresAt) bot.undos.delete(key);
  }
  return {
    usdcBalance,
    prepare,
    register,
    fastTap,
    replacePending,
    discard,
    sweep,
  };
}
