/** tick: an Auto Grid inside its range (range-follow-tick.ts). */
import { realRange, viewBin } from "./grid-mirror";
import { ruleQuote } from "./quote";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { withHistoryOrigin } from "./history-capture";
import { get } from "./store";
import { assertVaultUnlocked } from "./server-wallet";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import {
  followFallbackMs,
  FOLLOW_MIN_FALLBACK_MS,
} from "./range-follow-policy";
import { binPrice } from "./math";
import {
  AUTO_GRID_SMALL_TRIGGER_SPACING_MS,
  autoGridDecision,
  autoGridSpacingUntil,
  autoGridTriggerFor,
  autoGridStrategy,
  gridName,
  type AutoGridDecision,
  type AutoGridState,
} from "./auto-grid-policy";
import {
  FOLLOW_BUDGET_EXHAUSTED,
  reserveFollowBudget,
} from "./range-follow-budget";
import { followMoveHoldUntil, gridHalfRedoDue } from "./range-follow-policy";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
  assertAutomationAllowed,
} from "./automation-safety";
import { noteRefusal } from "./operation-log";
import {
  belowFloorExitRefusal,
  rebalanceNowDecision,
  rebalanceNowDriftRefusal,
  rebalanceNowPriceRefusal,
} from "./rebalance-now";
import { followStopNotice, followStopText } from "./range-follow-access";
import { settleFollowBudget } from "./range-follow-settle";
import type { Operation, RangeFollowRule } from "./types";
import {
  SOL_USD_MISSING,
  SOL_USD_RETRY_MS,
  verifiedSolUsd,
} from "./range-follow-fees";
import { startGridEpisode, wideGrid } from "./range-follow-grid-episode";
import {
  endRebalanceNow,
  liveRebalanceNow,
  pauseRangeFollower,
} from "./range-follow";
import {
  type EpisodeHooks,
  budgetShortLines,
  createGridRebalance,
  endTooLargeRun,
  followNotice,
  gridSidesWords,
  gridWatchingMessage,
  rebalanceNowEndText,
} from "./range-follow-notices";
import {
  type FollowRead,
  type RebalanceNowRequest,
  jobs,
  stamp,
  update,
} from "./range-follow-state";
import {
  noteRebalanceNow,
  stopUnsignedMove,
} from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";

/** What an Auto Grid's rebalance in place is built from. */
export type GridRebalance = {
  grid: AutoGridState;
  manual: RebalanceNowRequest | undefined;
  belowFloorExit: boolean;
  finishHalf: boolean;
};

