import { logSwallowed } from "./diagnostic-log";
import type { TelegramCallbackQuery } from "./telegram-auth";
import {
  errorText,
  escapeHtml,
  formatSolAmount,
  operationSettled,
  quote,
  receivedSol,
  reviewMessage,
  userErrorText,
} from "./telegram-format";
import {
  bulkKeyboard,
  menuOnly,
  operationCancellable,
  textScreen,
  type Screen,
} from "./telegram-menu";
import {
  BURN_KEEP_UNREADABLE_REASON,
  BURN_NO_VALUE_REASON,
  burnCandidates,
  burnDecision,
  openPositionMints,
  storedBurnItems,
} from "./dust-burn";
import {
  BURN_CONFIRM_TITLE,
  BURN_EMOJI,
  burnConfirmText,
  burnOpenLabel,
  burnReviewLine,
  burnUnpricedLine,
  burnSelectText,
  burnToggleLabel,
  rentText,
  sweepAmountText,
  SWEEP_EMOJI,
  SWEEP_TITLE,
  sweepForceLines,
  SWEEP_FORCE_TITLE,
  sweepIgnored,
  sweepProgressText,
  sweepReceived,
  sweepReviewLines,
  sweepTokenLabel,
} from "./telegram-sweep";
import {
  atomicToDecimal,
  keepMints,
  lockedMints,
  prepareSweep,
  SWEEP_KEPT_TEXT,
  sweepAlwaysProtected,
  quotedEntry,
  sweepFloorSol,
  sweepInterrupted,
  sweepLeftovers,
  sweepLocks,
  sweepPlan,
  sweepQuotaAllows,
  sweepQuotaText,
  waitSweepRoom,
  withDollarTokens,
  sweepRefusal,
  type SweepHolding,
  type SweepQuoteResult,
} from "./wallet-sweep";
import {
  readSweep,
  removeSweep,
  saveSweep,
  type TelegramSweepBurnRow,
  type TelegramSweepJob,
  type TelegramSweepRow,
} from "./telegram-store";
import type { InlineButton } from "./telegram-api";
import { SOL } from "./tokens";
import { tokenWorlds } from "./token-worlds";
import type { Operation } from "./types";
import {
  SweepHalt,
  type SweepBurnOffer,
  type MenuTarget,
  UserError,
} from "./telegram-bot-types";
import {
  TELEGRAM_DEFAULTS,
  LOCKED,
  STALE_BUTTON,
  EXPIRED,
  SWEEP_KEY,
  SWEEP_BUSY,
  SWEEP_AUTO_BUSY,
  SWEEP_AUTO_YIELDING,
  SWEEP_BURN_REVIEW_MAX_MS,
  SWEEP_BURN_SETTLE_MS,
  SWEEP_AUTO_WAIT_MS,
  SWEEP_QUOTE_PACE_MS,
  SWEEP_SALE_PACE_MS,
  SWEEP_QUOTA_WAIT_MS,
  SWEEP_LEFTOVER_POOLS,
  SWEEP_PROTECTIVE_EXIT,
} from "./telegram-bot-texts";
import {
  inFlight,
  limitsOf,
  aboutPending,
  expiredCard,
} from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** "🧹 Vender tudo para SOL" in the Telegram bot (telegram-bot.ts): the
 * wallet's read, the review, the burn of dust, the forced sale and the
 * run. */

// ---- wallet sweep ("🧹 Vender tudo para SOL") ----------------------------------
/** What the wallet's operations and rules say about its tokens: `locked`,
 * mints in use right now (something running, or a Zap Out that has not
 * ended: it sells its own tokens); `kinds`, the stopped operation that may
 * have left a mint in the wallet. */
type SweepView = {
  locked: Map<string, string>;
  kinds: Map<string, string>;
};

