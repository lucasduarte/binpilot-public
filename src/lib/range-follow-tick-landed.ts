/** tick: an operation of the rule landed (range-follow-tick.ts). */
import { ruleHeadroom } from "./headroom";
import { realRange, viewBin, viewRange } from "./grid-mirror";
import { ruleQuote } from "./quote";
import { contextFloor } from "./transaction-rpc";
import { appendAudit } from "./store";
import {
  FOLLOW_MIN_SHIFT_BINS,
  FOLLOW_SAME_LANDINGS_PAUSE,
  followTraceFields,
  holdsTokenX,
} from "./range-follow-policy";
import {
  AUTO_GRID_CYCLES_KEPT,
  autoGridDirectionAfter,
  gridName,
  closeCycle,
  type AutoGridState,
} from "./auto-grid-policy";
import Decimal from "decimal.js";
import {
  landedOpeningAdoptable,
  landedRangeMatches,
} from "./range-follow-policy";
import { headlineTitle } from "./grid-notice";
import { recordRebuild } from "./follow-rebuild-digest";
import {
  claimedFeesLines,
  claimedFeesOf,
  feeTokensOf,
  operationClaimedFeesWords,
  withClaimedFees,
} from "./claimed-fees";
import { noteMark, noteRefusal } from "./operation-log";
import type { Operation, RangeFollowRule } from "./types";
import {
  gridAfterRebuild,
  gridAfterReshape,
  gridObserved,
  gridPaid,
  gridStarted,
  landingCost,
} from "./range-follow-book";
import { gridBlockLanded } from "./range-follow-grid-episode";
import { readPosition, retryFailure } from "./range-follow";
import {
  GRID_BELOW_FLOOR_HEADLINE,
  SAME_PLACE_TITLE,
  followEvent,
  followNotice,
  gridRebalanceHeadline,
  gridRebuildHeadline,
  gridRebuildTelegram,
  noticeRange,
  gridWatchingMessage,
  watchingMessage,
} from "./range-follow-notices";
import {
  type FollowRead,
  FollowReadError,
  jobs,
  stamp,
  update,
} from "./range-follow-state";
import type { TickContext } from "./range-follow-tick-context";

/** The operation landed: read again (never older than its landing), and
 * the rule takes what landed. Undefined: the evaluation ends; otherwise the
 * read, which is this evaluation's observation. */
export async function landedOperation(
  ctx: TickContext,
  op: Operation,
): Promise<FollowRead | undefined> {
  const { id, job, woken, trace } = ctx;
  const rule = ctx.rule!;
  // Its operation landed: a run of refusals before it is over.
  job.tooLarge = undefined;
  job.amountRaces = undefined;
  trace.step = "landed-read";
  const chain = await readPosition(rule, woken);
  const { snapshot } = chain;
  // The operation is verified: its own read, at or after the slot of its
  // receipts, found the range where the move put it. A read from a node
  // still behind that slot shows the range from before the move: it
  // proves nothing (never "changed outside"), and the next read decides.
  const landingSlot = contextFloor(op);
  // In the rule's view (mirrored for a SOL-TOKEN Auto Grid: grid-mirror.ts);
  // the operation itself carries real bins.
  const planned = viewRange(rule, {
    minBin: op.input.minBin!,
    maxBin: op.input.maxBin!,
  });
  if (
    (landingSlot > 0 &&
      (!Number.isSafeInteger(chain.slot) || chain.slot! < landingSlot)) ||
    // No slot on record: the range the move left, seen again, is that
    // same lag (our verified move changed it).
    (rule.state === "moving" &&
      landingSlot <= 0 &&
      snapshot.minBin === rule.minBin &&
      snapshot.maxBin === rule.maxBin &&
      !landedRangeMatches(
        planned,
        snapshot,
        op.input.slippageBps,
        snapshot.binStep,
      ))
  ) {
    Object.assign(trace, {
      outcome: "landed-read-behind",
      slot: chain.slot,
      landingSlot,
    });
    throw new FollowReadError(
      new Error(
        `Leitura da posição anterior à confirmação do movimento (slot ${chain.slot ?? "?"} < ${landingSlot}).`,
      ),
      true,
    );
  }
  Object.assign(trace, followTraceFields(rule, snapshot), {
    step: "landed-check",
    outcome: "landed-check",
    slot: chain.slot,
    observedAt: new Date().toISOString(),
    plannedMinBin: op.input.minBin,
    plannedMaxBin: op.input.maxBin,
    plannedActiveBin: op.details.activeId,
    toleranceBps: op.input.slippageBps,
  });
  if (jobs.get(id) !== job) return;
  if (rule.state === "moving" && rule.grid && op.input.gridBlock) {
    // A block of a wide grid's rebalance landed (auto-grid-blocks.ts):
    // the episode records it; its last block lands the rebalance.
    const landed = await gridBlockLanded(job, rule, op, chain, trace);
    if (!landed) return;
    ctx.rule = landed;
  } else if (
    rule.state === "moving" &&
    rule.grid &&
    op.input.action === "reshape"
  ) {
    if (!(await gridRebalanceLanded(ctx, op, chain))) return;
  } else {
    if (!(await moveLanded(ctx, op, chain, planned, landingSlot))) return;
  }
  return chain;
}

