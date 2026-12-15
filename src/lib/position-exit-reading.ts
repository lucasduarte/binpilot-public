import { auditText } from "./audit-model";
import {
  evaluatePositionExit,
  exitQuoteDistances,
  FEE_DECAY_READING_MS,
  feeDecayMet,
  feeDecayRates,
  nextFeeDecayStreak,
  type PositionExitDecision,
  type PositionExitState,
} from "./position-exit-policy";
import { formatPercent } from "./notify";
import { logDiscardedError, logSwallowed } from "./diagnostic-log";
import {
  REALIZABLE_PERSIST_MAX_MS,
  REALIZABLE_PERSIST_MIN_MS,
  REALIZABLE_QUOTE_MAX_AGE_MS,
  exitSalePlan,
  planRealizableQuote,
  realizableCostCeiling,
  type RealizableInput,
} from "./realizable-pnl";
import { spanText } from "./exit-notice-text";
import {
  QUOTE_LOG_KIND,
  TAKE_PROFIT_QUOTE_COST_MAX_AGE_MS,
  appendQuoteLog,
  quoteLogEntry,
  readQuoteLog,
  type QuoteLogEntry,
  type QuoteLogRecord,
} from "./quote-log";
import type { Pool, Position, PositionExitRule } from "./types";
import type { Job } from "./position-exit-types";
import {
  EXIT_IMPLAUSIBLE_AUDIT_MS,
  exitKindLabels,
} from "./position-exit-texts";
import { validFeeDecayBaseline } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** What one reading of the TP/SL monitor (position-exit.ts) is judged with:
 * the sale quote of a rule judged by the realizable PnL and its quote log,
 * the take profit due now, the fee-decay pool reading, and what the rule
 * says of it. */

/** Rule fields that say which PnL the last reading reported. Written only
 * for rules that use the option (or to clear what such a rule left). */
export function basisPatch(
  rule: PositionExitRule,
  decision: PositionExitDecision,
  realizable: RealizableInput | undefined,
): Partial<PositionExitRule> {
  if (!rule.config.realizablePnl)
    return rule.lastPnlBasis !== undefined ||
      rule.lastReferencePercent !== undefined ||
      rule.exitCost !== undefined ||
      rule.realizablePeakPercent !== undefined ||
      rule.realizablePeakCandidate !== undefined ||
      rule.realizableMinCost !== undefined ||
      rule.takeProfitHeld !== undefined
      ? {
          lastPnlBasis: undefined,
          lastReferencePercent: undefined,
          exitCost: undefined,
          realizablePeakPercent: undefined,
          realizablePeakCandidate: undefined,
          realizableMinCost: undefined,
          takeProfitHeld: undefined,
        }
      : {};
  const measure = realizable?.measure;
  return {
    lastPnlBasis: decision.percent === undefined ? undefined : decision.basis,
    lastReferencePercent: decision.referencePercent,
    ...(measure &&
    decision.realizablePercent !== undefined &&
    decision.exitCostSol !== undefined &&
    decision.exitCostPercent !== undefined
      ? {
          exitCost: {
            at: new Date(measure.quotedAt).toISOString(),
            rate: measure.rate,
            sol: decision.exitCostSol,
            percent: decision.exitCostPercent,
          },
        }
      : {}),
  };
}
/** What a take profit the reference reached waits for when the rule has
 * no deadline of its own: the fallback's verdict (quote-log.ts) in words. */
