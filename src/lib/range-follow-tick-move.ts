/** tick: a follower's move, from the wait to the send (range-follow-tick.ts). */
import { realRange, viewBin } from "./grid-mirror";
import { followStrategy } from "./auto-grid-policy";
import { ruleQuote } from "./quote";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { appendAudit } from "./store";
import { get, list, operationsForPositions } from "./store";
import { network } from "./meteora";
import { assertVaultUnlocked } from "./server-wallet";
import { createOperation } from "./execution";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import {
  FOLLOW_REWARDS_REASON,
  followExpanderStopText,
  followMovePlan,
  followPlanRefusal,
  followNeededOutBins,
  followOutBins,
  type FollowMovePlan,
} from "./range-follow-policy";
import { binPrice } from "./math";
import { reshapeEpisodeOpen } from "./reshape-episode-view";
import {
  estimateFollowMoveCostLamports,
  followChurnDecision,
  followChurnMoves,
  followCostGate,
  followCostGateUsd,
  FOLLOW_BUDGET_EXHAUSTED,
  reserveFollowBudget,
} from "./range-follow-budget";
import {
  followDwell,
  followMoveHoldUntil,
  followMoveSlippageBps,
  followingRange,
  followSpeed,
} from "./range-follow-policy";
import { estimatedTipLamports } from "./transaction-delivery";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
  assertAutomationAllowed,
} from "./automation-safety";
import { noteRefusal } from "./operation-log";
import { followStopNotice, followStopText } from "./range-follow-access";
import { settleFollowBudget } from "./range-follow-settle";
import type { Operation, RangeFollowRule } from "./types";
import {
  type FeeEstimate,
  type FeeEstimateUsd,
  SOL_USD_MISSING,
  SOL_USD_RETRY_MS,
  feePace,
  feePaceUsd,
  verifiedSolUsd,
} from "./range-follow-fees";
import { startGridEpisode, wideGrid } from "./range-follow-grid-episode";
import { pauseRangeFollower } from "./range-follow";
import {
  FARMING_MESSAGE,
  FOLLOW_RESHAPE_EPISODE_REASON,
  SAME_PLACE_WAIT,
  TIME_NOT_DUE_MESSAGE,
  budgetShortLines,
  endTooLargeRun,
  followNotice,
  raceMessage,
  retryPending,
  watchingMessage,
} from "./range-follow-notices";
import {
  type FollowRead,
  type Job,
  jobs,
  stamp,
  update,
} from "./range-follow-state";
import { stopUnsignedMove } from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";
import type { FollowDecision } from "./range-follow-policy";

/** A plain follower (or a grid outside its range): farming, waiting, or
 * the dwell before a move. Undefined: the evaluation ends; otherwise the
 * dwell, with the move due. */
