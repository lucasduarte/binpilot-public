import {
  mirrored,
  realRange,
  viewBin,
  viewPair,
  viewRange,
  viewTransit,
} from "./grid-mirror";
import { RefusalError } from "./refusal";
import { ruleQuote } from "./quote";
import { PublicKey } from "@solana/web3.js";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { withHistoryOrigin } from "./history-capture";
import { get } from "./store";
import { rpc } from "./meteora";
import { assertVaultUnlocked } from "./server-wallet";
import { createOperation } from "./execution";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import {
  FOLLOW_REWARDS_REASON,
  type FollowSnapshot,
  holdsTokenX,
} from "./range-follow-policy";
import { hasTransferFeeSetting } from "./token-transfer-tax";
import { headroomEdge, reachableRebuild, ruleHeadroom } from "./headroom";
import { assertSupportedMint } from "./position-reshape";
import BN from "bn.js";
import { deriveBinArray } from "./sdk";
import { BITMAP_BIN_ARRAYS, NewBinArrayError } from "./bin-array-rule";
import DLMM from "./sdk";
import { opt, poolInfo } from "./meteora";
import {
  GridBlockPlanRefused,
  planGridBlocks,
  type GridBlockPlan,
} from "./auto-grid-blocks";
import {
  GridBlockEdgeCrossed,
  GridBlockNothing,
  GridBlockRangeShrunk,
  GridBlockShortfall,
} from "./auto-grid-block-build";
import {
  episodeAfterLanding,
  episodeAfterSent,
  episodeAfterSkipped,
  episodeAfterUnlanded,
  episodeCapText,
  episodeFromPlan,
  episodeLeftoverFits,
  episodeProgressText,
  episodeStepsDone,
  episodeStuckSide,
  episodeTransitBeyondRounding,
} from "./auto-grid-episode";
import {
  AUTO_GRID_CYCLES_KEPT,
  AUTO_GRID_MAX_BINS,
  autoGridBlockRetryText,
  autoGridDirectionAfter,
  autoGridEpisodeBudgetWarning,
  autoGridEpisodeOutWaitMs,
  autoGridEpisodeReserveLamports,
  autoGridInBlocks,
  episodeCapReason,
  episodeHasTransit,
  episodeReanchors,
  episodeNextStep,
  episodeProgress,
  autoGridStrategy,
  gridName,
  closeCycle,
  bookWithoutTransit,
  cycleWithoutTransit,
  type AutoGridEpisode,
  type AutoGridState,
} from "./auto-grid-policy";
import {
  FOLLOW_BUDGET_EXHAUSTED,
  followBudgetDay,
  reserveFollowBudget,
} from "./range-follow-budget";
import Decimal from "decimal.js";
import { gridUnlandedRun, followRefusedRetryMs } from "./range-follow-policy";
import { estimatedTipLamports } from "./transaction-delivery";
import {
  AutomationPausedError,
  KILL_SWITCH_RULE_MESSAGE,
  assertAutomationAllowed,
} from "./automation-safety";
import { headlineTitle } from "./grid-notice";
import { notifyProgress } from "./notify";
import { recordRebuild } from "./follow-rebuild-digest";
import { claimedFeesWords, feeTokensOf, withClaimedFees } from "./claimed-fees";
import { logSwallowed } from "./diagnostic-log";
import { noteMark } from "./operation-log";
import { followStopNotice, followStopText } from "./range-follow-access";
import { settleFollowBudget } from "./range-follow-settle";
import type { Operation, RangeFollowRule } from "./types";
import {
  gridAfterRebuild,
  gridDust,
  gridObserved,
  gridPaid,
  landingCost,
} from "./range-follow-book";
import {
  SOL_USD_MISSING,
  SOL_USD_MISSING_UNLANDED,
  SOL_USD_RETRY_MS,
  verifiedSolUsd,
} from "./range-follow-fees";
import {
  endRebalanceNow,
  pauseRangeFollower,
  settlePending,
} from "./range-follow";
import {
  type EpisodeHooks,
  GRID_BELOW_FLOOR_HEADLINE,
  blocksWords,
  episodeBlocks,
  episodeDecimals,
  episodeMessage,
  episodePauseText,
  followEvent,
  followNotice,
  gridRebalanceHeadline,
  gridRebuildHeadline,
  gridRebuildTelegram,
  episodeEndedLine,
  episodeReadyText,
  episodeTelegram,
  noticeRange,
  RETRIES_ALONE,
  gridWatchingMessage,
  sendLanded,
  solText,
  transitWords,
  watchingMessage,
} from "./range-follow-notices";
import {
  type FollowRead,
  type Job,
  type RebalanceNowRequest,
  jobs,
  reading,
  stamp,
  update,
} from "./range-follow-state";
import {
  gridUnlandedPause,
  stopUnsignedMove,
  unlandedRunOf,
} from "./range-follow-tick-helpers";

export const wideGrid = (rule: RangeFollowRule) => autoGridInBlocks(rule);
/** What the position holds in each bin, its range and the pool's active bin,
 * for a plan in blocks (one read of the pair and the position). */
export async function readGridBins(rule: RangeFollowRule) {
  const client = await DLMM.create(rpc(), new PublicKey(rule.pool), {
    ...opt,
    skipSolWrappingOperation: true,
  });
  const position = await client.getPosition(new PublicKey(rule.position));
  const data = position.positionData;
  if (data.owner.toBase58() !== rule.wallet)
    throw new Error("A posição não pertence à carteira.");
  // The mints as each block's build judges them (a hook profile changed
  // throws its own typed refusal), and a transfer fee setting of any kind,
  // which the builder refuses: never an episode the blocks cannot follow.
  assertSupportedMint(client.tokenX, client.clock?.epoch);
  assertSupportedMint(client.tokenY, client.clock?.epoch);
  const feeSetting =
    hasTransferFeeSetting(client.tokenX.mint) ||
    hasTransferFeeSetting(client.tokenY.mint);
  const bins = new Map<number, { x: bigint; y: bigint }>();
  for (const bin of data.positionBinData) {
    if (
      !/^\d+$/.test(bin.positionXAmount) ||
      !/^\d+$/.test(bin.positionYAmount)
    )
      throw new Error("Liquidez por bin inválida. Atualize a posição.");
    bins.set(bin.binId, {
      x: BigInt(bin.positionXAmount),
      y: BigInt(bin.positionYAmount),
    });
  }
  /** Bin arrays the given ranges need that do not exist yet, and whether
   * they need the pool's bitmap extension it does not have: the owner's rule
   * never creates one (its rent never comes back), so any refuses the
   * episode before its first block. */
  const missingBinArrays = async (
    ranges: { minBin: number; maxBin: number }[],
  ) => {
    const indexes = new Set<number>();
    for (const r of ranges)
      for (
        let i = Math.floor(r.minBin / 70);
        i <= Math.floor(r.maxBin / 70);
        i++
      )
        indexes.add(i);
    const keys = [...indexes].map(
      (index) =>
        deriveBinArray(
          client.pubkey,
          new BN(index),
          client.program.programId,
        )[0],
    );
    // Past the pool's own bitmap a bin array also needs the extension.
    const bitmap =
      !client.binArrayBitmapExtension &&
      [...indexes].some(
        (index) => index < -BITMAP_BIN_ARRAYS || index >= BITMAP_BIN_ARRAYS,
      );
    if (!keys.length) return { binArrays: 0, bitmap };
    const found =
      await client.program.provider.connection.getMultipleAccountsInfo(
        keys,
        "confirmed",
      );
    if (found.length !== keys.length)
      throw new Error(
        "O RPC retornou dados incompletos sobre as partes da pool.",
      );
    // One that exists is an account of the DLMM program: an address that
    // only holds lamports would still be created by its initialization.
    return {
      binArrays: found.filter(
        (account) => !account?.owner.equals(client.program.programId),
      ).length,
      bitmap,
    };
  };
  return {
    bins,
    range: { minBin: data.lowerBinId, maxBin: data.upperBinId },
    active: client.lbPair.activeId,
    binStep: client.lbPair.binStep,
    hasRewards: [data.rewardOne, data.rewardTwo].some((v) => !v.isZero()),
    decimalsX: client.tokenX.mint.decimals,
    decimalsY: client.tokenY.mint.decimals,
    feeSetting,
    missingBinArrays,
  };
}
/** Start a rebalance (or a rebuild) of a wide grid in blocks: the plan at the
 * price of now, only if the day's budget covers every block and one more
 * round of them, written on the rule (write-ahead) before the first block is
 * built; then the first block goes out. Returns the operation sent, if any.
 * Every hold of a rebalance (cooldown, backoff, spacing, the pause, the dollar
 * world's SOL price) was already passed by the caller. */