function quoteWaitText(
  rule: PositionExitRule,
  wait: NonNullable<PositionExitDecision["takeProfitQuoteWait"]>,
) {
  const head = "Take profit atingido pelo preço de referência";
  const missing =
    wait.missingMs !== undefined
      ? ` há ${spanText(wait.missingMs / 1000)}`
      : "";
  const tries =
    wait.asks > 0
      ? ` (sem resposta${missing}, ${wait.asks} ${wait.asks === 1 ? "tentativa" : "tentativas"})`
      : "";
  const life = TAKE_PROFIT_QUOTE_COST_MAX_AGE_MS / 60_000;
  if (wait.wait === "estimate")
    return wait.estimate
      ? `${head}; o custo de saída medido há ${spanText(wait.estimate.ageMs / 1000)} estima o valor realizável em ${formatPercent(wait.estimate.percent)}, abaixo do alvo de ${formatPercent(rule.config.takeProfitPercent)}. Aguardando uma cotação de venda${tries}; sem ela, ele dispara pelo preço de referência quando essa medida passar de ${life} min e a cotação seguir sem resposta por 1 min.`
      : `${head}; um custo de saída medido há menos de ${life} min ainda vale e não confirma o alvo. Aguardando uma cotação de venda${tries}; sem ela, ele dispara pelo preço de referência quando essa medida passar de ${life} min e a cotação seguir sem resposta por 1 min.`;
  if (wait.asks > 0)
    return `${head}; aguardando a cotação de venda, sem resposta${missing} (${wait.asks} ${wait.asks === 1 ? "tentativa" : "tentativas"}). Com 1 min sem resposta desde a primeira tentativa, e ao menos duas, ele dispara pelo preço de referência.`;
  if (wait.refused > 0)
    return `${head}; aguardando a cotação de venda: a cota da Jupiter adiou ${wait.refused} ${wait.refused === 1 ? "pedido" : "pedidos"}, e adiamento da cota não conta como cotação sem resposta.`;
  return `${head}; aguardando uma cotação de venda. Se ela não vier por 1 min, com ao menos duas tentativas, ele dispara pelo preço de referência.`;
}
export function watchingMessage(
  rule: PositionExitRule,
  decision: PositionExitDecision,
) {
  if (decision.reason) return decision.reason;
  if (!rule.config.realizablePnl || decision.kind !== "wait")
    return "Monitorando o PnL da posição para TP/SL.";
  const why = auditText(decision.basisFallback || "").slice(0, 200);
  // Between quotes, the estimate keeps the count of a pool-only drop the
  // realizable value crossed.
  if (decision.realizableDropSince && decision.basis === "estimated")
    return "Queda vista só no preço da pool, além da proteção pelo valor realizável (estimado). Confirmando por alguns segundos e por novas cotações de venda antes de vender.";
  if (decision.protectionHeld)
    return decision.protectionHeld.reason === "cost-ceiling"
      ? `${exitKindLabels[decision.protectionHeld.kind]} cruzado pelo valor realizável, mas o custo de saída da cotação passa do teto da proteção: vale só o preço de referência.`
      : "Stop loss menor ou igual ao custo de saída: o disparo pelo valor realizável fica segurado nos primeiros minutos da regra. Pelo preço de referência o stop segue valendo.";
  if (decision.heldTakeProfit)
    return decision.realizablePercent !== undefined
      ? "Take profit atingido pelo preço de referência; pelo valor realizável ainda não. Aguardando a próxima cotação de venda."
      : decision.takeProfitQuoteWait
        ? `${quoteWaitText(rule, decision.takeProfitQuoteWait)} ${why}`.trim()
        : `Take profit atingido pelo preço de referência; ele só dispara pelo valor realizável e aguarda uma cotação de venda. ${why}`.trim();
  if (decision.implausibleQuote)
    return `Cotação de venda fora do plausível; stop loss e trailing seguem pelo preço de referência e o take profit espera outra cotação. ${why}`.trim();
  if (decision.basis === "realizable")
    return "Monitorando o PnL pelo valor realizável para TP/SL.";
  if (decision.basis === "estimated")
    return "Monitorando o PnL pelo valor realizável, estimado pelo último custo de saída medido.";
  return `PnL realizável indisponível agora; stop loss e trailing seguem pelo preço de referência e o take profit espera a cotação. ${why}`.trim();
}

