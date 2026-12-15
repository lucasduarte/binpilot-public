import { realRange, type SolSide } from "./grid-mirror";
import { ruleQuote } from "./quote";
import { get, replace } from "./store";
import { assertVaultUnlocked } from "./server-wallet";
import { landedAfterCancel } from "./execution";
import { cancelOperation } from "./operation-recovery";
import { assertRuleQuoteOnly } from "./follow-rebalance";
import { holdsTokenX } from "./range-follow-policy";
import { episodeAfterUnlanded } from "./auto-grid-episode";
import {
  episodeResumed,
  gridName,
  type AutoGridEpisode,
} from "./auto-grid-policy";
import Decimal from "decimal.js";
import { assertAutomationAllowed } from "./automation-safety";
import { operationNeverSigned } from "./operation-state";
import { followQuoteRefusal } from "./range-follow-access";
import type { Operation, RangeFollowRule } from "./types";
import {
  costPrice,
  dollarGridAfterOwnerChanges,
  gridPaid,
  manualChangeSince,
} from "./range-follow-book";
import {
  assertRuleWorld,
  attach,
  readPosition,
  settlePending,
} from "./range-follow";
import {
  GAP_CHANGED_TITLE,
  episodeMessage,
  followNotice,
  gridWatchingMessage,
  sendLanded,
  stateMessage,
  watchingMessage,
} from "./range-follow-notices";
import { idFor, jobs, stamp } from "./range-follow-state";

/** A rebalance in blocks under way (auto-grid-blocks.ts) explains the
 * position's range: a rebuild moves the range block by block, so the
 * position may sit between the range it left and the one it builds. */
const episodeRangeBetween = (
  episode: AutoGridEpisode | undefined,
  /** The position in the rule's view (mirrored for a SOL-TOKEN grid). */
  view: { minBin: number; maxBin: number },
  side?: SolSide,
) => {
  if (!episode) return false;
  // The episode's ranges are real bins.
  const s = realRange(side, view);
  return (
    s.minBin >= Math.min(episode.fromRange.minBin, episode.range.minBin) &&
    s.maxBin <= Math.max(episode.fromRange.maxBin, episode.range.maxBin)
  );
};
/** "Retomar" of a paused Auto Grid, its book and cycles kept. What it was
 * waiting for is settled first (a signature that can still land refuses):
 * an operation of its own that landed is taken by the job as it lands (the
 * rule goes back to "moving"); an opening never seen landing is waited for
 * again ("arming"); otherwise the position is read again and the rule
 * watches it as it is now. */
