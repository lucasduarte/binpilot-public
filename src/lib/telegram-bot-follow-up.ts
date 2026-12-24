import { countOf } from "./plural";
import type { CardAbout } from "./telegram-log";
import { logSwallowed } from "./diagnostic-log";
import {
  isSlippageFailure,
  slippageRetryBlockReason,
} from "./slippage-retry-policy";
import {
  REALIZED_UNVERIFIED,
  cycleUnproven,
  realizedExitPnl,
} from "./realized-exit-pnl";
import { activeBinTolerance } from "./range-follow-policy";
import type { WriteCommand } from "./telegram-commands";
import { isClaimSale } from "./claim-sale";
import {
  besideDollars,
  closedDollars,
  errorText,
  escapeHtml,
  formatSignedPercent,
  formatSignedSol,
  operationSettled,
  progressText,
  realizedDollars,
  receivedSol,
  receivedUsdc,
  resultMessage,
  userErrorText,
  type ResultExtras,
} from "./telegram-format";
import {
  menuData,
  menuOnly,
  operationCancellable,
  operationPartlyDone,
  operationKeyboard,
  operationResumable,
  operationReviewable,
  resultKeyboard,
  type OperationButtons,
} from "./telegram-menu";
import {
  readAttentionNotices,
  readCommands,
  readReplacedOpenings,
  forgetAttentionNotices,
  rememberReplacedOpening,
  readFollowUps,
  rememberCommand,
  removeFollowUp,
  saveFollowUp,
  type TelegramFollowUp,
} from "./telegram-store";
import {
  REANCHOR_MAX_ATTEMPTS,
  REANCHOR_MAX_DEVIATION_BPS,
  binDeviationBps,
  nothingSigned,
  openingRefusal,
  openingRefusedByPrice,
  openingUnsent,
  priceMovedError,
  priceMovedOpeningText,
  priceMovedRangeText,
  priceMovedUnsentText,
  reanchorDecision,
  openingOutcome,
  openingOutcomeNotice,
  reanchoredLine,
  releaseReanchor,
  watchReanchor,
  type HeldNotice,
  type HeldOutcome,
  type ReanchorState,
} from "./opening-reanchor";
import { marketPriceLine } from "./opening-checks";
import { holdChain, type OpeningHold } from "./opening-hold";
import { TelegramApiError, type InlineButton } from "./telegram-api";
import { usdText } from "./portfolio-usd-totals";
import { operationQuote } from "./quote";
import type { Operation, RangeFollowRule } from "./types";
import {
  RETRY_LABEL,
  PROGRESS_EDIT_MS,
  FOLLOW_UP_BACKOFF_MS,
  SELF_ENDING_NOTE,
  HEALED_ATTENTION_WINDOW_MS,
} from "./telegram-bot-texts";
import {
  inFlight,
  resultHead,
  commandFor,
  depositBinStep,
  retrySlippageBps,
} from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** What the Telegram bot shows after ✅ Executar (telegram-bot.ts): the
 * result card's buttons and extras, the follow-up that reports an execution
 * until it settles (and resumes after a restart), and an opening refused or
 * re-anchored into a new attempt. */

/** Final for the bot: settled, or an opening refused by the price (its
 * signed, unsent steps never look settled). */
const refusedSettled = (op: Operation) =>
  operationSettled(op) || openingRefusedByPrice(op);
/** An opening planned again by itself had no review at its new price:
 * the pool against the market goes with its result (above or below). */
const reanchorPrice = (op: Operation) => {
  const line = marketPriceLine(op.details ?? {});
  return line && !line.muted ? `\n${escapeHtml(line.text)}` : "";
};
type ReanchorNote = {
  note: string;
  /** No command on record to plan again: no "🔁 Tentar de novo". */
  noRetry?: boolean;
  /** An attention notice of the attempt was in the chat and now says
   * there is nothing to resolve. */
  rewrote?: boolean;
};