export async function followerWatch(
  ctx: TickContext,
  decision: FollowDecision,
  snapshot: FollowRead["snapshot"],
  raced: Job["priceRace"],
): Promise<ReturnType<typeof followDwell> | undefined> {
  const { job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    if (decision === "farming") {
      if (
        rule.inRangeSince &&
        rule.message === FARMING_MESSAGE &&
        !rule.triggerSince &&
        !rule.deferredReason
      )
        return;
      // A failed move was waiting to be built again: no longer needed.
      const unneeded = retryPending(rule);
      const outrun = !unneeded && !!raced?.noticed;
      const farming = await update(rule, {
        inRangeSince: rule.inRangeSince ?? stamp(),
        message: FARMING_MESSAGE,
        triggerSince: undefined,
        deferredReason: undefined,
      });
      // One notice per episode (range-alerts skips followed positions).
      if (farming && !rule.inRangeSince)
        followNotice(
          farming,
          "range-enter",
          "Posição entrou na faixa · acompanhamento continua",
          unneeded
            ? [
                "O preço voltou para a faixa; segue farmando.",
                "O movimento que tinha falhado não é mais necessário. Não precisa fazer nada.",
              ]
            : outrun
              ? [
                  "O preço voltou para a faixa; segue farmando.",
                  "Não há mais o que mover. Não precisa fazer nada.",
                ]
              : ["Farmando. Volta a acompanhar quando o preço sair por cima."],
          undefined,
          // Not held back by an entry notice of minutes ago.
          unneeded || outrun
            ? { subject: `${rule.position}:unneeded`, move: "end" }
            : {},
        );
      return;
    }
    if (decision === "wait" && rule.message === TIME_NOT_DUE_MESSAGE) {
      // Said for one observation; what is awaited now takes its place.
      const calm = await update(rule, {
        message: watchingMessage(rule, snapshot.binStep),
      });
      if (!calm) return;
      rule = calm;
    }
    if (
      decision === "wait" &&
      (retryPending(rule) || raceMessage(rule.message))
    ) {
      // Above the range but below the trigger again: nothing to move, and
      // the last word on this rule is not left as a failure. Said only to
      // an owner who was told of the failure.
      const failed = retryPending(rule);
      const calm = await update(rule, {
        message: watchingMessage(rule, snapshot.binStep),
      });
      if (!calm) return;
      if (failed || raced?.noticed)
        followNotice(
          calm,
          "follow-failed",
          "Acompanhamento: não há mais o que mover",
          [
            failed
              ? "O preço recuou e ficou abaixo do gatilho; o movimento que tinha falhado não é mais necessário."
              : "O preço recuou e ficou abaixo do gatilho; não há mais o que mover.",
            "Segue acompanhando. Não precisa fazer nada.",
          ],
          undefined,
          {
            level: "info",
            subject: `${rule.position}:unneeded`,
            move: "end",
            quiet: true,
          },
        );
      rule = calm;
    }
    // Dwell timer: the trigger zone must hold for N seconds (opt-in).
    const dwell = followDwell(rule, decision, Date.now());
    if (
      dwell.triggerSince !== rule.triggerSince ||
      (decision !== "move" && rule.deferredReason)
    ) {
      const changed = await update(rule, {
        triggerSince: dwell.triggerSince,
        ...(decision !== "move" ? { deferredReason: undefined } : {}),
      });
      if (!changed) return;
      rule = changed;
    }
    // A minute after a move that landed; after a send refused by the price,
    // only the few seconds of followRefusedRetryMs from its proof.
    const holdUntil = followMoveHoldUntil(rule);
    if (
      decision !== "move" ||
      (holdUntil !== undefined && Date.now() < holdUntil)
    ) {
      if (decision === "move") trace.outcome = "cooldown";
      return;
    }
    // The price outran the last build: the next one waits its turn, while
    // the observations above go on (limits, farming, an outside change).
    if (Date.parse(rule.retryAfter || "") > Date.now()) {
      trace.outcome = "failure-backoff";
      trace.retryAt = rule.retryAfter;
      return;
    }
    if (job.priceRace && Date.now() < job.priceRace.retryAt) {
      trace.outcome = "price-retry-wait";
      job.fallbackMs = Math.max(
        1000,
        Math.min(
          job.fallbackMs ?? 10000,
          job.priceRace.retryAt - Date.now() + 250,
        ),
      );
      return;
    }
    return dwell;
  } finally {
    ctx.rule = rule;
  }
}

/** Everything that defers or stops a due move before it is built. True: the
 * move goes; undefined: the evaluation ends. */
