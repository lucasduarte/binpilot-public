import { countOf } from "./plural";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
} from "./automation-safety";
import { formatSol, type NotificationEvent } from "./notify";
import { SOL } from "./tokens";
import { holdOpeningNotice } from "./opening-aftermath";
import type { Operation, PositionExitRule } from "./types";
import type { TickRun } from "./position-exit-types";
import {
  ENDED_OPENING_GRACE_MS,
  ENDED_OPENING_WATCHING,
  ENDED_OPENING_EMPTY,
  ENDED_OPENING_UNSEEN,
  POSITION_UNSEEN_NOTICE_MS,
  POSITION_CLOSED_PAUSE,
} from "./position-exit-texts";
import { emptyPosition, exitTriggersText } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** An arming rule whose opening was ended as partial (position-exit-tick.ts,
 * followPendingOperation): armed on the position as it landed, after a
 * grace, or paused when there is nothing to protect. The evaluation ends
 * here. */
export async function armOnEndedOpening(
  service: ExitService,
  run: TickRun,
  op: Operation,
) {
  const { d, jobs, emit, record, positionOperations, update, readPosition } =
    service;
  const { id, job, trace } = run;
  let rule: PositionExitRule | null = run.rule!;
  // The opening was ended as partial: the TP/SL asked for with it
  // watches the position as it landed. The conflict check below
  // still waits for every signature of the cancelled opening.
  try {
    await d.allowed?.(rule.wallet);
  } catch (error) {
    if (!(error instanceof AutomationPausedError)) throw error;
    await service.pause(rule.wallet, rule.position, KILL_SWITCH_RULE_MESSAGE);
    return;
  }
  // Every signature of the ended opening settles first: a deposit
  // landing later would change what is being armed.
  trace.step = "ended-opening-conflict";
  const waiting = await service.conflict(rule);
  if (waiting) {
    trace.outcome = "blocked";
    trace.reason = waiting;
    await service.hold(rule, waiting);
    return;
  }
  if (rule.evaluationHeld) {
    rule = run.rule = await update(rule, { evaluationHeld: undefined });
    if (!rule) return;
  }
  trace.step = "ended-opening-read";
  const landed = (await readPosition(rule, true)).position;
  if (jobs.get(id) !== job) return;
  const confirmedSteps = op.steps.filter(
    (step) => step.status === "confirmed",
  ).length;
  if (!landed) {
    trace.outcome = "position-missing";
    // Closed by a close of this app (the empty position closed for
    // its rent: opening-aftermath): nothing to arm on. Paused, which
    // the closure check archives; an arming rule it never ends.
    const closedHere = (
      await positionOperations(rule.wallet, rule.position)
    ).some(
      (other) =>
        other.network === rule!.network &&
        other.input.position === rule!.position &&
        other.input.action === "close" &&
        other.status === "completed",
    );
    const unseenSince = Date.parse(rule.positionUnseen?.since ?? "");
    if (closedHere) {
      try {
        d.positionMissing?.(rule.wallet, rule.position);
      } catch {
        /* best effort */
      }
      await service.pause(rule.wallet, rule.position, POSITION_CLOSED_PAUSE);
    } else if (
      Number.isFinite(unseenSince) &&
      d.now() - unseenSince >= POSITION_UNSEEN_NOTICE_MS
    ) {
      // Not found for minutes (closed outside the app, most likely):
      // not left arming for ever. Paused, which the closure check
      // archives once the close is proven, and told; if the
      // position does exist, resuming arms it as always.
      trace.outcome = "ended-opening-unseen";
      const reason = ENDED_OPENING_UNSEEN;
      const refused = await service.pause(
        rule.wallet,
        rule.position,
        reason,
        "review",
      );
      if (refused?.state === "paused" && refused.message === reason)
        emit({
          type: "exit-failed",
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          level: "warning",
          title: "TP/SL não ligou após a abertura parcial",
          details: [
            reason,
            `${confirmedSteps} de ${countOf(op.steps.length, "etapa", "etapas")} da abertura com confirmação.`,
            "Se a posição foi encerrada, o TP/SL é arquivado com ela quando o fechamento for comprovado na rede.",
          ],
          subject: `${rule.position}:partial-opening:unseen:${op.id}`,
        });
    } else await service.unseen(rule);
    return;
  }
  // Only the creation confirmed: nothing to protect, and a rule left
  // watching it would never have a PnL to act on.
  if (emptyPosition(landed)) {
    trace.outcome = "ended-opening-refused";
    const reason = ENDED_OPENING_EMPTY;
    const refused = await service.pause(rule.wallet, rule.position, reason);
    if (refused?.state === "paused" && refused.message === reason) {
      const notice: NotificationEvent = {
        type: "exit-failed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "warning",
        title: "TP/SL não ligou após a abertura parcial",
        details: [
          reason,
          `${confirmedSteps} de ${countOf(op.steps.length, "etapa", "etapas")} da abertura com confirmação.`,
        ],
        subject: `${rule.position}:partial-opening:${op.id}`,
      };
      // Told with what became of the opening when the service that
      // ended it is about to say so (opening-aftermath.ts: the
      // close of this empty position); by itself otherwise.
      if (
        !(await holdOpeningNotice(op, "tpsl", notice, {
          now: d.now,
          get: d.get,
          create: d.create,
        }))
      )
        emit(notice);
    }
    return;
  }
  const graceUntil = d.now() + ENDED_OPENING_GRACE_MS;
  rule = run.rule = await update(rule, {
    state: "watching",
    message: ENDED_OPENING_WATCHING,
    armedGraceUntil: new Date(graceUntil).toISOString(),
  });
  if (!rule) return;
  trace.outcome = "ended-opening-armed";
  const held = [landed.pnl?.depositsSol, landed.valueSol].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  const requested =
    landed.pool.y?.mint === SOL && !(Number(op.input.amountX) > 0)
      ? Number(op.input.amountY)
      : NaN;
  await record({
    wallet: rule.wallet,
    category: "automation",
    level: "warning",
    position: rule.position,
    operation: op.id,
    message:
      "TP/SL: ligado sobre a abertura parcial, na posição como ela ficou.",
    data: {
      confirmedSteps,
      steps: op.steps.length,
      depositedSol: held,
      requestedSol: Number.isFinite(requested) ? requested : undefined,
      firstEvaluationAt: rule.armedGraceUntil,
    },
  });
  // Told when it arms, in a type the owner cannot silence: the
  // position is not the reviewed one and the rule may sell it.
  emit({
    type: "automation-armed",
    wallet: rule.wallet,
    pool: rule.pool,
    pair: landed.pool.name,
    position: rule.position,
    level: "warning",
    title: "TP/SL ligado sobre a posição como ficou",
    details: [
      held !== undefined && requested > 0
        ? `${formatSol(held).replace(" SOL", "")} de ${formatSol(requested)} depositados (${confirmedSteps} de ${op.steps.length} etapas da abertura).`
        : `${confirmedSteps} de ${countOf(op.steps.length, "etapa", "etapas")} da abertura com confirmação.`,
      `Regra: ${exitTriggersText(rule.config)}.`,
      `Começa a avaliar em ${ENDED_OPENING_GRACE_MS / 1000} s. Se o PnL já estiver além de um limite, a posição é encerrada e vendida; para evitar, pause o TP/SL agora.`,
    ],
    subject: `${rule.position}:partial-opening:tpsl:${op.id}`,
  });
  // Nothing is evaluated before the owner had the time to read it.
  job.retryAt = graceUntil;
  job.fallbackMs = ENDED_OPENING_GRACE_MS;
  return;
}