export function createBotFollowUp(bot: BotContext) {
  const { d } = bot;
  /** Result buttons for a finished (or timed-out) operation. */
  async function resultButtons(
    op: Operation,
    record: TelegramFollowUp,
    settled: boolean,
    /** Drawn by this operation's own follow-up (its hold ends with it). */
    own = false,
  ) {
    const opRef = await bot.commandRef(record.chatId, record.opId);
    if (!settled) return resultKeyboard({ outcome: "running", opRef });
    const position = op.input.position;
    const ref = position
      ? await bot.positionRef(record.chatId, position)
      : undefined;
    if (op.status === "completed" && !operationResumable(op))
      return resultKeyboard({
        outcome:
          op.input.action === "open"
            ? "opened"
            : op.input.action === "close"
              ? "closed"
              : "changed",
        ref,
        ...(operationQuote(op) === "USDC" ? { dollar: true } : {}),
      });
    // Failed, partial or paused: the way out is on the card itself.
    return operationKeyboard(
      await operationButtons(
        record.chatId,
        op,
        record.commandId,
        undefined,
        own,
      ),
    );
  }
  /** What an operation's card offers: retry (nothing confirmed, nothing in
   * flight, a command to re-plan), cancel (no signature can land), resume
   * (the panel's "Executar somente o restante") and its position. */
  async function operationButtons(
    chatId: number,
    op: Operation,
    commandId?: string,
    commands?: Awaited<ReturnType<typeof readCommands>>,
    /** Its own follow-up draws the final card: that hold is ending. */
    own = false,
  ): Promise<OperationButtons> {
    const stored = (commands ?? (await readCommands(d.store))).find(
      (c) => c.id === (commandId ?? op.id),
    );
    // Executing here right now (its signature may be on its way): only
    // "🔄 Ver status" until it ends.
    const busy = !own && !!executingHere(op);
    // Ended by the engine itself in a moment: no way out to choose here.
    const selfEnding = !!d.openingEndsItself?.(op);
    const retry =
      !busy &&
      ["failed", "cancelled", "review"].includes(op.status) &&
      !op.steps.some((s) => s.status === "confirmed") &&
      !inFlight(op) &&
      (!!stored?.command || !!commandFor(op))
        ? await bot.commandRef(chatId, stored?.id ?? op.id)
        : undefined;
    const slippage =
      retry && isSlippageFailure(op) && !slippageRetryBlockReason(op)
        ? retrySlippageBps(op.input.slippageBps)
        : undefined;
    const buttons: OperationButtons = {
      ref: await bot.commandRef(chatId, op.id),
      ...(retry ? { retryRef: retry } : {}),
      ...(slippage ? { slippageBps: slippage } : {}),
      ...(slippage && depositBinStep(op)
        ? { slippageBins: activeBinTolerance(slippage, depositBinStep(op)) }
        : {}),
      cancel: !busy && !selfEnding && operationCancellable(op),
      partial: operationPartlyDone(op),
      resume: !busy && !selfEnding && operationResumable(op),
      review: !busy && !!d.reviewRemainingExit && operationReviewable(op),
      // An opening that never deposited has no position to go back to.
      ...(op.input.position &&
      (op.input.action !== "open" ||
        op.steps.some((s) => s.status === "confirmed"))
        ? { positionRef: await bot.positionRef(chatId, op.input.position) }
        : {}),
    };
    try {
      d.noteButtons?.(op, {
        busy,
        retry: !!retry,
        hasCommand: !!stored?.command || !!commandFor(op),
        inFlight: inFlight(op),
        slippageBps: slippage,
        cancel: !!buttons.cancel,
        resume: !!buttons.resume,
        position: !!buttons.positionRef,
      });
    } catch {
      /* diagnostics never change the card */
    }
    return buttons;
  }
  /** The bot's own execution holding this operation (or its position). */
  const executingHere = (op: Operation) =>
    bot.busyFor(op.input.position) ?? bot.busyFor(`op:${op.id}`);
  /** A zap out's conversion swaps; undefined when one cannot be read (the
   * received SOL would come out short). */
  async function zapChildren(op: Operation, wallet: string) {
    const children = await Promise.all(
      (op.zapOut?.tokens ?? [])
        .map((t) => t.operationId)
        .filter((id): id is string => !!id)
        .map((id) =>
          d
            .getOperation(id, wallet)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:zapChildren", error),
                null
              ),
            ),
        ),
    );
    return children.every((child) => !!child)
      ? (children as Operation[])
      : undefined;
  }
  async function resultExtras(
    op: Operation,
    record: TelegramFollowUp,
  ): Promise<ResultExtras> {
    // "Coletar + vender": the SOL its claim and sales actually brought.
    if (
      op.status === "completed" &&
      isClaimSale(op) &&
      op.zapOut?.state === "completed"
    ) {
      const children = await zapChildren(op, record.wallet);
      // A dollar-world sale is read in US$ (the USDC that arrived).
      const dollar = (op.quote ?? op.input.quote) === "USDC";
      const received =
        children &&
        (dollar ? receivedUsdc(op, children) : receivedSol(op, children));
      const kept = (op.exitPreview?.tokens ?? [])
        .filter((token) => token.status === "kept")
        .map((token) => token.mint);
      return {
        ...(received !== undefined
          ? dollar
            ? { receivedUsdc: received }
            : { receivedSol: received }
          : {}),
        ...(kept.length ? { tickers: await bot.tickers(kept) } : {}),
      };
    }
    if (op.status !== "completed" || op.input.action !== "close") return {};
    const extras: ResultExtras = {};
    const dollarSale = (op.quote ?? op.input.quote) === "USDC";
    if (op.input.zapOut && op.zapOut?.state === "completed") {
      const children = await zapChildren(op, record.wallet);
      const received =
        children &&
        (dollarSale ? receivedUsdc(op, children) : receivedSol(op, children));
      if (received !== undefined)
        extras[dollarSale ? "receivedUsdc" : "receivedSol"] = received;
    }
    // A Zap Out reports what actually arrived (slippage, fees, tip, rent).
    // (The dollar world has no SOL cycle to read it from: its close is
    // reported in US$ below.)
    const realized =
      !dollarSale &&
      op.input.zapOut &&
      op.zapOut?.state === "completed" &&
      realizedExitPnl(
        op,
        await d
          .operations(record.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:resultExtras#1", error),
              [] as Operation[]
            ),
          ),
      );
    const closed = realized
      ? undefined
      : ((
          await d
            .closedPnl?.(record.wallet, [op])
            .catch(
              (error) => (
                logSwallowed("telegram-bot:resultExtras#2", error),
                undefined
              ),
            )
        )?.[0]?.closedPnl ?? op.closedPnl);
    if (realized)
      extras.pnl = {
        // This app's receipts only: marked when its cycle is known to be
        // unproven (liquidity of the position moved elsewhere).
        text: `${formatSignedSol(realized.sol)}${realized.solPercent !== undefined ? ` (${formatSignedPercent(realized.solPercent)})` : ""}${besideDollars(...realizedDollars(realized))}${cycleUnproven(op) ? ` · ${REALIZED_UNVERIFIED}` : ""}`,
        // A token kept by the owner's mark was not sold: it is in this
        // number at the withdrawal's reference price, so it is an estimate.
        ...(realized.kept?.length ? { estimate: true } : {}),
      };
    else if (
      // The dollar world's close: its result is in US$ (it has no SOL one).
      closed &&
      closed.quote === "USDC" &&
      closed.status !== "unavailable" &&
      typeof closed.usd === "number" &&
      Number.isFinite(closed.usd)
    )
      extras.pnl = {
        text: `${usdText(closed.usd, true)}${closed.usdPercent !== undefined ? ` (${formatSignedPercent(closed.usdPercent)})` : ""}`,
      };
    else if (
      closed &&
      closed.status !== "unavailable" &&
      typeof closed.sol === "number" &&
      Number.isFinite(closed.sol)
    )
      extras.pnl = {
        text: `${formatSignedSol(closed.sol)}${closed.solPercent !== undefined ? ` (${formatSignedPercent(closed.solPercent)})` : ""}${besideDollars(...closedDollars(closed))}`,
        ...(op.zapOut?.kept?.length ? { estimate: true } : {}),
      };
    else if (record.pnl) extras.pnl = { text: record.pnl, estimate: true };
    return extras;
  }
  /** Report on an execution until it settles (or the poll window ends).
   * `run` executes it first; without it, a persisted follow-up is resumed. */
  async function followUp(
    record: TelegramFollowUp,
    run?: {
      grant: string;
      reviewHash: string;
      editable?: boolean;
      /** The attention notice held for an earlier attempt of this opening,
       * still to be sent or dropped. */
      held?: HeldNotice;
    },
  ) {
    if (bot.followed.has(record.opId)) return;
    bot.followed.add(record.opId);
    /** Every attempt of this opening so far, this one last. */
    const chainIds = [...(record.reanchor?.previous ?? []), record.opId];
    for (const id of chainIds)
      bot.answering.set(id, (bot.answering.get(id) ?? 0) + 1);
    // With the grant of the owner's tap a refused opening is planned again
    // here: the recovery leaves the notice of its pause to this follow-up.
    if (run)
      watchReanchor(record.opId, {
        label: record.label,
        previous: record.reanchor?.previous ?? [],
        card: record,
      });
    /** The notice an earlier process held for this opening and left on
     * record: this follow-up, resumed, decides about it like the one that
     * held it. */
    let adopted:
      | { opId: string; chain: string[]; notice: HeldNotice }
      | undefined;
    /** Every attempt of this opening: this follow-up's own, and those the
     * hold on record knows beyond them. What is told is read from all. */
    let allIds = chainIds;
    /** A later attempt replaced this one (the record of this follow-up was
     * left behind): it tells nothing and leaves the card to the later one,
     * followed from here when nothing else follows it (`successor`). */
    let superseded = false;
    let successor: TelegramFollowUp | undefined;
    /** Handed to the owner from the record of the hold, which keeps it
     * until a channel took it. */
    let owed = false;
    /** Stopped with the engine: the saved follow-up resumes at the next
     * start, and what is on record waits for it. */
    let resumesLater = false;
    const key = record.position ?? `op:${record.opId}`;
    const owned = !bot.running.has(key);
    if (owned)
      bot.running.set(key, {
        label: record.label,
        startedAt: record.startedAt,
      });
    const head = resultHead(record);
    const started = d.now();
    let shown = "⏳ Enviando…";
    let editedAt = run ? d.now() : 0;
    // A card that could not be edited gets the result as a new message.
    let editable = run?.editable ?? true;
    let opRef: string | undefined;
    // What this card is about, for the diagnostic trail.
    const subject: CardAbout = {
      operation: record.opId,
      ...(record.position ? { position: record.position } : {}),
    };
    /** The final card: edited in place (a 429 waits once). A result is never
     * lost: when the card cannot be edited it comes as a new message (the
     * old card only has "🔄 Ver status"). */
    /** The result reached the chat (edited or sent). */
    let delivered = false;
    /** That card offers "🔁 Tentar de novo". */
    let retryOnCard = false;
    const deliver = async (
      text: string,
      keyboard: InlineButton[][],
      /** As a new message (an edit rings nothing). The old card only points
       * at it once it was really sent; a send that fails falls back to the
       * card itself. */
      ring = false,
    ) => {
      if (ring) {
        const sent = await bot
          .send(record.chatId, text, { inline_keyboard: keyboard }, subject)
          .catch(() => undefined);
        if (sent) {
          delivered = true;
          if (editable)
            await bot.editQuiet(
              record.chatId,
              record.messageId,
              `${head}\n↻ O resultado está na mensagem abaixo.`,
              [],
              subject,
            );
          record.messageId = sent.message_id;
          return;
        }
      }
      if (
        editable &&
        (await bot.edit(
          record.chatId,
          record.messageId,
          text,
          keyboard,
          "wait",
          subject,
        )) === "ok"
      ) {
        delivered = true;
        return;
      }
      const sent = await bot.send(
        record.chatId,
        text,
        { inline_keyboard: keyboard },
        subject,
      );
      record.messageId = sent.message_id;
      delivered = true;
    };
    let op: Operation | null = null;
    let slow = 0;
    /** The opening planned again at the new price, to follow after this. */
    let handover:
      | {
          record: TelegramFollowUp;
          reviewHash: string;
          editable: boolean;
        }
      | undefined;
    /** Every attempt of this opening, as each stands now: what the owner
     * is told about how it ended is read from these, at the moment of
     * telling (opening-reanchor.ts, openingOutcome). */
    const attempts = () =>
      Promise.all(
        allIds.map((id) =>
          d
            .getOperation(id, record.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:attempts", error), null),
            ),
        ),
      );
    try {
      if (!run) {
        adopted = await d.openingHolds
          ?.adopt(chainIds, record.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:followUp#1", error),
              undefined
            ),
          );
        const known = adopted?.chain ?? [];
        allIds = [...chainIds.filter((id) => !known.includes(id)), ...known];
        if (!known.length) allIds = chainIds;
        const later = await laterAttempt(record, chainIds, known).catch(
          (error) => (
            logSwallowed("telegram-bot:followUp#2", error),
            undefined
          ),
        );
        if (later) {
          superseded = true;
          successor = later.record;
          await removeFollowUp(record.opId, d.store).catch(
            (error) => (
              logSwallowed("telegram-bot:followUp#3", error),
              undefined
            ),
          );
          if (successor)
            await saveFollowUp(successor, d.store).catch(
              (error) => (
                logSwallowed("telegram-bot:followUp#4", error),
                undefined
              ),
            );
          return;
        }
      }
      opRef = await bot.commandRef(record.chatId, record.opId);
      op = run
        ? await d.execute(record.opId, record.wallet, run.grant, run.reviewHash)
        : await d
            .getOperation(record.opId, record.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:followUp#5", error), null),
            );
      if (!op) throw new Error("Operação não encontrada.");
      // A plan this bot made by itself (the opening planned again) that was
      // never signed: without the grant of the owner's tap nothing sends it
      // any more. Closed here and told as what it is, with the words of the
      // notice, never left "em andamento".
      if (
        !run &&
        record.reanchor &&
        nothingSigned(op) &&
        (!!op.cancelledAt || openingUnsent(op))
      ) {
        if (!op.cancelledAt)
          await d
            .cancel(record.opId, record.wallet, { onlyIf: nothingSigned })
            .catch(
              (error) => (
                logSwallowed("telegram-bot:followUp#6", error),
                undefined
              ),
            );
        const standing =
          (await d
            .getOperation(record.opId, record.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:followUp#7", error), null),
            )) ?? op;
        const outcome = openingOutcome(await attempts());
        if (
          standing.cancelledAt &&
          nothingSigned(standing) &&
          outcome.kind === "nothing"
        ) {
          await dropOpeningRules(standing, record.wallet);
          const keyboard = await refusedButtons(standing, record, {
            note: "",
          });
          await deliver(
            [
              head,
              ...openingOutcomeNotice(outcome, record.label)
                .details.filter(Boolean)
                .map((line, at) => `${at ? "" : "❌ "}${escapeHtml(line)}`),
            ].join("\n"),
            keyboard,
            // With no notice of it on record nothing else rings.
            !adopted,
          );
          retryOnCard = keyboard.flat().some((b) => b.text === RETRY_LABEL);
          await removeFollowUp(record.opId, d.store);
          await bot
            .audit(
              `Telegram: ${record.label} · refeita e nunca enviada`,
              { operation: record.opId },
              "warning",
              record.wallet,
            )
            .catch(() => undefined);
          return;
        }
      }
      // Fast polls first, then backing off up to ~15 min from the start
      // (a resumed follow-up keeps the original start).
      while (
        !operationSettled(op) &&
        // A batch refused by the price keeps signed, unsent steps and never
        // looks settled: it is final for this purpose (also for a follow-up
        // resumed after a restart, which then only closes it).
        !openingRefusedByPrice(op) &&
        !bot.stopSignal?.aborted &&
        d.now() - record.startedAt < bot.followUpMaxMs
      ) {
        const progress = progressText(op);
        if (
          editable &&
          progress !== shown &&
          d.now() - editedAt >= PROGRESS_EDIT_MS
        ) {
          shown = progress;
          editedAt = d.now();
          editable = await bot.editQuiet(
            record.chatId,
            record.messageId,
            `${head}\n${progress}`,
            resultKeyboard({ outcome: "running", opRef }),
            subject,
          );
        }
        await d.sleep(
          d.now() - started < bot.pollTimeoutMs
            ? bot.pollIntervalMs
            : FOLLOW_UP_BACKOFF_MS[
                Math.min(slow++, FOLLOW_UP_BACKOFF_MS.length - 1)
              ],
          bot.stopSignal,
        );
        // A failed read is not a failed operation: keep the last state.
        op =
          (await d
            .getOperation(record.opId, record.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:followUp#8", error), null),
            )) ?? op;
      }
      const settled = refusedSettled(op);
      // Shutting down mid-flight: the persisted follow-up resumes next start.
      if (!settled && bot.stopSignal?.aborted) {
        resumesLater = true;
        return;
      }
      // The price left the tolerance before anything was deposited: the same
      // command is planned again at the new price and sent, without a new
      // confirmation, a few times (opening-reanchor). Only with the grant of
      // the tap that started it: a follow-up resumed later closes the
      // refused opening and offers a new review, never a send.
      const again = settled
        ? await reanchorOpening(op, record, run?.grant).catch(reanchorFailed)
        : undefined;
      if (again && "record" in again) {
        handover = { ...again, editable };
        await removeFollowUp(record.opId, d.store).catch(
          (error) => (
            logSwallowed("telegram-bot:followUp#9", error),
            undefined
          ),
        );
        return;
      }
      // The buttons follow the operation as it now stands (a refused opening
      // was closed above); the text still tells what happened to it.
      const standing = again
        ? ((await d
            .getOperation(record.opId, record.wallet)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:followUp#10", error),
                null
              ),
            )) ?? op)
        : op;
      // Not closed: the card says what the operation is now, not what it
      // was when judged.
      const card = again && !standing.cancelledAt ? standing : op;
      const offered = again
        ? await refusedButtons(standing, record, again)
        : undefined;
      await deliver(
        resultMessage(
          card,
          record.label,
          d.network(),
          d.now() - record.startedAt,
          card === op ? !settled : !refusedSettled(card),
          record.emoji,
          settled ? await resultExtras(op, record) : {},
        ) +
          (again
            ? `\n${escapeHtml(again.note)}`
            : record.reanchor?.attempt
              ? `\n${escapeHtml(reanchoredLine(record.reanchor.attempt))}${reanchorPrice(card)}`
              : "") +
          (d.openingEndsItself?.(standing) ? `\n${SELF_ENDING_NOTE}` : ""),
        offered ?? (await resultButtons(standing, record, settled, true)),
        // Found closed after a restart with no notice of it on record (and
        // none in the chat): nothing else will ring, so the result itself
        // does. With the held notice on record, that one is told below.
        !run && !!again && !!standing.cancelledAt && !again.rewrote && !adopted,
      );
      retryOnCard = !!offered?.flat().some((b) => b.text === RETRY_LABEL);
      await removeFollowUp(record.opId, d.store);
      await bot.audit(
        `Telegram: ${record.label} · ${op.status}`,
        { operation: op.id, position: record.position },
        op.status === "completed" ? "info" : "warning",
        record.wallet,
      );
    } catch (error) {
      // Refused by the price in the simulation BEFORE the signature (the
      // review was older than the engine's 15 s): nothing was signed, so the
      // plan is closed and the opening follows the same re-anchor path.
      if (run && priceMovedError(errorText(error, [bot.currentToken]))) {
        const unsent = await d
          .getOperation(record.opId, record.wallet)
          .catch(
            (error) => (logSwallowed("telegram-bot:followUp#11", error), null),
          );
        const again =
          unsent && openingUnsent(unsent)
            ? await reanchorOpening(
                unsent,
                record,
                run.grant,
                errorText(error, [bot.currentToken]),
              ).catch(reanchorFailed)
            : undefined;
        if (again && "record" in again) {
          handover = { ...again, editable };
          await removeFollowUp(record.opId, d.store).catch(
            (error) => (
              logSwallowed("telegram-bot:followUp#12", error),
              undefined
            ),
          );
          return;
        }
        if (unsent && again) {
          const standing =
            (await d
              .getOperation(record.opId, record.wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:followUp#13", error),
                  null
                ),
              )) ?? unsent;
          const offered = await refusedButtons(standing, record, again);
          await deliver(
            `${head}\n❌ ${escapeHtml(priceMovedUnsentText(unsent))}\n${escapeHtml(again.note)}`,
            offered,
          )
            .then(
              () =>
                (retryOnCard = offered
                  .flat()
                  .some((b) => b.text === RETRY_LABEL)),
            )
            .catch(() => undefined);
          await removeFollowUp(record.opId, d.store).catch(
            (error) => (
              logSwallowed("telegram-bot:followUp#14", error),
              undefined
            ),
          );
          await bot
            .audit(
              `Telegram: ${record.label} · recusada pelo preço antes do envio`,
              { operation: record.opId },
              "warning",
              record.wallet,
            )
            .catch(() => undefined);
          return;
        }
      }
      // A plan this bot made by itself and could not send (vault locked,
      // global pause in between): dropped, never left open for review.
      if (record.reanchor)
        await d
          .cancel(record.opId, record.wallet, { onlyIf: nothingSigned })
          .catch(
            (error) => (
              logSwallowed("telegram-bot:followUp#15", error),
              undefined
            ),
          );
      // The operation as it stands (not sent, or partly): its way out.
      const failed = await d
        .getOperation(record.opId, record.wallet)
        .catch(
          (error) => (logSwallowed("telegram-bot:followUp#16", error), null),
        );
      // Its TP/SL and follower were armed before the send: gone with it,
      // unless anything of it was signed or sent (a position may exist: an
      // opening whose first step landed can also be cancelled, by the owner).
      if (record.reanchor && failed?.cancelledAt && nothingSigned(failed))
        await dropOpeningRules(failed, record.wallet);
      // What the card says comes from the operation as it stands, never from
      // an error of this follow-up: one thrown after the send (Telegram
      // refusing the result, the store, the audit) is not a failure of the
      // operation, and a position that opened is never shown as "Falhou".
      const exists =
        !!failed &&
        (failed.status === "completed" ||
          failed.steps.some((s) =>
            ["confirmed", "submitted", "unknown"].includes(s.status),
          ));
      const ownFault = error instanceof TelegramApiError;
      const outcome = record.reanchor
        ? openingOutcome(await attempts())
        : undefined;
      await (async () => {
        if (exists)
          return deliver(
            resultMessage(
              failed,
              record.label,
              d.network(),
              d.now() - record.startedAt,
              !refusedSettled(failed),
              record.emoji,
              {},
            ) +
              (record.reanchor?.attempt
                ? `\n${escapeHtml(reanchoredLine(record.reanchor.attempt))}${reanchorPrice(failed)}`
                : "") +
              (d.openingEndsItself?.(failed) ? `\n${SELF_ENDING_NOTE}` : ""),
            await resultButtons(
              failed,
              record,
              refusedSettled(failed),
              true,
            ).catch(() => menuOnly()),
          );
        // A keyboard that cannot be built never costs the result.
        const keyboard = await (async () =>
          failed
            ? operationKeyboard(
                await operationButtons(
                  record.chatId,
                  failed,
                  record.commandId,
                  undefined,
                  true,
                ),
              )
            : resultKeyboard({
                outcome: "failed",
                opRef: await bot.commandRef(
                  record.chatId,
                  record.commandId ?? record.opId,
                ),
              }))().catch(() => menuOnly());
        if (!ownFault)
          return deliver(`${head}\n❌ Falhou: ${bot.failure(error)}`, keyboard);
        return deliver(
          [
            head,
            ...(outcome
              ? openingOutcomeNotice(outcome, record.label).details
              : [
                  "Não consegui mostrar aqui o resultado desta operação. Confira em ⏳ Operações.",
                ]
            )
              .filter(Boolean)
              .map(escapeHtml),
          ].join("\n"),
          keyboard,
        );
      })().catch(() => undefined);
      await removeFollowUp(record.opId, d.store).catch(
        (error) => (logSwallowed("telegram-bot:followUp#17", error), undefined),
      );
      await bot.audit(
        `Telegram: ${record.label} falhou`,
        { operation: record.opId, error: errorText(error, [bot.currentToken]) },
        "error",
        record.wallet,
      );
    } finally {
      bot.followed.delete(record.opId);
      if (owned) bot.running.delete(key);
      // How the opening ended, for the owner, through the notifier (it
      // rings, tries again and reaches every channel). Always from the
      // records of every attempt as they stand now, and in this order:
      // - nothing of it exists and the last attempt is still open: the
      //   notice held for it goes out as it was (its buttons are its way
      //   out, nobody else says so);
      // - nothing of it exists, proven, in any attempt: a held notice is not
      //   dropped, it says the opening was given up (also with the card
      //   delivered: that is what the other channels get);
      // - anything else (a position exists, whole or in part; something may
      //   still confirm; unread): told only when the card could not be.
      const live = run ? releaseReanchor(record.opId) : undefined;
      // The one taken back from the record is this attempt's own when it
      // was held for this very attempt, and waits for the next start when
      // this follow-up does.
      const back = resumesLater ? undefined : adopted;
      const own =
        live ?? (back?.opId === record.opId ? back.notice : undefined);
      const held = live ?? run?.held ?? back?.notice;
      // Stopped with the engine while a notice is held and on record: the
      // follow-up resumed at the next start takes it back and tells how the
      // opening ended. Telling "em andamento" now would only put that
      // notice inside the notifier's cooldown of the real one.
      const waits = resumesLater && !!held && !!d.openingHolds;
      /** From the record of the hold (it stays there until a channel took
       * the notice). False: nothing of this opening is on record. */
      const fromRecord = async (final?: HeldOutcome) => {
        const handed =
          (await d.openingHolds
            ?.tell(allIds, record.wallet, final)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:fromRecord", error),
                false
              ),
            )) === true;
        owed ||= handed;
        return handed;
      };
      if (!handover && !waits && !superseded && (held || record.reanchor)) {
        const chain = await attempts();
        const outcome = openingOutcome(chain);
        const about = [...chain].reverse().find((entry) => !!entry);
        const tell = async (final: HeldOutcome) => {
          if (!held) return about && d.notifyOpeningOutcome?.(about, final);
          if (!(await fromRecord(final))) await held(final);
        };
        if (
          own &&
          (outcome.kind === "unread" ||
            (outcome.kind === "nothing" && !outcome.closed))
        ) {
          if (!(await fromRecord())) await own();
        } else if (
          // A position left half way that the engine ends by itself: its
          // own notice says how it stands (opening-aftermath.ts), once.
          outcome.kind === "partial" &&
          (await d
            .openingToldByItself?.(outcome.op)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:followUp#18", error),
                false
              ),
            ))
        ) {
          /* told there */
        } else if (
          outcome.kind === "nothing" && outcome.closed
            ? !!held || !delivered
            : !delivered
        )
          await tell(
            openingOutcomeNotice(
              outcome,
              record.label,
              delivered && retryOnCard,
            ),
          );
      }
      // The owner was told (or the opening that replaced the attempt was
      // delivered to him): nothing of this opening is owed any more. One
      // that could not be taken off the record is told again by the sweep.
      if (!handover && !resumesLater && !superseded && !owed)
        await d.openingHolds
          ?.forget(allIds)
          .catch((error) =>
            d.log(
              `[telegram] Aviso retido não removido: ${errorText(error, [bot.currentToken])}`,
            ),
          );
      // Part of the same follow-up (at most REANCHOR_MAX_ATTEMPTS deep): who
      // waits for this one waits for the whole opening. In `finally` because
      // the handover leaves the `try` early.
      if (handover && run)
        await followUp(handover.record, {
          grant: run.grant,
          reviewHash: handover.reviewHash,
          editable: handover.editable,
          ...(held ? { held } : {}),
        });
      for (const id of chainIds) {
        const left = (bot.answering.get(id) ?? 1) - 1;
        if (left > 0) bot.answering.set(id, left);
        else bot.answering.delete(id);
      }
      // The attempt that replaced this one, when nothing else follows it.
      if (successor) await followUp(successor);
    }
  }
  /** The attempt that replaced the one this (resumed) follow-up is about,
   * from what is on record: the hold of the opening, the follow-up saved
   * for the new attempt, or the mark left on the one that was closed. A
   * write lost at the handover leaves any of them behind. `record`: the
   * follow-up to start for it, when none is saved or running. */
  async function laterAttempt(
    record: TelegramFollowUp,
    chain: string[],
    held: string[],
  ): Promise<{ record?: TelegramFollowUp } | undefined> {
    const saved = await readFollowUps(d.store);
    let after = held.includes(record.opId)
      ? held.slice(held.indexOf(record.opId) + 1)
      : [];
    if (!after.length) {
      const next = saved.find(
        (other) =>
          other.opId !== record.opId &&
          other.wallet === record.wallet &&
          other.reanchor?.previous.includes(record.opId),
      );
      if (next)
        after = [
          ...next.reanchor!.previous.slice(
            next.reanchor!.previous.indexOf(record.opId) + 1,
          ),
          next.opId,
        ];
    }
    if (!after.length) {
      const replaced = await readReplacedOpenings(d.store);
      for (let id = record.opId; after.length < REANCHOR_MAX_ATTEMPTS; ) {
        const by = replaced.find(
          (entry) => entry.opId === id && entry.wallet === record.wallet,
        )?.by;
        if (!by || by === record.opId || after.includes(by)) break;
        after.push(by);
        id = by;
      }
    }
    const last = after.at(-1);
    if (!last) return undefined;
    if (bot.followed.has(last) || saved.some((other) => other.opId === last))
      return {};
    const previous = [...chain, ...after.slice(0, -1)];
    return {
      record: {
        ...record,
        opId: last,
        commandId: last,
        reanchor: {
          attempt: previous.length,
          firstAt: record.reanchor?.firstAt ?? record.startedAt,
          activeId: record.reanchor?.activeId ?? Number.NaN,
          previous,
        },
      },
    };
  }
  /** The held notices on record that no follow-up answers for, or that are
   * past their deadline, are told now (opening-hold.ts). Until the
   * follow-ups saved by an earlier process were resumed they still answer
   * for their openings. */
  async function sweepOpeningHolds() {
    if (!d.openingHolds) return;
    const waiting = new Set(
      bot.resumed
        ? []
        : (await readFollowUps(d.store)).flatMap((record) => [
            ...(record.reanchor?.previous ?? []),
            record.opId,
          ]),
    );
    await d.openingHolds.sweep(
      (id) => bot.answering.has(id) || waiting.has(id),
      reviveFollowUp,
    );
  }
  /** Holds this process already followed again: once each. */
  const revived = new Set<string>();
  /** A hold nobody answers for (its follow-up was never saved, or was
   * lost): followed again from the card kept on the hold, on the last
   * attempt the hold knows. Its card then gets the result, an attempt that
   * can no longer be sent is closed, and the held notice is decided like in
   * any resumed follow-up. False: it cannot be followed (no card, another
   * chat, already tried), and the hold is told as it is. */
  function reviveFollowUp(hold: OpeningHold) {
    const card = hold.card as Partial<TelegramFollowUp> | undefined;
    if (
      !card ||
      typeof card.opId !== "string" ||
      typeof card.chatId !== "number" ||
      typeof card.messageId !== "number" ||
      typeof card.label !== "string" ||
      typeof card.startedAt !== "number" ||
      card.wallet !== hold.wallet ||
      revived.has(hold.opId)
    )
      return false;
    // Not ready yet (no call to Telegram was made): at a later pass.
    if (!bot.resumed) return true;
    if (card.chatId !== bot.currentOwner?.chatId) return false;
    revived.add(hold.opId);
    const chain = holdChain(hold);
    const last = chain.at(-1)!;
    const previous = chain.slice(0, -1);
    const saved = card as TelegramFollowUp;
    if (!bot.followed.has(last))
      bot.track(
        followUp(
          last === saved.opId
            ? saved
            : {
                ...saved,
                opId: last,
                commandId: last,
                reanchor: {
                  attempt: previous.length,
                  firstAt: saved.reanchor?.firstAt ?? saved.startedAt,
                  activeId: saved.reanchor?.activeId ?? Number.NaN,
                  previous,
                },
              },
        ),
      );
    return true;
  }
  /** An "Operação precisa de atenção" already in the chat for a move of the
   * follower that the price refused (nothing moved) and that the follower
   * itself then cancelled to build another: it stops asking the owner to
   * resolve what the follower resolved. Only operations the follower
   * cancelled; one the owner cancelled, or one still open, keeps its
   * notice. */
  async function closeHealedAttention() {
    const notices = (await readAttentionNotices(d.store)).filter(
      (notice) =>
        notice.wallet && d.now() - notice.at < HEALED_ATTENTION_WINDOW_MS,
    );
    const rulesByWallet = new Map<string, RangeFollowRule[]>();
    for (const opId of new Set(notices.map((notice) => notice.opId))) {
      const mine = notices.filter((notice) => notice.opId === opId);
      const op = await d
        .getOperation(opId, mine[0].wallet!)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:closeHealedAttention#1", error),
            null
          ),
        );
      if (!op?.cancelledAt || op.cancelledBy === "owner") continue;
      const moved = priceMovedRangeText(op);
      if (!op.input.followRuleId || !moved) continue;
      // Only while the follower is still at it: its rule is on and no longer
      // waits for this operation. A rule that is paused, ended or gone (or
      // still on this very operation) leaves the owner's notice as it is.
      const owner = mine[0].wallet!;
      let rules = rulesByWallet.get(owner);
      if (!rules) {
        rules = await d.followers
          .list(owner)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:closeHealedAttention#2", error),
              []
            ),
          );
        rulesByWallet.set(owner, rules);
      }
      const rule = rules.find((r) => r.id === op.input.followRuleId);
      if (
        !rule ||
        !["watching", "moving"].includes(rule.state) ||
        rule.pendingOperation === op.id
      )
        continue;
      // One notice that cannot be rewritten does not hold the others back;
      // it stays on record and is tried again at the next cycle.
      try {
        const text = [
          `ℹ️ <b>${escapeHtml(op.summary)}</b>`,
          escapeHtml(moved),
          "↻ O acompanhamento encerrou esta tentativa e segue de olho no preço; se ele ainda pedir o movimento, tenta de novo com leitura nova. Não há nada a resolver aqui.",
        ].join("\n");
        const ref = await bot.commandRef(mine[0].chatId, op.id);
        for (const notice of mine)
          await bot.editQuiet(
            notice.chatId,
            notice.messageId,
            text,
            [
              [
                {
                  text: "🔎 Ver operação",
                  callback_data: menuData.fresh(menuData.opDetail(ref)),
                },
              ],
            ],
            { operation: op.id },
          );
        await forgetAttentionNotices(op.id, d.store);
      } catch (error) {
        d.log(
          `[telegram] Aviso de atenção não reescrito: ${errorText(error, [bot.currentToken])}`,
        );
      }
    }
  }
  const sweepHoldsQuiet = () =>
    sweepOpeningHolds().catch((error) =>
      d.log(
        `[telegram] Avisos retidos não conferidos: ${errorText(error, [bot.currentToken])}`,
      ),
    );
  /** TP/SL and follower armed by an opening whose position never existed. */
  async function dropOpeningRules(op: Operation, wallet: string) {
    const position = op.input.position;
    if (!position) return;
    // Removed: a record left "pausado por você" over a position that never
    // existed is a pause the owner did not make. What cannot be removed (it
    // is not this opening's own untouched record) is switched off instead.
    const gone = await d
      .discardOpeningRules?.(op.id, wallet)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:dropOpeningRules#1", error),
          undefined
        ),
      );
    if (op.input.exitTrigger && !gone?.tpsl)
      await d.exits
        .disable(wallet, position, { onlyIdle: true })
        .catch(
          (error) => (
            logSwallowed("telegram-bot:dropOpeningRules#2", error),
            undefined
          ),
        );
    if (op.input.followRange && !gone?.follow)
      await d.followers
        .pause(wallet, position)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:dropOpeningRules#3", error),
            undefined
          ),
        );
  }
  /** The re-anchor stopped on an error (after closing the old operation,
   * or before: the card's buttons follow the operation as it stands). */
  const reanchorFailed = (error: unknown): ReanchorNote => ({
    note: `Não foi possível refazer a faixa sozinho: ${userErrorText(error, [bot.currentToken])}`,
  });
  /** Buttons of a refused opening that is not sent again: closed, a new
   * review of the same command at the current price; still open, whatever
   * the operation itself allows. */
  async function refusedButtons(
    standing: Operation,
    record: TelegramFollowUp,
    again: ReanchorNote,
  ) {
    return standing.cancelledAt && !again.noRetry
      ? resultKeyboard({
          outcome: "failed",
          opRef: await bot.commandRef(
            record.chatId,
            record.commandId ?? record.opId,
          ),
        })
      : resultButtons(standing, record, refusedSettled(standing), true);
  }
  /** An opening the program refused because the price moved, with nothing
   * deposited: plan the stored command again at the current price. Returns
   * the follow-up of the new operation, a note for the result when it gave
   * up, or nothing when this is not that case.
   *
   * `thrown` is the error of a send refused in simulation before anything
   * was signed (the proof is then the unsigned record). Without `grant` (a
   * follow-up resumed after a restart) nothing is ever sent: the refused
   * opening is only closed. */
  async function reanchorOpening(
    op: Operation,
    record: TelegramFollowUp,
    grant: string | undefined,
    thrown?: string,
  ) {
    const result = await planOpeningAgain(op, record, grant, thrown).catch(
      reanchorFailed,
    );
    if (result) {
      const rewrote = await openingSubstituted(
        op,
        record,
        "record" in result ? result.record.opId : undefined,
      ).catch(
        (error) => (logSwallowed("telegram-bot:reanchorOpening", error), false),
      );
      if (rewrote && !("record" in result)) result.rewrote = true;
    }
    return result;
  }
  /** The refused attempt was closed here: what replaced it is put on record
   * (its buttons then say so), and an attention notice of it that is
   * already in the chat stops asking the owner to resolve it. */
  async function openingSubstituted(
    op: Operation,
    record: TelegramFollowUp,
    by: string | undefined,
  ) {
    const closed = await d
      .getOperation(op.id, record.wallet)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:openingSubstituted", error),
          null
        ),
      );
    // Not closed: nothing is claimed about it, its notice stays as it is.
    if (!closed?.cancelledAt) return false;
    await rememberReplacedOpening(
      {
        opId: op.id,
        ...(by ? { by } : {}),
        wallet: record.wallet,
        at: d.now(),
      },
      d.store,
    );
    const notices = (await readAttentionNotices(d.store)).filter(
      (notice) => notice.opId === op.id,
    );
    if (!notices.length) return false;
    const text = [
      `ℹ️ <b>${escapeHtml(record.label)}</b>`,
      escapeHtml(priceMovedOpeningText(op) ?? priceMovedUnsentText(op)),
      by
        ? "↻ A abertura foi refeita sozinha no preço novo: não há nada a resolver aqui. O resultado está no cartão da abertura."
        : "✖ Esta tentativa foi encerrada e nada foi depositado: não há nada a resolver aqui. Para abrir, revise de novo no preço atual.",
    ].join("\n");
    const ref = await bot.commandRef(record.chatId, op.id);
    for (const notice of notices)
      await bot.editQuiet(
        notice.chatId,
        notice.messageId,
        text,
        [
          [
            {
              text: "🔎 Ver operação",
              callback_data: menuData.fresh(menuData.opDetail(ref)),
            },
          ],
        ],
        { operation: op.id },
      );
    await forgetAttentionNotices(op.id, d.store);
    return true;
  }
  async function planOpeningAgain(
    op: Operation,
    record: TelegramFollowUp,
    grant: string | undefined,
    thrown?: string,
  ): Promise<
    { record: TelegramFollowUp; reviewHash: string } | ReanchorNote | undefined
  > {
    const state: ReanchorState = record.reanchor ?? {
      attempt: 0,
      firstAt: record.startedAt,
      activeId: Number(op.details.activeId),
      previous: [],
    };
    const refusal = openingRefusal(op, thrown);
    if (!refusal) return undefined;
    const decision = grant
      ? reanchorDecision(op, state, d.now(), thrown)
      : "exhausted";
    if (decision === "not-applicable") return undefined;
    /** The proof, on any record: what `op` was judged by. */
    const proven = (current: Operation) =>
      refusal === "recorded"
        ? openingRefusedByPrice(current)
        : openingUnsent(current);
    // The old operation is closed first, on the exact record judged above,
    // and before any read that may fail: nothing of it is broadcast from now
    // on, and a step sent meanwhile leaves it as it is (and nothing is
    // re-sent). Checked on what is stored afterwards: closed, and still with
    // the same proof (an operation someone else closed after a send is not).
    await d
      .cancel(op.id, record.wallet, { onlyIf: proven })
      .catch(
        (error) => (
          logSwallowed("telegram-bot:planOpeningAgain#1", error),
          undefined
        ),
      );
    const closed = await d
      .getOperation(op.id, record.wallet)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:planOpeningAgain#2", error),
          null
        ),
      );
    if (
      !closed?.cancelledAt ||
      !proven({ ...closed, cancelledAt: undefined, status: op.status })
    )
      // Not closed: its automations stay and nothing is claimed about it.
      return {
        note:
          decision === "retry"
            ? "Não refiz a faixa sozinho: a operação anterior mudou de estado. Confira em Operações."
            : "Não consegui encerrar a operação anterior. Confira em Operações antes de abrir de novo.",
      };
    // The automations this attempt armed belong to a position that was
    // never created: gone with it, so they do not linger paused.
    await dropOpeningRules(op, record.wallet);
    if (decision === "exhausted" || !grant)
      return {
        note: state.attempt
          ? `Refiz a faixa ${countOf(state.attempt, "vez", "vezes")} e o preço continuou andando mais que a tolerância. Nada foi depositado.`
          : "Nada foi depositado. Revise de novo no preço atual.",
      };
    // The command of this very operation, of this wallet.
    const stored = (await readCommands(d.store)).find(
      (c) =>
        c.id === (record.commandId ?? record.opId) &&
        c.wallet === record.wallet,
    );
    const command = stored?.command as WriteCommand | undefined;
    if (!stored || command?.name !== "abrir")
      return {
        note: "Não refiz a faixa sozinho: o comando desta abertura não ficou registrado. Nada foi depositado.",
        noRetry: true,
      };
    if (!Number.isSafeInteger(state.activeId))
      return {
        note: "Não refiz a faixa sozinho: o preço da sua revisão não ficou registrado. Revise de novo.",
      };
    const pool = await bot.poolInfo(command.pool);
    // What was reviewed, not what the settings say now.
    const prefs = {
      ...(await bot.prefsOf()),
      slippageBps: op.input.slippageBps,
      // The tolerance of the review, exactly: never raised again here.
      depositMinBins: false,
      priorityFeeLamports: op.input.priorityFeeLamports,
    };
    const prepared = await bot.prepare(
      record.chatId,
      command,
      record.wallet,
      grant,
      bot.nonce(),
      prefs,
      undefined,
      undefined,
      true,
    );
    if (!("pending" in prepared) || prepared.pending.kind !== "operation")
      return {
        note: "Não consegui planejar a faixa de novo. Revise no preço atual.",
      };
    const plannedId = prepared.pending.opId;
    let next: Operation | null = null;
    let moved = Infinity;
    try {
      next = await d.getOperation(plannedId, record.wallet);
      moved = binDeviationBps(
        state.activeId,
        Number(next?.details.activeId),
        pool.binStep,
      );
    } catch (error) {
      logSwallowed("telegram-bot:planOpeningAgain#3", error);
      /* judged below as "do not send" */
    }
    if (!next || moved > REANCHOR_MAX_DEVIATION_BPS) {
      // Not sent: the plan made to check it is dropped unsigned and the
      // user reviews at the current price ("🔁 Tentar de novo").
      await d
        .cancel(plannedId, record.wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:planOpeningAgain#4", error),
            undefined
          ),
        );
      return {
        note: Number.isFinite(moved)
          ? `O preço andou ${(moved / 100).toFixed(0)}% desde a sua revisão, além do limite de ${REANCHOR_MAX_DEVIATION_BPS / 100}% para refazer sozinho. Revise de novo no preço atual.`
          : "Não consegui conferir o preço novo para refazer a faixa sozinho. Revise de novo.",
      };
    }
    // On record before anything of it is sent: a held notice told without
    // this attempt could say nothing was created while it opens the
    // position (opening-hold.ts).
    try {
      await d.openingHolds?.extend(
        [...state.previous, op.id],
        next.id,
        record.wallet,
      );
    } catch {
      await d
        .cancel(plannedId, record.wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:planOpeningAgain#5", error),
            undefined
          ),
        );
      return {
        note: "Não refiz a faixa sozinho: não consegui registrar a nova tentativa. Revise de novo no preço atual.",
      };
    }
    await rememberCommand(
      {
        id: next.id,
        wallet: record.wallet,
        command,
        ...(stored.label ? { label: stored.label } : {}),
        ...(stored.emoji ? { emoji: stored.emoji } : {}),
        at: d.now(),
      },
      d.store,
    ).catch(
      (error) => (
        logSwallowed("telegram-bot:planOpeningAgain#6", error),
        undefined
      ),
    );
    const following: TelegramFollowUp = {
      ...record,
      opId: next.id,
      commandId: next.id,
      reanchor: {
        ...state,
        attempt: state.attempt + 1,
        previous: [...state.previous, op.id],
      },
    };
    await saveFollowUp(following, d.store).catch(
      (error) => (
        logSwallowed("telegram-bot:planOpeningAgain#7", error),
        undefined
      ),
    );
    await bot.audit(
      `Telegram: ${record.label} · faixa refeita no preço novo (${state.attempt + 1}/${REANCHOR_MAX_ATTEMPTS})`,
      {
        operation: next.id,
        previous: op.id,
        reviewedActiveBin: state.activeId,
        activeBin: Number(next.details.activeId),
        movedBps: moved,
      },
      "warning",
      record.wallet,
    );
    await bot.editQuiet(
      record.chatId,
      record.messageId,
      `${resultHead(record)}\n↻ O preço andou; refazendo a faixa no preço novo (${state.attempt + 1}/${REANCHOR_MAX_ATTEMPTS})…`,
      // Cosmetic: the plan is made and saved, a ref that cannot be drawn
      // never stops it from being sent.
      resultKeyboard({
        outcome: "running",
        opRef: await bot
          .commandRef(record.chatId, next.id)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:planOpeningAgain#8", error),
              undefined
            ),
          ),
      }),
    );
    return { record: following, reviewHash: prepared.pending.reviewHash };
  }
  return {
    resultButtons,
    operationButtons,
    executingHere,
    zapChildren,
    resultExtras,
    followUp,
    closeHealedAttention,
    sweepHoldsQuiet,
  };
}