export function createExitReading(service: ExitService) {
  const { d, record, holdEndsIn } = service;
  async function realizableFor(
    rule: PositionExitRule,
    job: Job,
    read: { position: Position; observedAt: number; currentSlot: number },
    state: PositionExitState,
    confirm: boolean,
    note: Record<string, unknown>,
    judgedAt: number,
    /** The reading that confirms a take profit the quote log fired: it is
     * judged by that log and asks no quote (none was due for it). */
    noQuote = false,
  ): Promise<RealizableInput | undefined> {
    if (!rule.config.realizablePnl) return undefined;
    await loadQuoteLog(rule, job);
    const input = await realizableQuote(
      rule,
      job,
      read,
      state,
      confirm,
      note,
      judgedAt,
      noQuote,
    );
    // Every reading is judged with the log as it stands now: whatever this
    // reading's quote came to is already in it.
    return {
      ...input,
      log: job.quoteLog?.entries ?? [],
      loggedAt: d.now(),
    };
  }
  /** The quote log of a rule, read once per job (a restart, an edit that
   * attaches a new job: the log is about the market and survives both). A
   * store that cannot be read gives an empty log for now: no fallback can
   * fire on it, and the next write reads it again first. */
  async function loadQuoteLog(rule: PositionExitRule, job: Job) {
    if (job.quoteLog && !job.quoteLog.unread) return job.quoteLog;
    try {
      const stored = await d.get<QuoteLogRecord>(
        QUOTE_LOG_KIND,
        rule.id,
        rule.wallet,
      );
      const read = readQuoteLog(stored, rule);
      // Entries this job wrote while the store was unreadable stay.
      const pending = job.quoteLog?.entries ?? [];
      let entries = read;
      for (const entry of pending)
        if (!read.some((row) => row.at === entry.at))
          entries = appendQuoteLog(entries, entry, d.now());
      job.quoteLog = { stored: stored ?? null, entries };
    } catch (error) {
      logDiscardedError("position-exit:quote-log-read", error);
      job.quoteLog = {
        stored: null,
        entries: job.quoteLog?.entries ?? [],
        unread: true,
      };
    }
    return job.quoteLog;
  }
  /** The ONE place a quote outcome is written: right after the quote was
   * asked, before anything is judged on it. The job's copy is what the
   * policy reads at once; the store keeps it across restarts. A write that
   * fails leaves the job's copy (the record is retried with the next one). */
  async function recordQuote(
    rule: PositionExitRule,
    job: Job,
    entry: QuoteLogEntry,
  ) {
    const log = await loadQuoteLog(rule, job);
    const entries = appendQuoteLog(log.entries, entry, d.now());
    job.quoteLog = { ...log, entries };
    if (log.unread) return;
    const after: QuoteLogRecord = {
      rule: rule.id,
      wallet: rule.wallet,
      position: rule.position,
      entries,
    };
    try {
      const written = log.stored
        ? await d.replace(
            QUOTE_LOG_KIND,
            rule.id,
            rule.wallet,
            log.stored,
            after,
          )
        : await d.create(QUOTE_LOG_KIND, rule.id, rule.wallet, after);
      if (written) job.quoteLog = { stored: after, entries };
      else job.quoteLog = { stored: null, entries, unread: true };
    } catch (error) {
      logDiscardedError("position-exit:quote-log-write", error);
      job.quoteLog = { stored: null, entries, unread: true };
    }
  }
  async function realizableQuote(
    rule: PositionExitRule,
    job: Job,
    read: { position: Position; observedAt: number; currentSlot: number },
    state: PositionExitState,
    confirm: boolean,
    note: Record<string, unknown>,
    judgedAt: number,
    noQuote: boolean,
  ): Promise<RealizableInput> {
    const memory = (job.exitCost ||= {});
    const building = holdEndsIn(job) !== undefined;
    // The backoff of the take profit's build is over: the quotes that
    // failed inside it were not the take profit's (a quote that answered
    // there ended the wait, as always).
    const holdEnded = !building && !!memory.beforeHold;
    if (!confirm) memory.holdEnded = holdEnded;
    if (holdEnded && memory.beforeHold) {
      if (memory.failedAt !== undefined)
        Object.assign(memory, {
          failedAt: undefined,
          failures: undefined,
          lastFailure: undefined,
          ...memory.beforeHold,
        });
      memory.beforeHold = undefined;
    }
    const savedAt = Date.parse(rule.exitCost?.at || "");
    const input: RealizableInput = {
      last:
        memory.last ??
        (rule.exitCost && Number.isFinite(savedAt)
          ? { at: savedAt, rate: rule.exitCost.rate }
          : undefined),
    };
    try {
      input.tipLamports = d.tip?.() ?? 0;
      if (noQuote) {
        note.skip = "quote-log";
        return input;
      }
      const plan = exitSalePlan(read.position);
      // Judged first without a quote: it says whether the reading is
      // verified at all, whether it is decided already and how far each PnL
      // is from the triggers.
      const before = evaluatePositionExit(
        rule.config,
        read.position,
        {
          observedAt: read.observedAt,
          now: judgedAt,
          currentSlot: read.currentSlot,
        },
        // Never by the take profit's deadline: a quote is tried first.
        { ...state, takeProfitHeld: undefined },
        input,
      );
      if (
        before.kind === "unavailable" ||
        before.referencePercent === undefined
      ) {
        note.skip = "pnl-unavailable";
        return input;
      }
      if (before.kind !== "wait") {
        note.skip = "decided";
        return input;
      }
      // The reference PnL crossed a protective limit (judged without a
      // quote, by the reference) and waits only for a pool-only drop to
      // persist. The realizable value has a count of its own to prove: with
      // none running, a quote now would start one that ends after the
      // reference's and decides nothing, so none is asked, unless a take
      // profit it may fire is reached. With one running the quotes go on:
      // that value may fire before the reference does.
      if (
        before.poolDropHeld &&
        !before.realizableDropSince &&
        !(before.heldTakeProfit && !before.priceUnconfirmed)
      ) {
        note.skip = "pool-drop-held";
        return input;
      }
      // The reading that ends the backoff of a take profit's build, with the
      // take profit still reached: its quote is asked whatever a protective
      // trigger of the realizable value left waiting inside the backoff
      // (the first quote of a pair, one that was not confirmed). Those
      // readings used not to exist, and the take profit is not put off by
      // them.
      const retried =
        holdEnded && !!before.heldTakeProfit && !before.priceUnconfirmed;
      // A trigger of the realizable value was not confirmed moments ago:
      // until the wait ends no exit is built for another one, so no quote
      // is asked either (the reference PnL is judged all the same).
      if (
        !confirm &&
        !retried &&
        memory.unconfirmed &&
        d.now() < memory.unconfirmed.until
      ) {
        note.skip = "unconfirmed-wait";
        return {
          ...input,
          unavailable: `Um gatilho pelo valor realizável não se confirmou há pouco: nova cotação em cerca de ${Math.max(1, Math.ceil((memory.unconfirmed.until - d.now()) / 1000))} s.`,
        };
      }
      // A protective limit crossed by the realizable value alone waits for
      // its second quote, 15 to 30 s after the first: none before that, and
      // then one whatever the pace of the routine quotes.
      const sinceCrossing = memory.protective
        ? d.now() - memory.protective.at
        : undefined;
      if (
        sinceCrossing !== undefined &&
        sinceCrossing > REALIZABLE_PERSIST_MAX_MS
      )
        memory.protective = undefined;
      if (
        !confirm &&
        !retried &&
        sinceCrossing !== undefined &&
        sinceCrossing < REALIZABLE_PERSIST_MIN_MS
      ) {
        note.skip = "persistence-wait";
        return {
          ...input,
          unavailable:
            "Limite de proteção cruzado pelo valor realizável: aguardando a segunda cotação, 15 a 30 s depois da primeira.",
        };
      }
      const persistence = !confirm && !!memory.protective;
      // On a price Jupiter does not support (pool-price.ts) no take profit
      // fires and no trailing peak arms or rises: no quote is asked for
      // them, only a confirming Jupiter price releases them. Quotes keep the
      // pace of the protective triggers alone meanwhile.
      const priceHeld = !!before.priceUnconfirmed;
      // Nor for a take profit whose build is backing off: no exit is built
      // for it before the backoff ends, so the quotes keep the pace of a
      // position that is at no take profit (the protective triggers, the
      // realizable trailing peak, the routine refresh).
      const paced =
        priceHeld || (building && !confirm)
          ? { ...rule.config, takeProfitPercent: undefined }
          : rule.config;
      // The take profit's deadline is due: one quote is tried first,
      // whatever the pace, so the fallback is never taken blind (not
      // while its build is backing off: see `paced`).
      const deadline = rule.config.takeProfitFallbackMinutes;
      const heldSince = Date.parse(state.takeProfitHeld?.since || "");
      const deadlineDue =
        !confirm &&
        !priceHeld &&
        !building &&
        !!before.heldTakeProfit &&
        deadline !== undefined &&
        Number.isFinite(heldSince) &&
        d.now() - heldSince >= deadline * 60_000;
      const sameReading = memory.measure;
      // The quote this very reading already got (a tick repeated on a shared
      // snapshot). A confirmation always asks again.
      if (
        !confirm &&
        plan &&
        sameReading?.key === plan.key &&
        sameReading.quotedAt >= read.observedAt &&
        d.now() - sameReading.quotedAt <= REALIZABLE_QUOTE_MAX_AGE_MS
      ) {
        note.skip = "same-reading";
        return { ...input, measure: sameReading, at: d.now() };
      }
      // The triggers a quote can still reach: take profit, stop loss and the
      // realizable trailing (its own peak).
      const realizableState = {
        ...state,
        peakPercent: state.realizablePeakPercent,
      };
      const estimated =
        before.basis === "estimated" && before.estimatedPercent !== undefined
          ? exitQuoteDistances(paced, before.estimatedPercent, realizableState)
          : undefined;
      // The realizable trailing arms and ratchets on quoted readings only:
      // an estimate past its activation, or a new high once armed, is quoted
      // at the pace of a reading near a trigger.
      const trailing = rule.config.trailing;
      const newHigh =
        !priceHeld &&
        !!trailing &&
        before.estimatedPercent !== undefined &&
        (before.realizableFloorPercent !== undefined &&
        state.realizablePeakPercent !== undefined
          ? before.estimatedPercent > state.realizablePeakPercent
          : before.estimatedPercent >= trailing.activationPercent);
      const planned: ReturnType<typeof planRealizableQuote> =
        persistence || deadlineDue
          ? { purpose: "crossed" }
          : planRealizableQuote({
              enabled: true,
              tokens: plan?.tokens.length ?? 0,
              confirm,
              referenceDistance: exitQuoteDistances(
                paced,
                before.referencePercent,
                realizableState,
              ).closing,
              estimatedDistance: estimated
                ? // `arming` and a new high never read as reached.
                  Math.min(
                    estimated.closing,
                    priceHeld
                      ? Infinity
                      : Math.max(estimated.arming, Number.EPSILON),
                    newHigh ? Number.EPSILON : Infinity,
                  )
                : undefined,
              exitCostPercent: before.exitCostPercent,
              measuredAt: input.last?.at,
              quotedAt: memory.quotedAt,
              failedAt: memory.failedAt,
              failures: memory.failures ?? 0,
              now: d.now(),
            });
      if ("skip" in planned) {
        note.skip = planned.skip;
        return planned.skip === "backoff"
          ? {
              ...input,
              unavailable: `A cotação de venda falhou há pouco; nova tentativa em instantes.${memory.lastFailure ? ` Motivo: ${memory.lastFailure.reason}` : ""}`,
              unavailableCode: memory.lastFailure?.code,
            }
          : input;
      }
      note.purpose = planned.purpose;
      if (!d.exitCost) {
        note.outcome = "unavailable";
        return {
          ...input,
          unavailable: "Cotação de venda não configurada neste processo.",
        };
      }
      const askedAt = d.now();
      const outcome = await d.exitCost({
        position: read.position,
        config: rule.config,
        purpose: planned.purpose,
        // The second quote of the pair waits for no turn in the budget.
        ...(persistence ? { pair: true } : {}),
        ...(!confirm
          ? {}
          : building
            ? { retry: "wait" as const }
            : memory.holdEnded
              ? { retry: "due" as const }
              : {}),
        rule: rule.id,
        wallet: rule.wallet,
      });
      note.ms = outcome.ms;
      // Written here and nowhere else: what came of the quote asked.
      await recordQuote(
        rule,
        job,
        quoteLogEntry({
          at: askedAt,
          purpose: planned.purpose,
          outcome,
          plausible:
            "measure" in outcome &&
            outcome.measure.rate <=
              realizableCostCeiling(rule.config, read.position.pool),
        }),
      );
      if ("measure" in outcome) {
        const { measure } = outcome;
        memory.measure = measure;
        memory.quotedAt = measure.quotedAt;
        // A cost past the plausible ceiling is not a cost to estimate from,
        // and the next routine quote waits as after a failure.
        if (
          measure.rate <= realizableCostCeiling(rule.config, read.position.pool)
        ) {
          memory.last = { at: measure.quotedAt, rate: measure.rate };
          memory.failedAt = undefined;
          memory.failures = 0;
          memory.lastFailure = undefined;
        } else {
          memory.failedAt = d.now();
          memory.failures = (memory.failures ?? 0) + 1;
        }
        Object.assign(note, {
          outcome: "measured",
          requests: measure.requests,
          referenceSol: measure.referenceSol,
          quotedSol: measure.quotedSol,
          feesSol: measure.feesSol,
        });
        return {
          ...input,
          last: memory.last ?? input.last,
          measure,
          at: d.now(),
        };
      }
      memory.failedAt = d.now();
      // A refusal by the quota spent no request: it waits its turn, it is
      // not a quote that failed.
      if (!outcome.code) memory.failures = (memory.failures ?? 0) + 1;
      memory.lastFailure = {
        code: outcome.code ?? "no-quote",
        reason: auditText(outcome.unavailable).slice(0, 200),
      };
      note.outcome = "unavailable";
      note.reason = outcome.unavailable;
      return {
        ...input,
        unavailable: outcome.unavailable,
        unavailableCode: outcome.code,
      };
    } catch (error) {
      note.outcome = "error";
      note.error = error;
      return {
        ...input,
        unavailable: "Cotação de venda indisponível nesta leitura.",
      };
    }
  }
  /** A quote that crosses the realizable trailing floor and pays the take
   * profit too: the floor closes nothing before a second quote 15 to 30 s
   * later, and the take profit is due now, so the exit is the take profit
   * and does not wait. With the pair complete on this quote (or nothing to
   * sell: an exact value) the exit is the protective one, as it is whenever
   * the reference crossed the floor (the policy puts that first). Not while
   * the build of a take profit is backing off: no take profit is built
   * then, and the floor goes on to its pair. */
  function takeProfitNow(
    job: Job,
    verdict: PositionExitDecision,
    realizable: RealizableInput | undefined,
    paired = false,
  ): PositionExitDecision {
    if (!verdict.takeProfitDue || paired || holdEndsIn(job) !== undefined)
      return verdict;
    const quotedAt = realizable?.measure?.quotedAt;
    if (quotedAt === undefined) return verdict;
    const first = job.exitCost?.protective?.at;
    const gap = first === undefined ? undefined : quotedAt - first;
    if (
      gap !== undefined &&
      gap >= REALIZABLE_PERSIST_MIN_MS &&
      gap <= REALIZABLE_PERSIST_MAX_MS
    )
      return verdict;
    const exit: PositionExitDecision = { ...verdict, kind: "take-profit" };
    delete exit.takeProfitDue;
    delete exit.poolDropSince;
    delete exit.poolDropSlot;
    delete exit.poolDropSeenAt;
    delete exit.realizableDropSince;
    delete exit.realizableDropSlot;
    delete exit.realizableDropSeenAt;
    return exit;
  }
  /** The instant a reading is judged at: the one taken before its quote was
   * asked, so the wait for the quote does not age the reading (a stop loss
   * about to expire is not lost to a slow quote). A wait longer than a
   * quote may live is not forgiven: the reading is then judged now. */
  const judgeAt = (before: number) =>
    d.now() - before <= REALIZABLE_QUOTE_MAX_AGE_MS ? before : d.now();
  /** A sale quote refused as implausible is worth a record: the rule was
   * judged by the reference PnL because of it. Never delays the tick. */
  function noteImplausible(
    rule: PositionExitRule,
    job: Job,
    decision: PositionExitDecision,
    realizable: RealizableInput | undefined,
  ) {
    if (!decision.implausibleQuote) return;
    const memory = (job.exitCost ||= {});
    if (realizable?.measure)
      memory.lastFailure = {
        code: "implausible",
        reason: auditText(decision.basisFallback || "").slice(0, 200),
      };
    if (
      d.now() - (memory.implausibleAt ?? -Infinity) <
      EXIT_IMPLAUSIBLE_AUDIT_MS
    )
      return;
    memory.implausibleAt = d.now();
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      message:
        "TP/SL · cotação de venda fora do plausível ignorada; regra avaliada pelo preço de referência",
      data: {
        record: rule.id,
        unit: rule.config.unit,
        referencePercent: decision.referencePercent,
        referenceSol: realizable?.measure?.referenceSol,
        quotedSol: realizable?.measure?.quotedSol,
        reason: decision.basisFallback,
      },
    }).catch(() => undefined);
  }
  /** The watching message: with the option on it says which PnL is in use
   * and, when the realizable value is missing, why. */
  async function feeDecayReading(
    rule: PositionExitRule,
    previous: PositionExitRule["feeDecayStreak"],
    confirm = false,
  ): Promise<{
    patch: Partial<PositionExitRule>;
    streak: PositionExitRule["feeDecayStreak"];
  }> {
    const config = rule.config.feeDecay;
    if (!config) return { patch: {}, streak: undefined };
    const now = d.now();
    const last = Date.parse(rule.feeDecayReading?.at || "");
    if (
      !confirm &&
      Number.isFinite(last) &&
      last <= now &&
      now - last < FEE_DECAY_READING_MS
    )
      return { patch: {}, streak: previous };
    let record: Pool | null | undefined;
    try {
      record = await d.poolRecord?.(
        rule.pool,
        confirm ? { fresh: true } : undefined,
      );
    } catch (error) {
      logSwallowed("position-exit:feeDecayReading", error);
    }
    const rates = feeDecayRates(record);
    const known = validFeeDecayBaseline(rule.feeDecayBaseline);
    const baseline =
      known ??
      (!confirm && rates.ratePercent !== undefined && rates.ratePercent > 0
        ? { percent: rates.ratePercent, at: new Date(now).toISOString() }
        : undefined);
    const met = feeDecayMet(config, baseline?.percent, rates);
    const streak = confirm
      ? met
        ? previous
        : undefined
      : nextFeeDecayStreak(previous, met, now);
    return {
      patch: {
        ...(baseline && !known ? { feeDecayBaseline: baseline } : {}),
        feeDecayReading: { at: new Date(now).toISOString(), ...rates },
        feeDecayStreak: streak,
      },
      streak,
    };
  }
  return {
    realizableFor,
    takeProfitNow,
    judgeAt,
    noteImplausible,
    feeDecayReading,
  };
}
