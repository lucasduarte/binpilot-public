import { auditText } from "./audit-model";
import { exitRetryDelayMs, isProtectiveExit } from "./position-exit-policy";
import { PositionExitResolutionPending } from "./position-exit-resolution";
import { nextTransientStreak, TRANSIENT_WINDOW_MS } from "./transient-failure";
import { isSlippageFailure } from "./slippage-retry-policy";
import { SimulationRejected } from "./transaction-rpc";
import { jupiterRefusedBySlippage } from "./protective-sale";
import { operationNeverSigned } from "./operation-state";
import type {
  Operation,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import type { Job } from "./position-exit-types";
import { exitKindLabels } from "./position-exit-texts";
import { retryWait } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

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
    backOff,
    retryBy,
  };
}