export async function resumeAutoGrid(
  wallet: string,
  grant: string,
  position: string,
) {
  assertVaultUnlocked(grant, wallet);
  await assertAutomationAllowed(wallet);
  const id = idFor(wallet, position);
  const rule = await get<RangeFollowRule>("range-follow", id, wallet);
  if (!rule?.grid || rule.endedAt)
    throw new Error("Esta posição não tem Auto Grid.");
  if (rule.state !== "paused")
    throw new Error(`O ${gridName(rule.grid)} desta posição não está pausado.`);
  // Its world must allow it before anything is settled or attached.
  await assertRuleWorld(rule);
  if (jobs.has(id))
    throw new Error(`O ${gridName(rule.grid)} já está sendo retomado.`);
  await settlePending(rule);
  const pending = rule.pendingOperation
    ? await get<Operation>("operation", rule.pendingOperation, wallet)
    : null;
  // Its own operation landed during the pause, also one the pause cancelled
  // with its signature already out (a cancelled one is completed only once
  // its landing is verified; every signature is final, settlePending): the
  // job takes it as it lands, so the grid books it (its new range, its bin)
  // instead of finding the range changed or rebalancing the same bin again.
  // Cancelled with every step confirmed, its landing not judged yet (the
  // read that proves it failed: reconcile asks again): neither booked nor
  // released until it is.
  const unjudged =
    !!pending?.cancelledAt &&
    landedAfterCancel(pending) &&
    pending.status !== "completed" &&
    pending.details.landedUnverifiedAt === undefined;
  if (
    pending &&
    ((pending.status === "completed" && !pending.verified) || unjudged)
  )
    throw new Error(
      "A operação do Auto Grid confirmou e ainda está sendo conferida. Tente retomar em alguns segundos.",
    );
  const {
    pausedBy: _pausedBy,
    refusedSends: _refusedSends,
    refusedAt: _refusedAt,
    unlandedRun: _unlandedRun,
    outMs: _outMs,
    outSeenAt: _outSeenAt,
    outBackSince: _outBackSince,
    // Turned on again by the owner: the redistribution under the floor is
    // armed again, unless its own operation was signed and landed during the
    // pause (below): that landing keeps the mark it was linked with. One
    // cancelled before anything of it was signed never happened, so the mark
    // does not stay behind for it.
    belowFloorDone: _belowFloorDone,
    ...unmarkedRule
  } = rule;
  void _belowFloorDone;
  const marked =
    pending &&
    rule.belowFloorDone &&
    pending.status === "completed" &&
    pending.verified &&
    !operationNeverSigned(pending)
      ? { ...unmarkedRule, belowFloorDone: rule.belowFloorDone }
      : unmarkedRule;
  // An add or a withdrawal of the owner while it was paused: the average
  // cost is no longer known.
  // The pause itself; a pause written elsewhere (the send gate's budget)
  // left none: from the last rebalance or cycle, earlier.
  const pausedSince = Date.parse(
    rule.grid.pausedAt ??
      rule.grid.lastRebalanceAt ??
      rule.grid.cycle.startedAt,
  );
  const unmarked: RangeFollowRule =
    ruleQuote(rule) === "USDC"
      ? // Dollar world: his whole USDC adds are capital placed, not a break
        // of the book (dollarGridAfterOwnerChanges).
        {
          ...marked,
          grid: await dollarGridAfterOwnerChanges(rule, pausedSince),
        }
      : !rule.grid.bookStoppedAt &&
          (await manualChangeSince(wallet, position, pausedSince))
        ? { ...marked, grid: { ...rule.grid, bookStoppedAt: stamp() } }
        : marked;
  // An episode under way that the owner's add or withdrawal changed during
  // the pause: its next plan anchors again with what the position holds now
  // plus the transit, never the totals of before.
  const reanchor =
    !!rule.grid.episode &&
    (await manualChangeSince(wallet, position, pausedSince));
  let next: RangeFollowRule;
  if (pending && pending.status === "completed" && pending.verified)
    next = {
      ...unmarked,
      // A block of an episode that landed during the pause: the episode
      // gets its new allowance too (its clocks from now).
      ...(unmarked.grid?.episode
        ? {
            grid: {
              ...unmarked.grid,
              episode: {
                ...episodeResumed(unmarked.grid.episode),
                // Planned again after the landing only if the owner changed
                // the position meanwhile.
                ...(reanchor
                  ? { reanchor: true as const }
                  : { replan: undefined }),
              },
            },
          }
        : {}),
      state: "moving",
      message:
        "Retomado: registrando a operação do Auto Grid que confirmou durante a pausa.",
    };
  else if (
    rule.openingOperation &&
    rule.amountY === "0" &&
    rule.moves === 0 &&
    rule.grid.rebalances === 0 &&
    rule.grid.book.sol === "0"
  )
    next = {
      ...unmarked,
      state: "arming",
      pendingOperation: undefined,
      message: "Aguardando confirmação de todo o depósito inicial.",
    };
  else {
    // What that operation paid (a side that landed, a send refused or
    // failed while the grid was paused) goes into the book as it is
    // released, the dollar world at the verified SOL price.
    const cost =
      pending && pending.status !== "completed"
        ? await costPrice(rule, pending)
        : {};
    if ("missing" in cost)
      throw new Error(
        `Preço do SOL em dólar indisponível para registrar a taxa da última operação do ${gridName(rule.grid)}. Tente retomar em instantes.`,
      );
    // Proven unable to land (settlePending): released for good.
    if (pending && pending.status !== "completed" && !pending.cancelledAt)
      await cancelOperation(pending.id, wallet);
    const chain = await readPosition(rule);
    const s = chain.snapshot;
    const episode = rule.grid.episode;
    const between = episodeRangeBetween(episode, s, rule);
    if ((s.minBin !== rule.minBin || s.maxBin !== rule.maxBin) && !between)
      throw new Error(
        `A faixa da posição mudou fora do ${gridName(rule.grid)}. Encerre o ${gridName(rule.grid)}; ele não retoma numa faixa que não é a dele.`,
      );
    if (!new Decimal(s.amountY).gt(0) && !holdsTokenX(s.amountX))
      throw new Error(
        `A posição está sem liquidez: não há o que o ${gridName(rule.grid)} rebalancear. Encerre o ${gridName(rule.grid)}.`,
      );
    const farming = s.activeId <= s.maxBin || holdsTokenX(s.amountX);
    // Retomar finishes the episode first, with a new allowance of its caps,
    // planned again at the price of now; a block that did not land during
    // the pause is to do again.
    const resumedEpisode = episode
      ? (() => {
          const block = pending?.input.gridBlock;
          const released =
            block &&
            pending &&
            pending.status !== "completed" &&
            block.episode === episode.id &&
            episode.steps[block.step]?.operation === pending.id
              ? episodeAfterUnlanded(episode, block.step, sendLanded(pending))
              : episode;
          return {
            ...episodeResumed(released),
            ...(reanchor ? { reanchor: true as const } : {}),
          };
        })()
      : undefined;
    const paidGrid =
      pending && pending.status !== "completed" && unmarked.grid
        ? gridPaid(unmarked.grid, pending, ruleQuote(rule), cost.solUsd)
        : unmarked.grid;
    next = {
      ...unmarked,
      ...(paidGrid
        ? {
            grid: resumedEpisode
              ? { ...paidGrid, episode: resumedEpisode }
              : paidGrid,
          }
        : {}),
      state: "watching",
      pendingOperation: undefined,
      amountY: farming ? chain.exitAmountY() : s.amountY,
      inRangeSince: farming ? (rule.inRangeSince ?? stamp()) : undefined,
      triggerSince: undefined,
      deferredReason: undefined,
      failures: 0,
      retryAfter: undefined,
      message: "",
    };
    next.message = next.grid?.episode
      ? episodeMessage(next, next.grid.episode)
      : farming
        ? gridWatchingMessage(next, s)
        : watchingMessage(next, s.binStep);
  }
  next.updatedAt = stamp();
  assertVaultUnlocked(grant, wallet);
  if (!(await replace("range-follow", id, wallet, rule, next)))
    throw new Error(
      `O ${gridName(rule.grid)} mudou. Atualize e tente novamente.`,
    );
  attach(next, grant);
  return next;
}