export async function startGridEpisode(
  id: string,
  job: Job,
  rule: RangeFollowRule,
  trace: Record<string, unknown>,
  start: {
    kind: AutoGridEpisode["kind"];
    reason: AutoGridEpisode["reason"];
    target: { minBin: number; maxBin: number };
    manual?: RebalanceNowRequest;
  },
  hooks: EpisodeHooks = {},
): Promise<{ rule: RangeFollowRule | null; operation?: string }> {
  const grid = rule.grid!;
  trace.step = "episode-plan";
  trace.episode = start.kind;
  const read = await reading(() => readGridBins(rule));
  if (jobs.get(id) !== job) return { rule: null };
  if (start.kind === "rebuild" && read.hasRewards)
    throw new RefusalError("market", FOLLOW_REWARDS_REASON);
  if (read.feeSetting) {
    // A grid in blocks on a token with a transfer fee setting (refused at
    // its opening and activation since): no episode its blocks would refuse.
    trace.outcome = "episode-fee-token";
    const reason =
      (trace.reason = `Um dos tokens desta pool tem taxa de transferência configurada: o ${gridName(grid)} de ${rule.maxBin - rule.minBin + 1} bins rebalanceia em blocos e não move esse tipo de token. Nada foi enviado. Feche a posição e abra de novo com até ${AUTO_GRID_MAX_BINS} bins.`);
    await pauseRangeFollower(rule.wallet, rule.position, reason);
    followStopNotice(
      rule,
      `pausado: ${gridName(grid)} em blocos não move token com taxa`,
      [reason],
    );
    return { rule: null };
  }
  // The episode is in real bins (the chain's); the rule, and the target
  // its callers give, in the rule's view (mirrored for a SOL-TOKEN grid:
  // grid-mirror.ts).
  const planned = (range: { minBin: number; maxBin: number }) =>
    planGridBlocks({
      bins: read.bins,
      current: read.range,
      target: range,
      active: read.active,
      binStep: read.binStep,
      shape: autoGridStrategy(grid.settings),
      emptyEdge: headroomEdge(rule),
    });
  let plan: GridBlockPlan;
  try {
    // With room above, the new range can be apart from the one of now after a
    // jump of the price: then as far as the blocks reach (headroom.ts).
    if (start.kind === "rebuild" && headroomEdge(rule))
      start = {
        ...start,
        target: reachableRebuild(viewRange(rule, read.range), start.target),
      };
    plan = planned(realRange(rule, start.target));
  } catch (error) {
    if (!(error instanceof GridBlockPlanRefused)) throw error;
    // A grid with room above (headroom.ts) whose SOL still sits far under the
    // top the price jumped over: every bin would leave before the first
    // deposit, and the position is never left empty. The SOL is spread over
    // the range it has first; the rebuild follows by its own trigger.
    const spread =
      start.kind === "rebuild" && error.emptied && headroomEdge(rule)
        ? planned(read.range)
        : undefined;
    if (!spread || spread.steps.every((step) => step.skip))
      // Nothing can be sent for this plan: said, never paid.
      throw new RefusalError("market", error.message);
    plan = spread;
    start = { ...start, kind: "rebalance" };
    trace.episode = start.kind;
    trace.spreadFirst = true;
  }
  if (plan.steps.every((step) => step.skip)) {
    // Every block is already in the grid's shape at this price: nothing to
    // send. The reference moves to the price (the trigger asked), nothing is
    // paid or counted.
    trace.outcome = "episode-already-shaped";
    const written = await update(rule, {
      grid: { ...grid, lastBin: viewBin(rule, read.active) },
      triggerSince: undefined,
      deferredReason: undefined,
      ...(start.reason === "below-floor"
        ? { belowFloorDone: { minBin: rule.minBin, at: stamp() } }
        : {}),
    });
    return { rule: written };
  }
  const blocks = plan.steps.filter((step) => !step.skip).length;
  // The owner's rule, before the budget: a block whose range needs a bin
  // array that does not exist refuses the whole episode, nothing sent (the
  // follower pauses once with the reason: range-follow-tick-failure.ts).
  const missing = await reading(() =>
    read.missingBinArrays(
      plan.steps.filter((s) => !s.skip && s.add).map((s) => s.add!),
    ),
  );
  if (missing.binArrays || missing.bitmap)
    throw new NewBinArrayError(missing.binArrays, missing.bitmap);
  // The day's budget must cover every block and one more round of them.
  const settled = await settleFollowBudget(rule, (operationId) =>
    get<Operation>("operation", operationId, rule.wallet),
  );
  const day = followBudgetDay();
  const used = (settled || [])
    .filter((r) => r.day === day)
    .reduce((n, r) => n + BigInt(r.lamports), 0n);
  const cap = BigInt(
    new Decimal(rule.limits?.dailyBudgetSol ?? "0").mul(1e9).floor().toFixed(0),
  );
  // At the transport's tip as configured now (the upper bound the sends
  // reserve), the same reserve the opening and the activation warned of.
  const tip = estimatedTipLamports();
  const needed = autoGridEpisodeReserveLamports(
    blocks,
    rule.priorityFeeLamports,
    tip,
  );
  if (used + needed > cap) {
    trace.outcome = "episode-budget";
    // One rebalance of this width alone needs most of the day's budget: said
    // so, with how many fit a day (the opening and the activation said it).
    const most = autoGridEpisodeBudgetWarning(
      blocks,
      rule.priorityFeeLamports,
      tip,
      rule.limits?.dailyBudgetSol,
    );
    const reason = `${FOLLOW_BUDGET_EXHAUSTED} O rebalanceamento em ${blocks} blocos reserva até ${solText(needed)} (cada bloco e mais uma rodada); hoje já foram usados ${solText(used)} de ${solText(cap)}.${most ? ` ${most}` : ""}`;
    if (start.manual) {
      endRebalanceNow(job, start.manual, reason);
      return { rule };
    }
    if (start.reason === "below-floor") {
      const handled = await update(rule, {
        belowFloorDone: { minBin: rule.minBin, at: stamp() },
        message: `${gridName(grid)}: abaixo do piso, tudo em token. ${reason} A redistribuição na mesma faixa não foi feita (nada enviado); espera o preço voltar à faixa.`,
      });
      return { rule: handled };
    }
    await pauseRangeFollower(rule.wallet, rule.position, reason);
    followStopNotice(rule, followStopText(rule, FOLLOW_BUDGET_EXHAUSTED), [
      reason,
      "Nada foi assinado nem enviado: a posição está como estava.",
      `O orçamento do ${gridName(grid)} é fixo em ${solText(cap)} por dia. Para seguir: espere a virada do dia (meia-noite de Brasília) e retome o ${gridName(grid)} pelo controle dele.`,
    ]);
    return { rule: null };
  }
  let symbolX = "token";
  try {
    // The grid's token: Y in a SOL-TOKEN pool.
    const info = await poolInfo(rule.pool);
    symbolX = (mirrored(rule) ? info.y.symbol : info.x.symbol) || symbolX;
  } catch (error) {
    logSwallowed("range-follow:startGridEpisode", error);
  }
  // The episode's token in the rule's view (its funds' texts swap them).
  const [tokenDecimals, quoteDecimals] = viewPair(
    rule,
    read.decimalsX,
    read.decimalsY,
  );
  const episode: AutoGridEpisode = {
    ...episodeFromPlan({
      plan,
      kind: start.kind,
      reason: start.reason,
      fromBin: viewBin(rule, grid.lastBin),
      fromRange: read.range,
    }),
    token: { decimalsX: tokenDecimals, decimalsY: quoteDecimals, symbolX },
  };
  noteMark("grid-episode-started", {
    rule: rule.id,
    position: rule.position,
    episode: episode.id,
    kind: episode.kind,
    reason: episode.reason,
    anchor: episode.target.anchor,
    range: episode.range,
    blocks,
  });
  const started = await update(rule, {
    budgetReservations: settled,
    grid: { ...grid, episode },
    triggerSince: undefined,
    deferredReason: undefined,
    ...(start.reason === "below-floor"
      ? { belowFloorDone: { minBin: rule.minBin, at: stamp() } }
      : {}),
    message: episodeMessage(rule, episode),
  });
  if (!started || jobs.get(id) !== job) return { rule: started };
  const announce = (now: RangeFollowRule) =>
    followNotice(
      started,
      "follow-moved",
      `${gridName(grid)}: ${episode.kind === "rebuild" ? "refazendo a faixa" : "rebalanceando"} em ${blocksWords(episode)}`,
      [
        `A faixa tem ${rule.maxBin - rule.minBin + 1} bins: ${episode.kind === "rebuild" ? "a faixa nova sai" : "o rebalanceamento sai"} em ${blocksWords(episode)}, uma transação cada, sem swap, no mesmo endereço${start.manual ? " (pedido por você: Rebalancear agora)" : ""}.`,
        `Entre um bloco e outro, o que um bloco devolve fica na carteira até o próximo bloco usar; nada da sua carteira é usado. Se um bloco falhar, tento de novo sozinho, ${autoGridBlockRetryText(episodeBlocks(episode))}; se não terminar com algo na carteira, pauso e aviso quanto (Retomar termina).`,
      ],
      undefined,
      {
        level: "info",
        subject: `${rule.position}:episode:${episode.id}`,
        ...episodeTelegram(now.grid?.episode ?? episode),
      },
    );
  // One the owner asked for is announced only when its first block did not
  // refuse it: refused, the episode ends there (dropUnsentManualEpisode) and
  // the request's own answer says so.
  if (!start.manual) announce(started);
  const driven = await driveGridEpisode(
    id,
    job,
    started,
    trace,
    start.manual,
    undefined,
    hooks,
  );
  if (start.manual && driven.rule?.grid?.episode) announce(driven.rule);
  return driven;
}

