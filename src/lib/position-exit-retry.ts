import { auditText } from "./audit-model";
import { exitRetryDelayMs, isProtectiveExit } from "./position-exit-policy";
import { PositionExitResolutionPending } from "./position-exit-resolution";
import { nextTransientStreak, TRANSIENT_WINDOW_MS } from "./transient-failure";
import { isSlippageFailure } from "./slippage-retry-policy";
import { SimulationRejected } from "./transaction-rpc";
import { jupiterRefusedBySlippage } from "./protective-sale";
import { AtomicZapQuoteExpired } from "./atomic-zap-expiry";
import { exitHeldByOwner } from "./exit-hold";
import {
  operationNeverSigned,
  operationFailedUndone,
  sentStep,
  operationWentNowhere,
} from "./operation-state";
import { transientRpcFailure } from "./transient-failure";
import type {
  Operation,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import type { Job } from "./position-exit-types";
import { exitKindLabels, REVERTED_EXIT_WAITS } from "./position-exit-texts";
import { retryWait } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** A run of exits taken up again (`Job.exitRestarts`) ends after this long
 * without one: the next is the first of a new run, told again. */
export const EXIT_RESTART_RUN_MS = 30 * 60_000;
/** An exit by steps that failed for a reason that is NOT the price, by
 * program and code (isSlippageFailure), is built again this many times in a
 * run (EXIT_RESTART_RUN_MS); after that it pauses for the owner, as it
 * always did. A failure by the price is built again for as long as the
 * trigger holds, like the refusal before the signature, each time further
 * apart (exitRetryDelayMs). The exit in one transaction, whose status does
 * not name the failing program, is counted as neither: it is given up once
 * for an exit by steps. */
export const EXIT_REVERT_REBUILDS = 2;
/** The proof that the failed exit is settled for good (its failure at the
 * finalized bank, some 15 s; another attempt's expiry, about a minute) is
 * waited for this long; past it the rule pauses for the owner. */
export const EXIT_REVERT_PROOF_MAX_MS = 10 * 60_000;
/** An exit waiting for the proof that its transaction expired tells the
 * owner after this long (the proof takes about a minute). */
export const EXIT_EXPIRY_WAIT_NOTICE_MS = 5 * 60_000;

/** An exit of the TP/SL monitor (position-exit.ts) that failed or was
 * refused: tried again on the provider's failures, rebuilt after a refusal
 * of the price, and the backoff before the next attempt. */

export function createExitRetry(service: ExitService) {
  const { d, emit, record, update, holdEndsIn } = service;
  /** A committed exit failing on the provider: the same linked operation
   * is executed again, at its kind's pace growing with the outage (up to
   * EXIT_RETRY_MAX_MS), never paused for it. The rule says why and when the
   * next attempt is; the owner is told when it starts, once it lasts
   * TRANSIENT_WINDOW_MS, then every hour. A previous attempt still
   * finalizing is the normal wait, not an unstable provider: in silence. */
  async function retryExit(
    rule: PositionExitRule,
    job: Job,
    error: unknown,
    message: string,
    trace: Record<string, unknown>,
  ) {
    const now = d.now();
    const streak = (job.exitFailures = nextTransientStreak(
      job.exitFailures,
      now,
    ));
    const elapsed = now - streak.since;
    const delay = exitRetryDelayMs(rule.trigger?.kind, streak.count, elapsed);
    job.restorePending = true;
    job.retryAt = now + delay;
    trace.outcome = "exit-retry";
    trace.attempts = streak.count;
    if (error instanceof PositionExitResolutionPending) return;
    const next = `nova tentativa em ${retryWait(delay)}`;
    await update(rule, {
      message: `Saída em andamento. RPC instável (${auditText(message).slice(0, 200)}); ${next}, sem nova assinatura enquanto a anterior puder confirmar.`,
    });
    const told = (job.exitFailureNotices ??= { count: 0, at: -Infinity });
    const due =
      told.count === 0 ||
      (told.count === 1
        ? elapsed >= TRANSIENT_WINDOW_MS
        : now - told.at >= 60 * 60_000);
    if (!due) return;
    told.count++;
    told.at = now;
    if (told.count === 1) {
      emit({
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: "Saída TP/SL: RPC instável, tentando de novo",
        details: [message, `A saída continua: ${next}.`],
        subject: `${rule.position}:exit-retry`,
      });
      return;
    }
    const later = exitRetryDelayMs(
      rule.trigger?.kind,
      streak.count + 1,
      elapsed + delay,
    );
    emit({
      type: "exit-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "error",
      title: "Saída TP/SL ainda não concluiu: RPC instável",
      details: [
        message,
        `RPC instável há ${Math.round(elapsed / 60_000)} min (${streak.count} tentativas). A saída não foi pausada: ${next}, e depois a cada ${retryWait(later)}.`,
        "Nada novo é assinado enquanto uma tentativa anterior puder confirmar. Se preferir parar, pause o TP/SL desta posição.",
      ],
      subject: `${rule.position}:exit-retry:${told.count}`,
    });
  }
  /** The network refused the exit because the price moved (the withdrawal's
   * minimum amounts, the swap's slippage: by program and code, never by a
   * loose word), and nothing of it was ever signed: the operation is
   * cancelled (nothing can land) and the rule watches again. The next
   * evaluation reads the position anew and, if the trigger still holds,
   * builds the exit again with the same configured limits. Paced like the
   * provider's failures. False: not that case. */
  async function rebuildRefusedExit(
    rule: PositionExitRule,
    job: Job,
    error: unknown,
    trace: Record<string, unknown>,
  ) {
    if (!(error instanceof SimulationRejected) || !rule.pendingOperation)
      return false;
    const op = await d.get<Operation>(
      "operation",
      rule.pendingOperation,
      rule.wallet,
    );
    if (
      !op ||
      op.cancelledAt ||
      !operationNeverSigned(op) ||
      !(
        jupiterRefusedBySlippage(error.err, error.logs as string[] | null) ||
        isSlippageFailure(op, error.message)
      )
    )
      return false;
    const cancelled = await d.cancel(op.id, rule.wallet);
    if (!cancelled?.cancelledAt) return false;
    const now = d.now();
    const streak = (job.exitFailures = nextTransientStreak(
      job.exitFailures,
      now,
    ));
    const kind = rule.trigger?.kind;
    const delay = exitRetryDelayMs(kind, streak.count, now - streak.since);
    const label = kind ? exitKindLabels[kind] : "TP/SL";
    trace.outcome = "exit-refused-rebuild";
    trace.attempts = streak.count;
    const released = await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      trigger: undefined,
      message: `${label}: a rede recusou a saída porque o preço andou além da tolerância; nada foi assinado. Lendo a posição de novo em ${retryWait(delay)} para montar a saída outra vez, com os mesmos limites.`,
    });
    if (!released) return true;
    abandoned(job);
    backOff(job, kind, delay);
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      operation: op.id,
      message: `TP/SL · ${label}: saída recusada pelo preço antes de assinar; montada de novo com leitura nova`,
      data: {
        record: rule.id,
        attempt: streak.count,
        reason: auditText(error.message).slice(0, 300),
      },
    }).catch(() => undefined);
    if (streak.count === 1)
      emit({
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: `${label}: o preço andou e a rede recusou a saída`,
        details: [
          "Nada foi assinado nem enviado; a posição continua na pool.",
          `A saída é montada de novo com uma leitura atual, com a mesma slippage e as mesmas taxas, em ${retryWait(delay)}.`,
        ],
        subject: `${rule.position}:exit-refused`,
      });
    return true;
  }
  /** A committed exit was given up and its rule watches again. The follower
   * the trigger paused stays paused (a pause that became an exit is never
   * given back by itself): the first reading that shows no trigger says so
   * (tellKeptFollower), which a job that already dealt with that pause
   * would otherwise skip. */
  function abandoned(job: Job) {
    job.followKeptChecked = false;
  }
  /** One more committed exit that went nowhere and is taken up again
   * (`Job.exitRestarts`), and whether the owner is told of it now: the
   * first of a run, then once an hour while the run lasts. */
  function nextRestart(job: Job, now: number) {
    const last = job.exitRestarts;
    const running = last && now - last.at < EXIT_RESTART_RUN_MS;
    const restart = (job.exitRestarts = {
      count: running ? last.count + 1 : 1,
      since: running ? last.since : now,
      at: now,
      told: running ? last.told : -Infinity,
    });
    const tell = now - restart.told >= 60 * 60_000;
    if (tell) restart.told = now;
    return { ...restart, tell };
  }
  /** The exit in ONE transaction (atomic Zap Out) whose quote lapsed (30 s)
   * with nothing of it on chain: its transaction expired unlanded, or was
   * never handed to a provider. That quote cannot be renewed, and the
   * operation's recovery pauses on it (`recovery.cause`). Paused with it,
   * the rule left the position without its stop loss until the owner came.
   * Instead the dead attempt is cancelled (nothing of it can be sent any
   * more) and the rule watches again: the next evaluation reads the
   * position anew and, if the trigger still holds, builds another exit,
   * which goes by steps (execution-build-close.ts) and is signed only once
   * the old signature is proven unable to land (`conflict`). Paced like the
   * provider's failures. False: not that case (the caller decides). */
  async function rebuildLapsedExit(
    rule: PositionExitRule,
    job: Job,
    op: Operation,
    trace: Record<string, unknown>,
  ) {
    if (op.details.atomicZap !== true || !operationWentNowhere(op))
      return false;
    const cancelled = await d.cancel(op.id, rule.wallet, {
      onlyIf: (current) =>
        current.details.atomicZap === true &&
        operationWentNowhere(current) &&
        !exitHeldByOwner(current),
      reason: "exit-lapsed",
    });
    // Changed under this evaluation (the owner resumed, held or cancelled
    // it): the next one reads it as it is.
    if (!cancelled?.cancelledAt || cancelled.cancelReason !== "exit-lapsed")
      return true;
    const now = d.now();
    const restart = nextRestart(job, now);
    const kind = rule.trigger?.kind;
    const delay = exitRetryDelayMs(kind, restart.count, now - restart.since);
    const label = kind ? exitKindLabels[kind] : "TP/SL";
    trace.outcome = "exit-lapsed-rebuild";
    trace.attempts = restart.count;
    const released = await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      trigger: undefined,
      message: `${label}: a saída em uma transação só não entrou na rede antes de a cotação vencer; nada saiu da posição. Lendo a posição de novo em ${retryWait(delay)} para montar outra saída, por etapas, com os mesmos limites.`,
    });
    // Lost (the rule changed meanwhile): the cancel is marked, and the next
    // evaluation releases the rule from it (followPendingOperation).
    if (!released) return true;
    abandoned(job);
    backOff(job, kind, delay);
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      operation: op.id,
      message: `TP/SL · ${label}: saída atômica venceu sem entrar na rede; descartada e montada de novo por etapas`,
      data: { record: rule.id, attempt: restart.count },
    }).catch(() => undefined);
    if (restart.tell)
      emit({
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: `${label}: a saída não entrou na rede; montando outra`,
        details: [
          "A saída em uma transação só venceu sem confirmar: nada saiu da posição e nada foi vendido.",
          `O TP/SL continua ligado: a posição é lida de novo em ${retryWait(delay)} e, com o gatilho ainda valendo, a saída é refeita por etapas, com a mesma slippage e as mesmas taxas.`,
        ],
        subject: `${rule.position}:exit-lapsed:${op.id}`,
      });
    return true;
  }
  /** `rebuildLapsedExit` for an execution that threw on the lapsed quote
   * itself (before the signature: a slow preparation; or on the owner's
   * resume of an exit left paused by it). */
  async function rebuildStaleQuoteExit(
    rule: PositionExitRule,
    job: Job,
    error: unknown,
    trace: Record<string, unknown>,
  ) {
    if (!(error instanceof AtomicZapQuoteExpired) || !rule.pendingOperation)
      return false;
    const op = await d.get<Operation>(
      "operation",
      rule.pendingOperation,
      rule.wallet,
    );
    if (!op || op.cancelledAt) return false;
    return rebuildLapsedExit(rule, job, op, trace);
  }
  /** The linked exit FAILED with nothing of it done (operationFailedUndone):
   * its transaction landed and failed on chain because the price left the
   * tolerance between the signature and the block (the swap's minimum of the
   * exit in one transaction, the withdrawal's minimum amounts of the one by
   * steps), or a renewed attempt of it was refused in simulation. The
   * position is as it was. The operation's recovery pauses on that for a
   * review, and paused with it the rule left the position without its stop
   * loss in the very move it is there for. Instead, once every signature of
   * the exit is proven settled for good (`settleExit`: failed at the
   * finalized bank, or expired), the dead exit is cancelled and the rule
   * watches again: the next evaluation reads the position anew and, if the
   * trigger still holds, builds another exit with the same configured
   * limits (never wider), by steps after one in a single transaction
   * (execution-build-close.ts). Paced like the provider's failures. True:
   * taken here (rebuilt, or waiting for that proof). False: not that case,
   * or one the owner must see (the proof cannot be had or does not come, a
   * failure that is not the price past EXIT_REVERT_REBUILDS): the caller
   * pauses, as it always did. */
  async function rebuildRevertedExit(
    rule: PositionExitRule,
    job: Job,
    op: Operation,
    trace: Record<string, unknown>,
  ) {
    if (!operationFailedUndone(op) || exitHeldByOwner(op)) return false;
    // Its recovery is still writing or closing its job: judged at the next
    // evaluation.
    if (d.recoveryActive(op.id)) {
      trace.outcome = "recovery-settling";
      return true;
    }
    const atomic = op.details.atomicZap === true;
    // The status of a transaction that failed on chain carries a bare code,
    // and one transaction that withdraws and swaps runs two programs with
    // codes of their own (slippage-retry-policy.ts): of the exit in one
    // transaction it is not known whether the price refused it. Never said
    // as "not the price", never counted against that limit: the next exit
    // goes by steps, another transaction, and is judged by what it says.
    const failure = isSlippageFailure(op)
      ? "price"
      : atomic
        ? "unknown"
        : "other";
    const now = d.now();
    const reverts =
      job.exitReverts && now - job.exitReverts.at < EXIT_RESTART_RUN_MS
        ? job.exitReverts.count
        : 0;
    if (failure === "other" && reverts >= EXIT_REVERT_REBUILDS) return false;
    try {
      await service.settleExit(rule.wallet, op);
    } catch (error) {
      // A failure seen in a confirmed block is not final yet, or another
      // attempt of the exit can still land: nothing replaces it before
      // that. Bounded: a proof that does not come is the owner's to see.
      if (error instanceof PositionExitResolutionPending) {
        // Its own count: the wait for the expiry of a lapsed quote
        // (`expiryWait`) may have begun long before this failure was seen.
        const wait =
          job.revertWait?.operation === op.id
            ? job.revertWait
            : (job.revertWait = { operation: op.id, since: now });
        if (now - wait.since >= EXIT_REVERT_PROOF_MAX_MS) return false;
        trace.outcome = "awaiting-failure-finality";
        if (rule.message !== REVERTED_EXIT_WAITS)
          await update(rule, { message: REVERTED_EXIT_WAITS });
        return true;
      }
      // The provider did not answer: asked again at the exit's own pace.
      if (transientRpcFailure(error)) throw error;
      // The proof cannot be had (a history that does not reach it, a
      // record that contradicts the chain): the owner's, as before.
      return false;
    }
    const cancelled = await d.cancel(op.id, rule.wallet, {
      onlyIf: (current) =>
        operationFailedUndone(current) && !exitHeldByOwner(current),
      reason: "exit-reverted",
    });
    // Changed under this evaluation (the owner resumed, held or cancelled
    // it): the next one reads it as it is.
    if (!cancelled?.cancelledAt || cancelled.cancelReason !== "exit-reverted")
      return true;
    if (failure === "other") job.exitReverts = { count: reverts + 1, at: now };
    const restart = nextRestart(job, now);
    const kind = rule.trigger?.kind;
    const delay = exitRetryDelayMs(kind, restart.count, now - restart.since);
    const label = kind ? exitKindLabels[kind] : "TP/SL";
    const landed = op.steps.some(
      (step) => step.status === "failed" && !!step.signature && sentStep(step),
    );
    const what = landed
      ? "a transação da saída entrou na rede e falhou"
      : "a rede recusou a saída na simulação do envio";
    const why = {
      price: " (o preço andou além da tolerância)",
      other: " (falha do programa, não do preço)",
      unknown: "",
    }[failure];
    const how = atomic ? ", por etapas," : "";
    trace.outcome = "exit-reverted-rebuild";
    trace.attempts = restart.count;
    const released = await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      trigger: undefined,
      message: `${label}: ${what}${why}; nada saiu da posição. Lendo a posição de novo em ${retryWait(delay)} para montar outra saída${how} com os mesmos limites.`,
    });
    // Lost (the rule changed meanwhile): the cancel is marked, and the next
    // evaluation releases the rule from it (followPendingOperation).
    if (!released) return true;
    abandoned(job);
    backOff(job, kind, delay);
    void record({
      wallet: rule.wallet,
      category: "automation",
      level: "warning",
      position: rule.position,
      operation: op.id,
      message: `TP/SL · ${label}: saída recusada na rede sem nada confirmado; descartada e montada de novo${atomic ? " por etapas" : ""}`,
      data: {
        record: rule.id,
        attempt: restart.count,
        failure,
        landed,
        reason: auditText(
          op.steps.find((step) => step.status === "failed")?.error ?? "",
        ).slice(0, 300),
      },
    }).catch(() => undefined);
    if (restart.tell)
      emit({
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: `${label}: a rede recusou a saída; montando outra`,
        details: [
          landed
            ? `A transação da saída entrou na rede e falhou${why}: nada saiu da posição e nada foi vendido. Só a taxa de rede dessa transação foi paga.`
            : `A rede recusou a saída na simulação do envio${why}: nada foi enviado, nada saiu da posição.`,
          `O TP/SL continua ligado: a posição é lida de novo em ${retryWait(delay)} e, com o gatilho ainda valendo, a saída é refeita${how} com a mesma slippage e as mesmas taxas.`,
          {
            price:
              "Enquanto o preço seguir andando assim ela é refeita, cada vez mais espaçada. Se preferir parar, pause o TP/SL desta posição.",
            other: `Uma falha que não é do preço é refeita no máximo ${EXIT_REVERT_REBUILDS} vezes; se seguir, o TP/SL pausa e avisa.`,
            unknown: "Se preferir parar, pause o TP/SL desta posição.",
          }[failure],
        ],
        subject: `${rule.position}:exit-reverted:${op.id}`,
      });
    return true;
  }
  /** The linked exit's recovery gave up with no verdict on the plan
   * (`recovery.cause`): ten minutes of a provider failing or behind, or
   * three renewed attempts that expired unlanded. The same exit is executed
   * again by its rule (never a second plan), as an attempt that expired
   * with the engine down is, and the owner is told: when the run starts,
   * then once an hour while it lasts. Each recovery lasts minutes, which
   * paces the run. The caller executes it, with the rule returned here (the
   * record as it is now: what fails next is written against it); null: the
   * rule changed under this evaluation and nothing is executed. */
  async function exitGoesOn(rule: PositionExitRule, job: Job, op: Operation) {
    const now = d.now();
    const restart = nextRestart(job, now);
    const provider = op.recovery?.cause === "provider";
    const label = rule.trigger?.kind
      ? exitKindLabels[rule.trigger.kind]
      : "TP/SL";
    const current = await update(rule, {
      message: provider
        ? "Saída em andamento: o RPC ficou instável ou atrasado por 10 min. A mesma saída continua, sem nova assinatura enquanto a anterior puder confirmar."
        : "Saída em andamento: as tentativas venceram sem entrar na rede. A mesma saída continua, com uma nova tentativa.",
    });
    if (!current) return null;
    // The provider's own streak would say the same a second time.
    job.exitFailureNotices ??= { count: 1, at: now };
    if (!restart.tell) return current;
    emit({
      type: "exit-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "error",
      title: `${label}: a saída ainda não concluiu e continua sozinha`,
      details: [
        provider
          ? "O RPC ficou instável ou atrasado por 10 min e a verificação automática da operação parou."
          : "Três tentativas renovadas venceram sem entrar na rede (rede congestionada).",
        "O TP/SL não foi pausado: a mesma saída é executada de novo, com a mesma slippage e as mesmas taxas, e nada novo é assinado enquanto uma tentativa anterior puder confirmar.",
        "Se preferir parar, pause o TP/SL desta posição.",
      ],
      subject: `${rule.position}:exit-goes-on:${op.id}:${restart.since}`,
    });
    return current;
  }
  /** The exit's transaction was sent, its quote lapsed, and the network has
   * not yet proven that it expired: no other exit is built before that
   * proof (it could land beside this one). It takes about a minute. When it
   * does not come (the provider down, out of credits or without the
   * history the proof reads), the position has no stop loss meanwhile and
   * nothing else would say so: told after EXIT_EXPIRY_WAIT_NOTICE_MS, then
   * once an hour while it lasts. */
  function tellExpiryWait(rule: PositionExitRule, job: Job, op: Operation) {
    const now = d.now();
    const wait =
      job.expiryWait?.operation === op.id
        ? job.expiryWait
        : (job.expiryWait = { operation: op.id, since: now, told: -Infinity });
    if (
      now - wait.since < EXIT_EXPIRY_WAIT_NOTICE_MS ||
      now - wait.told < 60 * 60_000
    )
      return;
    wait.told = now;
    const label = rule.trigger?.kind
      ? exitKindLabels[rule.trigger.kind]
      : "TP/SL";
    emit({
      type: "exit-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "error",
      title: `${label}: a saída espera a prova de que a transação venceu`,
      details: [
        `A transação da saída foi enviada, não confirmou, e há ${Math.round((now - wait.since) / 60_000)} min a rede não prova que ela venceu (o RPC pode estar fora, sem créditos ou sem o histórico).`,
        "Enquanto essa prova não vem, nenhuma outra saída é montada: o take profit e o stop loss desta posição não agem.",
        "Assim que o RPC responder, a saída é refeita sozinha. Se preferir agir agora, confira a posição e feche pelo Painel.",
      ],
      subject: `${rule.position}:exit-expiry-wait:${op.id}:${wait.told}`,
    });
  }
  /** The rule was paused because its linked exit was interrupted (the
   * operation cancelled, failed on chain, or paused for a reason that needs
   * the owner). "Operação precisa de atenção" speaks of the operation and
   * is not kept when it cannot be delivered: this one says that the TAKE
   * PROFIT AND THE STOP LOSS of the position are off until the owner
   * resumes them, and waits in the outbox until a channel delivers it. */
  function tellExitInterrupted(rule: PositionExitRule, op: Operation) {
    const reason = op.cancelledAt
      ? "A operação da saída foi cancelada."
      : op.recovery?.state === "paused" && op.recovery.message
        ? auditText(op.recovery.message).slice(0, 300)
        : "A saída falhou na rede.";
    emit({
      type: "automation-paused",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "error",
      title: "TP/SL pausado: a saída foi interrompida",
      details: [
        "O take profit e o stop loss desta posição estão desligados até você retomar: nada sai sozinho enquanto isso.",
        reason,
        "Revise a operação vinculada no Histórico e retome o TP/SL da posição.",
      ],
      subject: `${rule.position}:exit-interrupted:${op.id}`,
    });
  }
  /** The wait before an exit that did not start is tried again. For a
   * protective exit (retried within seconds) and for a failure with no
   * trigger (a read that failed) nothing is evaluated meanwhile, as
   * always. For a take profit only its build waits: the readings go on. */
  function backOff(
    job: Job,
    kind: PositionExitTriggerKind | undefined,
    delay: number,
  ) {
    if (kind && !isProtectiveExit(kind)) {
      // The reading that may build it again is taken when this ends (the
      // scheduler sees to it), as a retry that held every reading back
      // would; the ones before it are extra.
      job.takeProfitHold = d.now() + delay;
      job.holdErrors = 0;
      const memory = job.exitCost;
      if (memory)
        memory.beforeHold = {
          failedAt: memory.failedAt,
          failures: memory.failures,
          lastFailure: memory.lastFailure,
        };
    } else job.retryAt = retryBy(job, delay);
  }
  /** When an evaluation that failed is tried again. Inside the backoff of
   * a take profit's build never past its end: the reading taken there is
   * the one a retry that held every reading back would take, and a failure
   * of the extra ones before it (a read that failed, a protective exit
   * that could not be built) does not put it off. */
  const retryBy = (job: Job, delay: number) =>
    holdEndsIn(job) === undefined
      ? d.now() + delay
      : Math.min(d.now() + delay, job.takeProfitHold!);
  return {
    retryExit,
    rebuildRefusedExit,
    rebuildLapsedExit,
    rebuildStaleQuoteExit,
    rebuildRevertedExit,
    exitGoesOn,
    tellExpiryWait,
    tellExitInterrupted,
    backOff,
    retryBy,
  };
}
