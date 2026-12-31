import { logSwallowed } from "./diagnostic-log";
import type { WriteCommand } from "./telegram-commands";
import { hasClaimable } from "./claim-sale";
import { keptLine } from "./kept-tokens";
import {
  escapeHtml,
  formatSolAmount,
  pairName,
  numberLabel,
} from "./telegram-format";
import {
  tokensStayLine,
  keepSides,
  blockingOperation,
  menuData,
  menuOnly,
  operationCancellable,
  ZAP_SELLS_ANYWAY,
  worldGroups,
  worldTitle,
  RESOLVE_LABEL,
  textScreen,
} from "./telegram-menu";
import type { TelegramBulkMode } from "./telegram-store";
import type { InlineButton } from "./telegram-api";
import { filterWorld, worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import { usdcWorldState } from "./usdc-flag";
import { refusalKind } from "./refusal";
import type { Operation, Position } from "./types";
import { type MenuTarget, BusyError } from "./telegram-bot-types";
import {
  LOCKED,
  PREPARING,
  FAST_PREPARING,
  FAST_STOPPED,
} from "./telegram-bot-texts";
import { dollarOutLine, inFlight } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** The Telegram bot's write commands (telegram-bot.ts): a typed or tapped
 * command into its review (writeCommand), and the bulk lists "⚡ Zap Out
 * todas" / "⏹ Encerrar todas" (writeBulk). */

export function createBotWrite(bot: BotContext) {
  const { d } = bot;
  /** Plan and show the review card ("⏳ Preparando revisão…" first, in place
   * of the menu screen it came from, or as a new message). A rule change
   * that moves no capital is applied directly. An opening of the wizard
   * whose screen said ⚡ Modo rápido (`fast`) is sent right away, without
   * the card, while the switch is still on and its plan has no warning to
   * read. True once done. */
  async function writeCommand(
    chatId: number,
    command: WriteCommand,
    target?: MenuTarget,
    options: { wizard?: string; fast?: boolean } = {},
  ) {
    // A review that expired during this long poll must not linger.
    await bot.sweep();
    const engine = d.vault();
    let messageId = target?.messageId;
    const reply = async (text: string, extra: InlineButton[][] = []) => {
      const keyboard = [...extra, ...(target?.back ?? [])];
      if (messageId !== undefined || target)
        await bot.show(chatId, messageId, textScreen(text, keyboard));
      else
        await bot.send(
          chatId,
          text,
          keyboard.length ? { inline_keyboard: keyboard } : undefined,
        );
      return false;
    };
    if (!engine) return reply(LOCKED);
    // ⚡ Modo rápido: only a tap on a screen that said so, drawn while it
    // was on (the opening wizard's screen, a button marked with it), and
    // only while the switch is still on. A typed command never showed it:
    // always its review. Following is a rule that moves capital later: its
    // review always.
    // An Auto Grid opening from a link (grid) always has its
    // review, whatever the switch says.
    const drawnFast =
      (command.name === "abrir" &&
        (command.grid || command.amountUsd !== undefined)) ||
      // A deposit in US$ (the dollar world) always has its review too.
      (command.name === "adicionar" && command.amountUsd !== undefined)
        ? false
        : command.name === "abrir" && options.wizard
          ? !!options.fast
          : !!target?.fast &&
            command.name !== "seguir" &&
            // The preview is what the owner confirms: never sent from a
            // ⚡ tap, whatever the callback data says.
            command.name !== "rebalancear" &&
            command.name !== "fecharvender" &&
            // What leaves the position, or where its range goes, is read
            // in the review: never sent from a ⚡ tap either.
            command.name !== "retirar" &&
            command.name !== "mover";
    const fast =
      command.name !== "tpsl" &&
      drawnFast &&
      (await bot.fastOpenOn(engine.wallet));
    // TP/SL never needs a review: it is applied right away.
    messageId = await bot.show(
      chatId,
      messageId,
      textScreen(
        command.name === "tpsl"
          ? "⏳ Aplicando…"
          : fast
            ? FAST_PREPARING
            : PREPARING,
        [],
      ),
    );
    const shownId = messageId;
    const id = bot.nonce();
    const seen: { position?: string } = {};
    try {
      const prefs = await bot.prefsOf();
      const prepared = await bot.prepare(
        chatId,
        command,
        engine.wallet,
        engine.grant,
        id,
        prefs,
        () => bot.replacePending(chatId, shownId),
        seen,
      );
      if ("info" in prepared) return await reply(escapeHtml(prepared.info));
      if ("applied" in prepared) {
        await bot.show(chatId, messageId, prepared.applied);
        return true;
      }
      // A warning of the plan (price far from the market, a recent exit of
      // the token) is read on the review, fast mode or not.
      const sendNow = fast && !prepared.attention;
      if (fast && !sendNow) prepared.review.lines.push(FAST_STOPPED);
      await bot.register(chatId, messageId, prepared, engine.wallet, command, {
        menu: !!target,
        ...(options.wizard ? { wizard: options.wizard } : {}),
        // Sent or reviewed as decided here (the opening wizard's screen,
        // the warnings), never by the switch alone.
        fast: sendNow,
      });
      // A grid opening is never "Repetir última": that offer is a plain
      // follower opening, and would carry the grid's width and amount.
      if (command.name === "abrir" && target && !command.grid)
        // Read again: the plan above took its time, and a preference saved
        // meanwhile (a token marked "🔒 Não vender") must not be undone.
        // "Taxas ao sair por cima" chosen for this opening is this opening's
        // alone: the default of the next one is the Ajustes setting
        // (`feesAbove`), which only its own switch writes.
        await bot.savePrefsOf({
          ...(await bot.prefsOf()),
          lastOpen: {
            strategy: command.strategy,
            widthPercent: command.widthPercent,
            amountSol: command.amountSol,
            follow: command.follow,
            ...(command.tpsl ? { tpsl: true } : {}),
            ...(command.feesAbove ? { feesAbove: true } : {}),
            ...(command.abovePercent
              ? { abovePercent: command.abovePercent }
              : {}),
          },
        });
      return true;
    } catch (error) {
      if (error instanceof BusyError) return reply(escapeHtml(error.message));
      // Refused because an earlier operation of this position may still
      // land: its status and a way back, never "🔁 Tentar de novo".
      // (A read that fails here must not replace the refusal's own text.)
      const earlier = seen.position
        ? await inFlightOf(engine.wallet, seen.position).catch(
            (error) => (
              logSwallowed("telegram-bot:writeCommand#1", error),
              undefined
            ),
          )
        : undefined;
      if (earlier) {
        await bot.show(
          chatId,
          messageId,
          textScreen(`❌ ${bot.failure(error)}`, [
            [
              {
                text: "🔄 Ver status",
                callback_data: menuData.opStatus(
                  await bot.commandRef(chatId, earlier.id),
                ),
              },
              {
                text: "⬅ Posição",
                callback_data: menuData.position(
                  await bot.positionRef(chatId, seen.position!),
                ),
              },
            ],
          ]),
        );
        return false;
      }
      return reply(
        `❌ ${bot.failure(error)}`,
        // A read that fails here must not replace the refusal's own text.
        (await failureRows(chatId, error, engine.wallet, seen.position).catch(
          (error) => (
            logSwallowed("telegram-bot:writeCommand#2", error),
            undefined
          ),
        )) ??
          (target?.retry
            ? [[{ text: "🔁 Tentar de novo", callback_data: target.retry }]]
            : []),
      );
    }
  }
  /** Buttons under a refusal that repeating would only repeat: the pending
   * operation's way out ("🧹 Resolver pendência" when nothing of it can
   * still land), or none for a market condition. undefined: any other
   * failure (the caller keeps its "🔁 Tentar de novo"). */
  async function failureRows(
    chatId: number,
    error: unknown,
    wallet: string,
    position: string | undefined,
    /** The refused execution itself still holds the position. */
    own = false,
  ): Promise<InlineButton[][] | undefined> {
    const kind = refusalKind(error);
    if (!kind) return undefined;
    if (kind !== "pending" || !position) return [];
    const held =
      (await operationsOf(wallet, position))
        .filter(
          (op) =>
            !op.cancelledAt &&
            op.status !== "completed" &&
            op.status !== "cancelled" &&
            op.steps.some((s) => s.signature || s.submittedAt),
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ??
      (await blockingOf(wallet, position));
    if (!held) return [];
    const ref = await bot.commandRef(chatId, held.id);
    return [
      [
        ...(operationCancellable(held) && (own || !bot.executingHere(held))
          ? [{ text: RESOLVE_LABEL, callback_data: menuData.opCancel(ref) }]
          : []),
        { text: "🔎 Ver operação", callback_data: menuData.opDetail(ref) },
      ],
    ];
  }
  /** One position's operations: the indexed read, never the whole wallet
   * history (position cards are opened often). */
  const operationsOf = (wallet: string, position: string) =>
    (d.positionOperations
      ? d.positionOperations(wallet, position)
      : d
          .operations(wallet)
          .then((all) => all.filter((op) => op.input.position === position))
    ).catch(
      (error) => (
        logSwallowed("telegram-bot:operationsOf", error),
        [] as Operation[]
      ),
    );
  /** Signed and unfinished: it may still land. */
  const inFlightOf = async (wallet: string, position: string) =>
    (await operationsOf(wallet, position))
      .filter(inFlight)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  /** An earlier operation still holding the position (in flight, or a
   * recent failure, partial run or paused conversion nothing replaced):
   * the position card links to it. */
  const blockingOf = async (wallet: string, position: string) =>
    blockingOperation(await operationsOf(wallet, position), d.now());
  /** "⚡ Zap Out todas" / "⏹ Encerrar todas": one review for every open
   * position (or only `only`, "🔁 Tentar falhas"); Executar runs them one
   * at a time. */
  async function writeBulk(
    chatId: number,
    mode: TelegramBulkMode,
    target?: MenuTarget,
    only?: string[],
  ) {
    await bot.sweep();
    const engine = d.vault();
    if (!engine) return bot.send(chatId, LOCKED);
    let messageId = target?.messageId;
    messageId = await bot.show(chatId, messageId, textScreen(PREPARING, []));
    await bot.replacePending(chatId, messageId);
    try {
      const [open, prefs, keep] = await Promise.all([
        bot.readPositions(engine.wallet),
        bot.prefsOf(),
        // Unreadable: no review of something that sells.
        mode === "close"
          ? bot
              .sellKeepOf(engine.wallet)
              .catch(
                (error) => (logSwallowed("telegram-bot:writeBulk", error), []),
              )
          : bot.sellKeepOf(engine.wallet),
      ]);
      // "Coletar + vender todas": only the positions with fees to collect.
      const claim = mode === "claim";
      const zap = mode === "zapout";
      const wanted = only ? open.filter((p) => only.includes(p.address)) : open;
      const sells = claim || zap;
      const dollarOut = sells ? filterWorld(wanted, "USDC") : [];
      const positions = (sells ? filterWorld(wanted, "SOL") : wanted).filter(
        (p) => !claim || hasClaimable(p),
      );
      // `open` is in the bot's numbering order (SOL first, then dollar), so
      // the review's rows and the targets (the order Executar runs them in)
      // are that one order.
      const grouping = worldGroups(positions);
      if (!positions.length)
        return bot.show(
          chatId,
          messageId,
          textScreen(
            // HTML: the pairs are the tokens' own symbols.
            escapeHtml(
              dollarOut.length
                ? `Nenhuma posição em SOL para ${claim ? "coletar e vender" : "converter"}. ${dollarOutLine(dollarOut, usdcWorldState().sell)}`
                : claim
                  ? "Sem taxas para coletar."
                  : "Nenhuma posição aberta.",
            ),
            menuOnly(),
          ),
        );
      const amountOf = (p: Position) => (claim ? p.feesSol : p.valueSol);
      const solRows = filterWorld(positions, "SOL");
      const dollarRows = filterWorld(positions, "USDC");
      const total = solRows.reduce((sum, p) => {
        const value = amountOf(p);
        return (
          sum +
          (typeof value === "number" && Number.isFinite(value) ? value : 0)
        );
      }, 0);
      const partial = solRows.some((p) => {
        const value = amountOf(p);
        return typeof value !== "number" || !Number.isFinite(value);
      });
      const finiteUsd = (p: Position) =>
        typeof p.valueUsd === "number" && Number.isFinite(p.valueUsd);
      const totalUsd = dollarRows.reduce(
        (sum, p) => sum + (finiteUsd(p) ? p.valueUsd! : 0),
        0,
      );
      const partialUsd = dollarRows.some((p) => !finiteUsd(p));
      const title = claim
        ? "Coletar + vender todas"
        : zap
          ? "Zap Out todas"
          : "Encerrar todas";
      const emoji = claim ? "💸" : zap ? "⚡" : "⏹";
      // What each row will keep (the marked tokens of its pool, as the list
      // is now). Each plan writes the list of its own instant; a row whose
      // plan keeps something else than shown here is not executed.
      const keptOf = (p: Position) =>
        mode === "close"
          ? []
          : keepSides(p.pool, keep).filter((token) => token.kept);
      // A marked reward (a mint that is neither token of its pool) stays
      // too: the plan of its row keeps it, and the review says so.
      const keptRewards = (p: Position) =>
        mode === "close"
          ? []
          : keep.filter(
              (token) =>
                token.mint !== p.pool.x.mint &&
                token.mint !== p.pool.y.mint &&
                (p.rewards ?? []).some((reward) => reward.mint === token.mint),
            );
      // Each row with its number in the list the owner was shown (never its
      // place among the rows kept here: "◎ 1" must be the list's ◎ 1), or
      // none when it is not on a list still valid.
      const listing = await bot.listingStateOf(chatId);
      const keptRows = [
        ...new Map(
          positions
            .flatMap((p) => [...keptOf(p), ...keptRewards(p)])
            .map((token) => [token.mint, token]),
        ).values(),
      ];
      await bot.register(
        chatId,
        messageId,
        {
          review: {
            title,
            emoji,
            lines: [
              ...positions.flatMap((p, i) => {
                const listed = bot.listedNumber(listing, p);
                const row = `${listed ? `${numberLabel(p, listed)} · ` : ""}${pairName(p.pool)} · ${worldOf(p) === "USDC" ? usdText(p.valueUsd) : formatSolAmount(amountOf(p))}`;
                return grouping.grouped &&
                  i === (worldOf(p) === "USDC" ? grouping.sol : 0)
                  ? [
                      worldTitle(
                        worldOf(p),
                        worldOf(p) === "USDC" ? grouping.dollar : grouping.sol,
                      ),
                      row,
                    ]
                  : [row];
              }),
              ...(solRows.length
                ? [
                    `${claim ? "💸 Taxas" : "💰 Total"} ${partial ? "≥ " : "~"}${formatSolAmount(total)}`,
                  ]
                : []),
              ...(dollarRows.length
                ? [
                    `💵 Total em dólar ${partialUsd ? "≥ " : "~"}${usdText(totalUsd)}`,
                  ]
                : []),
              ...(dollarOut.length
                ? [`ℹ️ ${dollarOutLine(dollarOut, usdcWorldState().sell)}`]
                : []),
              claim
                ? "💱 Vende para SOL · impacto máx. 3% cada · valores pequenos ficam"
                : zap
                  ? "💱 Converte para SOL · impacto máx. 3% cada na primeira tentativa"
                  : tokensStayLine(
                      {
                        autoSweepMinutes: prefs.autoSweepMinutes,
                        keepTokens: keep,
                      },
                      positions.flatMap((p) => [p.pool.x.mint, p.pool.y.mint]),
                    ),
              ...keptRows.map((token) =>
                keptLine({ mint: token.mint, symbol: token.symbol }),
              ),
              // What Executar applies to every row, said before it runs.
              ...(zap ? [ZAP_SELLS_ANYWAY] : []),
              `⛽ Taxa de prioridade ${formatSolAmount(prefs.priorityFeeLamports / 1e9, 6)} por transação`,
              "▶ Uma de cada vez, nesta ordem",
            ],
          },
          pending: {
            kind: "bulk",
            mode,
            label: title,
            emoji,
            targets: positions.map((p) => ({
              address: p.address,
              pool: p.pool.address,
              pair: pairName(p.pool),
              ...(mode === "close"
                ? {}
                : {
                    keep: keptOf(p)
                      .map((token) => token.mint)
                      .sort(),
                  }),
            })),
          },
        },
        engine.wallet,
        { name: "bulk", mode, ...(only ? { positions: only } : {}) },
        {
          menu: !!target,
          // ⚡ Modo rápido: "Coletar + vender todas" only. Leaving every
          // position at once ("Zap Out todas", "Encerrar todas") is always
          // reviewed.
          fast: mode === "claim" && (await bot.fastTap(engine.wallet, target)),
        },
      );
    } catch (error) {
      await bot.show(
        chatId,
        messageId,
        textScreen(`❌ ${bot.failure(error)}`, target?.back ?? menuOnly()),
      );
    }
  }
  return {
    writeCommand,
    failureRows,
    operationsOf,
    blockingOf,
    writeBulk,
  };
}