/** The next block of a running episode: planned again first when it has to
 * be (a paid send that did not land, a block the funds no longer covered,
 * blocks done with more than the rounding left in the wallet), built,
 * linked to the rule (write-ahead) and sent. Returns the operation sent. */
export async function driveGridEpisode(
  id: string,
  job: Job,
  rule: RangeFollowRule,
  trace: Record<string, unknown>,
  manual?: RebalanceNowRequest,
  read?: FollowRead,
  hooks: EpisodeHooks = {},
): Promise<{ rule: RangeFollowRule | null; operation?: string }> {
  const grid = rule.grid!;
  let episode = grid.episode!;
  trace.step = "episode";
  trace.episode = episode.id;
  trace.episodeProgress = episodeProgressText(episode);
  // Nothing new while a block is linked: its landing is awaited.
  if (rule.state !== "watching") return { rule };
  // A block still linked while the rule watches (an older release): its
  // operation is reconciled before anything else, the caps included (it may
  // still land).
  const linked = episode.steps.find((step) => step.state === "sent");
  if (linked?.operation) {
    const back = await update(rule, {
      state: "moving",
      pendingOperation: linked.operation,
    });
    job.fallbackMs = 1000;
    return { rule: back };
  }
  const capped = episodeCapReason(episode);
  if (capped) {
    await gridEpisodeCapped(job, rule, capped, read);
    return { rule: null };
  }
  // The holds of the engine's own retries: a refused send's few seconds, a
  // failure's backoff, a price race. A landing does not hold the next block.
  const refused = Date.parse(rule.refusedAt || "");
  const holdUntil = Math.max(
    Number.isFinite(refused)
      ? refused + followRefusedRetryMs(rule.refusedSends ?? 1)
      : 0,
    Date.parse(rule.retryAfter || "") || 0,
    job.priceRace?.retryAt ?? 0,
  );
  if (holdUntil > Date.now()) {
    trace.outcome = "episode-hold";
    job.fallbackMs = Math.max(1000, holdUntil - Date.now() + 250);
    return { rule };
  }
  try {
    await assertAutomationAllowed(rule.wallet);
  } catch (error) {
    if (!(error instanceof AutomationPausedError)) throw error;
    // With funds of the episode in the wallet, the pause says how much.
    await pauseRangeFollower(
      rule.wallet,
      rule.position,
      `${KILL_SWITCH_RULE_MESSAGE}${episodePauseText(rule, read && episodeDecimals(undefined, read))}`,
    );
    return { rule: null };
  }
  if (ruleQuote(rule) === "USDC" && (await verifiedSolUsd()) === undefined) {
    trace.outcome = "sol-usd-missing";
    job.fallbackMs = Math.max(1000, SOL_USD_RETRY_MS);
    if (rule.deferredReason !== SOL_USD_MISSING)
      await update(rule, { deferredReason: SOL_USD_MISSING });
    return { rule };
  }
  if (
    episode.replan ||
    (episodeStepsDone(episode) && !episodeLeftoverFits(episode))
  ) {
    trace.step = "episode-replan";
    const now = await reading(() => readGridBins(rule));
    if (jobs.get(id) !== job) return { rule: null };
    // The episode keeps its anchor unless the price moved as far as the
    // trigger or left the range's side the plan was made for, or the owner
    // changed the position meanwhile (its totals are no longer the plan's).
    const reanchor =
      !!episode.reanchor ||
      // In the rule's view: the trigger's way is the token's price.
      episodeReanchors(
        {
          range: viewRange(rule, episode.range),
          target: {
            ...episode.target,
            anchor: viewBin(rule, episode.target.anchor),
          },
        },
        grid.settings,
        viewBin(rule, now.active),
        now.binStep,
      );
    trace.episodeReanchor = reanchor;
    const decimals = { x: now.decimalsX, y: now.decimalsY };
    // The price out of the range with funds of the episode on the side no
    // Bid-Ask of the range can take back (its token above the top, its quote
    // under the floor): beyond the rounding, the episode waits for the price
    // at most the grid's own time above the top (a wick that comes back
    // finishes it with everything); past it, or for the rounding, the plan
    // places what it can and that token stays in the wallet (said at the
    // end). Bounded: never a wait that Retomar would only repeat.
    const stuck = episodeStuckSide(episode, now.active);
    // Already left out by an earlier plan of this episode: no second wait.
    if (stuck?.beyond && episode.stuck !== stuck.side) {
      const since = Date.parse(episode.outSince ?? "");
      const waitMs = autoGridEpisodeOutWaitMs(grid.settings);
      if (!Number.isFinite(since) || Date.now() - since < waitMs) {
        trace.outcome = "episode-out-wait";
        job.fallbackMs = 10_000;
        const outSince = Number.isFinite(since) ? episode.outSince! : stamp();
        const left = transitWords(
          rule,
          {
            ...episode,
            transit:
              stuck.side === "x"
                ? { x: episode.transit.x, y: "0" }
                : { x: "0", y: episode.transit.y },
          },
          decimals,
        );
        const waiting = `${gridName(grid)}: o preço saiu da faixa no meio do rebalanceamento em blocos. Espero até ${waitMs / 60_000} min ele voltar para pôr de volta ${left}; se não voltar, termino com o que dá e isso fica na carteira.`;
        if (rule.message !== waiting || episode.outSince !== outSince)
          await update(rule, {
            grid: { ...grid, episode: { ...episode, outSince } },
            message: waiting,
          });
        return { rule };
      }
    }
    let plan: GridBlockPlan;
    try {
      plan = planGridBlocks({
        bins: now.bins,
        current: now.range,
        target: episode.range,
        active: now.active,
        binStep: now.binStep,
        // Ajustar refuses a new shape while an episode runs: the same shape
        // as the plan it re-plans.
        shape: autoGridStrategy(grid.settings),
        emptyEdge: headroomEdge(rule),
        transit: {
          x: stuck?.side === "x" ? 0n : BigInt(episode.transit.x || "0"),
          y: stuck?.side === "y" ? 0n : BigInt(episode.transit.y || "0"),
        },
        ...(reanchor ? {} : { keep: episode.target }),
      });
    } catch (error) {
      if (!(error instanceof GridBlockPlanRefused)) throw error;
      // Even without the token the price left out, nothing can be placed:
      // the episode ends as incomplete, nothing sent, nothing drawn, and the
      // grid's own handling of a price out of its range goes on.
      if (stuck && read) {
        trace.outcome = "episode-out-of-range";
        trace.reason = error.message;
        return {
          rule: await gridEpisodeOutOfRange(job, rule, episode, read, decimals),
        };
      }
      // Anything else the plan refuses: wait for it, nothing paid; the caps
      // stop it, with the amounts said.
      trace.outcome = "episode-wait";
      trace.reason = error.message;
      job.fallbackMs = 10_000;
      const waiting = `${gridName(grid)}: o rebalanceamento em blocos não pôde ser planejado agora (${error.message}); tento de novo em instantes. Fica na carteira, até lá: ${transitWords(rule, episode, { x: now.decimalsX, y: now.decimalsY })}.`;
      if (rule.message !== waiting) await update(rule, { message: waiting });
      return { rule };
    }
    const previous = episode;
    episode = episodeFromPlan({
      plan,
      kind: episode.kind,
      reason: episode.reason,
      fromBin: episode.fromBin,
      fromRange: episode.fromRange,
      previous: episode,
    });
    const { replan: _replan, ...planned } = episode;
    void _replan;
    // The token the price left out stays in the wallet: what the episode
    // may leave there at its end, and what that end says.
    episode = stuck
      ? {
          ...planned,
          leftover: {
            ...planned.leftover,
            [stuck.side]: (
              BigInt(planned.leftover[stuck.side] || "0") +
              BigInt(previous.transit[stuck.side] || "0")
            ).toString(),
          },
          stuck: stuck.side,
        }
      : planned;
    noteMark("grid-episode-replanned", {
      rule: rule.id,
      episode: episode.id,
      attempts: episode.attempts,
      anchor: episode.target.anchor,
      transit: episode.transit,
    });
    const replanned = await update(rule, {
      grid: { ...grid, episode },
      message: episodeMessage(rule, episode),
    });
    if (!replanned || jobs.get(id) !== job) return { rule: replanned };
    rule = replanned;
    const over = episodeCapReason(episode);
    if (over) {
      await gridEpisodeCapped(job, rule, over, read);
      return { rule: null };
    }
  }
  const index = episodeNextStep(episode);
  if (index < 0) {
    // Every block is done or had nothing to move (the price crossed it, a new
    // plan found it in shape) and only the rounding is left in the wallet:
    // the episode ends here, as its last landing would end it.
    if (read && episodeLeftoverFits(episode)) {
      const cleared = {
        refusedSends: undefined,
        refusedAt: undefined,
        unlandedRun: undefined,
        failures: 0,
        retryAfter: undefined,
      };
      const ended =
        episode.kind === "rebuild"
          ? await gridRebuildEpisodeEnded(
              job,
              rule,
              rule.grid!,
              episode,
              undefined,
              read,
              cleared,
            )
          : await gridRebalanceEpisodeEnded(
              job,
              rule,
              rule.grid!,
              episode,
              undefined,
              read,
              cleared,
            );
      return { rule: ended };
    }
    job.fallbackMs = 1000;
    return { rule };
  }
  const step = episode.steps[index];
  const input = {
    action: "reshape" as const,
    pool: rule.pool,
    position: rule.position,
    followRuleId: rule.id,
    strategy: autoGridStrategy(rule.grid!.settings),
    gridBlock: { episode: episode.id, step: index },
    slippageBps: 100,
    priorityFeeLamports: rule.priorityFeeLamports,
  };
  const owner = rule.wallet;
  const asked = <T>(work: () => T): T =>
    manual ? withHistoryOrigin(manual.actor, work) : work();
  trace.step = "build";
  trace.episodeStep = index;
  let op: Operation;
  try {
    op = await asked(() =>
      withRpcExecutionPriority(() => createOperation(input, owner)),
    );
  } catch (error) {
    // A shortfall, or the position trimmed at its edges since the plan
    // (GridBlockRangeShrunk), or the price past the bins it adds at the edge
    // (GridBlockEdgeCrossed): planned again from the range of now.
    if (error instanceof GridBlockShortfall) {
      const crossed = error instanceof GridBlockEdgeCrossed;
      trace.outcome =
        error instanceof GridBlockRangeShrunk
          ? "episode-range-shrunk"
          : crossed
            ? "episode-edge-crossed"
            : "episode-shortfall";
      const written = await update(rule, {
        grid: {
          ...grid,
          episode: {
            ...episode,
            replan: true,
            // At the price of now: from the old anchor the same block would
            // cross the same bins and be refused until the caps paused the
            // grid with funds in the wallet. Nothing went out and the next
            // plan is another one: not one of the episode's attempts (its
            // hour still bounds it).
            ...(crossed
              ? {
                  reanchor: true as const,
                  attempts: Math.max(0, episode.attempts - 1),
                }
              : {}),
          },
        },
      });
      job.fallbackMs = 1000;
      return { rule: written };
    }
    if (error instanceof GridBlockNothing) {
      trace.outcome = "episode-block-crossed";
      const skipped = episodeAfterSkipped(episode, index);
      const written = await update(rule, {
        grid: { ...grid, episode: skipped },
        message: episodeMessage(rule, skipped),
      });
      job.fallbackMs = 500;
      return { rule: written };
    }
    throw error;
  }
  trace.operation = op.id;
  let budgetReservations: RangeFollowRule["budgetReservations"];
  try {
    const settled = await settleFollowBudget(rule, (operationId) =>
      get<Operation>("operation", operationId, rule.wallet),
    );
    budgetReservations = reserveFollowBudget(
      { ...rule, budgetReservations: settled },
      op,
    );
  } catch (error) {
    await cancelOperation(op.id, rule.wallet);
    const reason =
      error instanceof Error ? error.message : "Orçamento indisponível.";
    if (episodeHasTransit(episode))
      await gridEpisodePause(rule, episode, reason, episodeDecimals(op, read));
    else {
      await pauseRangeFollower(rule.wallet, rule.position, reason);
      followStopNotice(rule, followStopText(rule, reason), [
        "Nada foi assinado nem enviado deste bloco; nada ficou na carteira.",
      ]);
    }
    return { rule: null };
  }
  // Linked durably before signing (write-ahead): a pause or a cancel blocks
  // the send, and a restart finds which block was out.
  const sent = episodeAfterSent(episode, index, op.id);
  const reserved = await update(rule, {
    state: "moving",
    budgetReservations,
    pendingOperation: op.id,
    deferredReason: undefined,
    grid: { ...grid, episode: sent },
    message: episodeMessage(rule, sent),
  });
  if (!reserved || jobs.get(id) !== job) {
    await stopUnsignedMove(reserved, op);
    return { rule: null };
  }
  assertVaultUnlocked(job.grant, reserved.wallet);
  const fresh = await get<RangeFollowRule>("range-follow", id, reserved.wallet);
  if (
    fresh?.state !== "moving" ||
    fresh.pendingOperation !== op.id ||
    fresh.grid?.episode?.steps[index]?.operation !== op.id ||
    jobs.get(id) !== job
  ) {
    await stopUnsignedMove(fresh, op);
    return { rule: null };
  }
  hooks.linked?.(fresh);
  await assertAutomationAllowed(owner);
  trace.step = "execute";
  trace.outcome = "episode-block-sent";
  void step;
  await asked(() =>
    withRpcExecutionPriority(() =>
      executeStoredOperation(op.id, owner, job.grant, reviewHash(op)),
    ),
  );
  job.errors = 0;
  job.priceRace = undefined;
  job.refusal = undefined;
  return { rule: reserved, operation: op.id };
}