export async function gridFarming(
  ctx: TickContext,
  snapshot: FollowRead["snapshot"],
): Promise<GridRebalance | undefined> {
  const { job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    // Auto Grid inside the range (or below the floor, holding the token):
    // its own trigger (3.3) redistributes the whole position in place.
    const grid = rule.grid!;
    const view = {
      ...grid.settings,
      minBin: rule.minBin,
      maxBin: rule.maxBin,
      lastBin: grid.lastBin,
      lastDirection: grid.lastDirection,
    };
    // The owner's explicit "Rebalancear agora" (in memory on this job):
    // inside the range the decision is the rebalance, trigger or not.
    const manual = liveRebalanceNow(job);
    if (manual) {
      ctx.manualRequest = manual;
      manual.started = true;
      trace.rebalanceNow = manual.actor;
    }
    // The price left the range BELOW its floor and this exit has not had
    // its redistribution yet: the same range, no swap, only the token
    // spread again, once (belowFloorExitRefusal; the mark is written when
    // the operation is linked to the rule).
    const belowFloorExit =
      !manual &&
      snapshot.activeId < rule.minBin &&
      belowFloorExitRefusal(rule, snapshot) === undefined;
    const triggerDecision = manual
      ? rebalanceNowDecision(
          rule,
          snapshot.activeId,
          snapshot.binStep,
          Date.now(),
          true,
        )
      : autoGridDecision(
          view,
          snapshot.activeId,
          snapshot.binStep,
          Date.now(),
          { belowFloorExit },
        );
    // A rebalance cut in two sides that left one side undone (the other
    // was refused by the price, or failed): the price may have gone back
    // under the trigger since, and then nothing would ever finish it. It
    // is finished on this fresh read, with the same holds as any rebalance
    // (cooldown, backoff, budget, pause), a few times at most.
    const finishHalf =
      !manual &&
      triggerDecision.kind === "wait" &&
      gridHalfRedoDue(rule, snapshot.activeId, Date.now());
    const gridDecision: AutoGridDecision = finishHalf
      ? {
          kind: "rebalance",
          direction: snapshot.activeId >= grid.lastBin ? "up" : "down",
        }
      : triggerDecision;
    if (finishHalf) trace.finishHalfRebalance = true;
    if (belowFloorExit) trace.belowFloorExit = true;
    trace.grid = gridDecision.kind;
    // A small trigger (1-4%) rebalances by itself at most once every
    // AUTO_GRID_SMALL_TRIGGER_SPACING_MS after the last one landed. Not a
    // new rebalance of the trigger, so never held by it: the owner's
    // request, the exit under the floor, the end of a half rebalance.
    const spacedUntil =
      manual ||
      belowFloorExit ||
      finishHalf ||
      gridHalfRedoDue(rule, snapshot.activeId, Date.now())
        ? undefined
        : autoGridSpacingUntil(grid);
    const t = autoGridTriggerFor(
      rule,
      grid.lastBin,
      snapshot.binStep,
      grid.settings,
      grid.lastDirection,
    );
    // Wake when the price reaches either trigger, or leaves above;
    // below the floor only its way back up matters. Quiet while a hold
    // (cooldown, backoff, price race) would refuse anyway. The spacing of
    // a small trigger holds only the trigger's rebalance inside the
    // range: meanwhile the job still wakes on the range's edges (the
    // rebuild above the top, the exit under the floor are not held) and
    // reads again by the end of it.
    const spaced = spacedUntil !== undefined && Date.now() < spacedUntil;
    const heldUntil = Math.max(
      followMoveHoldUntil(rule) ?? 0,
      Date.parse(rule.retryAfter || "") || 0,
      job.priceRace?.retryAt ?? 0,
    );
    job.wakeBand = {
      enterAt:
        snapshot.activeId < rule.minBin
          ? -Infinity
          : // Also the first bin under the floor: the exit that asks for the
            // one redistribution there wakes the job even when no trigger
            // of the fall sits above it.
            Math.max(
              spaced ? -Infinity : (t.downBin ?? -Infinity),
              rule.minBin - 1,
            ),
      moveAt: Math.min(
        spaced ? Infinity : (t.upBin ?? Infinity),
        rule.maxBin + 1,
      ),
      ...(heldUntil > Date.now() ? { quietUntil: heldUntil } : {}),
    };
    job.fallbackMs = followFallbackMs(
      snapshot.activeId,
      job.wakeBand,
      Date.now(),
    );
    if (spaced)
      job.fallbackMs = Math.min(
        job.fallbackMs,
        Math.max(1000, spacedUntil! - Date.now() + 250),
      );
    // A half rebalance to finish does not wait for the price to come near
    // a trigger: the next read is never farther than the shortest fallback.
    if (finishHalf)
      job.fallbackMs = Math.min(job.fallbackMs, FOLLOW_MIN_FALLBACK_MS);
    const message = gridWatchingMessage(rule, snapshot);
    if (manual) {
      // What an explicit request still has to respect: liquidity, the
      // price not above the top (under the floor, with only token, it is
      // the same range with the token spread again) and the price of the
      // preview the owner confirmed.
      const refusal =
        rebalanceNowPriceRefusal(rule, snapshot) ??
        rebalanceNowDriftRefusal(
          manual.previewActive,
          snapshot.activeId,
          snapshot.binStep,
        );
      if (refusal) {
        trace.outcome = "rebalance-now-refused";
        trace.reason = refusal;
        endRebalanceNow(job, manual, refusal);
        return;
      }
    }
    if (gridDecision.kind !== "rebalance") {
      // Nothing to rebalance any more: an episode of outrun builds ends.
      const racing = job.priceRace;
      job.errors = 0;
      job.priceRace = undefined;
      job.refusal = undefined;
      endTooLargeRun(job, rule);
      if (racing && rule.retryAfter) {
        const cleared = await update(rule, { retryAfter: undefined });
        if (!cleared) return;
        rule = cleared;
      }
      if (
        rule.message !== message ||
        !rule.inRangeSince ||
        rule.triggerSince ||
        rule.deferredReason
      ) {
        const written = await update(rule, {
          inRangeSince: rule.inRangeSince ?? stamp(),
          message,
          triggerSince: undefined,
          deferredReason: undefined,
        });
        if (!written) return;
      }
      return;
    }
    trace.outcome = "grid-rebalance";
    // The same holds as a follow move: a minute after the last operation
    // landed (or seconds after a refused send), the failure backoff, the
    // spacing of builds the price outran, and the global pause. The
    // owner's explicit request waits only for the first and the last: the
    // backoffs space the engine's own retries, not what he asks for.
    const holdUntil = followMoveHoldUntil(rule);
    if (holdUntil !== undefined && Date.now() < holdUntil) {
      trace.outcome = "cooldown";
      job.fallbackMs = Math.max(1000, holdUntil - Date.now() + 250);
      return;
    }
    if (spacedUntil !== undefined && Date.now() < spacedUntil) {
      trace.outcome = "small-trigger-spacing";
      trace.retryAt = new Date(spacedUntil).toISOString();
      const spaced = `${gridName(grid)}: o gatilho pede um rebalanceamento, mas com gatilho de 1% a 4% espero ${AUTO_GRID_SMALL_TRIGGER_SPACING_MS / 60_000} min entre um e outro, para não pagar taxas no vaivém do preço. Rebalanceia a partir das ${new Date(spacedUntil).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })} se o preço ainda pedir.`;
      if (rule.deferredReason !== spaced)
        await update(rule, { deferredReason: spaced, message: spaced });
      return;
    }
    if (!manual && Date.parse(rule.retryAfter || "") > Date.now()) {
      trace.outcome = "failure-backoff";
      trace.retryAt = rule.retryAfter;
      return;
    }
    if (!manual && job.priceRace && Date.now() < job.priceRace.retryAt) {
      trace.outcome = "price-retry-wait";
      job.fallbackMs = Math.max(1000, job.priceRace.retryAt - Date.now() + 250);
      return;
    }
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
    // The dollar world books this rebalance's network cost at the verified
    // SOL price when it lands: without one now the move is not even built
    // (never a default price, never a cost left out). Said as a deferral;
    // the owner's own request is told why it did not go.
    if (ruleQuote(rule) === "USDC" && (await verifiedSolUsd()) === undefined) {
      trace.outcome = "sol-usd-missing";
      trace.reason = SOL_USD_MISSING;
      noteRefusal("range-follow", "move-deferred", {
        rule: rule.id,
        position: rule.position,
        pool: rule.pool,
        message: SOL_USD_MISSING,
        check: "sol-usd",
        activeBin: snapshot.activeId,
      });
      if (manual) {
        endRebalanceNow(job, manual, SOL_USD_MISSING);
        return;
      }
      job.fallbackMs = Math.max(
        1000,
        Math.min(job.fallbackMs ?? 10000, SOL_USD_RETRY_MS),
      );
      if (rule.deferredReason !== SOL_USD_MISSING)
        await update(rule, {
          deferredReason: SOL_USD_MISSING,
          message: SOL_USD_MISSING,
        });
      return;
    }
    return { grid, manual, belowFloorExit, finishHalf };
  } finally {
    ctx.rule = rule;
  }
}