export async function followerGates(
  ctx: TickContext,
  snapshot: FollowRead["snapshot"],
  dwell: ReturnType<typeof followDwell>,
): Promise<true | undefined> {
  const { id, job, trace } = ctx;
  const rule = ctx.rule!;
  /** Persist a new deferral reason; true when this tick wrote it. */
  const defer = async (
    reason: string,
    retryInMs?: number,
    /** What was compared: expected, read and tolerance, for the timeline. */
    compared: Record<string, unknown> = {},
  ) => {
    trace.outcome = "deferred";
    trace.reason = reason;
    // Held for another reason: not an episode of outrun builds any more,
    // nor a run of too-large refusals.
    job.priceRace = undefined;
    job.refusal = undefined;
    endTooLargeRun(job, rule!);
    // Counted, not repeated, while the same refusal holds (never throws).
    noteRefusal("range-follow", "move-deferred", {
      rule: rule!.id,
      position: rule!.position,
      pool: rule!.pool,
      message: reason,
      activeBin: snapshot.activeId,
      range: { minBin: rule!.minBin, maxBin: rule!.maxBin },
      ...compared,
    });
    if (retryInMs !== undefined && Number.isFinite(retryInMs))
      job.fallbackMs = Math.max(
        1000,
        Math.min(job.fallbackMs ?? 10000, retryInMs + 250),
      );
    if (rule!.deferredReason === reason) return false;
    return !!(await update(rule!, {
      deferredReason: reason,
      message: reason,
    }));
  };
  // A reshape in blocks of the owner open on this position (stopped, what
  // its blocks handed back waiting in the wallet for "Retomar o resto"):
  // never moved under it. A move would leave Retomar on a range that is
  // not its own and the transit idle; ending it is the owner's call, and
  // the TP/SL protects the position meanwhile. Nothing is signed.
  const ruleNetwork = rule.network;
  if (
    (await operationsForPositions(rule.wallet, [rule.position])).some(
      (op) =>
        (!ruleNetwork || op.network === ruleNetwork) &&
        op.input.position === rule!.position &&
        reshapeEpisodeOpen(op),
    )
  ) {
    if (await defer(FOLLOW_RESHAPE_EPISODE_REASON))
      followStopNotice(rule, "adiado: redistribuição em blocos parada", [
        "Ele volta a mover a faixa depois que a redistribuição terminar (Retomar o resto) ou for cancelada no histórico.",
      ]);
    return;
  }
  // Only ever up: a distance to the price larger than the rise that
  // triggered would rebuild the range at or below where it is (the
  // builder refuses it too). Held until the price is far enough.
  // Modo expander (opt-in): the move widens the range instead of shifting
  // it (followMovePlan; without it, exactly followingRange).
  let notAbove: string | undefined;
  let plan: FollowMovePlan | undefined;
  try {
    plan = followMovePlan(rule, snapshot.activeId);
    if (plan.kind !== "shift") trace.movePlan = plan.kind;
    if (plan.kind !== "stop") notAbove = followPlanRefusal(plan, snapshot);
  } catch {
    /* Invalid geometry: the builder says so, as before. */
  }
  if (notAbove) {
    if (await defer(notAbove)) {
      await appendAudit({
        wallet: rule.wallet,
        category: "automation",
        level: "warning",
        position: rule.position,
        message: "Acompanhamento: movimento recusado, a faixa não subiria.",
        data: {
          reason: notAbove,
          activeBin: snapshot.activeId,
          minBin: snapshot.minBin,
          maxBin: snapshot.maxBin,
          width: rule.width,
          gap: rule.gap,
        },
      }).catch(() => undefined);
      followStopNotice(rule, "adiado: a faixa nova não ficaria acima", [
        `Faixa atual: bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin}; bin ativo ${viewBin(rule, snapshot.activeId)}; distância ao preço de ${rule.gap} bins.`,
        "Nada foi movido. Move sozinho quando o preço subir o bastante para a faixa nova ficar acima da atual.",
      ]);
    }
    return;
  }
  // After a move that landed on the range it left, one bin beyond is not
  // enough any more: at two, the tolerance the move is signed with
  // cannot put it there again (followLandingTolerance).
  if (
    followOutBins(rule, snapshot.activeId) <
    followNeededOutBins(rule, trace.trigger === "time")
  ) {
    await defer(SAME_PLACE_WAIT, undefined, {
      check: "same-landing",
      expected: { outBins: followNeededOutBins(rule) },
      read: {
        outBins: followOutBins(rule, snapshot.activeId),
        sameLandings: rule.sameLandings,
      },
    });
    return;
  }
  // The automatic move claims fees only (see assertSolOnly).
  if (snapshot.hasRewards) {
    // Held until the owner collects them: said once per episode.
    if (
      await defer(FOLLOW_REWARDS_REASON, undefined, {
        check: "farm-rewards",
        expected: { hasRewards: false },
        read: { hasRewards: true },
      })
    )
      followStopNotice(rule, "adiado: recompensas de farm pendentes", [
        "Colete as recompensas para o acompanhamento mover a faixa.",
      ]);
    return;
  }
  if (!dwell.ready) {
    await defer(
      `Gatilho atingido. Aguardando ${rule.limits?.dwellSeconds ?? 0} s com o preço na zona antes de mover.`,
      dwell.remainingMs,
      {
        check: "dwell",
        expected: { dwellSeconds: rule.limits?.dwellSeconds ?? 0 },
        read: {
          triggerSince: dwell.triggerSince,
          remainingMs: dwell.remainingMs,
        },
      },
    );
    return;
  }
  // The expander reached its maximum width and the owner chose to stop
  // there: a pause, nothing built or paid (after the dwell, so a wick
  // into the trigger zone does not stop it).
  if (plan?.kind === "stop") {
    const reason = followExpanderStopText(plan.maxBins);
    trace.outcome = "expander-stop";
    trace.reason = reason;
    await pauseRangeFollower(rule.wallet, rule.position, reason);
    followStopNotice(rule, "pausado: largura máxima do modo expander", [
      `Faixa atual: bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin} (${snapshot.maxBin - snapshot.minBin + 1} bins); bin ativo ${viewBin(rule, snapshot.activeId)}.`,
      "Nada foi movido. Para seguir, aumente a largura máxima ou escolha mover a faixa na largura máxima, e retome.",
    ]);
    return;
  }
  if (rule.limits?.maxMovesPerPool24h) {
    const moves = followChurnMoves(
      await list<Operation>("operation", rule.wallet),
      rule.pool,
      network,
    );
    const churn = followChurnDecision(rule.limits, moves);
    if (churn.reason) {
      await defer(churn.reason, (churn.retryAt ?? Date.now()) - Date.now(), {
        check: "moves-per-pool-24h",
        expected: { maxMoves: rule.limits.maxMovesPerPool24h },
        read: { moves: moves.length },
        retryAtMs: churn.retryAt,
      });
      return;
    }
  }
  // The dollar world books the cost of this move at the verified SOL price
  // (the landing needs it too): without one the move is deferred, nothing
  // is built, and the price is never assumed.
  const quote = ruleQuote(rule);
  const solUsd = quote === "USDC" ? await verifiedSolUsd() : undefined;
  if (jobs.get(id) !== job) return;
  if (quote === "USDC" && solUsd === undefined) {
    await defer(SOL_USD_MISSING, SOL_USD_RETRY_MS, {
      check: "sol-usd",
      expected: { solUsd: "verified" },
      read: { solUsd: null },
    });
    return;
  }
  if (rule.limits?.costGateHours) {
    const costLamports = estimateFollowMoveCostLamports({
      priorityFeeLamports: rule.priorityFeeLamports,
      // Upper bound of the configured delivery (dynamic Jito = its cap).
      tipLamports: estimatedTipLamports(),
    });
    // SOL pace in SOL; the dollar world in US$ with the cost converted at
    // the verified price (fails closed when either is unknown).
    const pace =
      quote === "USDC" ? await feePaceUsd(rule) : await feePace(rule);
    const gate =
      quote === "USDC"
        ? followCostGateUsd({
            action: "move",
            hours: rule.limits.costGateHours,
            costLamports,
            solUsd,
            pace: pace as FeeEstimateUsd,
          })
        : followCostGate({
            action: "move",
            hours: rule.limits.costGateHours,
            costLamports,
            pace: pace as FeeEstimate,
          });
    if (jobs.get(id) !== job) return;
    if (!gate.allowed) {
      await defer(gate.reason!, undefined, {
        check: "cost-gate",
        expected: { costGateHours: rule.limits.costGateHours },
        read: { costLamports, feePace: pace },
      });
      return;
    }
  }
  // Global pause: no automation-initiated build or signature.
  try {
    await assertAutomationAllowed(rule.wallet);
  } catch (error) {
    if (!(error instanceof AutomationPausedError)) throw error;
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      KILL_SWITCH_RULE_MESSAGE,
    );
    return;
  }
  return true;
}