/** The episode's caps stopped it (plans, paid sends, time; landings never
 * reset them). With funds of it in the wallet the grid pauses and the owner
 * is told the exact amounts (Retomar finishes the episode first); without
 * any, the episode ends as incomplete and the triggers go on. */
async function gridEpisodeCapped(
  job: Job,
  rule: RangeFollowRule,
  reason: "attempts" | "sends" | "time",
  read?: FollowRead,
) {
  const episode = rule.grid!.episode!;
  const decimals = episodeDecimals(undefined, read);
  noteMark("grid-episode-capped", {
    rule: rule.id,
    episode: episode.id,
    reason,
    attempts: episode.attempts,
    sends: episode.sends,
    transit: episode.transit,
  });
  if (episodeHasTransit(episode)) {
    await gridEpisodePause(
      rule,
      episode,
      `o rebalanceamento em blocos parou depois de ${episodeCapText(episode, reason)}`,
      decimals,
    );
    return;
  }
  job.errors = 0;
  const { episode: _episode, ...grid } = rule.grid!;
  void _episode;
  const ended = await update(rule, {
    grid,
    refusedSends: undefined,
    refusedAt: undefined,
    retryAfter: undefined,
    message: `${gridName(rule.grid)}: o rebalanceamento em blocos ficou incompleto (${episodeCapText(episode, reason)}); nada ficou na carteira. Segue vigiando: o próximo gatilho rebalanceia de novo.`,
  });
  if (ended)
    followNotice(
      ended,
      "follow-failed",
      `${gridName(rule.grid)}: rebalanceamento em blocos incompleto`,
      [
        `Parei depois de ${episodeCapText(episode, reason)} (${episodeProgressText(episode)}).`,
        "Nada ficou parado na carteira: toda a liquidez está na pool. O próximo gatilho rebalanceia de novo, do zero.",
      ],
      undefined,
      {
        level: "warning",
        subject: `${rule.position}:episode-incomplete:${episode.id}`,
        // Nothing in the wallet and it goes on by itself: the end of its
        // message, without sound.
        headline: {
          emoji: "⚠️",
          text: "parei no meio, sigo vigiando",
        },
        brief: [`${episodeReadyText(episode)} · nada ficou na carteira`],
        fold: [
          `Parei depois de ${episodeCapText(episode, reason)}. O próximo gatilho rebalanceia de novo, do zero.`,
        ],
        move: "end",
        quiet: true,
      },
    );
}

