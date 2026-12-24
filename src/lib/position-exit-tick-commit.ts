import { countOf } from "./plural";
import { ruleQuote } from "./quote";
import { exitStartText, keptLines } from "./kept-tokens";
import { exitRetryDelayMs, isProtectiveExit } from "./position-exit-policy";
import { SALE_ISOLATED_NOTICE, saleIsolated } from "./sale-isolated";
import { formatPercent } from "./notify";
import { noteRefusal } from "./operation-log";
import { exitSalePlan } from "./realizable-pnl";
import {
  levelTriggerLine,
  spanText,
  triggerPnlLines,
} from "./exit-notice-text";
import type { PositionExitRule } from "./types";
import type { TickRun } from "./position-exit-types";
import {
  FEE_CLAIM_IN_FLIGHT,
  FEE_CLAIM_WAIT_ERROR_MS,
  exitKindLabels,
} from "./position-exit-texts";
import { failuresOf } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";
import type { TickConfirmed } from "./position-exit-tick-confirm";

/** A confirmed exit (position-exit-tick.ts, tick): the conflict check, the
 * plan checked against the rule, the rule committed as exiting with its
 * plan, the trigger told and the exit executed. */
export async function commitTickExit(
  service: ExitService,
  run: TickRun,
  { op, fresh, checked, freshPatch }: TickConfirmed,
) {
  const { d, jobs, stamp, emit, update } = service;
  const { id, job, trace } = run;
  let rule = run.rule!;
  op.details.exitTrigger = checked.kind;
  job.triggering = true;
  const triggered = (run.triggered = {
    kind: checked.kind,
    percent: checked.percent,
    slot: checked.snapshotSlot,
  });
  const pending = await service.conflict(rule, true);
  // One transaction of a fee claim, already sent, is being waited for:
  // seconds, said on the rule and not as "the exit did not start". Only
  // a wait that outlives any transaction's validity becomes that error.
  if (pending === FEE_CLAIM_IN_FLIGHT) {
    job.feeClaimWaitSince ??= d.now();
    if (d.now() - job.feeClaimWaitSince < FEE_CLAIM_WAIT_ERROR_MS) {
      trace.outcome = "blocked";
      trace.reason = pending;
      await update(rule, { message: pending, lastCheckedAt: stamp() });
      return;
    }
  } else job.feeClaimWaitSince = undefined;
  if (pending) {
    trace.outcome = "blocked";
    trace.reason = pending;
    await service.notStarted(rule, job, triggered, pending, {
      step: "conflict-check",
      positionStays: true,
      notify: true,
    });
    return;
  }
  if (jobs.get(id) !== job) return;
  d.assert(job.grant, rule.wallet);
  if (
    op.wallet !== rule.wallet ||
    op.network !== rule.network ||
    op.input.position !== rule.position ||
    op.input.pool !== rule.pool ||
    op.input.exitRuleId !== rule.id ||
    op.input.action !== "close" ||
    !op.input.zapOut ||
    // The plan sells into the rule's own world, SOL or USDC.
    op.input.quote !== (ruleQuote(rule) === "USDC" ? "USDC" : undefined) ||
    op.input.slippageBps !== rule.config.slippageBps ||
    op.input.priorityFeeLamports !== rule.config.priorityFeeLamports ||
    op.input.zapMaxPriceImpactBps !== rule.config.maxPriceImpactBps ||
    op.steps.some((s) => s.signature || s.submittedAt)
  ) {
    // Authorized against built, for the timeline (never throws).
    noteRefusal("exit", "plan-differs-from-rule", {
      rule: rule.id,
      position: rule.position,
      pool: rule.pool,
      operation: op.id,
      trigger: checked.kind,
      expected: {
        wallet: rule.wallet,
        network: rule.network,
        position: rule.position,
        pool: rule.pool,
        exitRuleId: rule.id,
        action: "close",
        zapOut: true,
        slippageBps: rule.config.slippageBps,
        priorityFeeLamports: rule.config.priorityFeeLamports,
        zapMaxPriceImpactBps: rule.config.maxPriceImpactBps,
        signedSteps: 0,
      },
      read: {
        wallet: op.wallet,
        network: op.network,
        position: op.input.position,
        pool: op.input.pool,
        exitRuleId: op.input.exitRuleId,
        action: op.input.action,
        zapOut: op.input.zapOut,
        slippageBps: op.input.slippageBps,
        priorityFeeLamports: op.input.priorityFeeLamports,
        zapMaxPriceImpactBps: op.input.zapMaxPriceImpactBps,
        signedSteps: op.steps.filter((s) => s.signature || s.submittedAt)
          .length,
      },
      tolerance: "none",
    });
    throw new Error("O plano de saída diverge da posição autorizada.");
  }
  const freshPnl = fresh.position.pnl;
  // The absolute PnL of the trigger follows the measure that fired it:
  // by the realizable value, the estimated exit cost comes off.
  const byRealizable = checked.basis === "realizable";
  const exitCostSol = byRealizable ? (checked.exitCostSol ?? 0) : 0;
  const solUsd = byRealizable
    ? exitSalePlan(fresh.position)?.solUsd
    : undefined;
  // A time exit that fired without a verified PnL records none: the
  // amounts of that reading are not trusted either (notices, the loss
  // trip of the automation safety).
  const pnlKnown = checked.percent !== undefined;
  const reserved: PositionExitRule = {
    ...rule,
    ...freshPatch,
    // Committed: the follower's pause is the exit's from here on.
    followPause: undefined,
    state: "exiting",
    pendingOperation: op.id,
    trigger: {
      kind: checked.kind,
      ...(pnlKnown ? { pnlPercent: checked.percent } : {}),
      observedAt: stamp(),
      snapshotSlot: checked.snapshotSlot!,
      ...(pnlKnown &&
      typeof freshPnl?.sol === "number" &&
      Number.isFinite(freshPnl.sol)
        ? { pnlSol: freshPnl.sol - exitCostSol }
        : {}),
      // In real dollars, like a rule in USD measures its percent: the
      // notice shows it beside that percent and the loss breaker in USD
      // counts it until the close is verified.
      ...(pnlKnown &&
      typeof freshPnl?.usdHistorical === "number" &&
      Number.isFinite(freshPnl.usdHistorical) &&
      (!byRealizable || solUsd !== undefined)
        ? {
            pnlUsd: freshPnl.usdHistorical - exitCostSol * (solUsd ?? 0),
          }
        : {}),
      ...(rule.config.realizablePnl
        ? {
            basis: byRealizable
              ? ("realizable" as const)
              : ("reference" as const),
            ...(byRealizable
              ? {
                  referencePercent: checked.referencePercent,
                  exitCostSol,
                }
              : {}),
            ...(checked.takeProfitFallback &&
            rule.config.takeProfitFallbackMinutes !== undefined
              ? {
                  referenceFallbackMinutes:
                    rule.config.takeProfitFallbackMinutes,
                }
              : {}),
            ...(checked.takeProfitQuoteMissing
              ? {
                  quoteMissing: {
                    seconds: Math.round(
                      checked.takeProfitQuoteMissing.missingMs / 1000,
                    ),
                    asks: checked.takeProfitQuoteMissing.asks,
                    ...(checked.takeProfitQuoteMissing.estimatePercent !==
                    undefined
                      ? {
                          estimatePercent:
                            checked.takeProfitQuoteMissing.estimatePercent,
                          estimateAgeSeconds: Math.round(
                            (checked.takeProfitQuoteMissing.estimateAgeMs ??
                              0) / 1000,
                          ),
                        }
                      : {}),
                  },
                }
              : {}),
          }
        : {}),
    },
    takeProfitHeld: undefined,
    lastPnlPercent: checked.percent,
    lastCheckedAt: stamp(),
    updatedAt: stamp(),
    message: checked.takeProfitQuoteMissing
      ? `${exitKindLabels[checked.kind]} atingido pelo preço de referência: cotação de venda sem resposta por ${spanText(checked.takeProfitQuoteMissing.missingMs / 1000)}. ${exitStartText(op)}`
      : `${exitKindLabels[checked.kind]} atingido. ${exitStartText(op)}`,
  };
  if (
    !(await d.commit(
      "position-exit",
      id,
      rule.wallet,
      rule,
      reserved,
      "operation",
      op.id,
      op,
    ))
  ) {
    // The rule changed under the plan (an edit, a pause). Nothing was
    // signed; do not rebuild on every cycle.
    trace.outcome = "commit-lost";
    const retryInMs = exitRetryDelayMs(
      triggered.kind,
      (job[failuresOf(triggered.kind)] || 0) + 1,
    );
    service.backOff(job, triggered.kind, retryInMs);
    // No promised time: after a pause by the user nothing is retried.
    await service.notStarted(
      rule,
      job,
      triggered,
      "A regra mudou durante a preparação da saída.",
      { step: "commit" },
    );
    return;
  }
  rule = run.rule = reserved;
  // Committed: the follower's pause is the exit's from here on.
  job.followPause = undefined;
  if (jobs.get(id) !== job) return;
  const latest = await d.get<PositionExitRule>(
    "position-exit",
    id,
    rule.wallet,
  );
  if (latest?.state !== "exiting" || latest.pendingOperation !== op.id) return;
  d.assert(job.grant, rule.wallet);
  await d.allowed?.(rule.wallet);
  emit({
    type: "exit-triggered",
    wallet: rule.wallet,
    pool: rule.pool,
    pair: fresh.position.pool.name,
    position: rule.position,
    level:
      checked.kind === "stop-loss" || checked.kind === "level-stop-loss"
        ? "warning"
        : "info",
    title: `${exitKindLabels[checked.kind]} disparou`,
    details: [
      levelTriggerLine(rule.config.levels, checked.kind),
      ...triggerPnlLines({
        unit: rule.config.unit,
        realizablePnl: rule.config.realizablePnl,
        trigger: reserved.trigger!,
        keeps: keptLines(op).length > 0,
      }),
      checked.kind !== "trailing-take-profit"
        ? ""
        : byRealizable
          ? `Pico ${formatPercent(checked.realizablePeakPercent)} · piso ${formatPercent(checked.realizableFloorPercent)} (pelo valor realizável)`
          : checked.floorPercent !== undefined
            ? `Pico ${formatPercent(checked.peakPercent)} · piso ${formatPercent(checked.floorPercent)}`
            : "",
      exitStartText(op),
      // The isolated sale's fixed tip is said before it is paid.
      isProtectiveExit(checked.kind) &&
      saleIsolated().on &&
      // (A dollar-world sale never uses the isolated account.)
      (op.quote ?? op.input.quote) !== "USDC"
        ? SALE_ISOLATED_NOTICE
        : "",
      // Written on this exit at the trigger; with the amount read now.
      ...keptLines(op),
      op.details.exitBlockedTokens
        ? `${countOf(Number(op.details.exitBlockedTokens), "token", "tokens")} sem cotação dentro dos limites agora: a venda será tentada de novo depois da retirada.`
        : "",
    ],
    subject: op.id,
  });
  trace.step = "execute";
  trace.outcome = "triggered";
  job.triggerFailures = 0;
  job.takeProfitFailures = 0;
  job.pendingTrigger = undefined;
  if (job.exitCost) {
    job.exitCost.unconfirmed = undefined;
    job.exitCost.protective = undefined;
    job.exitCost.pairWait = undefined;
  }
  await d.execute(op, job.grant);
  job.errors = 0;
}