/** An Auto Grid rebalance landed (the same range, redistributed). Undefined:
 * the evaluation ends. */
async function gridRebalanceLanded(
  ctx: TickContext,
  op: Operation,
  chain: FollowRead,
): Promise<true | undefined> {
  const { job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    const { snapshot } = chain;
    // An Auto Grid rebalance landed: the same range, the whole position
    // redistributed. Its active bin is the trigger's new reference; the
    // SOL the liquidity becomes above the range is the follower's new
    // baseline (a round trip through the bins keeps it until the next).
    const lastBin = Number(op.details.activeId);
    const builtBin = Number.isSafeInteger(lastBin)
      ? viewBin(rule, lastBin)
      : snapshot.activeId;
    // The owner's "Rebalancear agora", or the follower's own exit below
    // the floor, with the price under it: the same range, only the token
    // spread again. A price outside the range is no reference for the
    // trigger, which stays where it was.
    const belowFloor =
      (op.input.rebalanceNow === true || op.input.belowFloorExit === true) &&
      builtBin < rule.minBin;
    const landedBin = belowFloor ? rule.grid!.lastBin : builtBin;
    const direction = belowFloor
      ? rule.grid!.lastDirection
      : autoGridDirectionAfter(
          rule.grid!.settings,
          rule.grid!.lastBin,
          landedBin,
          rule.grid!.lastDirection,
        );
    // The network cost of this rebalance goes into the book in the rule's
    // own unit; the dollar world needs the verified SOL price for it.
    const cost = await landingCost(job, rule, op, trace);
    if (!cost) return;
    const { lastDirection: _previousDirection, ...reshaped } = gridAfterReshape(
      rule.grid!,
      op,
      snapshot,
      rule,
    );
    void _previousDirection;
    const grid = gridPaid(
      {
        ...reshaped,
        lastBin: landedBin,
        ...(direction ? { lastDirection: direction } : {}),
        lastRebalanceAt: stamp(),
        rebalances: rule.grid!.rebalances + 1,
      },
      op,
      ruleQuote(rule),
      cost.solUsd,
    );
    job.clock = undefined;
    const rebalanced = await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      amountY: chain.exitAmountY(),
      inRangeSince: rule.inRangeSince ?? stamp(),
      refusedSends: undefined,
      refusedAt: undefined,
      unlandedRun: undefined,
      halfRebalance: undefined,
      failures: 0,
      retryAfter: undefined,
      lastMoveAt: stamp(),
      triggerSince: undefined,
      deferredReason: undefined,
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
      grid,
      // A real movement landed (a trigger of the fall or of the rise,
      // the owner's rebalance inside the range): it rearms the
      // redistribution under the floor. The one under the floor keeps
      // its own mark; the price coming back in and out does not clear it.
      ...(belowFloor ? {} : { belowFloorDone: undefined }),
      message: gridWatchingMessage(
        {
          ...rule,
          grid,
          ...(belowFloor ? {} : { belowFloorDone: undefined }),
        },
        snapshot,
      ),
    });
    if (!rebalanced) return;
    const referenceBefore = rule.grid!.lastBin;
    rule = rebalanced;
    if (op.input.rebalanceNow) {
      noteMark(
        "rebalance-now-landed",
        {
          reason: "rebalance-now",
          // Under the floor the reference is the same one, said as such
          // (no change of reference is recorded).
          ...(belowFloor
            ? {
                belowFloor: true,
                referenceBin: { unchanged: grid.lastBin },
              }
            : {
                referenceBin: { from: referenceBefore, to: grid.lastBin },
              }),
          rebalances: grid.rebalances,
        },
        op,
      );
    } else if (op.input.belowFloorExit) {
      noteMark(
        "below-floor-redistribution-landed",
        {
          reason: "below-floor-exit",
          belowFloor: true,
          referenceBin: { unchanged: grid.lastBin },
          rebalances: grid.rebalances,
        },
        op,
      );
    }
    const headline = belowFloor
      ? GRID_BELOW_FLOOR_HEADLINE
      : gridRebalanceHeadline(rule, chain, referenceBefore, grid.lastBin, {
          manual: op.input.rebalanceNow === true,
          finishing: op.input.finishHalf === true,
        });
    followNotice(
      rule,
      "follow-moved",
      headlineTitle(gridName(grid), headline),
      [],
      [...op.steps].reverse().find((step) => step.signature)?.signature,
      {
        subject: `${rule.position}:grid:${grid.rebalances}`,
        headline,
        move: "end",
      },
    );
    job.wakeBand = undefined;
    return true;
  } finally {
    ctx.rule = rule;
  }
}