/** The price left the episode's range before its last block, where what the
 * landed blocks handed to the wallet cannot go back into the range (the
 * token above the top, the quote under the floor): the episode ends as
 * incomplete, nothing sent and nothing drawn from the wallet. Its funds stay
 * there (the token on the 🔒 list), told once with the exact amounts; the
 * book lets them go as a withdrawal at its average cost; the baseline is the
 * position as it is (a rebuild that already resized it keeps the range it
 * reached), so the grid's own handling of a price out of its range runs on
 * the next look: the rebuild above the top, the floor's redistribution. */
async function gridEpisodeOutOfRange(
  job: Job,
  rule: RangeFollowRule,
  episode: AutoGridEpisode,
  chain: FollowRead,
  decimals: { x: number; y: number },
) {
  const { snapshot } = chain;
  const name = gridName(rule.grid);
  const amounts = episodeHasTransit(episode)
    ? transitWords(rule, episode, decimals)
    : undefined;
  noteMark("grid-episode-out-of-range", {
    rule: rule.id,
    episode: episode.id,
    kind: episode.kind,
    active: snapshot.activeId,
    range: episode.range,
    attempts: episode.attempts,
    sends: episode.sends,
    transit: episode.transit,
  });
  const { episode: _episode, ...gridOnly } = rule.grid!;
  void _episode;
  const grid = gridAfterEpisode(gridOnly, viewTransit(rule, episode), snapshot);
  const resized =
    snapshot.minBin !== rule.minBin || snapshot.maxBin !== rule.maxBin;
  const farming =
    snapshot.activeId <= snapshot.maxBin || holdsTokenX(snapshot.amountX);
  job.errors = 0;
  const ended = await update(rule, {
    state: "watching",
    pendingOperation: undefined,
    grid,
    ...(resized
      ? {
          minBin: snapshot.minBin,
          maxBin: snapshot.maxBin,
          width: snapshot.maxBin - snapshot.minBin + 1,
        }
      : {}),
    ...(farming
      ? {
          amountY: chain.exitAmountY(),
          inRangeSince: rule.inRangeSince ?? stamp(),
        }
      : { amountY: snapshot.amountY, inRangeSince: undefined }),
    refusedSends: undefined,
    refusedAt: undefined,
    failures: 0,
    retryAfter: undefined,
    triggerSince: undefined,
    deferredReason: undefined,
    message: `${name}: o rebalanceamento em blocos ficou incompleto (o preço saiu da faixa antes do último bloco)${amounts ? `; ficaram na carteira ${amounts}` : ""}. Segue vigiando.`,
  });
  if (!ended) return null;
  followNotice(
    ended,
    "follow-failed",
    `${name}: rebalanceamento em blocos incompleto`,
    [
      `O preço saiu da faixa antes do último bloco (${episodeProgress(episode).done} de ${episodeBlocks(episode)} bloco${episodeBlocks(episode) === 1 ? "" : "s"}): ${amounts ? "o que já tinha voltado para a carteira não cabe de volta na faixa a esse preço" : "nada ficou parado na carteira"}. Parei sem enviar mais nada.`,
      ...(amounts
        ? [
            `Ficaram na sua carteira, fora da pool: ${amounts}. O ${name} não os põe de volta sozinho; o token segue na lista 🔒 Não vender.`,
          ]
        : []),
      `O ${name} segue vigiando: fora da faixa, faz o de sempre (acima do topo refaz a faixa; abaixo do piso redistribui o token uma vez).`,
    ],
    undefined,
    {
      level: "warning",
      subject: `${rule.position}:episode-incomplete:${episode.id}`,
      move: "end",
      // Funds left out of the pool are the owner's to decide: it rings.
      ...(amounts ? {} : { quiet: true as const }),
    },
  );
  job.wakeBand = undefined;
  return ended;
}

