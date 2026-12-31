import { currentLanguage } from "./i18n";
import { logSwallowed } from "./diagnostic-log";
import { readEntryAmount } from "./position-entry";
import { saveEntry } from "./telegram-bot-menu-entry";
import { zapInEligible, zapInRange } from "./zap-in";
import {
  FOLLOW_GAP_TYPED_MAX,
  followTriggerSchema,
  type FollowTriggerSettings,
} from "./range-follow-trigger";
import {
  extractPoolAddress,
  parseSolAmount,
  typedUsdAmount,
  USD_AMBIGUOUS,
  usdAmbiguous,
  parseTpSlArgs,
} from "./telegram-commands";
import { escapeHtml, userErrorText } from "./telegram-format";
import {
  DEFAULT_OPEN_FOLLOW,
  entrySavedToast,
  maxChipSol,
  menuOnly,
  openPromptScreen,
  parseWidthPercent,
  positionBack,
  textScreen,
  TOKEN_POOL_LIMIT,
  tokenPoolsScreen,
  wizardScreen,
  zapAmountError,
  type Screen,
  type WizardStep,
} from "./telegram-menu";
import { openingTpsl } from "./telegram-prefs";
import { TRAILING_HINT, parseTrailingArgs } from "./telegram-trailing";
import type { Pool } from "./types";
import { type Wizard, type Prompt, UserError } from "./telegram-bot-types";
import {
  TELEGRAM_MENU_TTL_MS,
  LOCKED,
  PROMPT_EXPIRED,
  SOURCE_QUESTION,
  TPSL_HINT,
  SOL_HINT,
  USD_HINT,
  BAD_VALUE,
  TPSL_FEE_HINT,
  FOLLOW_TYPE_HINTS,
  SEARCHING,
} from "./telegram-bot-texts";
import {
  quoted,
  parseTpslFee,
  byAddress,
  choosePool,
  chooseWidth,
} from "./telegram-bot-lines";
import { fittingAbove } from "./telegram-menu-open";
import type { BotContext } from "./telegram-bot-context";

/** The ➕ Abrir wizard of the Telegram bot (telegram-bot.ts) and the answers
 * typed to the bot's questions. */