/** An opening or a reposition landed (a follower's move, a grid's rebuild
 * above its top). Undefined: the evaluation ends. */
async function moveLanded(
  ctx: TickContext,
  op: Operation,
  chain: FollowRead,
  planned: { minBin: number; maxBin: number },
  landingSlot: number,
): Promise<true | undefined> {
  const { job, trace } = ctx;
  let rule: RangeFollowRule | null = ctx.rule!;
  try {
    const { snapshot } = chain;
    // Only when arming: a move is one transaction and keeps its width.
    const adopted =
      rule.state === "arming" &&
      !landedRangeMatches(
        planned,
        snapshot,
        op.input.slippageBps,
        snapshot.binStep,
      ) &&
      landedOpeningAdoptable(planned, snapshot, op.input.slippageBps);
    trace.adoptedLandedRange = adopted;
    if (adopted)
      // The follower now follows a range other than the reviewed one.
      await appendAudit({
        wallet: rule.wallet,
        category: "automation",
        level: "warning",
        position: rule.position,
        operation: op.id,
        message:
          "Acompanhamento: faixa da abertura adotada como ficou na rede.",
        data: {
          planned,
          landed: { minBin: snapshot.minBin, maxBin: snapshot.maxBin },
          activeBin: snapshot.activeId,
          toleranceBps: op.input.slippageBps,
        },
      }).catch(() => undefined);
    if (
      !adopted &&
      !landedRangeMatches(
        planned,
        snapshot,
        op.input.slippageBps,
        snapshot.binStep,
      )
    ) {
      // The values compared, for the timeline (never throws).
      noteRefusal("range-follow", "landed-range-outside-plan", {
        rule: rule.id,
        position: rule.position,
        pool: rule.pool,
        operation: op.id,
        expected: planned,
        read: { minBin: snapshot.minBin, maxBin: snapshot.maxBin },
        tolerance: {
          slippageBps: op.input.slippageBps,
          binStep: snapshot.binStep,
        },
        activeBin: snapshot.activeId,
        state: rule.state,
        slot: chain.slot,
        landingSlot,
      });
      if (rule.state !== "moving")
        throw new Error("A faixa mudou fora do acompanhamento.");
      // Our move landed (its receipt and its verification say so) and
      // this read, not older than that landing, shows yet another range:
      // something else changed the position after the move. Said as it is,
      // never as a move that failed.
      await retryFailure(
        job,
        rule,
        `O movimento confirmou, mas a leitura atual mostra outra faixa (bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin}). Conferindo novamente antes de mover.`,
      );
      trace.outcome = "changed-after-landing";
      return;
    }
    const moved = rule.state === "moving";
    // The price fell back while the move was sent (within its tolerance)
    // and the range was rebuilt on the bins it already had: paid, but
    // nothing moved. Not one of the allowed moves, and not told as one.
    const samePlace =
      moved &&
      snapshot.minBin === rule.minBin &&
      snapshot.maxBin === rule.maxBin;
    trace.landedSamePlace = samePlace || undefined;
    // Modo expander: this move widened the range (same-width landing
    // checks above hold: the planned width is the wider one).
    const expanded = moved && op.details.expand === true;
    if (expanded) trace.expanded = true;
    const landed = {
      minBin: snapshot.minBin,
      maxBin: snapshot.maxBin,
      // Rebalance-endpoint bins are relative to the active bin at landing:
      // a same-width shift is exactly how far the active bin moved.
      // An adopted opening changed width at the bottom: its top edge tells
      // how far the active bin had moved for the groups nearest the price.
      // In the rule's view (planned is too).
      anchor: adopted
        ? viewBin(rule, Number(op.details.activeId)) +
          snapshot.maxBin -
          planned.maxBin
        : viewBin(rule, Number(op.details.activeId)) +
          snapshot.minBin -
          planned.minBin,
      // The range was just placed, whatever triggered it (percent or
      // time): the time trigger's clock starts over.
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
    };
    job.clock = undefined;
    // Auto Grid: the opening starts the book and the first cycle; a
    // rebuild above the top closes a cycle (all SOL then) and starts the
    // next one with what it ended with.
    let gridLanded: AutoGridState | undefined;
    let cycleGain: string | undefined;
    // The first cycle of a grid switched on above its range that never
    // held token (no purchase, no rebalance): its rebuild sold nothing,
    // and its notice says so.
    const soldNothing =
      !!rule.grid?.activatedAt &&
      rule.grid.cycles === 0 &&
      rule.grid.rebalances === 0 &&
      new Decimal(rule.grid.book.tokens || "0").isZero() &&
      new Decimal(rule.grid.book.cost || "0").isZero() &&
      new Decimal(rule.grid.book.realized || "0").isZero();
    if (rule.grid) {
      const anchor = landed.anchor;
      // The network cost of this operation goes into the book in the
      // rule's own unit (the dollar world: at the verified SOL price).
      const cost = await landingCost(job, rule, op, trace);
      if (!cost) return;
      const quote = ruleQuote(rule);
      if (rule.state === "arming")
        gridLanded = gridPaid(
          {
            ...gridStarted(rule.grid, chain.exitAmountY(), snapshot),
            lastBin: anchor,
            decimalsX: chain.tokenX.decimals,
          },
          op,
          quote,
          cost.solUsd,
        );
      else if (moved && !samePlace) {
        const before = gridObserved(rule.grid, "0", rule.amountY);
        const closed = closeCycle(before.cycle, rule.amountY, stamp());
        cycleGain = closed.gain;
        // A rebuild above the top is not an in-range rebalance: the
        // hysteresis starts over from the new range (no direction).
        const { lastDirection: _rebuiltDirection, ...rebuilt } =
          gridAfterRebuild(before, chain.exitAmountY(), snapshot);
        void _rebuiltDirection;
        gridLanded = gridPaid(
          {
            ...rebuilt,
            lastBin: anchor,
            cycle: { ...closed.next, startSol: chain.exitAmountY() },
            cycles: before.cycles + 1,
            cyclesGain: new Decimal(before.cyclesGain ?? "0")
              .plus(closed.gain)
              .toFixed(0),
            closedCycles: [...before.closedCycles, closed.closed].slice(
              -AUTO_GRID_CYCLES_KEPT,
            ),
          },
          op,
          quote,
          cost.solUsd,
        );
      } else gridLanded = gridPaid(rule.grid, op, quote, cost.solUsd);
    }
    rule = await update(rule, {
      state: "watching",
      ...landed,
      ...(gridLanded ? { grid: gridLanded } : {}),
      // The width the follower keeps from now on is the one on chain
      // (an adopted opening; an expansion of the modo expander).
      ...(adopted || (moved && expanded)
        ? { width: snapshot.maxBin - snapshot.minBin + 1 }
        : {}),
      // Landed with the price already in the range (the pool bought
      // token in the meantime): the baseline is the SOL the liquidity
      // becomes above the range, as armedBaseline does, so the exit
      // above is not taken for an outside change. SOL only below the
      // price: the SOL read. A plain follower's time in the range starts
      // in its farming branch, right after, which tells the owner it
      // entered the range; an Auto Grid's here (it has its own branch).
      ...(snapshot.activeId <= snapshot.maxBin || holdsTokenX(snapshot.amountX)
        ? {
            amountY: chain.exitAmountY(),
            inRangeSince: rule.grid ? stamp() : undefined,
          }
        : { amountY: snapshot.amountY, inRangeSince: undefined }),
      pendingOperation: undefined,
      // A move landed: the run of sends refused by the price is over.
      ...(moved
        ? {
            refusedSends: undefined,
            refusedAt: undefined,
            unlandedRun: undefined,
            halfRebalance: undefined,
          }
        : {}),
      // The range was rebuilt (a real movement): the redistribution
      // under the floor is armed again for the new range.
      ...(moved && !samePlace ? { belowFloorDone: undefined } : {}),
      moves: rule.moves + (moved && !samePlace ? 1 : 0),
      // In a row: the next move needs the price one bin further
      // (followNeededOutBins), and a third one pauses, below.
      sameLandings: samePlace
        ? (rule.sameLandings ?? 0) + 1
        : moved
          ? undefined
          : rule.sameLandings,
      failures: 0,
      retryAfter: undefined,
      lastMoveAt: rule.state === "moving" ? stamp() : rule.lastMoveAt,
      message:
        // Room above the price: it lands with the price inside the range.
        gridLanded && ruleHeadroom(rule) && snapshot.activeId <= snapshot.maxBin
          ? gridWatchingMessage(
              { ...rule, ...landed, grid: gridLanded },
              snapshot,
            )
          : watchingMessage(
              {
                ...rule,
                ...landed,
                sameLandings: samePlace
                  ? (rule.sameLandings ?? 0) + 1
                  : moved
                    ? undefined
                    : rule.sameLandings,
              },
              snapshot.binStep,
            ),
    });
    if (!rule) return;
    // A backstop that needs neither the budget nor the deadline: with the
    // extra bin asked after the first one, a second cannot happen by the
    // tolerance alone; if it does, three in a row delay the next move.
    if (samePlace && (rule.sameLandings ?? 0) >= FOLLOW_SAME_LANDINGS_PAUSE) {
      const delayed = await update(rule, {
        retryAfter: new Date(Date.now() + 300_000).toISOString(),
        message:
          "Os movimentos ficaram nos mesmos bins. Monitoramento ativo; aguardando 5 minutos e um novo avanço do preço antes de tentar mover.",
      });
      if (delayed)
        followNotice(
          rule,
          "follow-failed",
          "Acompanhamento ativo: movimento adiado",
          [delayed.message!],
          undefined,
          {
            level: "warning",
            subject: `${rule.position}:same:${op.id}`,
            // It waits and goes on by itself.
            move: "end",
            quiet: true,
          },
        );
      return;
    }
    // Told once per episode (the first of a row).
    if (samePlace && rule.sameLandings === 1)
      followNotice(
        rule,
        "follow-failed",
        SAME_PLACE_TITLE,
        [
          `O preço recuou enquanto o movimento era enviado e a faixa foi refeita nos mesmos bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin} (bin ativo ${viewBin(rule, snapshot.activeId)}).`,
          `A rede cobrou as taxas, mas este movimento não conta no limite de movimentos. O próximo só sai com o topo da faixa nova pelo menos ${FOLLOW_MIN_SHIFT_BINS} bins acima do atual, para não cair de novo no mesmo lugar. Segue acompanhando; não precisa fazer nada.`,
          ...claimedFeesLines(op),
        ],
        [...op.steps].reverse().find((step) => step.signature)?.signature,
        {
          level: "warning",
          subject: `${rule.position}:same:${op.id}`,
          move: "end",
          quiet: true,
        },
      );
    else if (moved && !samePlace && rule.grid) {
      // At most one message an hour per position (follow-rebuild-
      // digest.ts): the first after a quiet hour now, the rest in one
      // summary when the hour ends.
      const signature = [...op.steps]
        .reverse()
        .find((step) => step.signature)?.signature;
      const rebuildHeadline = withClaimedFees(
        gridRebuildHeadline(rule, cycleGain, soldNothing),
        operationClaimedFeesWords(op),
      );
      const fees = claimedFeesOf(op),
        feeTokens = feeTokensOf(op);
      recordRebuild(
        {
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          // Dollar world only: the digest's gains are then USDC.
          ...(ruleQuote(rule) === "USDC" ? { quote: "USDC" as const } : {}),
        },
        {
          cycle: rule.grid.cycles,
          ...(cycleGain !== undefined ? { gain: cycleGain } : {}),
          minBin: snapshot.minBin,
          maxBin: snapshot.maxBin,
          activeId: snapshot.activeId,
          ...(signature ? { signature } : {}),
          ...(fees && feeTokens ? { fees, feeTokens } : {}),
        },
        followEvent(
          rule,
          "follow-moved",
          headlineTitle(gridName(rule.grid), rebuildHeadline),
          [],
          signature,
          {
            ...gridRebuildTelegram(
              rule,
              cycleGain,
              soldNothing,
              operationClaimedFeesWords(op),
            ),
            rangeNow: noticeRange(chain),
            move: "end",
          },
        ),
      );
    } else if (moved && !samePlace)
      followNotice(
        rule,
        "follow-moved",
        expanded
          ? "Acompanhamento alargou a faixa (modo expander)"
          : "Acompanhamento moveu a faixa",
        [
          expanded
            ? `Faixa alargada até perto do preço, mantendo o piso: bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin} (${snapshot.maxBin - snapshot.minBin + 1} bins, bin ativo ${viewBin(rule, snapshot.activeId)}).`
            : `Nova faixa: bins ${realRange(rule, snapshot).minBin}–${realRange(rule, snapshot).maxBin} (bin ativo ${viewBin(rule, snapshot.activeId)}).`,
          `Movimento ${rule.moves - (rule.movesAtActivation || 0)} de ${rule.limits?.maxMoves ?? "—"}.`,
          ...claimedFeesLines(op),
        ],
        [...op.steps].reverse().find((step) => step.signature)?.signature,
        {
          headline: {
            emoji: "📈",
            text: expanded
              ? "faixa alargada até perto do preço"
              : "faixa movida, acompanhando o preço",
          },
          fold: claimedFeesLines(op),
          rangeNow: noticeRange(chain),
          move: "end",
        },
      );
    job.wakeBand = undefined;
    return true;
  } finally {
    ctx.rule = rule;
  }
}