/** The grid pauses with an episode that has funds in the wallet: the rule's
 * message and the owner's notice say exactly how much is there and that
 * Retomar finishes the episode first. */
async function gridEpisodePause(
  rule: RangeFollowRule,
  episode: AutoGridEpisode,
  why: string,
  decimals: { x: number; y: number },
) {
  const name = gridName(rule.grid);
  const amounts = transitWords(rule, episode, decimals);
  // A reason that is a sentence of its own (a refusal's) loses its period.
  const said = why.replace(/\.+$/, "");
  await pauseRangeFollower(
    rule.wallet,
    rule.position,
    `Pausado: ${said}. Estão na carteira, do rebalanceamento: ${amounts}. Retomar termina o rebalanceamento primeiro (põe isso de volta na posição).`,
  );
  followStopNotice(
    rule,
    `pausado: ${name} com rebalanceamento em blocos pela metade`,
    [
      `${said[0].toUpperCase()}${said.slice(1)} (${episodeProgressText(episode)}).`,
      `Estão na sua carteira, saídos dos blocos que entraram: ${amounts}. Não são vendidos nem varridos; o resto da liquidez está na pool.`,
      `Para terminar: Retomar no controle do ${name}. Ele põe isso de volta na posição antes de qualquer outro rebalanceamento.`,
    ],
  );
}

/** A block's send that did not land (refused by the price in flight, or
 * failed): settled, its cost into the book, its step to do again after a new
 * plan at the price of then, retried with the usual spacing; the brake of
 * paid sends that do not land (10 in a row or 1 hour) and the episode's caps
 * still apply. */
export async function gridBlockUnlanded(
  id: string,
  job: Job,
  rule: RangeFollowRule,
  op: Operation,
  trace: Record<string, unknown>,
  refusedByPrice: boolean,
) {
  try {
    await settlePending(rule);
  } catch (error) {
    logSwallowed("range-follow:gridBlockUnlanded", error);
    return;
  }
  if (jobs.get(id) !== job) return;
  const cost = await landingCost(
    job,
    rule,
    op,
    trace,
    SOL_USD_MISSING_UNLANDED,
  );
  if (!cost) return;
  await cancelOperation(op.id, rule.wallet);
  const paid = sendLanded(op);
  const episode = rule.grid!.episode;
  const index = op.input.gridBlock!.step;
  const next =
    episode && episode.id === op.input.gridBlock!.episode
      ? episodeAfterUnlanded(episode, index, paid)
      : episode;
  const run = paid ? gridUnlandedRun(rule.unlandedRun, Date.now()) : undefined;
  const refused = refusedByPrice ? (rule.refusedSends ?? 0) + 1 : undefined;
  const retryMs = refused ? followRefusedRetryMs(refused) : 60_000;
  trace.outcome = refusedByPrice
    ? "episode-block-refused"
    : "episode-block-failed";
  const released = await update(rule, {
    state: "watching",
    pendingOperation: undefined,
    ...(refusedByPrice
      ? { refusedSends: refused, refusedAt: stamp() }
      : {
          failures: (rule.failures || 0) + 1,
          retryAfter: new Date(Date.now() + 60_000).toISOString(),
        }),
    ...(run ? { unlandedRun: unlandedRunOf(run) } : {}),
    grid: {
      ...gridPaid(rule.grid!, op, ruleQuote(rule), cost.solUsd),
      ...(next ? { episode: next } : {}),
    },
    message: `${gridName(rule.grid)}: um bloco do rebalanceamento ${refusedByPrice ? "foi recusado porque o preço andou no envio" : "falhou"}; tento de novo sozinho em ${Math.round(retryMs / 1000)} s, planejando no preço de então.`,
  });
  if (!released) return;
  job.fallbackMs = retryMs + 250;
  const decimals = episodeDecimals(op);
  if (run?.brake && next) {
    trace.outcome = "unlanded-sends-pause";
    if (episodeHasTransit(next)) {
      await gridEpisodePause(
        released,
        next,
        `${run.count} envios seguidos do ${gridName(rule.grid)} foram recusados ou falharam (cada um pagou a taxa de rede)`,
        decimals,
      );
      return;
    }
    await gridUnlandedPause(released, run);
    return;
  }
  if (next) {
    const capped = episodeCapReason(next);
    if (capped) {
      await gridEpisodeCapped(job, released, capped);
      return;
    }
  }
  followNotice(
    released,
    "follow-failed",
    `${gridName(rule.grid)}: um bloco não entrou, tentando de novo`,
    [
      refusedByPrice
        ? "O preço andou mais que a tolerância enquanto um bloco era enviado, e a rede o recusou; só a taxa de rede foi paga."
        : "A transação de um bloco falhou sem mexer na liquidez dele; só a taxa de rede foi paga.",
      next && episodeHasTransit(next)
        ? `Ficam na carteira, até o próximo bloco: ${transitWords(rule, next, decimals)}. Não são vendidos nem varridos.`
        : "Nada ficou parado na carteira.",
      `Planejo de novo no preço de então e envio em ${Math.round(retryMs / 1000)} s. Não precisa fazer nada.`,
    ],
    [...op.steps].reverse().find((step) => step.signature)?.signature,
    {
      level: "warning",
      subject: `${rule.position}:episode-retry:${op.id}`,
      ...(next
        ? {
            ...episodeTelegram(next, "um não entrou, repito sozinho"),
            fold: [
              refusedByPrice
                ? "O preço andou mais que a tolerância no envio e a rede recusou; só a taxa de rede foi paga."
                : "A transação de um bloco falhou sem mexer na liquidez dele; só a taxa de rede foi paga.",
              ...(episodeHasTransit(next)
                ? [
                    `Na carteira até o próximo bloco: ${transitWords(rule, next, decimals)}.`,
                  ]
                : []),
            ],
          }
        : {}),
      ...RETRIES_ALONE,
    },
  );
}