export function createBotWalletSweep(bot: BotContext) {
  const { d } = bot;
  /** One sweep's reader of that view. The first call reads the wallet's
   * whole history; the next ones only what was written since, merged by id
   * (pool mints never change: read once). Rules and recovery jobs are read
   * every time. Throws when a held pool cannot be read: nothing is called
   * free without proof. */
  function sweepReader(wallet: string): () => Promise<SweepView> {
    const known = new Map<string, Operation>();
    const poolMints = new Map<string, string[]>();
    let cursor: number | undefined;
    return async () => {
      const at = d.now();
      const changes = d.sweep?.changes;
      if (cursor === undefined || !changes) {
        const all = await d.operations(wallet);
        known.clear();
        for (const op of all) known.set(op.id, op);
      } else
        for (const op of await changes(wallet, cursor)) known.set(op.id, op);
      cursor = at;
      // The rules of "taxas ao sair por cima" too: a claim one still points
      // at keeps its token for its sale, however long that waits.
      const [exits, followers, feesAbove] = await Promise.all([
        d.exits.list(wallet),
        d.followers.list(wallet),
        d.feesAbove?.list(wallet) ?? [],
      ]);
      const locks = sweepLocks(
        [...known.values()],
        { exits, followers, feesAbove },
        undefined,
        at,
      );
      const unread = (pools: Iterable<string>) =>
        [...new Set(pools)].filter((address) => !poolMints.has(address));
      const required = unread(locks.pools.keys());
      const optional = unread(locks.leftoverPools.keys())
        .filter((address) => !required.includes(address))
        .slice(0, SWEEP_LEFTOVER_POOLS);
      if (required.length || optional.length) {
        const positions = await d.portfolio(wallet).then(
          (portfolio) => portfolio.positions,
          (error) => {
            if (required.length) throw error;
            return [];
          },
        );
        for (const position of positions)
          poolMints.set(position.pool.address, [
            position.pool.x.mint,
            position.pool.y.mint,
          ]);
        for (const address of unread(required)) {
          const info = await d.poolInfo(address);
          poolMints.set(address, [info.x.mint, info.y.mint]);
        }
        // Only what the review says about a leftover: skipped when unread.
        for (const address of unread(optional)) {
          const info = await d
            .poolInfo(address)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:sweepReader", error),
                undefined
              ),
            );
          if (info) poolMints.set(address, [info.x.mint, info.y.mint]);
        }
      }
      return {
        // A token of the dollar world is never swept into SOL.
        locked: withDollarTokens(
          lockedMints(locks, poolMints),
          tokenWorlds([...known.values()], [...exits, ...followers]),
        ),
        ...sweepLeftovers(locks, poolMints),
      };
    };
  }
  /** Why a sweep cannot start now: this one already running, or a pass of
   * the automatic sweep selling (one sweep at a time in the engine). */
  function sweepBusy() {
    if (bot.running.has(SWEEP_KEY)) return SWEEP_BUSY;
    if (!d.sweep?.hold) return undefined;
    const release = d.sweep.hold();
    if (!release) return sweepHoldRefusal();
    release();
    return undefined;
  }
  /** Why the engine refused a manual hold: this manual sweep already
   * holds it (a second tap), or a pass of the automatic one. */
  const sweepHoldRefusal = () =>
    d.sweep?.holder?.() === "manual" ? SWEEP_BUSY : SWEEP_AUTO_BUSY;
  /** Takes the sweep for a review, with no await between the check and
   * the take: two quick taps both past `sweepTurn` find the second one
   * busy here. The release, or why it is busy. */
  function takeSweep(label: string) {
    if (bot.running.has(SWEEP_KEY)) return { busy: SWEEP_BUSY };
    const release = d.sweep?.hold?.();
    if (d.sweep?.hold && !release) return { busy: sweepHoldRefusal() };
    bot.running.set(SWEEP_KEY, { label, startedAt: d.now() });
    return { release };
  }
  /** What refuses a sweep's tap at once: this one running. The automatic
   * pass is not a refusal: asked for its turn, it gives way (sweepTurn,
   * and the wait of the sales). */
  function sweepStarts() {
    const busy = sweepBusy();
    return busy === SWEEP_AUTO_BUSY ? undefined : busy;
  }
  /** Why a sweep cannot start now, after waiting for the automatic pass
   * to give way: asked for its turn (holdSweep), it stops after the token
   * it is selling. Waited for up to SWEEP_AUTO_WAIT_MS, saying so. */
  async function sweepTurn(say: (text: string) => Promise<unknown>) {
    let busy = sweepBusy();
    if (busy !== SWEEP_AUTO_BUSY) return busy;
    await say(SWEEP_AUTO_YIELDING);
    for (
      let waited = 0;
      busy === SWEEP_AUTO_BUSY && waited < SWEEP_AUTO_WAIT_MS;
      waited += 2000
    ) {
      await d.sleep(2000);
      busy = sweepBusy();
    }
    return busy;
  }
  /** The sweep's review: every token of the wallet with what will be done
   * with it, quoted one at a time. Nothing is planned, signed or sold here;
   * "✅ Executar" sells exactly the rows this review listed. */
  async function writeWalletSweep(chatId: number, target?: MenuTarget) {
    let messageId = target?.messageId;
    const back = target?.back ?? menuOnly();
    const say = async (text: string, extra: InlineButton[][] = []) => {
      messageId = await bot.show(
        chatId,
        messageId,
        textScreen(text, [...extra, ...back]),
      );
    };
    const busy = await sweepTurn(say);
    if (busy) return say(busy);
    // Held before any await: a second tap finds it busy, and the automatic
    // sweep waits for this one.
    const taken = takeSweep(SWEEP_TITLE);
    if (taken.busy) return say(taken.busy);
    const release = taken.release;
    // ⚡ Modo rápido: the sale runs once this review let go of the lock
    // (the run takes it itself; run inside it, it found the sweep busy and
    // threw its own job away).
    let runFast: (() => Promise<void>) | undefined;
    try {
      await bot.sweep();
      const engine = d.vault();
      if (!engine) return await say(LOCKED);
      const io = d.sweep;
      if (!io) return await say("Indisponível neste engine.");
      if (!d.exitAvailable())
        return await say(
          "Configure a chave Jupiter na mainnet para vender tokens.",
        );
      if (io.usage?.().protectiveExits)
        return await say(
          "Há uma saída de proteção vendendo agora. A varredura espera: tente de novo quando ela terminar.",
        );
      messageId = await bot.show(
        chatId,
        messageId,
        textScreen("🔎 Lendo a carteira e cotando os tokens…", []),
      );
      await bot.replacePending(chatId, messageId);
      const [{ holdings, other }, held, prefs, keep] = await Promise.all([
        io.tokens(engine.wallet),
        sweepReader(engine.wallet)(),
        bot.prefsOf(),
        // Unreadable: it throws, and nothing is quoted or sold.
        bot.sellKeepOf(engine.wallet),
      ]);
      // Estimates only rank the tokens and spare a quote on plain dust.
      const estimates = await io
        .estimates(holdings)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:writeWalletSweep#1", error),
            {} as Record<string, string>
          ),
        );
      const limits = {
        ...limitsOf(prefs),
        maxPriceImpactBps: TELEGRAM_DEFAULTS.zapMaxPriceImpactBps,
      };
      const prepared = prepareSweep({
        holdings,
        locked: held.locked,
        estimates,
        // The owner's list: shown as kept, never quoted.
        keep: keepMints(keep),
      });
      const entries = [...prepared.settled];
      // Once a quote does not arrive (quota, provider), the rest waits for
      // another sweep. A busy quota is waited for, token by token (up to
      // SWEEP_QUOTA_WAIT_MS each): on a bucket of 10 per 10 s only a couple
      // of requests are open to the sweep in any window.
      let stopped: string | undefined;
      for (const [index, holding] of prepared.toQuote.entries()) {
        if (!stopped && bot.stopSignal?.aborted) stopped = "engine encerrando";
        // The pace first, then the look at the quota.
        if (index && !stopped)
          await d.sleep(SWEEP_QUOTE_PACE_MS, bot.stopSignal);
        if (
          !stopped &&
          !(await waitSweepRoom(
            () => io.usage?.(),
            (ms) => d.sleep(ms, bot.stopSignal),
            SWEEP_QUOTA_WAIT_MS,
            1,
            () => !!bot.stopSignal?.aborted,
          ))
        )
          stopped = bot.stopSignal?.aborted
            ? "engine encerrando"
            : sweepQuotaText(io.usage?.(), 1);
        let result: SweepQuoteResult;
        if (stopped)
          result = { ok: false, kind: "unavailable", reason: stopped };
        else {
          result = await io.quote(
            holding.mint,
            holding.amountAtomic,
            limits.slippageBps,
            limits.priorityFeeLamports,
          );
          if (!result.ok && result.kind === "unavailable")
            stopped = result.reason;
        }
        entries.push(
          quotedEntry(holding, result, limits, estimates[holding.mint]),
        );
      }
      const plan = sweepPlan(entries);
      if (!plan.entries.length)
        return await say("Nenhum token além de SOL na carteira.");
      const tickers = {
        // A marked token keeps the name it was marked with when the token
        // metadata has none.
        ...Object.fromEntries(keep.map((token) => [token.mint, token.symbol])),
        ...(await d
          .tokenSymbols(plan.entries.map((entry) => entry.mint))
          .catch(
            (error) => (
              logSwallowed("telegram-bot:writeWalletSweep#2", error),
              {} as Record<string, string>
            ),
          )),
      };
      const lines = sweepReviewLines({
        entries: plan.entries,
        symbols: tickers,
        totalLamports: plan.totalLamports,
        ...limits,
        leftovers: held.kinds,
        otherAccounts: other,
      });
      // Dust the owner may mark to burn (never marked here): only where
      // the engine can plan a burn, and only rows the plan calls dust.
      const dusty = holdings.filter((holding) =>
        plan.entries.some(
          (entry) => entry.status === "dust" && entry.mint === holding.mint,
        ),
      );
      const dust =
        io.burn && dusty.length
          ? burnCandidates(plan.entries, holdings, {
              maxPriceImpactBps: limits.maxPriceImpactBps,
              // Prices proven recent only: dust by an old price is not
              // offered. Unread: nothing priced is offered.
              freshEstimates: await io.burn
                .estimates(dusty)
                .catch(
                  (error) => (
                    logSwallowed("telegram-bot:writeWalletSweep#3", error),
                    {} as Record<string, string>
                  ),
                ),
              // Unread here: offered, and refused when it runs unless the
              // positions can be read then.
              positionMints: await positionMintsOf(engine.wallet).catch(
                (error) => (
                  logSwallowed("telegram-bot:writeWalletSweep#4", error),
                  undefined
                ),
              ),
            })
          : { offered: [], later: 0, unpriced: 0 };
      const unpriced = burnUnpricedLine(dust.unpriced);
      const offer: SweepBurnOffer | undefined = dust.offered.length
        ? {
            choices: dust.offered.map((candidate) => ({
              ...candidate,
              label: sweepTokenLabel(candidate.mint, tickers),
              marked: false,
            })),
            later: dust.later,
            stage: "review",
            review: {
              title: SWEEP_TITLE,
              emoji: SWEEP_EMOJI,
              lines: plan.sell.length
                ? [...lines, ...(unpriced ? [unpriced] : [])]
                : [
                    ...lines.slice(
                      0,
                      lines.findIndex((line) => line.startsWith("💰")),
                    ),
                    "Nada para vender agora.",
                    ...(unpriced ? [unpriced] : []),
                  ],
            },
            sellingLamports: plan.totalLamports.toString(),
            deadline: d.now() + SWEEP_BURN_REVIEW_MAX_MS,
          }
        : undefined;
      if (!plan.sell.length && !offer) {
        await say(
          [
            `<b>${SWEEP_EMOJI} ${SWEEP_TITLE}</b>`,
            quote(
              lines
                .slice(
                  0,
                  lines.findIndex((line) => line.startsWith("💰")),
                )
                .map(escapeHtml),
            ),
            "Nada para vender agora.",
            ...(unpriced ? [escapeHtml(unpriced)] : []),
          ].join("\n"),
          target?.retry
            ? [[{ text: "🔄 Ler de novo", callback_data: target.retry }]]
            : [],
        );
        return;
      }
      ({ runFast } = await bot.register(
        chatId,
        messageId,
        {
          review: {
            title: SWEEP_TITLE,
            emoji: SWEEP_EMOJI,
            lines: [...lines, ...(unpriced ? [unpriced] : [])],
          },
          pending: {
            kind: "sweep",
            label: SWEEP_TITLE,
            emoji: SWEEP_EMOJI,
            job: {
              ...limits,
              rows: plan.sell.map((entry) => ({
                mint: entry.mint,
                label: sweepTokenLabel(entry.mint, tickers),
                amountAtomic: entry.amountAtomic,
                decimals: entry.decimals,
                expectedOutputAtomic: entry.valueLamports!,
                state: "waiting",
              })),
              ignored: sweepIgnored(plan.entries),
            },
            ...(offer ? { burn: offer } : {}),
          },
        },
        engine.wallet,
        { name: "sweep" },
        {
          menu: !!target,
          ...(offer
            ? { card: (id) => sweepCard(id, plan.sell.length, offer) }
            : {}),
          // Nothing to sell: only marking dust there does something.
          fast:
            plan.sell.length > 0 && (await bot.fastTap(engine.wallet, target)),
          deferFast: true,
        },
      ));
    } catch (error) {
      await say(
        `❌ ${bot.failure(error)}`,
        target?.retry
          ? [[{ text: "🔁 Tentar de novo", callback_data: target.retry }]]
          : [],
      ).catch(() => undefined);
    } finally {
      release?.();
      bot.running.delete(SWEEP_KEY);
    }
    // Right after the lock is let go, in the same tick: nothing else takes
    // it in between.
    if (runFast) await runFast();
  }
  /** Base, quote and reward mints of the wallet's open positions: never
   * burned, whatever they are worth (dust-burn.ts). */
  const positionMintsOf = async (wallet: string) =>
    openPositionMints((await d.portfolio(wallet)).positions);
  /** The card of a sweep review that has dust to offer, by where the owner
   * is: the review (with "🔥 Queimar poeira"), the dust list (one toggle
   * per token, none marked by default) or the final confirmation, which
   * lists again what will be burned. Buttons carry the review's id and an
   * index, never a mint. */
  function sweepCard(id: string, selling: number, offer: SweepBurnOffer) {
    const cancel = { text: "✖ Cancelar", callback_data: `c:${id}` };
    if (offer.stage === "list") {
      const toggles = offer.choices.map((choice, index) => ({
        text: burnToggleLabel(choice),
        callback_data: `b:${id}:${index}`,
      }));
      const rows: InlineButton[][] = [];
      for (let index = 0; index < toggles.length; index += 2)
        rows.push(toggles.slice(index, index + 2));
      return {
        text: burnSelectText(offer.choices, offer.later),
        keyboard: [
          ...rows,
          [{ text: "⬅ Voltar à revisão", callback_data: `b:${id}:r` }],
        ],
      } satisfies Screen;
    }
    if (offer.stage === "confirm")
      return {
        text: burnConfirmText({
          choices: offer.choices,
          selling,
          sellingLamports: BigInt(offer.sellingLamports),
          ttlSeconds: Math.round(bot.reviewTtlMs / 1000),
        }),
        // The confirmation sits where the review has no button, with a
        // data of its own: a second tap on the spot of "✅ Executar" lands
        // on "⬅ Voltar", never on it.
        keyboard: [
          [{ text: "⬅ Voltar à revisão", callback_data: `b:${id}:r` }],
          [cancel],
          [
            {
              text: `${BURN_EMOJI} ${BURN_CONFIRM_TITLE}`,
              callback_data: `y:${id}`,
            },
          ],
        ],
      } satisfies Screen;
    const marked = burnReviewLine(offer.choices);
    return {
      text: reviewMessage({
        ...offer.review,
        lines: [...offer.review.lines, ...(marked ? [marked] : [])],
      }),
      keyboard: [
        [{ text: "✅ Executar", callback_data: `x:${id}` }, cancel],
        [
          {
            text: burnOpenLabel(offer.choices),
            callback_data: `b:${id}:o`,
          },
        ],
      ],
    } satisfies Screen;
  }
  /** A tap on the dust list of a sweep review: open it, mark or unmark one
   * token, go back. It never executes anything and never consumes the
   * review; each tap renews the confirmation window up to the review's
   * deadline. */
  async function burnCallback(
    query: TelegramCallbackQuery,
    id: string,
    arg: string,
  ) {
    const entry = bot.pending.get(id);
    if (
      !entry ||
      entry.kind !== "sweep" ||
      !entry.burn ||
      entry.chatId !== query.message!.chat.id ||
      entry.messageId !== query.message!.message_id
    ) {
      await bot.answer(query.id, EXPIRED);
      return;
    }
    if (d.now() > entry.expiresAt) {
      bot.pending.delete(id);
      await bot.answer(query.id, EXPIRED, aboutPending(entry));
      await bot.discard(entry, expiredCard(entry));
      return;
    }
    const offer = entry.burn;
    let toast: string | undefined;
    if (arg === "o") offer.stage = "list";
    else if (arg === "r") offer.stage = "review";
    else {
      const choice = offer.choices[Number(arg)];
      if (!choice || offer.stage !== "list") {
        await bot.answer(query.id, STALE_BUTTON);
        return;
      }
      choice.marked = !choice.marked;
      toast = choice.marked
        ? `${choice.label} marcado para queimar.`
        : `${choice.label} desmarcado.`;
    }
    entry.expiresAt = Math.min(d.now() + bot.reviewTtlMs, offer.deadline);
    await bot.answer(query.id, toast, aboutPending(entry));
    await bot.show(
      entry.chatId,
      entry.messageId,
      sweepCard(id, entry.job.rows.length, offer),
      aboutPending(entry),
    );
  }
  /** "🧹 Vender mesmo assim": the review of ONE token the automatic sweep's
   * value lock held (its route pays a fraction of its estimated value).
   * The wallet's whole balance of it, quoted now, with both numbers side by
   * side and no price-impact limit: that is what the owner is asked to
   * accept. Every other rule of the sweep stays (protected mints, tokens in
   * use, frozen accounts, the floor against this very quote), and nothing
   * is sold before "✅ Executar". */
  async function writeForcedSale(
    chatId: number,
    mint: string,
    target?: MenuTarget,
  ) {
    let messageId = target?.messageId;
    const back = target?.back ?? menuOnly();
    const say = async (text: string, extra: InlineButton[][] = []) => {
      messageId = await bot.show(
        chatId,
        messageId,
        textScreen(text, [...extra, ...back]),
      );
    };
    const busy = await sweepTurn(say);
    if (busy) return say(busy);
    const taken = takeSweep(SWEEP_FORCE_TITLE);
    if (taken.busy) return say(taken.busy);
    const release = taken.release;
    // ⚡ Modo rápido: run once the lock is let go (see writeWalletSweep).
    let runFast: (() => Promise<void>) | undefined;
    try {
      await bot.sweep();
      const engine = d.vault();
      if (!engine) return await say(LOCKED);
      const io = d.sweep;
      if (!io) return await say("Indisponível neste engine.");
      if (!d.exitAvailable())
        return await say(
          "Configure a chave Jupiter na mainnet para vender tokens.",
        );
      if (io.usage?.().protectiveExits)
        return await say(
          "Há uma saída de proteção vendendo agora. Tente de novo quando ela terminar.",
        );
      if (sweepAlwaysProtected(mint))
        return await say("Esse token é protegido: a varredura nunca o vende.");
      // The owner's list holds here too, before anything is quoted.
      const marked = (await bot.sellKeepOf(engine.wallet)).find(
        (token) => token.mint === mint,
      );
      if (marked)
        return await say(
          `📌 ${escapeHtml(marked.symbol)}: ${SWEEP_KEPT_TEXT}. Para vender, desmarque na posição ou em ⚙️ Ajustes → 🧹 Varredura automática.`,
        );
      messageId = await bot.show(
        chatId,
        messageId,
        textScreen("🔎 Lendo a carteira e cotando o token…", []),
      );
      await bot.replacePending(chatId, messageId);
      const [{ holdings }, held, prefs] = await Promise.all([
        io.tokens(engine.wallet),
        sweepReader(engine.wallet)(),
        bot.prefsOf(),
      ]);
      const holding = holdings.find((row) => row.mint === mint);
      if (!holding || !/^[1-9]\d*$/.test(holding.amountAtomic))
        return await say("Esse token não está mais na carteira.");
      const reason = held.locked.get(mint);
      if (reason)
        return await say(
          `🔒 Token em uso (${escapeHtml(reason)}): não vendido.`,
        );
      if (holding.frozen)
        return await say(
          "🚫 A conta desse token está congelada: não dá para vender.",
        );
      const estimate = (
        await io
          .estimates([holding])
          .catch(
            (error) => (
              logSwallowed("telegram-bot:writeForcedSale#1", error),
              {} as Record<string, string>
            ),
          )
      )[mint];
      const limits = {
        ...limitsOf(prefs),
        // The owner's own decision, on the numbers below: no impact limit.
        maxPriceImpactBps: 10_000,
      };
      const result = await io.quote(
        mint,
        holding.amountAtomic,
        limits.slippageBps,
        limits.priorityFeeLamports,
      );
      if (!result.ok)
        return await say(
          `❌ Sem cotação agora: ${escapeHtml(result.reason)}`,
          target?.retry
            ? [[{ text: "🔁 Tentar de novo", callback_data: target.retry }]]
            : [],
        );
      const tickers = await d
        .tokenSymbols([mint])
        .catch(
          (error) => (
            logSwallowed("telegram-bot:writeForcedSale#2", error),
            {} as Record<string, string>
          ),
        );
      const label = sweepTokenLabel(mint, tickers);
      const title = `${SWEEP_FORCE_TITLE} · ${label}`;
      ({ runFast } = await bot.register(
        chatId,
        messageId,
        {
          review: {
            title,
            emoji: SWEEP_EMOJI,
            lines: sweepForceLines({
              label,
              mint,
              amountAtomic: holding.amountAtomic,
              decimals: holding.decimals,
              expectedLamports: result.expectedOutputAtomic,
              minimumLamports: result.minimumOutputAtomic,
              estimateLamports: estimate,
              priceImpactPercent: result.priceImpactPercent,
              slippageBps: limits.slippageBps,
              priorityFeeLamports: limits.priorityFeeLamports,
            }),
          },
          pending: {
            kind: "sweep",
            label: title,
            emoji: SWEEP_EMOJI,
            job: {
              ...limits,
              rows: [
                {
                  mint,
                  label,
                  amountAtomic: holding.amountAtomic,
                  decimals: holding.decimals,
                  expectedOutputAtomic: result.expectedOutputAtomic,
                  state: "waiting",
                },
              ],
              ignored: {},
            },
          },
        },
        engine.wallet,
        undefined,
        {
          menu: !!target,
          fast: await bot.fastTap(engine.wallet, target),
          deferFast: true,
        },
      ));
      void bot.audit(
        `Telegram: ${title} · revisão`,
        {
          mint,
          expectedOutputAtomic: result.expectedOutputAtomic,
          ...(estimate ? { estimateLamports: estimate } : {}),
        },
        "info",
        engine.wallet,
      );
    } catch (error) {
      await say(
        `❌ ${bot.failure(error)}`,
        target?.retry
          ? [[{ text: "🔁 Tentar de novo", callback_data: target.retry }]]
          : [],
      ).catch(() => undefined);
    } finally {
      release?.();
      bot.running.delete(SWEEP_KEY);
    }
    if (runFast) await runFast();
  }
  /** One swap operation per reviewed token, in sequence, with a progress
   * card persisted at every step. Each sale is an ordinary swap plan (quote,
   * instruction guard, simulation, vault signature, receipt): the sweep adds
   * no signing path. Before each one the vault and the running operations
   * are checked again (a Zap Out that has not ended keeps its tokens: it
   * sells them itself) and the fresh quote must stay within the reviewed
   * limits. A token that fails does not stop the others; a protective exit
   * that starts selling, or the Jupiter quota running out, stops the rest. A
   * resumed run (`resume`, after a restart) only reports the sale that was
   * in flight: the rest is never sold without a new review. */
  async function runWalletSweep(job: TelegramSweepJob, resume = false) {
    bot.running.set(SWEEP_KEY, { label: job.label, startedAt: d.now() });
    // A resumed run sells nothing: it does not hold the automatic sweep.
    let release = resume ? undefined : d.sweep?.hold?.();
    const notes: string[] = [];
    const view = sweepReader(job.wallet);
    /** Why a reviewed row is not sold now, in its own words: an operation
     * holds the token, or the owner marked it "🔒 Não vender" since the
     * review. */
    const heldNow = async (mint: string) => {
      const reason = (await view()).locked.get(mint);
      if (reason) return `em uso (${reason}), não vendido`;
      // Unreadable now: not sold (never "nothing marked").
      const keep = await bot
        .sellKeepOf(job.wallet)
        .catch((error) => (logSwallowed("telegram-bot:heldNow", error), null));
      if (!keep) return "lista de tokens marcados ilegível, não vendido";
      return keep.some((token) => token.mint === mint)
        ? SWEEP_KEPT_TEXT
        : undefined;
    };
    const persist = () =>
      saveSweep(job, d.store).catch((error) =>
        d.log(`[telegram] Varredura não salva: ${errorText(error)}`),
      );
    const render = async (final = false, keyboard: InlineButton[][] = []) => {
      job.messageId = await bot.show(
        job.chatId,
        job.messageId,
        textScreen(sweepProgressText(job, { final, notes }), keyboard),
      );
    };
    const notRun = (detail: string) => {
      for (const row of job.rows)
        if (row.state === "waiting") {
          row.state = "skipped";
          row.detail = detail;
        }
    };
    const stillRunning = (row: TelegramSweepRow) => {
      row.state = "failed";
      row.detail = "ainda em andamento (veja Operações)";
      row.unsettled = true;
    };
    const notBurned = (row: TelegramSweepBurnRow, reason: string) => {
      row.state = "skipped";
      row.detail = `não queimado: ${reason}`.slice(0, 140);
    };
    /** The burn rows once their one operation settled (or the wait ended):
     * burned and closed together, or none of them. */
    const burnOutcome = (
      rows: TelegramSweepBurnRow[],
      current: Operation | null | undefined,
    ) => {
      if (!current || !operationSettled(current)) {
        // Still in flight: the rows stay open, the job stays stored, and
        // the owner is told when it settles (burnSettles, or the next
        // start).
        for (const row of rows) {
          row.state = "running";
          row.detail = "ainda em andamento; aviso quando confirmar ou expirar";
        }
        job.burn!.unsettled = true;
        return;
      }
      delete job.burn!.unsettled;
      const items =
        current.status === "completed"
          ? storedBurnItems(current.details)
          : undefined;
      for (const row of rows) {
        const item = items?.find((entry) => entry.mint === row.mint);
        if (item) {
          row.state = "done";
          row.burnedAtomic = item.amountAtomic;
          row.rentRecoveredLamports = item.rentLamports;
          row.detail = `queimado ${sweepAmountText(item.amountAtomic, item.decimals)} · ${rentText(item.rentLamports)}`;
        } else {
          row.state = "failed";
          row.detail = `não queimado, falhou: ${errorText(
            current.steps.find((s) => s.error)?.error ||
              (current.steps.some((s) => s.status === "expired")
                ? "a transação expirou sem confirmar"
                : current.recovery?.message || current.status),
          )}`.slice(0, 140);
        }
      }
    };
    /** The marked dust, after the sales: one burn operation for what is
     * still dust and free RIGHT NOW. The wallet, the operations in course,
     * the owner's list and the value are all read again here (the review is
     * minutes old): the balance burned is the one read now, and a token
     * that is protected, marked, in use, frozen, no longer dust or of
     * unknown value is refused with its reason. Refusing one never burns
     * another by mistake: each is decided alone, and the engine's planner
     * and its signing guard check the transaction again. True: the engine
     * is stopping with the burn in flight (the next start reports it). */
    const burnDust = async (): Promise<true | undefined> => {
      const burn = job.burn;
      const rows = burn?.rows.filter((row) => row.state === "waiting") ?? [];
      if (!burn || !rows.length) return;
      let planned: Operation | undefined;
      try {
        const engine = d.vault();
        if (!engine || engine.wallet !== job.wallet)
          throw new UserError(LOCKED);
        const io = d.sweep;
        if (!io?.burn) throw new UserError("Indisponível neste engine.");
        if (bot.stopSignal?.aborted)
          throw new UserError("o engine está encerrando");
        for (const row of rows) row.state = "running";
        await persist();
        await render();
        const [{ holdings }, held, keep, positionMints] = await Promise.all([
          io.tokens(job.wallet),
          view(),
          // Unreadable: null, and nothing is burned.
          bot
            .sellKeepOf(job.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:burnDust#1", error), null),
            ),
          positionMintsOf(job.wallet).catch(
            (error) => (logSwallowed("telegram-bot:burnDust#2", error), null),
          ),
        ]);
        const mine = holdings.filter((holding) =>
          rows.some((row) => row.mint === holding.mint),
        );
        // Only prices proven recent count. None read: every row then
        // needs a quote to prove its value.
        const estimates = await io.burn
          .estimates(mine)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:burnDust#3", error),
              {} as Record<string, string>
            ),
          );
        const keepSet = keep ? keepMints(keep) : null;
        const accepted: { row: TelegramSweepBurnRow; holding: SweepHolding }[] =
          [];
        for (const row of rows) {
          const facts = {
            mint: row.mint,
            holding: mine.find((holding) => holding.mint === row.mint),
            locked: held.locked,
            keep: keepSet,
            positionMints,
            estimateLamports: estimates[row.mint],
            maxPriceImpactBps: job.maxPriceImpactBps,
          };
          let decision = burnDecision(facts);
          if (
            !decision.ok &&
            decision.reason === BURN_NO_VALUE_REASON &&
            facts.holding &&
            !io.usage?.().protectiveExits &&
            sweepQuotaAllows(io.usage?.())
          )
            // No price for it: one sale quote of the whole balance says
            // what it is worth, or it is not burned.
            decision = burnDecision({
              ...facts,
              quote: await io.quote(
                row.mint,
                facts.holding.amountAtomic,
                job.slippageBps,
                job.priorityFeeLamports,
              ),
            });
          if (decision.ok) accepted.push({ row, holding: decision.holding });
          else notBurned(row, decision.reason);
        }
        if (!accepted.length) return;
        const { op, refused } = await io.burn.plan({
          wallet: job.wallet,
          grant: engine.grant,
          items: accepted.map(({ holding }) => ({
            mint: holding.mint,
            program: holding.program,
            // Exactly the balance whose value was just judged.
            amountAtomic: holding.amountAtomic,
          })),
          priorityFeeLamports: job.priorityFeeLamports,
          sweepId: job.id,
        });
        const inPlan = new Set(op?.input.burnMints ?? []);
        const going: TelegramSweepBurnRow[] = [];
        for (const { row } of accepted) {
          if (inPlan.has(row.mint)) going.push(row);
          else
            notBurned(
              row,
              refused.find((entry) => entry.mint === row.mint)?.reason ??
                "recusado pelo engine",
            );
        }
        if (!op || !going.length || going.length !== inPlan.size) {
          // A plan that is not exactly the rows in hand is not executed.
          if (op)
            await d.cancel(op.id, job.wallet, { onlyIf: operationCancellable });
          for (const row of going) notBurned(row, "plano divergente");
          return;
        }
        planned = op;
        // Saved before it is sent: a restart follows this operation.
        burn.opId = op.id;
        await persist();
        // And again right before the signature (the plan and its
        // simulation took their time): one token held now holds the whole
        // transaction, so nothing of it is signed.
        const [now, keepNow] = await Promise.all([
          view(),
          bot
            .sellKeepOf(job.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:burnDust#4", error), null),
            ),
        ]);
        const blockedNow = (mint: string) =>
          !keepNow
            ? BURN_KEEP_UNREADABLE_REASON
            : keepNow.some((token) => token.mint === mint)
              ? SWEEP_KEPT_TEXT
              : now.locked.has(mint)
                ? `em uso (${now.locked.get(mint)})`
                : undefined;
        if (going.some((row) => blockedNow(row.mint))) {
          await d.cancel(op.id, job.wallet, { onlyIf: operationCancellable });
          for (const row of going)
            notBurned(
              row,
              blockedNow(row.mint) ??
                "outro token desta queima ficou em uso; faça uma nova varredura",
            );
          return;
        }
        const current = await bot.bulkWait(
          op.id,
          job.wallet,
          await d.execute(op.id, job.wallet, engine.grant, d.reviewHash(op)),
        );
        // In flight at shutdown: the next start reports these rows.
        if (bot.stopSignal?.aborted && !(current && operationSettled(current)))
          return true;
        burnOutcome(going, current);
      } catch (error) {
        const text = userErrorText(error, [bot.currentToken]);
        const active = rows.filter((row) => row.state === "running");
        for (const row of active) {
          row.state = "failed";
          row.detail = `não queimado, falhou: ${text}`.slice(0, 140);
        }
        if (planned) {
          // A burn planned but not sent must not stay executable; one
          // whose signature may have left is only reported.
          await d
            .cancel(planned.id, job.wallet, { onlyIf: operationCancellable })
            .catch(
              (error) => (
                logSwallowed("telegram-bot:burnDust#5", error),
                undefined
              ),
            );
          const after = await d
            .getOperation(planned.id, job.wallet)
            .catch(
              (error) => (
                logSwallowed("telegram-bot:burnDust#6", error),
                undefined
              ),
            );
          if (after === undefined || (after && inFlight(after)))
            burnOutcome(active, undefined);
          // It was sent and confirmed although the execution threw.
          else if (after?.status === "completed") burnOutcome(active, after);
        }
      } finally {
        await persist();
      }
    };
    /** A row's line once its swap settled (or the wait ended). */
    const outcome = async (
      row: TelegramSweepRow,
      current: Operation | null,
    ) => {
      if (!current || !operationSettled(current)) return stillRunning(row);
      if (current.status !== "completed") {
        row.state = "failed";
        row.detail = `falhou: ${errorText(
          current.steps.find((s) => s.error)?.error ||
            current.recovery?.message ||
            current.status,
        )}`.slice(0, 90);
        return;
      }
      // The receipt is read by the reconciliation: a short wait for it.
      let received = receivedSol(current);
      for (let i = 0; received === undefined && i < 4; i++) {
        if (bot.stopSignal?.aborted) break;
        await d.sleep(bot.pollIntervalMs, bot.stopSignal);
        current =
          (await d
            .getOperation(current.id, job.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:outcome", error), null),
            )) ?? current;
        received = receivedSol(current);
      }
      row.state = "done";
      if (received !== undefined) {
        row.receivedSol = received;
        row.detail = `recebido ${formatSolAmount(received)}`;
      } else row.detail = "vendido (recibo ainda não lido)";
      delete row.unsettled;
    };
    /** A burn still in flight when the sweep ended: followed until it
     * confirms, fails or expires (its blockhash lasts about a minute), and
     * the owner is told what became of it. Nothing is sent again here. */
    const burnSettles = async () => {
      const burn = job.burn!;
      const rows = burn.rows.filter((row) => row.state === "running");
      const started = d.now();
      let current: Operation | null | undefined;
      while (
        !bot.stopSignal?.aborted &&
        d.now() - started < SWEEP_BURN_SETTLE_MS &&
        !(current && operationSettled(current))
      ) {
        await d.sleep(bot.pollIntervalMs, bot.stopSignal);
        current = await d
          .getOperation(burn.opId!, job.wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:burnSettles#1", error),
              undefined
            ),
          );
      }
      // Stopping: the stored job reports it at the next start.
      if (bot.stopSignal?.aborted) return;
      const settled = !!current && operationSettled(current);
      if (settled) burnOutcome(rows, current);
      else
        for (const row of rows) {
          row.state = "failed";
          row.detail = "sem confirmação até agora (veja Operações)";
        }
      delete burn.unsettled;
      const done = rows.filter((row) => row.state === "done");
      await bot.send(
        job.chatId,
        [
          `<b>${BURN_EMOJI} Queima de poeira ${
            !settled
              ? "ainda sem confirmação"
              : done.length
                ? "confirmada"
                : "não aconteceu"
          }</b>`,
          quote(
            rows.map(
              (row) =>
                `${row.state === "done" ? BURN_EMOJI : "❌"} ${escapeHtml(row.label)} · ${escapeHtml(row.detail ?? "")}`,
            ),
          ),
        ].join("\n"),
      );
      // Only its own record: another sweep may have started since.
      const stored = await readSweep(d.store).catch(
        (error) => (logSwallowed("telegram-bot:burnSettles#2", error), null),
      );
      if (stored?.id === job.id)
        await removeSweep(d.store).catch(
          (error) => (
            logSwallowed("telegram-bot:burnSettles#3", error),
            undefined
          ),
        );
      await bot.audit(
        `Telegram: ${job.label} · queima assentada`,
        {
          burnOperation: burn.opId,
          settled,
          burned: done.map((row) => ({
            mint: row.mint,
            amountAtomic: row.burnedAtomic,
            rentLamports: row.rentRecoveredLamports,
          })),
          notBurned: rows
            .filter((row) => row.state !== "done")
            .map((row) => ({ mint: row.mint, reason: row.detail })),
        },
        done.length === rows.length ? "info" : "warning",
        job.wallet,
      );
    };
    const finish = async () => {
      // Dust still waiting when the sweep ends was never burned: the sales
      // were interrupted, and nothing burns without a new review.
      for (const row of job.burn?.rows ?? [])
        if (row.state === "waiting")
          notBurned(row, "a varredura foi interrompida antes");
      const failed = [];
      for (const row of job.rows)
        if (row.state === "failed" && row.opId)
          failed.push({
            label: row.label,
            ref: await bot.commandRef(job.chatId, row.opId),
          });
      await render(true, [
        ...bulkKeyboard(undefined, failed).slice(0, -1),
        ...menuOnly(),
      ]);
      if (job.burn?.unsettled && job.burn.opId) {
        // The burn may still land: its job is kept for a restart, and its
        // outcome is told when it is known.
        await persist();
        bot.track(burnSettles());
      } else
        await removeSweep(d.store).catch(
          (error) => (logSwallowed("telegram-bot:finish#1", error), undefined),
        );
      const received = sweepReceived(job);
      const burned = (job.burn?.rows ?? []).filter(
        (row) => row.state === "done",
      );
      const rowsOf = (state: TelegramSweepRow["state"]) =>
        job.rows
          .filter((row) => row.state === state)
          .map((row) => ({
            mint: row.mint,
            operation: row.opId,
            ...(row.receivedSol !== undefined
              ? { receivedSol: row.receivedSol }
              : {}),
            ...(state === "done" ? {} : { reason: row.detail }),
          }));
      await bot.audit(
        `Telegram: ${job.label} · resultado`,
        {
          sold: rowsOf("done"),
          failed: rowsOf("failed"),
          notRun: rowsOf("skipped"),
          ignored: job.ignored,
          receivedSol: received.sol,
          receivedPartial: received.partial,
          accountsClosed: burned.length,
          ...(job.burn
            ? {
                burnOperation: job.burn.opId,
                burned: burned.map((row) => ({
                  mint: row.mint,
                  amountAtomic: row.burnedAtomic,
                  rentLamports: row.rentRecoveredLamports,
                })),
                notBurned: job.burn.rows
                  .filter((row) => row.state !== "done")
                  .map((row) => ({ mint: row.mint, reason: row.detail })),
                rentRecoveredLamports: burned.reduce(
                  (sum, row) => sum + (row.rentRecoveredLamports ?? 0),
                  0,
                ),
              }
            : {}),
        },
        job.rows.some((row) => row.state === "failed") ||
          job.burn?.rows.some((row) => row.state === "failed") ||
          job.burn?.unsettled
          ? "warning"
          : "info",
        job.wallet,
      );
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
                    logSwallowed("telegram-bot:runWalletSweep#1", error),
                    undefined
                  ),
                )
            : null;
          if (op?.status === "review") {
            // Planned but never sent: release its plan (kept if a signature
            // was persisted meanwhile).
            const id = op.id;
            await d
              .cancel(id, job.wallet, { onlyIf: operationCancellable })
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runWalletSweep#2", error),
                  undefined
                ),
              );
            op = await d
              .getOperation(id, job.wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runWalletSweep#3", error),
                  undefined
                ),
              );
          }
          if (op === undefined) stillRunning(row);
          else if (!op || (op.cancelledAt && !inFlight(op))) {
            row.state = "failed";
            row.detail = "interrompido antes do envio";
          } else {
            const current = await bot.bulkWait(op.id, job.wallet, op);
            if (
              bot.stopSignal?.aborted &&
              !(current && operationSettled(current))
            )
              return;
            await outcome(row, current);
          }
        }
        notRun("não executado (reinício)");
        // The burn in flight at the restart is only reported; dust that was
        // still waiting is never burned without a new review.
        const burning =
          job.burn?.rows.filter((row) => row.state === "running") ?? [];
        if (burning.length) {
          const op = job.burn!.opId
            ? await d
                .getOperation(job.burn!.opId, job.wallet)
                .catch(
                  (error) => (
                    logSwallowed("telegram-bot:runWalletSweep#4", error),
                    undefined
                  ),
                )
            : null;
          if (op?.status === "review")
            await d
              .cancel(op.id, job.wallet, { onlyIf: operationCancellable })
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runWalletSweep#5", error),
                  undefined
                ),
              );
          const current =
            op && op.status !== "review"
              ? await bot.bulkWait(op.id, job.wallet, op)
              : op;
          if (
            bot.stopSignal?.aborted &&
            !(current && operationSettled(current))
          )
            return;
          if (current === undefined) burnOutcome(burning, undefined);
          else if (
            !current ||
            current.status === "review" ||
            (current.cancelledAt && !inFlight(current))
          )
            for (const row of burning)
              notBurned(row, "interrompido antes do envio");
          else burnOutcome(burning, current);
        }
        for (const row of job.burn?.rows ?? [])
          if (row.state === "waiting") notBurned(row, "reinício do engine");
        await finish();
        return;
      }
      await persist();
      await render();
      // A pass of the automatic sweep started since the review: this one
      // waits for it, then sells nothing if it is still running.
      for (
        let waited = 0;
        d.sweep?.hold &&
        !release &&
        waited < SWEEP_AUTO_WAIT_MS &&
        !bot.stopSignal?.aborted;
        waited += 2000
      ) {
        await d.sleep(2000, bot.stopSignal);
        release = d.sweep.hold();
      }
      if (d.sweep?.hold && !release) {
        notRun("não executado");
        notes.push(
          d.sweep.holder?.() === "manual"
            ? "⏸ Outra venda manual já está em andamento. Nada foi vendido aqui; faça uma nova varredura depois."
            : "⏸ A varredura automática está vendendo agora. Nada foi vendido aqui; faça uma nova varredura depois.",
        );
        await finish();
        return;
      }
      const protectiveExit = () =>
        d.sweep?.usage?.().protectiveExits ? SWEEP_PROTECTIVE_EXIT : undefined;
      /** The rest is not sold: said on every row left and on the result. */
      const interrupt = async (reason: string) => {
        notRun("não executado");
        notes.push(
          `⏸ Interrompido: ${reason}. O restante não foi vendido; faça uma nova varredura depois.`,
        );
        await finish();
      };
      for (const [index, row] of job.rows.entries()) {
        if (bot.stopSignal?.aborted) {
          notRun("não executado");
          notes.push("⏸ Interrompido: o engine está encerrando.");
          await finish();
          return;
        }
        // Before any request of this row (also the first): a protective
        // exit needs the quota more than a clean-up.
        const selling = protectiveExit();
        if (selling) return await interrupt(selling);
        row.state = "running";
        await persist();
        await render();
        let planned: Operation | undefined;
        let halt: string | undefined;
        try {
          const engine = d.vault();
          if (!engine || engine.wallet !== job.wallet)
            throw new UserError(LOCKED);
          // Room for the sale's order (one request; the signature asks
          // Jupiter's other bucket).
          for (
            let waited = 0;
            !sweepQuotaAllows(d.sweep?.usage?.(), undefined, 1);
            waited += 5000
          ) {
            // A minute without room: the rest would wait a minute each too.
            if (waited >= SWEEP_QUOTA_WAIT_MS)
              throw new SweepHalt(sweepQuotaText(d.sweep?.usage?.(), 1));
            if (bot.stopSignal?.aborted)
              throw new SweepHalt("o engine está encerrando");
            await d.sleep(5000, bot.stopSignal);
            const started = protectiveExit();
            if (started) throw new SweepHalt(started);
          }
          // After the wait for the quota (up to a minute): an operation
          // started since the review may hold this token now.
          let reason = await heldNow(row.mint);
          if (!reason) {
            const { op, reviewHash } = await bot.planOperation(
              {
                action: "swap",
                inputMint: row.mint,
                outputMint: SOL,
                // Exactly the reviewed balance, never what arrived since.
                swapAmount: atomicToDecimal(row.amountAtomic, row.decimals),
                slippageBps: job.slippageBps,
                priorityFeeLamports: job.priorityFeeLamports,
                zapMaxPriceImpactBps: job.maxPriceImpactBps,
                zapMinOutputSol: sweepFloorSol(
                  row.expectedOutputAtomic,
                  job.slippageBps,
                ),
              },
              job.wallet,
              engine.grant,
              bot.nonce(),
              { jupiterOrigin: "sweep", sweepId: job.id },
            );
            planned = op;
            // Saved before it is sent: a restart follows this operation.
            row.opId = op.id;
            await persist();
            // And again right before the signature: the quote and the
            // simulation took their time too.
            reason = await heldNow(row.mint);
            if (!reason) {
              const current = await bot.bulkWait(
                op.id,
                job.wallet,
                await d.execute(op.id, job.wallet, engine.grant, reviewHash),
              );
              if (
                bot.stopSignal?.aborted &&
                !(current && operationSettled(current))
              ) {
                // In flight at shutdown: the next start reports this row.
                notRun("não executado");
                await persist();
                notes.push("⏸ Interrompido: o engine está encerrando.");
                await render();
                return;
              }
              await outcome(row, current);
            } else
              // Planned, never sent: its plan must not stay executable.
              await d.cancel(op.id, job.wallet, {
                onlyIf: operationCancellable,
              });
          }
          if (reason) {
            row.state = "skipped";
            row.detail = reason;
          }
        } catch (error) {
          halt =
            error instanceof SweepHalt
              ? error.message
              : sweepInterrupted(error);
          const text = userErrorText(error, [bot.currentToken]);
          row.state = "failed";
          row.detail = (
            sweepRefusal(text) ??
            (text.startsWith("não vendido") ? text : `falhou: ${text}`)
          ).slice(0, 90);
          if (planned) {
            // A swap planned but not sent must not stay executable; one
            // whose signature may have left is only reported.
            await d
              .cancel(planned.id, job.wallet, { onlyIf: operationCancellable })
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runWalletSweep#6", error),
                  undefined
                ),
              );
            const after = await d
              .getOperation(planned.id, job.wallet)
              .catch(
                (error) => (
                  logSwallowed("telegram-bot:runWalletSweep#7", error),
                  undefined
                ),
              );
            if (after === undefined || (after && inFlight(after)))
              stillRunning(row);
            // It was sent and confirmed although the execution threw.
            else if (after?.status === "completed") await outcome(row, after);
          } else if (halt) {
            // Nothing of this row was sent: it is part of what is left.
            row.state = "waiting";
            delete row.detail;
          }
        }
        await persist();
        if (halt) return await interrupt(halt);
        if (index < job.rows.length - 1 && row.opId && !bot.stopSignal?.aborted)
          await d.sleep(SWEEP_SALE_PACE_MS, bot.stopSignal);
      }
      // The sales are done (or there were none): now the marked dust.
      const selling = protectiveExit();
      if (job.burn && selling) return await interrupt(selling);
      if (await burnDust()) {
        notes.push("⏸ Interrompido: o engine está encerrando.");
        await render();
        return;
      }
      await finish();
    } finally {
      release?.();
      bot.running.delete(SWEEP_KEY);
    }
  }
  return {
    sweepStarts,
    writeWalletSweep,
    sweepCard,
    burnCallback,
    writeForcedSale,
    runWalletSweep,
  };
}
