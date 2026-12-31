import { logSwallowed } from "./diagnostic-log";
import type { TelegramCallbackQuery } from "./telegram-auth";
import { keepsMint, recordedKept } from "./kept-tokens";
import {
  errorText,
  escapeHtml,
  formatSolAmount,
  operationSettled,
  receivedSol,
  userErrorText,
} from "./telegram-format";
import {
  KEEP_CHANGED,
  REVIEW_TOO_SOON,
  bulkKeyboard,
  bulkProgressText,
  menuOnly,
  operationCancellable,
  operationKeyboard,
  positionBack,
  resultKeyboard,
  textScreen,
} from "./telegram-menu";
import { burnMarked, SWEEP_IGNORED_LABEL } from "./telegram-sweep";
import {
  rememberCommand,
  removeBulk,
  saveBulk,
  saveFollowUp,
  type TelegramBulkJob,
  type TelegramFollowUp,
  type TelegramSweepJob,
} from "./telegram-store";
import type { InlineButton } from "./telegram-api";
import type { Operation } from "./types";
import {
  type Pending,
  type SweepBurnOffer,
  type SweepReviewed,
  UserError,
} from "./telegram-bot-types";
import { LOCKED, STALE_BUTTON, EXPIRED, BULK_KEY } from "./telegram-bot-texts";
import {
  inFlight,
  resultHead,
  limitsOf,
  ZAP_LIMITS,
  aboutPending,
  expiredCard,
} from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** The buttons of a review card in the Telegram bot (telegram-bot.ts):
 * "✅ Executar" runs what was approved (one command, a bulk list or the
 * wallet sweep), "✖ Cancelar" drops it. */

/** The dust the owner marked AND confirmed, as the rows the run burns.
 * Nothing marked, or a review that never reached its confirmation: no
 * burn at all. */
function burnJob(offer?: SweepBurnOffer): Pick<TelegramSweepJob, "burn"> {
  const marked = offer?.stage === "confirm" ? burnMarked(offer.choices) : [];
  if (!marked.length) return {};
  return {
    burn: {
      rows: marked.map((choice) => ({
        mint: choice.mint,
        label: choice.label,
        program: choice.program,
        amountAtomic: choice.amountAtomic,
        decimals: choice.decimals,
        valueLamports: choice.valueLamports,
        ...(choice.rentLamports !== undefined
          ? { rentLamports: choice.rentLamports }
          : {}),
        state: "waiting",
      })),
    },
  };
}
/** What a confirmed sweep review runs: its sales and the dust marked to
 * burn, which then is no longer "poeira, ignorado" in the result. */
function sweepJobOf(reviewed: SweepReviewed, offer?: SweepBurnOffer) {
  const job = structuredClone(reviewed);
  const burn = burnJob(offer);
  const dust = SWEEP_IGNORED_LABEL.dust;
  const left = (job.ignored[dust] ?? 0) - (burn.burn?.rows.length ?? 0);
  if (left > 0) job.ignored[dust] = left;
  else delete job.ignored[dust];
  return { ...job, ...burn };
}