/** A block landed: done, its funds into the transit, its cost into the book.
 * The last block (with only the rounding left in the wallet) ends the
 * episode as a single rebalance or rebuild would land: the reference, the
 * book once, the cycle, the notice. Returns the rule as written. */
export async function gridBlockLanded(
  job: Job,
  rule: RangeFollowRule,
  op: Operation,
  chain: FollowRead,
  trace: Record<string, unknown>,
): Promise<RangeFollowRule | null> {
  const grid = rule.grid!;
  const episode = grid.episode;
  const index = op.input.gridBlock!.step;
  if (!episode || episode.id !== op.input.gridBlock!.episode) {
    // A block of an episode that is no longer on the rule: released.
    return update(rule, { state: "watching", pendingOperation: undefined });
  }
  const cost = await landingCost(job, rule, op, trace);
  if (!cost) return null;
  let landed: AutoGridEpisode;
  try {
    // The REAL mints (the operation's receipts and details are the
    // chain's; `chain` is in the rule's view: grid-mirror.ts).
    const [realX, realY] = viewPair(rule, chain.tokenX.mint, chain.tokenY.mint);
    landed = episodeAfterLanding(episode, index, op, { x: realX, y: realY });
  } catch (error) {
    // Never signed by the funding gate: a record that says so pauses.
    await gridEpisodePause(
      rule,
      episode,
      error instanceof Error ? error.message : String(error),
      episodeDecimals(op, chain),
    );
    return null;
  }
  const paid = gridPaid(grid, op, ruleQuote(rule), cost.solUsd);
  trace.outcome = "episode-block-landed";
  trace.episodeProgress = episodeProgressText(landed);
  noteMark("grid-episode-block-landed", {
    rule: rule.id,
    episode: episode.id,
    step: index,
    net: { x: landed.steps[index].netX, y: landed.steps[index].netY },
    transit: landed.transit,
  });
  const cleared = {
    refusedSends: undefined,
    refusedAt: undefined,
    unlandedRun: undefined,
    failures: 0,
    retryAfter: undefined,
  };
  if (!episodeStepsDone(landed) || !episodeLeftoverFits(landed)) {
    const written = await update(rule, {
      state: "watching",
      pendingOperation: undefined,
      ...cleared,
      grid: { ...paid, episode: landed },
      message: episodeMessage(rule, landed),
    });
    if (written)
      notifyProgress(
        followEvent(
          written,
          "follow-moved",
          "",
          [],
          undefined,
          episodeTelegram(landed),
        ),
      );
    job.fallbackMs = 500;
    job.wakeBand = undefined;
    return written;
  }
  return landed.kind === "rebuild"
    ? gridRebuildEpisodeEnded(job, rule, paid, landed, op, chain, cleared)
    : gridRebalanceEpisodeEnded(job, rule, paid, landed, op, chain, cleared);
}

/** The last block of a rebalance in blocks landed: as a single rebalance's
 * landing. The book takes the episode once: the position redistributed what
 * the book saw at the start, less what the episode leaves in the wallet (the
 * rounding), then the pool's trades since. */
async function gridRebalanceEpisodeEnded(
  job: Job,
  rule: RangeFollowRule,
  paid: AutoGridState,
  episode: AutoGridEpisode,
  op: Operation | undefined,
  chain: FollowRead,
  cleared: Partial<RangeFollowRule>,
) {
  const { snapshot } = chain;
  // The episode's anchor is a real bin; the rule's view mirrors it.
  const builtBin = viewBin(rule, episode.target.anchor);
  const belowFloor = episode.reason === "below-floor" || builtBin < rule.minBin;
  const landedBin = belowFloor ? paid.lastBin : builtBin;
  const direction = belowFloor
    ? paid.lastDirection
    : autoGridDirectionAfter(
        paid.settings,
        paid.lastBin,
        landedBin,
        paid.lastDirection,
      );
  const { episode: _episode, lastDirection: _previous, ...rest } = paid;
  void _episode;
  void _previous;
  const booked = gridAfterEpisode(rest, viewTransit(rule, episode), snapshot);
  const grid: AutoGridState = {
    ...booked,
    lastBin: landedBin,
    ...(direction ? { lastDirection: direction } : {}),
    lastRebalanceAt: stamp(),
    rebalances: paid.rebalances + 1,
  };
  job.clock = undefined;
  const written = await update(rule, {
    state: "watching",
    pendingOperation: undefined,
    amountY: chain.exitAmountY(),
    inRangeSince: rule.inRangeSince ?? stamp(),
    ...cleared,
    halfRebalance: undefined,
    lastMoveAt: stamp(),
    triggerSince: undefined,
    deferredReason: undefined,
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
    grid,
    ...(belowFloor ? {} : { belowFloorDone: undefined }),
    message: gridWatchingMessage(
      { ...rule, grid, ...(belowFloor ? {} : { belowFloorDone: undefined }) },
      snapshot,
    ),
  });
  if (!written) return null;
  noteMark("grid-episode-ended", {
    rule: rule.id,
    episode: episode.id,
    kind: episode.kind,
    attempts: episode.attempts,
    sends: episode.sends,
    leftover: episode.transit,
  });
  const headline = belowFloor
    ? GRID_BELOW_FLOOR_HEADLINE
    : gridRebalanceHeadline(rule, chain, paid.lastBin, grid.lastBin, {
        manual: episode.reason === "manual",
      });
  // More than the rounding left in the wallet: told, so the full notice (a
  // headline alone would drop it).
  const left = episodeLeftoverLine(rule, episode, episodeDecimals(op, chain));
  followNotice(
    written,
    "follow-moved",
    headlineTitle(gridName(grid), headline),
    left ? [left] : [],
    op
      ? [...op.steps].reverse().find((step) => step.signature)?.signature
      : undefined,
    {
      subject: `${rule.position}:grid:${grid.rebalances}`,
      headline,
      fold: episodeEndedLine(episode, left),
      move: "end",
    },
  );
  job.wakeBand = undefined;
  return written;
}
/** What an episode that ended leaves in the wallet beyond its rounding
 * (episodeTransitBeyondRounding), for its notice; undefined otherwise. */