export function createBotWizard(bot: BotContext) {
  const { d } = bot;
  function activeWizard(chatId: number, id: string) {
    const wizard = bot.wizards.get(chatId);
    if (!wizard || wizard.id !== id) return undefined;
    if (d.now() > wizard.expiresAt) {
      bot.wizards.delete(chatId);
      return undefined;
    }
    wizard.expiresAt = d.now() + TELEGRAM_MENU_TTL_MS;
    return wizard;
  }
  /** End the chat's wizard; with `id`, only if it is still that one (a
   * review of an older wizard never ends a newer one). */
  function endWizard(chatId: number, id?: string) {
    if (id !== undefined && bot.wizards.get(chatId)?.id !== id) return false;
    const had = bot.wizards.delete(chatId);
    bot.dropPrompt(chatId, (prompt) => "wizard" in prompt);
    return had;
  }
  async function newWizard(chatId: number) {
    const prefs = bot.currentOwner ? await bot.prefsOf() : undefined;
    const open = prefs?.open;
    const wizard: Wizard = {
      id: bot.nonce(),
      step: "source",
      selection: {
        widthPercent: open?.widthPercent ?? 20,
        strategy: open?.strategy ?? "bidask-spot",
        follow: open?.follow ?? false,
        // The Ajustes defaults of "📈 Acompanhar"; the chips next to the
        // toggle change them for this opening alone.
        followTrigger: prefs?.followTrigger ?? DEFAULT_OPEN_FOLLOW,
        tpsl: false,
        // The Ajustes setting ("taxas ao sair por cima nas aberturas
        // novas"); the wizard's toggle changes it for this opening alone.
        feesAbove: !!prefs?.feesAbove && !!d.feesAbove,
        ...(open?.amountSol ? { amountSol: open.amountSol } : {}),
      },
      expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
    };
    bot.wizards.set(chatId, wizard);
    bot.dropPrompt(
      chatId,
      (prompt) => prompt.kind !== "tpsl" && prompt.kind !== "trail",
    );
    return wizard;
  }
  /** The pool's bin step bounds the width (zapInRange's bin limit): say so
   * at this step, not only at the review. */
  function widthError(w: Wizard, widthPercent: number) {
    try {
      // The width alone: the room above follows it (fittingAbove).
      zapInRange(w.pool!, {
        ...w.selection,
        abovePercent: undefined,
        widthPercent,
        followRange: false,
      });
      return null;
    } catch (error) {
      return userErrorText(error, [bot.currentToken]);
    }
  }
  async function wizardView(w: Wizard): Promise<Screen> {
    if (w.step === "pools")
      return tokenPoolsScreen({
        token: w.token!,
        pools: w.candidates ?? [],
        warnings: w.candidateWarnings,
        wizard: w.id,
      });
    if (w.step === "source" || !w.pool) return openPromptScreen(w.id);
    const prefs = bot.currentOwner ? await bot.prefsOf() : undefined;
    const last = prefs?.lastOpen;
    const open = prefs?.open;
    const step: WizardStep = w.step === "review" ? "amount" : w.step;
    // What the "Máx X" chip shows is what its tap uses.
    w.maxSol = step === "amount" ? maxChipSol(w.balanceSol) : undefined;
    // So is what the screen says of the ⚡ Modo rápido.
    const wallet = d.wallet();
    // Never for an opening taken from a closed position ("Abrir de novo"
    // with less SOL than it took lands on the amount step: a tap on a chip
    // there would send it, unreviewed).
    w.fast = !w.reopened && !!wallet && (await bot.fastOpenOn(wallet));
    const lastWidth = Math.min(last?.widthPercent ?? 99, w.maxWidth ?? 99);
    const lastAbove = fittingAbove(w.pool, lastWidth, last?.abovePercent);
    return wizardScreen({
      step,
      pool: w.pool,
      wizard: w.id,
      selection: w.selection,
      balanceSol: w.balanceSol,
      marketCapUsd: await bot.capOf(w.pool),
      warnings: w.poolWarnings,
      maxWidth: w.maxWidth,
      ...(last
        ? {
            last: {
              strategy: last.strategy,
              widthPercent: lastWidth,
              amountSol: last.amountSol,
              ...(lastAbove ? { abovePercent: lastAbove } : {}),
            },
          }
        : {}),
      ...(open?.amountSol
        ? {
            defaults: {
              strategy: open.strategy,
              widthPercent: Math.min(open.widthPercent, w.maxWidth ?? 99),
              amountSol: open.amountSol,
            },
          }
        : {}),
      ...(prefs && d.exitAvailable() ? { tpsl: openingTpsl(prefs) } : {}),
      feesAbove: !!d.feesAbove,
      ...(w.fast ? { fast: true } : {}),
    });
  }
  async function goTo(w: Wizard, step: Wizard["step"]) {
    w.step = step;
    if (step === "amount") w.balanceSol = (await bot.balance()) ?? w.balanceSol;
    return wizardView(w);
  }
  /** A pasted address: a DLMM pool goes straight to the preset; a token mint
   * lists its SOL-quoted pools from the scanner's index (one pool: picked). */
  async function resolveSource(w: Wizard, address: string) {
    const found = await bot.withSymbols(
      await d
        .searchPools(address)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:resolveSource#1", error),
            [] as Pool[]
          ),
        ),
    );
    const related = found.filter(
      (p) => p.x.mint === address || p.y.mint === address,
    );
    let pool: Pool | undefined;
    if (found.some((p) => p.address === address))
      pool = await bot.poolInfo(address);
    else if (!related.length)
      // Not in the index: maybe a pool too new for it, else a token.
      pool = await bot
        .poolInfo(address)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:resolveSource#2", error),
            undefined
          ),
        );
    if (pool) {
      if (!zapInEligible(pool))
        throw new UserError("Esta pool não é cotada em SOL.");
      choosePool(w, pool, await bot.warningsFor(pool.address));
      w.candidates = undefined;
      w.candidateWarnings = undefined;
      w.token = undefined;
      return goTo(w, "preset");
    }
    const candidates = related
      .filter((p) => p.x.mint === address && zapInEligible(p))
      .sort((a, b) => (b.tvl || 0) - (a.tvl || 0))
      .slice(0, TOKEN_POOL_LIMIT);
    // Index records the search just cached: no extra request per pool.
    w.candidateWarnings = await Promise.all(
      candidates.map((candidate) => bot.warningsFor(candidate.address)),
    );
    if (candidates.length === 1) {
      const only = await bot.poolInfo(candidates[0].address);
      if (zapInEligible(only)) {
        choosePool(w, only, w.candidateWarnings[0] ?? []);
        w.candidates = candidates;
        w.token = undefined;
        return goTo(w, "preset");
      }
    }
    const sample = related[0];
    const side = sample
      ? sample.x.mint === address
        ? sample.x
        : sample.y
      : undefined;
    w.token = {
      mint: address,
      symbol: side?.symbol,
      priceUsd: side?.usd,
      priceSol: candidates[0]?.price,
      marketCap: (
        await bot.capsOf([{ x: { mint: address }, y: { mint: "" } }], "mc")
      )[address] as number | undefined,
    };
    w.candidates = candidates;
    w.pool = undefined;
    return goTo(w, "pools");
  }
  async function pasted(chatId: number, address: string) {
    const w = await newWizard(chatId);
    const messageId = await bot.show(
      chatId,
      undefined,
      textScreen(SEARCHING, []),
    );
    w.messageId = messageId;
    try {
      w.messageId = await bot.show(
        chatId,
        messageId,
        await resolveSource(w, address),
      );
    } catch (error) {
      endWizard(chatId, w.id);
      await bot.show(
        chatId,
        messageId,
        textScreen(`❌ ${bot.failure(error)}`, menuOnly()),
      );
    }
  }
  /** Plain text while a ForceReply question is open (`answer`: its message).
   * Answered, the question and the answer are deleted and the result shows
   * in the card it was asked from; a wrong answer is deleted and a new
   * question says what to send instead. */
  async function promptAnswer(
    chatId: number,
    prompt: Prompt,
    text: string,
    answer?: number,
  ) {
    const value = text.trim();
    const wrong = (message: string, placeholder: string) =>
      bot.wrongAnswer(chatId, prompt, answer, message, placeholder);
    // The stale question goes; the text stays (it may not answer it).
    const expired = () => {
      bot.dropPrompt(chatId, (open) => open === prompt);
      return bot.send(chatId, PROMPT_EXPIRED);
    };
    if (prompt.kind === "tpsl") {
      if (d.now() > prompt.expiresAt) return expired();
      const tokens = value.split(/\s+/);
      const parsed =
        tokens.length === 2 ? parseTpSlArgs(tokens[0], tokens[1]) : undefined;
      if (!parsed?.ok)
        return wrong(
          parsed && !parsed.error.startsWith("Uso:")
            ? `${escapeHtml(parsed.error)} ${TPSL_HINT}`
            : `${BAD_VALUE} ${TPSL_HINT}`,
          "30 15",
        );
      const state = bot.tpStates.get(chatId);
      if (!state || state.address !== prompt.address) return expired();
      // The typed answer sets TP and SL only.
      const before = {
        selection: state.selection,
        confirmBelowCost: state.confirmBelowCost,
      };
      state.selection = {
        ...parsed.value,
        realizablePnl: state.selection.realizablePnl,
        trailing: state.selection.trailing,
      };
      state.confirmBelowCost = false;
      state.expiresAt = d.now() + TELEGRAM_MENU_TTL_MS;
      // In the TP/SL screen it was asked from. Until a card shows the value
      // the answer stays in the chat (and the question still takes one).
      if (
        (await bot.drawTp(chatId, state, prompt.card, () =>
          Object.assign(state, before),
        )) === "shown"
      )
        bot.answered(chatId, prompt, answer);
      return;
    }
    if (prompt.kind === "trail") {
      if (d.now() > prompt.expiresAt) return expired();
      // Validated by the engine's own schema; refused, its message.
      const parsed = parseTrailingArgs(value.split(/\s+/));
      if (!parsed.ok)
        return wrong(
          `${parsed.error ? escapeHtml(parsed.error) : BAD_VALUE} ${TRAILING_HINT}`,
          "8 30 3",
        );
      const state = bot.tpStates.get(chatId);
      if (!state || state.address !== prompt.address) return expired();
      // The typed answer sets the trailing only (and switches it on).
      const before = {
        selection: state.selection,
        confirmBelowCost: state.confirmBelowCost,
      };
      state.selection = { ...state.selection, trailing: parsed.value };
      state.confirmBelowCost = false;
      state.expiresAt = d.now() + TELEGRAM_MENU_TTL_MS;
      // As with TP and SL: until a card shows the value the answer stays
      // in the chat (and the question still takes one).
      if (
        (await bot.drawTp(chatId, state, prompt.card, () =>
          Object.assign(state, before),
        )) === "shown"
      )
        bot.answered(chatId, prompt, answer);
      return;
    }
    if (prompt.kind === "follow") {
      if (d.now() > prompt.expiresAt) return expired();
      const [hint, placeholder] = FOLLOW_TYPE_HINTS[prompt.field];
      // `value` is the answer without the spaces around it ("10 " is 10),
      // on purpose: phone keyboards add one after a number.
      const typed = /^\d{1,4}([.,]\d{1,2})?%?$/.test(value)
        ? Number(value.replace("%", "").replace(",", "."))
        : NaN;
      const next = followTriggerSchema.safeParse({
        ...prompt.draft,
        ...(prompt.field === "p"
          ? { thresholdPercent: typed }
          : prompt.field === "t"
            ? { outMinutes: typed }
            : { gap: typed }),
      });
      if (
        !next.success ||
        (prompt.field === "g" && typed > FOLLOW_GAP_TYPED_MAX)
      )
        return wrong(`${BAD_VALUE} ${hint}`, placeholder);
      const located = await bot.locate(chatId, prompt.ref);
      if (!located || located.position.address !== prompt.address)
        return expired();
      bot.answered(chatId, prompt, answer);
      // Only the screen changes: its own buttons carry the typed value, and
      // nothing is saved until one of them is tapped.
      await bot.show(
        chatId,
        prompt.card,
        await bot.followView(
          located,
          prompt.ref,
          next.data as FollowTriggerSettings,
        ),
      );
      return;
    }
    if (prompt.kind === "tpslFee") {
      if (d.now() > prompt.expiresAt) return expired();
      const fee = parseTpslFee(value);
      if (fee === undefined)
        return wrong(`${BAD_VALUE} ${TPSL_FEE_HINT}`, "0.0005");
      bot.answered(chatId, prompt, answer);
      const next = { ...(await bot.prefsOf()), tpslPriorityFeeLamports: fee };
      await bot.savePrefsOf(next);
      await bot.show(
        chatId,
        prompt.card,
        bot.prefsView(
          next,
          "t",
          await bot.keepShown(),
          await bot.volumeShown(),
          await bot.openingShown(),
        ),
      );
      return;
    }
    if (prompt.kind === "entry") {
      if (d.now() > prompt.expiresAt) return expired();
      const read = readEntryAmount(value, prompt.currency);
      const placeholder =
        prompt.currency === "usd" ? "Valor em USD" : "Valor em SOL";
      if ("error" in read)
        return wrong(
          `${escapeHtml(read.error)} ${
            currentLanguage() === "en"
              ? `E.g.: <code>${prompt.currency === "usd" ? "2000" : "12.5"}</code> or <code>2,000.50</code>.`
              : `Ex.: <code>${prompt.currency === "usd" ? "2000" : "12,5"}</code>, <code>2.000</code> ou <code>2.000,50</code>.`
          }`,
          placeholder,
        );
      const { amount } = read;
      const located = await bot.locate(chatId, prompt.ref);
      if (!located || located.position.address !== prompt.address)
        return expired();
      bot.answered(chatId, prompt, answer);
      const saved = await saveEntry(
        bot,
        located,
        prompt.ref,
        { amount, currency: prompt.currency },
        (screen) => bot.show(chatId, prompt.card, screen),
      );
      // The value as read (e.g. "2.000" → $2,000.00), said back.
      await bot.send(chatId, entrySavedToast(saved));
      return;
    }
    if (prompt.kind === "add") {
      const state = bot.addStates.get(chatId);
      if (
        d.now() > prompt.expiresAt ||
        !state ||
        state.address !== prompt.address
      )
        return expired();
      // The world of the position decides the unit of the typed amount.
      if (state.dollar) {
        if (usdAmbiguous(value))
          return wrong(`${USD_AMBIGUOUS}`, "Valor em USD");
        const amountUsd = typedUsdAmount(value);
        if (!amountUsd)
          return wrong(`${BAD_VALUE} ${USD_HINT}`, "Valor em USD");
        bot.answered(chatId, prompt, answer);
        return bot.writeCommand(
          chatId,
          {
            name: "adicionar",
            position: byAddress(state.address),
            amountSol: "0",
            amountUsd,
            strategy: state.strategy,
          },
          { messageId: prompt.card, back: positionBack(state.ref) },
        );
      }
      const amount = parseSolAmount(value);
      if (!amount) return wrong(`${BAD_VALUE} ${SOL_HINT}`, "Valor em SOL");
      const problem = zapAmountError(amount, await bot.balance());
      if (problem)
        return wrong(`${escapeHtml(problem)} ${SOL_HINT}`, "Valor em SOL");
      bot.answered(chatId, prompt, answer);
      // The review in the "➕ Adicionar" screen it was asked from.
      return bot.writeCommand(
        chatId,
        {
          name: "adicionar",
          position: byAddress(state.address),
          amountSol: amount,
          strategy: state.strategy,
        },
        { messageId: prompt.card, back: positionBack(state.ref) },
      );
    }
    const wizard = activeWizard(chatId, prompt.wizard);
    if (!wizard) return expired();
    if (prompt.kind === "source") {
      const address = extractPoolAddress(value);
      // The refused text is deleted with the question: the new question
      // quotes it, so the owner still sees what was sent and why not.
      if (!address)
        return wrong(
          `Não encontrei um endereço${value ? ` em ${quoted(value)}` : ""}. Cole o CA do token ou o link da pool, ou envie /cancelar.`,
          "CA ou link",
        );
      bot.forget(chatId, answer);
      // In the wizard's own card ("Cole o CA…").
      const messageId = await bot.show(
        chatId,
        wizard.messageId,
        textScreen(SEARCHING, []),
      );
      wizard.messageId = messageId;
      try {
        wizard.messageId = await bot.show(
          chatId,
          messageId,
          await resolveSource(wizard, address),
        );
        bot.answered(chatId, prompt);
        return;
      } catch (error) {
        // The card asks for the CA again; the question says what failed.
        wizard.step = "source";
        wizard.messageId = await bot.show(
          chatId,
          messageId,
          openPromptScreen(wizard.id),
        );
        return bot.wrongAnswer(
          chatId,
          prompt,
          undefined,
          `❌ ${bot.failure(error)}\nRecebido: ${quoted(address)}\n${SOURCE_QUESTION}`,
          "CA ou link",
        );
      }
    }
    if (prompt.kind === "width") {
      const width = parseWidthPercent(value);
      const range = `Envie um número de 1 a ${(wizard.maxWidth ?? 0) >= 1 ? wizard.maxWidth : 99}.`;
      if (width === undefined) return wrong(`${BAD_VALUE} ${range}`, "50");
      const problem = wizard.pool ? widthError(wizard, width) : null;
      if (problem) return wrong(`${escapeHtml(problem)} ${range}`, "50");
      bot.answered(chatId, prompt, answer);
      chooseWidth(wizard, width);
      // In the wizard's own message: its chips never go stale while it lives.
      wizard.messageId = await bot.show(
        chatId,
        wizard.messageId,
        await goTo(wizard, "amount"),
      );
      return;
    }
    // amount: plans the review right away, in the wizard's message.
    const amount = parseSolAmount(value);
    if (!amount) return wrong(`${BAD_VALUE} ${SOL_HINT}`, "Valor em SOL");
    wizard.balanceSol = (await bot.balance()) ?? wizard.balanceSol;
    const problem = zapAmountError(amount, wizard.balanceSol);
    if (problem)
      return wrong(`${escapeHtml(problem)} ${SOL_HINT}`, "Valor em SOL");
    bot.answered(chatId, prompt, answer);
    wizard.selection.amountSol = amount;
    if (!d.vault()) return bot.send(chatId, LOCKED);
    return bot.reviewOpen(chatId, wizard, wizard.messageId);
  }
  return {
    activeWizard,
    endWizard,
    newWizard,
    widthError,
    wizardView,
    goTo,
    pasted,
    promptAnswer,
  };
}