/** A manual operation that kept the position open completed: watch again,
 * only while the rule is still exactly the pause its plan wrote. A claim
 * leaves the liquidity as it was; anything else (reshape, add, remove, manual
 * move) re-baselines from the position as it is now, like enabling it.
 * Throws on a failed chain read (the caller retries). */
export async function resumeFollowerAfterManualOperation(
  paused: RangeFollowRule,
  action: Operation["input"]["action"],
): Promise<
  { state: "resumed" | "changed" } | { state: "kept"; reason: string }
> {
  const current = await get<RangeFollowRule>(
    "range-follow",
    paused.id,
    paused.wallet,
  );
  if (!current || JSON.stringify(current) !== JSON.stringify(paused))
    return { state: "changed" };
  // A rule whose world forbids it (a mismatch, the dollar world off) stays
  // paused, with the reason.
  const worldRefusal = followQuoteRefusal(current);
  if (worldRefusal) return { state: "kept", reason: worldRefusal.reason };
  let next: RangeFollowRule;
  if (current.grid && action !== "claim") {
    // An Auto Grid after an add or a withdrawal of the owner: the same
    // range (or, in the middle of a rebuild in blocks, one between the range
    // it leaves and the one it builds: Retomar's rule), else it stays
    // paused; its baseline from the position as it is, and the average cost
    // no longer known (the book stops).
    const chain = await readPosition(current);
    const s = chain.snapshot;
    if (
      (s.minBin !== current.minBin || s.maxBin !== current.maxBin) &&
      !episodeRangeBetween(current.grid.episode, s, current)
    )
      return {
        state: "kept",
        reason: `A faixa da posição mudou: o ${gridName(current.grid)} não retoma numa faixa que não é a dele.`,
      };
    if (!new Decimal(s.amountY).gt(0) && !holdsTokenX(s.amountX))
      return {
        state: "kept",
        reason: `A posição ficou sem liquidez: o ${gridName(current.grid)} fica pausado. Encerre-o quando quiser.`,
      };
    const farming = s.activeId <= s.maxBin || holdsTokenX(s.amountX);
    next = {
      ...current,
      state: "watching",
      amountY: farming ? chain.exitAmountY() : s.amountY,
      inRangeSince: farming ? (current.inRangeSince ?? stamp()) : undefined,
      triggerSince: undefined,
      deferredReason: undefined,
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
      failures: 0,
      grid:
        ruleQuote(current) === "USDC"
          ? // Dollar world: the add is capital placed (the book goes on);
            // any other change stops it (dollarGridAfterOwnerChanges).
            await dollarGridAfterOwnerChanges(
              current,
              Date.parse(
                current.grid.pausedAt ??
                  current.grid.lastRebalanceAt ??
                  current.grid.cycle.startedAt,
              ),
              action,
            )
          : current.grid.bookStoppedAt
            ? current.grid
            : { ...current.grid, bookStoppedAt: stamp() },
      message: "",
    };
    // The block of the episode that the manual pause found linked, judged
    // as Retomar judges it: settled first (a signature that can still land
    // throws, retried later); landed and still being checked, it waits;
    // landed and verified, it stays linked (the job takes it as it lands);
    // proven unable to land, it is cancelled for good (its budget
    // reservation settles), its step is to do again and what it paid goes
    // into the book.
    const episode = next.grid?.episode;
    const linked =
      episode && current.pendingOperation
        ? episode.steps.find(
            (step) => step.operation === current.pendingOperation,
          )
        : undefined;
    if (episode && linked && next.grid) {
      await settlePending(current);
      const pending = await get<Operation>(
        "operation",
        current.pendingOperation!,
        current.wallet,
      );
      const block = pending?.input.gridBlock;
      const unjudged =
        !!pending?.cancelledAt &&
        landedAfterCancel(pending) &&
        pending.status !== "completed" &&
        pending.details.landedUnverifiedAt === undefined;
      if (
        pending &&
        ((pending.status === "completed" && !pending.verified) || unjudged)
      )
        throw new Error(
          `A operação do ${gridName(current.grid)} confirmou e ainda está sendo conferida. Tento de novo em instantes.`,
        );
      if (
        pending &&
        block &&
        pending.status !== "completed" &&
        block.episode === episode.id
      ) {
        const cost = await costPrice(current, pending);
        if ("missing" in cost)
          throw new Error(
            `Preço do SOL em dólar indisponível para registrar a taxa da última operação do ${gridName(current.grid)}.`,
          );
        if (!pending.cancelledAt)
          await cancelOperation(pending.id, current.wallet);
        next.grid = {
          ...gridPaid(next.grid, pending, ruleQuote(current), cost.solUsd),
          episode: episodeAfterUnlanded(
            episode,
            episode.steps.indexOf(linked),
            sendLanded(pending),
          ),
        };
        next.pendingOperation = undefined;
      }
    }
    // An episode under way: the owner changed the position, so it is planned
    // again from it, with a new allowance of its caps, anchored again at the
    // price of then with what the position holds now plus the transit (the
    // target of before would spread the totals of before).
    if (next.grid?.episode)
      next.grid = {
        ...next.grid,
        episode: { ...episodeResumed(next.grid.episode), reanchor: true },
      };
    next.message = next.grid?.episode
      ? episodeMessage(next, next.grid.episode)
      : farming
        ? gridWatchingMessage(next, s)
        : watchingMessage(next, s.binStep);
  } else if (action === "claim") {
    next = {
      ...current,
      state: "watching",
      triggerSince: undefined,
      deferredReason: undefined,
      // Not watched while it was paused for the claim.
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
    };
    next.message = stateMessage(next);
  } else {
    const chain = await readPosition(current);
    const s = chain.snapshot;
    try {
      assertRuleQuoteOnly(current, s, chain.tokenY.mint);
    } catch (error) {
      return {
        state: "kept",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    next = {
      ...current,
      state: "watching",
      width: s.maxBin - s.minBin + 1,
      // The distance the position shows now, as before, but never wider
      // than the one the rule keeps: an operation made while the price was
      // far from the range does not undo a closer distance chosen for it.
      gap: Math.min(
        s.activeId - s.maxBin,
        Number.isSafeInteger(current.gap) && current.gap >= 1
          ? current.gap
          : Infinity,
      ),
      anchor: s.activeId,
      minBin: s.minBin,
      maxBin: s.maxBin,
      amountY: s.amountY,
      inRangeSince: undefined,
      triggerSince: undefined,
      deferredReason: undefined,
      outMs: undefined,
      outSeenAt: undefined,
      outBackSince: undefined,
      failures: 0,
      message: "",
    };
    next.message = watchingMessage(next, s.binStep);
  }
  next.updatedAt = stamp();
  if (
    !(await replace("range-follow", current.id, current.wallet, current, next))
  )
    return { state: "changed" };
  // The distance the rule keeps is the owner's choice: when an operation
  // of his changes it, he is told, with where to change it back.
  if (action !== "claim" && next.gap !== current.gap)
    followNotice(
      next,
      "follow-failed",
      GAP_CHANGED_TITLE,
      [
        `Depois da sua operação a faixa ficou a ${next.gap} bin${next.gap === 1 ? "" : "s"} do preço. O acompanhamento passa a deixar a faixa a ${next.gap} bin${next.gap === 1 ? "" : "s"} do preço a cada movimento (antes: ${current.gap}).`,
        "Para mudar: card da posição → 📈 Acompanhar → distância.",
      ],
      undefined,
      { level: "info", subject: `${next.position}:gap:${next.updatedAt}` },
    );
  return { state: "resumed" };
}