function episodeLeftoverLine(
  rule: RangeFollowRule,
  episode: AutoGridEpisode,
  decimals: { x: number; y: number },
) {
  if (!episodeTransitBeyondRounding(episode)) return undefined;
  const why = episode.stuck
    ? `o preço saiu da faixa no meio e não voltou em ${autoGridEpisodeOutWaitMs(rule.grid!.settings) / 60_000} min`
    : "a parte dos bins que o preço cruzou no meio, que a forma nova não usou";
  return `Ficou na sua carteira, fora da pool: ${transitWords(rule, episode, decimals)} (${why}). O ${gridName(rule.grid)} não põe isso de volta sozinho; o token segue na lista 🔒 Não vender.`;
}

/** The last block of a rebuild in blocks landed: as the single rebuild's
 * landing (the range and its anchor, the cycle closed with all the quote,
 * the next one started, the rebuild digest). */
async function gridRebuildEpisodeEnded(
  job: Job,
  rule: RangeFollowRule,
  paid: AutoGridState,
  episode: AutoGridEpisode,
  op: Operation | undefined,
  chain: FollowRead,
  cleared: Partial<RangeFollowRule>,
) {
  const { snapshot } = chain;
  const { episode: _episode, ...gridOnly } = paid;
  void _episode;
  const before = gridObserved(gridOnly, "0", rule.amountY);
  const endQuote = new Decimal(chain.exitAmountY())
    .plus(viewTransit(rule, episode).transit.y)
    .toFixed(0);
  const closed = closeCycle(before.cycle, endQuote, stamp());
  const { lastDirection: _rebuiltDirection, ...rebuilt } = gridAfterRebuild(
    before,
    chain.exitAmountY(),
    snapshot,
  );
  void _rebuiltDirection;
  const grid: AutoGridState = {
    ...rebuilt,
    lastBin: viewBin(rule, episode.target.anchor),
    cycle: { ...closed.next, startSol: chain.exitAmountY() },
    cycles: before.cycles + 1,
    cyclesGain: new Decimal(before.cyclesGain ?? "0")
      .plus(closed.gain)
      .toFixed(0),
    closedCycles: [...before.closedCycles, closed.closed].slice(
      -AUTO_GRID_CYCLES_KEPT,
    ),
  };
  job.clock = undefined;
  const range = { minBin: snapshot.minBin, maxBin: snapshot.maxBin };
  const planned = viewBin(rule, episode.target.anchor);
  const landed = {
    ...range,
    // With room above, a range that could only go part of the way
    // (reachableRebuild) lands under the price it was planned at: the next
    // move is from its own top, not only past that price.
    anchor: ruleHeadroom(rule)
      ? Math.min(planned, range.maxBin + rule.gap)
      : planned,
    outMs: undefined,
    outSeenAt: undefined,
    outBackSince: undefined,
  };
  const written = await update(rule, {
    state: "watching",
    ...landed,
    width: range.maxBin - range.minBin + 1,
    grid,
    ...(snapshot.activeId <= snapshot.maxBin || holdsTokenX(snapshot.amountX)
      ? { amountY: chain.exitAmountY(), inRangeSince: stamp() }
      : { amountY: snapshot.amountY, inRangeSince: undefined }),
    pendingOperation: undefined,
    ...cleared,
    halfRebalance: undefined,
    belowFloorDone: undefined,
    moves: rule.moves + 1,
    sameLandings: undefined,
    lastMoveAt: stamp(),
    message:
      // Room above the price: it lands with the price inside the range.
      ruleHeadroom(rule) && snapshot.activeId <= snapshot.maxBin
        ? gridWatchingMessage({ ...rule, ...landed, grid }, snapshot)
        : watchingMessage({ ...rule, ...landed }, snapshot.binStep),
  });
  if (!written) return null;
  noteMark("grid-episode-ended", {
    rule: rule.id,
    episode: episode.id,
    kind: episode.kind,
    attempts: episode.attempts,
    sends: episode.sends,
    leftover: episode.transit,
    range,
  });
  const signature = op
    ? [...op.steps].reverse().find((step) => step.signature)?.signature
    : undefined;
  const feeTokens = feeTokensOf(op);
  const rebuildHeadline = withClaimedFees(
    gridRebuildHeadline(rule, closed.gain),
    claimedFeesWords(episode.claimed, feeTokens),
  );
  const left = episodeLeftoverLine(rule, episode, episodeDecimals(op, chain));
  recordRebuild(
    {
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      ...(ruleQuote(rule) === "USDC" ? { quote: "USDC" as const } : {}),
    },
    {
      cycle: grid.cycles,
      gain: closed.gain,
      // Real bins for the digest (the snapshot is in the rule's view).
      ...realRange(rule, { minBin: snapshot.minBin, maxBin: snapshot.maxBin }),
      activeId: viewBin(rule, snapshot.activeId),
      ...(signature ? { signature } : {}),
      ...(episode.claimed && feeTokens
        ? { fees: episode.claimed, feeTokens }
        : {}),
    },
    followEvent(
      written,
      "follow-moved",
      headlineTitle(gridName(grid), rebuildHeadline),
      left ? [left] : [],
      signature,
      {
        ...gridRebuildTelegram(
          rule,
          closed.gain,
          false,
          claimedFeesWords(episode.claimed, feeTokens),
        ),
        fold: episodeEndedLine(episode, left),
        rangeNow: noticeRange(chain),
        move: "end",
      },
    ),
  );
  job.wakeBand = undefined;
  return written;
}

/** The book after a rebalance in blocks: what it saw at the start, less what
 * the episode leaves in the wallet (bookWithoutTransit: a withdrawal at the
 * average cost), then the pool's trades since (as on any observation). The
 * cycle lets it go too (cycleWithoutTransit), so the next rebuild's gain
 * counts only what stayed in the position. */
function gridAfterEpisode(
  grid: AutoGridState,
  episode: AutoGridEpisode,
  snapshot: FollowSnapshot,
): AutoGridState {
  const cycle = cycleWithoutTransit(grid.cycle, grid.book, episode.transit);
  if (grid.bookStoppedAt) return { ...grid, cycle };
  const base = bookWithoutTransit(grid.book, episode.transit);
  return gridObserved(
    { ...grid, cycle, book: base },
    snapshot.amountX,
    snapshot.amountY,
    gridDust(snapshot),
  );
}