export function createBotApprove(bot: BotContext) {
  const { d } = bot;
  /** Wait for a bulk row's operation: fast polls, at most pollTimeoutMs. */
  async function bulkWait(
    opId: string,
    wallet: string,
    current: Operation | null,
  ) {
    const started = d.now();
    while (
      current &&
      !operationSettled(current) &&
      !bot.stopSignal?.aborted &&
      d.now() - started < bot.pollTimeoutMs
    ) {
      await d.sleep(bot.pollIntervalMs, bot.stopSignal);
      current =
        (await d
          .getOperation(opId, wallet)
          .catch(
            (error) => (logSwallowed("telegram-bot:bulkWait", error), null),
          )) ?? current;
    }
    return current;
  }
  /** A row's line once its operation settled (or the wait ended). */
  async function bulkOutcome(
    job: TelegramBulkJob,
    row: TelegramBulkJob["rows"][number],
    current: Operation | null,
    seconds: number,
  ) {
    // Zap Out and "Coletar + vender" convert to SOL after their own step.
    const zap = job.mode !== "close";
    const settled = !!current && operationSettled(current);
    if (
      current?.status === "completed" &&
      settled &&
      zap &&
      current.zapOut?.state !== "completed"
    ) {
      // Closed (or collected), but tokens are still in the wallet.
      row.state = "failed";
      row.detail =
        job.mode === "claim"
          ? "coletada; venda pausada (veja o painel)"
          : "encerrada; conversão pausada (veja o painel)";
    } else if (current?.status === "completed" && settled) {
      row.state = "done";
      const children = zap
        ? await bot.zapChildren(current, job.wallet)
        : undefined;
      const received = children && receivedSol(current, children);
      const kept = zap
        ? recordedKept(current).map((token) => `📌 ${token.symbol} mantido`)
        : [];
      row.detail = [
        received !== undefined
          ? `Recebido ${formatSolAmount(received)}`
          : `${seconds} s`,
        ...kept,
      ].join(" · ");
    } else if (!settled) {
      row.state = "failed";
      row.detail = "ainda em andamento (veja Operações)";
      row.unsettled = true;
    } else {
      row.state = "failed";
      row.detail = errorText(
        current?.steps.find((s) => s.error)?.error ||
          current?.recovery?.message ||
          current?.zapOut?.message ||
          current?.status ||
          "falhou",
      ).slice(0, 80);
    }
    await bot.audit(
      `Telegram: ${job.label} · ${row.pair} · ${current?.status}`,
      { operation: row.opId, position: row.address },
      current?.status === "completed" ? "info" : "warning",
      job.wallet,
    );
  }
  /** Sequential bulk run with a progress card, persisted at every step.
   * Every position is held from the start; one that fails does not stop the
   * others. The vault is checked again before each position (locked mid-run:
   * the rest is refused). A resumed run (`resume`, after a restart) only
   * finishes the row that was in flight: the rest is reported as not run,
   * never executed without a new review ("🔁 Tentar falhas"). */
  async function runBulk(job: TelegramBulkJob, resume = false) {
    const startedAt = d.now();
    const held: string[] = [];
    for (const row of job.rows)
      if (
        (row.state === "waiting" || row.state === "running") &&
        !bot.running.has(row.address)
      ) {
        bot.running.set(row.address, { label: job.label, startedAt });
        held.push(row.address);
      }
    bot.running.set(BULK_KEY, { label: job.label, startedAt });
    const release = (address: string) => {
      if (!held.includes(address)) return;
      bot.running.delete(address);
      held.splice(held.indexOf(address), 1);
    };
    const persist = () =>
      saveBulk(job, d.store).catch((error) =>
        d.log(`[telegram] Lote não salvo: ${errorText(error)}`),
      );
    const render = async (note?: string, keyboard: InlineButton[][] = []) => {
      job.messageId = await bot.show(
        job.chatId,
        job.messageId,
        textScreen(
          bulkProgressText({
            title: job.label,
            emoji: job.emoji ?? "⚡",
            rows: job.rows,
            note,
          }),
          keyboard,
        ),
      );
    };
    /** The final card; "🔁 Tentar falhas" re-reviews the rows that failed
     * or did not run (their operation settled). */
    const finish = async (note?: string) => {
      const retry = job.rows
        .filter(
          (row) =>
            (row.state === "failed" || row.state === "skipped") &&
            !row.unsettled,
        )
        .map((row) => row.address);
      let retryRef: string | undefined;
      if (retry.length) {
        const id = bot.nonce();
        await rememberCommand(
          {
            id,
            wallet: job.wallet,
            command: { name: "bulk", mode: job.mode, positions: retry },
            label: job.label,
            ...(job.emoji ? { emoji: job.emoji } : {}),
            at: d.now(),
          },
          d.store,
        ).catch((error) =>
          d.log(`[telegram] Comando não registrado: ${errorText(error)}`),
        );
        retryRef = await bot.commandRef(job.chatId, id);
      }
      const failed = [];
      for (const row of job.rows)
        if (row.state === "failed" && row.opId)
          failed.push({
            label: row.pair,
            ref: await bot.commandRef(job.chatId, row.opId),
          });
      await render(note, bulkKeyboard(retryRef, failed));
      await removeBulk(d.store).catch(
        (error) => (logSwallowed("telegram-bot:finish#2", error), undefined),
      );
    };
    const notRun = (detail: string) => {
      for (const row of job.rows)
        if (row.state === "waiting") {
          row.state = "skipped";
          row.detail = detail;
        }
    };
    try {
      if (resume) {
        for (const row of job.rows.filter((r) => r.state === "running")) {
          // Unreadable is not absent: it may be in flight.
          let op = row.opId
            ? await d
                .getOperation(row.opId, job.wallet)
                .catch(
                  (error) => (
                    logSwallowed("telegram-bot:runBulk#1", error),
                    undefined
                  ),
                )
            : null;
          if (op?.status === "review") {
            // Planned but never sent: release its plan (kept if a signature
            // was persisted meanwhile).
            await d
              .cancel(op.id, job.wallet, { onlyIf: operationCancellable })
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runBulk#2", error),
                  undefined
                ),
              );
            const id = op.id;
            op = await d
              .getOperation(id, job.wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runBulk#3", error),
                  undefined
                ),
              );
          }
          if (op === undefined) {
            row.state = "failed";
            row.detail = "ainda em andamento (veja Operações)";
            row.unsettled = true;
          } else if (!op || (op.cancelledAt && !inFlight(op))) {
            row.state = "failed";
            row.detail = "interrompida antes do envio";
          } else {
            const started = d.now();
            const current = await bulkWait(op.id, job.wallet, op);
            if (
              bot.stopSignal?.aborted &&
              !(current && operationSettled(current))
            )
              return;
            await bulkOutcome(
              job,
              row,
              current,
              Math.round((d.now() - started) / 100) / 10,
            );
          }
          release(row.address);
        }
        notRun("não executada (reinício)");
        await finish();
        return;
      }
      await persist();
      await render();
      for (const row of job.rows) {
        if (bot.stopSignal?.aborted) {
          notRun("não executada");
          await finish("⏸ Interrompido: o engine está encerrando.");
          return;
        }
        if (!held.includes(row.address)) {
          row.state = "skipped";
          row.detail = "em execução em outra ação";
          continue;
        }
        row.state = "running";
        await persist();
        await render();
        const started = d.now();
        try {
          const engine = d.vault();
          if (!engine || engine.wallet !== job.wallet)
            throw new UserError(LOCKED);
          const prefs = await bot.prefsOf();
          const zap = job.mode !== "close";
          const { op, reviewHash } = await bot.planOperation(
            {
              action: job.mode === "claim" ? "claim" : "close",
              pool: row.pool,
              position: row.address,
              zapOut: zap,
              ...(zap ? ZAP_LIMITS : {}),
              ...limitsOf(prefs),
            },
            job.wallet,
            engine.grant,
            bot.nonce(),
          );
          // Saved before it is sent: a restart follows this operation.
          row.opId = op.id;
          await persist();
          // The plan wrote the list of this instant. If what it keeps of
          // this pool is not what the review showed (a token marked or
          // released since), nothing is sent: the row asks for a new review.
          if (zap) {
            const planned = [op.details?.tokenX, op.details?.tokenY]
              .filter(
                (mint): mint is string =>
                  typeof mint === "string" && keepsMint(op, mint),
              )
              .sort();
            if (planned.join() !== [...(row.keep ?? [])].sort().join()) {
              await d
                .cancel(op.id, job.wallet, { onlyIf: operationCancellable })
                .catch(
                  (error) => (
                    logSwallowed("telegram-bot:runBulk#4", error),
                    undefined
                  ),
                );
              throw new UserError(KEEP_CHANGED);
            }
          }
          const current = await bulkWait(
            op.id,
            job.wallet,
            await d.execute(op.id, job.wallet, engine.grant, reviewHash),
          );
          if (
            bot.stopSignal?.aborted &&
            !(current && operationSettled(current))
          ) {
            // In flight at shutdown: the next start finishes this row.
            notRun("não executada");
            await persist();
            await render("⏸ Interrompido: o engine está encerrando.");
            return;
          }
          await bulkOutcome(
            job,
            row,
            current,
            Math.round((d.now() - started) / 100) / 10,
          );
        } catch (error) {
          row.state = "failed";
          row.detail = userErrorText(error, [bot.currentToken]).slice(0, 80);
        } finally {
          release(row.address);
        }
        await persist();
      }
      await finish();
    } finally {
      for (const address of held) bot.running.delete(address);
      bot.running.delete(BULK_KEY);
    }
  }
  async function callback(query: TelegramCallbackQuery) {
    const chatId = query.message!.chat.id;
    const burnTap = /^b:([A-Za-z0-9_-]{8,43}):(o|r|\d)$/.exec(query.data || "");
    if (burnTap) return bot.burnCallback(query, burnTap[1], burnTap[2]);
    // x: "✅ Executar"; c: "✖ Cancelar"; y: "🔥 Confirmar queima", the only
    // button that ever burns (a data of its own: no other tap, repeated or
    // not, is taken for it).
    const match = /^([xcy]):([A-Za-z0-9_-]{8,43})$/.exec(query.data || "");
    if (!match) {
      await bot.answer(query.id, STALE_BUTTON);
      return;
    }
    const [, action, id] = match;
    const entry = bot.pending.get(id);
    if (
      !entry ||
      entry.chatId !== chatId ||
      entry.messageId !== query.message!.message_id
    ) {
      await bot.answer(query.id, EXPIRED);
      return;
    }
    // The burn confirmation only counts on the screen that lists what will
    // be burned: anywhere else it does nothing and consumes nothing.
    if (
      action === "y" &&
      !(
        entry.kind === "sweep" &&
        entry.burn?.stage === "confirm" &&
        burnMarked(entry.burn.choices).length
      )
    ) {
      await bot.answer(query.id, STALE_BUTTON, aboutPending(entry));
      return;
    }
    // A review drawn straight under the thumb of the button that opened it:
    // the second tap of a double tap on that button executes nothing (the
    // review stays, untouched).
    if (
      action !== "c" &&
      entry.settle &&
      bot.fastTooSoon(chatId, entry.messageId, true)
    ) {
      await bot.answer(query.id, REVIEW_TOO_SOON, aboutPending(entry));
      return;
    }
    // Single use: consumed before any await, so a double tap is a no-op.
    // The one exception is "✅ Executar" of a sweep with dust marked, which
    // executes nothing (below): it only shows the confirmation.
    bot.pending.delete(id);
    // Like any tap, it ends an unanswered typed question.
    bot.dropPrompt(chatId);
    if (d.now() > entry.expiresAt) {
      await bot.answer(query.id, EXPIRED, aboutPending(entry));
      await bot.discard(entry, expiredCard(entry));
      return;
    }
    if (action === "x" && entry.kind === "sweep") {
      const offer = entry.burn;
      const marked = offer ? burnMarked(offer.choices) : [];
      // "✅ Executar" NEVER burns and, with dust marked, never executes:
      // it opens the confirmation that lists the dust again (tapped again,
      // it only shows that screen again). What goes on from there is the
      // confirmation's own button ("y"), in another place of the keyboard.
      if (offer && marked.length) {
        if (offer.stage !== "confirm")
          entry.expiresAt = Math.min(d.now() + bot.reviewTtlMs, offer.deadline);
        offer.stage = "confirm";
        bot.pending.set(id, entry);
        await bot.answer(
          query.id,
          "Confira a lista do que será queimado.",
          aboutPending(entry),
        );
        await bot.show(
          chatId,
          entry.messageId,
          bot.sweepCard(id, entry.job.rows.length, offer),
          aboutPending(entry),
        );
        return;
      }
      if (!entry.job.rows.length && !marked.length) {
        bot.pending.set(id, entry);
        await bot.answer(
          query.id,
          "Nada para vender. Marque a poeira para queimar ou cancele.",
          aboutPending(entry),
        );
        return;
      }
    }
    if (action === "c") {
      await bot.answer(query.id, "Cancelado.", aboutPending(entry));
      if (entry.wizard) bot.endWizard(chatId, entry.wizard);
      await bot.discard(
        entry,
        // A resume review: the operation stays as it was, with its way out.
        entry.kind === "operation" && entry.keep
          ? await bot.operationDetail(chatId, {
              id: entry.opId,
              wallet: entry.wallet,
              label: entry.label,
              emoji: entry.emoji,
            })
          : textScreen(
              `${resultHead(entry)}\n✖ Cancelado.`,
              entry.menu ? menuOnly() : [],
            ),
      );
      await bot.audit(
        `Telegram: ${entry.label} cancelado`,
        { position: entry.position },
        "info",
        entry.wallet,
      );
      return;
    }
    await runApproved(entry, action === "y" ? "y" : "x", (text) =>
      bot.answer(query.id, text, aboutPending(entry)),
    );
  }
  /** Run a review the owner approved: its "✅ Executar" (or the burn's
   * "🔥 Confirmar queima"), or an opening the ⚡ Modo rápido sends on the
   * tap that chose its SOL (`fast`: what its card shows while sending).
   * The caller took it out of `pending` before any await (single use);
   * `ack` answers the tap that approved it. */
  async function runApproved(
    entry: Pending,
    action: "x" | "y",
    ack: (text: string) => Promise<unknown>,
    fast?: { sending: string },
  ) {
    const { chatId, nonce: id } = entry;
    bot.dropPicture(entry);
    const engine = d.vault();
    if (!engine || engine.wallet !== entry.wallet) {
      await ack(LOCKED);
      await bot.discard(
        entry,
        textScreen(
          engine
            ? "A carteira do cofre mudou. Envie o comando de novo."
            : LOCKED,
          entry.menu ? menuOnly() : [],
        ),
      );
      return;
    }
    const busy =
      entry.kind === "bulk"
        ? bot.busyFor(BULK_KEY)
        : entry.kind === "sweep"
          ? bot.sweepStarts()
          : bot.busyFor(entry.position);
    if (busy) {
      await ack(busy);
      await bot.discard(
        entry,
        textScreen(escapeHtml(busy), entry.menu ? menuOnly() : []),
      );
      return;
    }
    await ack("Executando…");
    if (entry.wizard) bot.endWizard(chatId, entry.wizard);
    await bot.audit(
      `Telegram: ${entry.label}`,
      {
        ...(entry.kind === "operation" ? { operation: entry.opId } : {}),
        ...(fast ? { fast: true } : {}),
        position: entry.position,
      },
      "info",
      entry.wallet,
    );
    if (entry.kind === "rule") {
      const key = entry.position ?? `rule:${id}`;
      bot.running.set(key, { label: entry.label, startedAt: d.now() });
      try {
        const result = await entry.apply(engine.grant);
        await bot.show(
          chatId,
          entry.messageId,
          typeof result === "string"
            ? textScreen(
                `${resultHead(entry)}\n${escapeHtml(result)}`,
                entry.ref
                  ? resultKeyboard({ outcome: "changed", ref: entry.ref })
                  : menuOnly(),
              )
            : result,
          aboutPending(entry),
        );
      } catch (error) {
        await bot.show(
          chatId,
          entry.messageId,
          textScreen(
            `${resultHead(entry)}\n❌ Falhou: ${bot.failure(error)}`,
            await bot
              .failureRows(chatId, error, entry.wallet, entry.position, true)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runApproved#1", error),
                  undefined
                ),
              )
              .then((rows) =>
                rows
                  ? [
                      ...rows,
                      ...(entry.ref ? positionBack(entry.ref) : menuOnly()),
                    ]
                  : resultKeyboard({ outcome: "failed", opRef: entry.redo }),
              ),
          ),
          aboutPending(entry),
        );
      } finally {
        bot.running.delete(key);
      }
      return;
    }
    if (entry.kind === "bulk") {
      bot.track(
        runBulk({
          id: entry.nonce,
          chatId,
          messageId: entry.messageId,
          wallet: entry.wallet,
          mode: entry.mode,
          label: entry.label,
          ...(entry.emoji ? { emoji: entry.emoji } : {}),
          startedAt: d.now(),
          rows: entry.targets.map((t) => ({ ...t, state: "waiting" })),
        }),
      );
      return;
    }
    if (entry.kind === "sweep") {
      bot.track(
        bot.runWalletSweep({
          id: entry.nonce,
          chatId,
          messageId: entry.messageId,
          wallet: entry.wallet,
          label: entry.label,
          startedAt: d.now(),
          // Only the confirmation's own button carries the marked dust.
          ...sweepJobOf(entry.job, action === "y" ? entry.burn : undefined),
        }),
      );
      return;
    }
    const record: TelegramFollowUp = {
      opId: entry.opId,
      chatId,
      messageId: entry.messageId,
      wallet: entry.wallet,
      label: entry.label,
      ...(entry.emoji ? { emoji: entry.emoji } : {}),
      ...(entry.position ? { position: entry.position } : {}),
      ...(entry.pnl ? { pnl: entry.pnl } : {}),
      commandId: entry.commandId,
      startedAt: d.now(),
    };
    // Held before any await: a second tap on the same position is busy.
    bot.running.set(entry.position ?? `op:${entry.opId}`, {
      label: entry.label,
      startedAt: record.startedAt,
    });
    if (entry.commit)
      try {
        // The review the owner just confirmed is stored now, and only if
        // the operation is still as it was reviewed.
        await entry.commit();
      } catch (error) {
        bot.running.delete(entry.position ?? `op:${entry.opId}`);
        const current = await d
          .getOperation(entry.opId, entry.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:runApproved#2", error),
              null
            ),
          );
        await bot.show(
          chatId,
          entry.messageId,
          textScreen(
            `${resultHead(entry)}\n❌ ${bot.failure(error)}`,
            current
              ? operationKeyboard(
                  await bot.operationButtons(chatId, current, entry.commandId),
                )
              : menuOnly(),
          ),
        );
        return;
      }
    try {
      await saveFollowUp(record, d.store);
    } catch (error) {
      d.log(`[telegram] Acompanhamento não salvo: ${errorText(error)}`);
    }
    const editable = await bot.editQuiet(
      chatId,
      entry.messageId,
      `${fast?.sending ?? resultHead(entry)}\n⏳ Enviando…`,
      resultKeyboard({
        outcome: "running",
        opRef: await bot.commandRef(chatId, entry.opId),
      }),
      aboutPending(entry),
    );
    bot.running.delete(entry.position ?? `op:${entry.opId}`);
    bot.track(
      bot.followUp(record, {
        grant: engine.grant,
        reviewHash: entry.reviewHash,
        editable,
      }),
    );
  }
  return {
    bulkWait,
    runBulk,
    callback,
    runApproved,
  };
}