/** The move: a wide grid's rebuild in blocks, or one reposition built, its
 * budget reserved, linked and sent. */
export async function followerMove(
  ctx: TickContext,
  snapshot: FollowRead["snapshot"],
  priceSol: ReturnType<typeof binPrice>,
) {
  const { id, job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    if (rule.grid && wideGrid(rule)) {
      // A wide grid's rebuild above the top: the same move, in blocks over
      // the bins it leaves and the bins it takes (auto-grid-blocks.ts), the
      // same address, the top one bin under the price.
      trace.step = "build";
      trace.outcome = "move-building";
      ctx.acting = true;
      ctx.building = true;
      ctx.moveKind = "reposition";
      await startGridEpisode(
        id,
        job,
        rule,
        trace,
        {
          kind: "rebuild",
          reason: "trigger",
          target: followingRange(rule, snapshot.activeId),
        },
        {
          linked: (linked) => {
            rule = linked;
            ctx.building = false;
          },
        },
      );
      ctx.building = false;
      return;
    }
    const input = {
      action: "reposition" as const,
      pool: rule.pool,
      position: rule.position,
      followRuleId: rule.id,
      strategy: followStrategy(rule),
      // A single bin of tolerance failed on chain whenever the price ticked
      // during the send: two on a calm market, more (bounded) as fast as
      // the observations of this job see it move.
      slippageBps: followMoveSlippageBps(
        snapshot,
        rule.gap,
        followSpeed(job.readings, Date.now()),
      ),
      priorityFeeLamports: rule.priorityFeeLamports,
    };
    const owner = rule.wallet;
    trace.step = "build";
    trace.outcome = "move-building";
    ctx.acting = true;
    ctx.building = true;
    ctx.moveKind = "reposition";
    const op = await withRpcExecutionPriority(() =>
      createOperation(input, owner),
    );
    ctx.building = false;
    trace.operation = op.id;
    let budgetReservations: RangeFollowRule["budgetReservations"];
    let settled: RangeFollowRule["budgetReservations"] =
      rule.budgetReservations;
    try {
      // Finished moves count what they really cost, not their worst case.
      settled = await settleFollowBudget(rule, (operationId) =>
        get<Operation>("operation", operationId, rule!.wallet),
      );
      budgetReservations = reserveFollowBudget(
        { ...rule, budgetReservations: settled },
        op,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Orçamento indisponível.";
      await cancelOperation(op.id, rule.wallet);
      await pauseRangeFollower(rule.wallet, rule.position, message);
      followStopNotice(
        rule,
        followStopText(rule, message, priceSol),
        message === FOLLOW_BUDGET_EXHAUSTED
          ? // The numbers the decision used: finished moves at their cost.
            budgetShortLines({ ...rule, budgetReservations: settled }, op)
          : [],
      );
      return;
    }
    const reserved = await update(rule, {
      state: "moving",
      budgetReservations,
      triggerSince: undefined,
      deferredReason: undefined,
      pendingOperation: op.id,
      message:
        "Reposicionando em uma transação atômica. Aguardando confirmação.",
    });
    if (!reserved || jobs.get(id) !== job) {
      await stopUnsignedMove(reserved, op);
      return;
    }
    // Link the operation durably before signing so pause/cancel can block sends.
    rule = reserved;
    assertVaultUnlocked(job.grant, rule.wallet);
    const fresh = await get<RangeFollowRule>("range-follow", id, rule.wallet);
    if (
      fresh?.state !== "moving" ||
      fresh.pendingOperation !== op.id ||
      jobs.get(id) !== job
    ) {
      await stopUnsignedMove(fresh, op);
      return;
    }
    const executor = rule.wallet;
    await assertAutomationAllowed(executor);
    trace.step = "execute";
    trace.outcome = "move-sent";
    await withRpcExecutionPriority(() =>
      executeStoredOperation(op.id, executor, job.grant, reviewHash(op)),
    );
    job.errors = 0;
    job.priceRace = undefined;
    job.refusal = undefined;
    job.tooLarge = undefined;
    job.amountRaces = undefined;
  } finally {
    ctx.rule = rule;
  }
}