/** The Auto Grid rebalance in place: in blocks for a wide grid, otherwise
 * one operation built, its budget reserved, linked and sent. */
export async function gridRebalance(
  ctx: TickContext,
  { grid, manual, belowFloorExit, finishHalf }: GridRebalance,
  snapshot: FollowRead["snapshot"],
  priceSol: ReturnType<typeof binPrice>,
) {
  const { id, job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    if (wideGrid(rule)) {
      trace.step = "build";
      ctx.acting = true;
      ctx.building = true;
      ctx.moveKind = "grid-rebalance";
      const hooks: EpisodeHooks = {
        linked: (linked) => {
          rule = linked;
          ctx.building = false;
          if (manual) manual.sending = true;
        },
      };
      const started = await (manual
        ? withHistoryOrigin(manual.actor, () =>
            startGridEpisode(
              id,
              job,
              rule!,
              trace,
              {
                kind: "rebalance",
                reason: "manual",
                target: { minBin: rule!.minBin, maxBin: rule!.maxBin },
                manual,
              },
              hooks,
            ),
          )
        : startGridEpisode(
            id,
            job,
            rule,
            trace,
            {
              kind: "rebalance",
              reason: belowFloorExit ? "below-floor" : "trigger",
              target: { minBin: rule.minBin, maxBin: rule.maxBin },
            },
            hooks,
          ));
      ctx.building = false;
      if (manual) {
        if (job.rebalanceNow === manual) job.rebalanceNow = undefined;
        if (started.operation && !manual.settled) {
          manual.settled = true;
          manual.resolve(started.operation);
        }
        // No block went out: the owner is told why, never left waiting.
        else
          endRebalanceNow(
            job,
            manual,
            rebalanceNowEndText(
              trace,
              started.rule ?? { ...rule, message: "" },
            ),
          );
      }
      return;
    }
    const input = {
      action: "reshape" as const,
      pool: rule.pool,
      position: rule.position,
      followRuleId: rule.id,
      strategy: autoGridStrategy(grid.settings),
      reshapeMode: "full" as const,
      // The operation carries real bins (a SOL-TOKEN grid's rule is in the
      // mirrored view: grid-mirror.ts).
      ...realRange(rule, { minBin: rule.minBin, maxBin: rule.maxBin }),
      // Not an instruction tolerance for a reshape (pinned to the active
      // bin): a move of the price refuses it and it is built again.
      slippageBps: 100,
      priorityFeeLamports: rule.priorityFeeLamports,
      // The explicit request travels on the operation too: its rebuild
      // before signing asks the same question (execution.ts).
      ...(manual
        ? {
            rebalanceNow: true as const,
            rebalanceNowAt: manual.previewActive,
          }
        : {}),
      ...(belowFloorExit ? { belowFloorExit: true as const } : {}),
      ...(finishHalf ? { finishHalf: true as const } : {}),
    };
    const owner = rule.wallet;
    // What the owner asked for is attributed to him (history, logs):
    // the job's own tick runs outside any asking scope.
    const asked = <T>(work: () => T): T =>
      manual ? withHistoryOrigin(manual.actor, work) : work();
    trace.step = "build";
    ctx.acting = true;
    ctx.building = true;
    ctx.moveKind = "grid-rebalance";
    const op = await asked(() =>
      withRpcExecutionPriority(() => createGridRebalance(input, owner, trace)),
    );
    ctx.building = false;
    trace.operation = op.id;
    const bySides = op.input.reshapeMode === "sides";
    let budgetReservations: RangeFollowRule["budgetReservations"];
    let settledBudget: RangeFollowRule["budgetReservations"] =
      rule.budgetReservations;
    try {
      settledBudget = await settleFollowBudget(rule, (operationId) =>
        get<Operation>("operation", operationId, rule!.wallet),
      );
      budgetReservations = reserveFollowBudget(
        { ...rule, budgetReservations: settledBudget },
        op,
      );
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Orçamento indisponível.";
      await cancelOperation(op.id, rule.wallet);
      if (belowFloorExit) {
        // The follower's own redistribution under the floor is an extra the
        // owner never asked for: without room in the daily budget it is not
        // made (nothing signed or sent), this exit counts as handled and
        // the rule keeps running, never paused for it.
        trace.outcome = "below-floor-budget";
        trace.reason = reason;
        job.errors = 0;
        job.priceRace = undefined;
        job.refusal = undefined;
        const handled = await update(rule, {
          belowFloorDone: { minBin: rule.minBin, at: stamp() },
          message: `${gridName(grid)}: abaixo do piso, tudo em token. ${reason} A redistribuição na mesma faixa não foi feita (nada enviado); espera o preço voltar à faixa.`,
        });
        if (handled)
          followNotice(
            handled,
            "follow-failed",
            "Auto Grid: redistribuição abaixo do piso não feita",
            [
              reason,
              "Sem folga no orçamento diário: a redistribuição abaixo do piso não foi feita e a regra segue ativa. Tenta de novo só numa próxima saída pelo piso.",
            ],
            undefined,
            { level: "info", subject: `${rule.position}:floor-budget` },
          );
        return;
      }
      if (manual) {
        const lines =
          reason === FOLLOW_BUDGET_EXHAUSTED
            ? budgetShortLines(
                { ...rule, budgetReservations: settledBudget },
                op,
              )
            : [];
        trace.outcome = "rebalance-now-budget";
        endRebalanceNow(job, manual, [reason, ...lines.slice(0, 1)].join(" "));
        return;
      }
      await pauseRangeFollower(rule.wallet, rule.position, reason);
      followStopNotice(
        rule,
        followStopText(rule, reason, priceSol),
        reason === FOLLOW_BUDGET_EXHAUSTED
          ? budgetShortLines({ ...rule, budgetReservations: settledBudget }, op)
          : [],
      );
      return;
    }
    // An operation under the floor (the follower's own, or the owner's
    // request) handles this exit: marked now, with the link, so a failure,
    // a refusal or a release never builds another until the price has been
    // seen back inside the range.
    const underFloor = viewBin(rule, Number(op.details.activeId)) < rule.minBin;
    const reserved = await update(rule, {
      state: "moving",
      budgetReservations,
      triggerSince: undefined,
      deferredReason: undefined,
      pendingOperation: op.id,
      ...(underFloor
        ? { belowFloorDone: { minBin: rule.minBin, at: stamp() } }
        : {}),
      message: manual
        ? `${gridName(grid)} rebalanceando a posição inteira a pedido seu, ${bySides ? gridSidesWords(ruleQuote(rule)) : "em uma transação"}, sem swap. Aguardando confirmação.`
        : `${gridName(grid)} rebalanceando a posição inteira ${bySides ? gridSidesWords(ruleQuote(rule)) : "em uma transação"}, sem swap. Aguardando confirmação.`,
    });
    if (!reserved || jobs.get(id) !== job) {
      await stopUnsignedMove(reserved, op);
      return;
    }
    // Linked durably before signing, so a pause or a cancel blocks sends.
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
    await assertAutomationAllowed(owner);
    if (manual) await noteRebalanceNow(manual, rule, snapshot, op);
    trace.step = "execute";
    trace.outcome = "grid-rebalance-sent";
    if (manual) manual.sending = true;
    await asked(() =>
      withRpcExecutionPriority(() =>
        executeStoredOperation(op.id, owner, job.grant, reviewHash(op)),
      ),
    );
    if (manual) {
      // One request, one send: nothing is retried behind the owner's back
      // at a price he never saw. If the program refuses the send because
      // the price moved, he asks again and reads the new preview.
      if (job.rebalanceNow === manual) job.rebalanceNow = undefined;
      if (!manual.settled) {
        manual.settled = true;
        manual.resolve(op.id);
      }
    }
    job.errors = 0;
    job.priceRace = undefined;
    job.refusal = undefined;
    job.tooLarge = undefined;
    job.amountRaces = undefined;
    return;
  } finally {
    ctx.rule = rule;
  }
}
