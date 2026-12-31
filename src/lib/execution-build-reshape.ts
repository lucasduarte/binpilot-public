import { viewBin, viewPair } from "./grid-mirror";
import { randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import Decimal from "decimal.js";
import { strategyLabels } from "./strategies";
import { EXECUTION_ENGINE_VERSION } from "./execution-metrics";
import { network } from "./meteora";
import { get, put } from "./store";
import { binPrice } from "./math";
import {
  BelowFloorAlreadyShaped,
  BelowFloorLeftoverRefused,
  PriceMovedDuringBuild,
} from "./follow-rebalance";
import {
  BELOW_FLOOR_LEFTOVER_MESSAGE,
  belowFloorLeftoverTooBig,
  rebalanceNowDriftRefusal,
} from "./rebalance-now";
import { headroomEdge } from "./headroom";
import {
  buildPositionReshape,
  headroomDeposits,
  reshapeMovedBps,
  reshapeUnchanged,
} from "./position-reshape";
import { buildReshapeBlock } from "./reshape-block-build";
import { reshapeRetryEnabled, reshapeShares } from "./reshape-build-retry";
import {
  ReshapeEpisodeNothing,
  readReshapeBins,
  reshapeBlocksKeepSeparate,
  reviewReshapeEpisode,
} from "./reshape-episode-plan";
import {
  reshapeEpisodeProgress,
  reshapeEpisodeReviewText,
  reshapeEpisodeTransactions,
} from "./reshape-episode-view";
import type { BlockEpisode } from "./block-episode";
import { gridHalfRedoDue } from "./range-follow-policy";
import { autoGridDecision, autoGridStrategy } from "./auto-grid-policy";
import { assertDualLink } from "./auto-grid-dual-guard";
import { assertDualAutoRebalance } from "./auto-grid-dual-auto-build";
import {
  DUAL_ALREADY_SHAPED_TEXT,
  DualAlreadyShaped,
} from "./auto-grid-dual-auto-rebalance";
import { dualDeposits } from "./auto-grid-dual-shape";
import { dualHalfRedoDue, dualStrategyOf } from "./auto-grid-dual-policy";
import { assertOperationQuote } from "./auto-grid-guard";
import { saleOutputOf } from "./sale-output";
import type { Operation, RangeFollowRule, Strategy } from "./types";
import type { BuildContext } from "./execution";
import { planTtlMs, required } from "./execution-common";

/** buildOperation's "reshape" of one block of an episode (a wide Auto
 * Grid's rebalance or the owner's "Redistribuir por blocos"): its
 * transactions, reshape groups, details and summary. */
export async function buildReshapeBlockAction(build: BuildContext) {
  const { input, wallet, options, user, address, pool, info, details } = build;
  // One block of a reshape in blocks with one profile (reshape-blocks.ts):
  // a wide Auto Grid's rebalance (only its follower builds it, for the
  // step of the episode it wrote on the rule) or the owner's
  // "Redistribuir por blocos" (only its job builds it, for the step of
  // the episode on the plan operation the owner executed). Todo, or the
  // one this stored operation is: its rebuild before signing. The
  // window, the plan and what it may take from the wallet come from the
  // episode, never from the input.
  let episode: BlockEpisode;
  let index: number;
  let rebuild = false;
  let emptyEdge: "top" | "bottom" | undefined;
  let strategy: Strategy = "bidask";
  let feeTokenRefusal: string | undefined;
  let manualOf: Operation | undefined;
  if (input.gridBlock) {
    const rule = await get<RangeFollowRule>(
      "range-follow",
      input.followRuleId!,
      wallet,
    );
    const gridEpisode = rule?.grid?.episode;
    const step = gridEpisode?.steps[input.gridBlock.step];
    const linked =
      (rule?.state === "watching" && step?.state === "todo") ||
      (rule?.state === "moving" &&
        !!options.refreshOf &&
        rule.pendingOperation === options.refreshOf &&
        step?.state === "sent" &&
        step.operation === options.refreshOf);
    if (
      !rule?.grid ||
      !gridEpisode ||
      !step ||
      gridEpisode.id !== input.gridBlock.episode ||
      !linked ||
      rule.position !== input.position ||
      rule.pool !== address
    )
      throw new Error("Auto Grid inativo, bloco diferente ou já enviado.");
    episode = gridEpisode;
    index = input.gridBlock.step;
    rebuild = gridEpisode.kind === "rebuild";
    if (rebuild) emptyEdge = headroomEdge(rule);
    // Its label: the episode's target was planned in the grid's shape.
    strategy = autoGridStrategy(rule.grid.settings);
    feeTokenRefusal =
      "O Auto Grid em blocos não aceita token com taxa de transferência: cada bloco pagaria a taxa duas vezes. Nada foi enviado.";
  } else {
    const block = input.reshapeBlock!;
    const parent = await get<Operation>("operation", block.operation, wallet);
    const planned = parent?.reshapeEpisode;
    const step = planned?.steps[block.step];
    const linked =
      planned?.state === "running" &&
      (step?.state === "todo" ||
        (!!options.refreshOf &&
          step?.state === "sent" &&
          step.operation === options.refreshOf));
    if (
      !parent ||
      parent.cancelledAt ||
      parent.wallet !== wallet ||
      parent.network !== network ||
      parent.input.action !== "reshape" ||
      !planned ||
      !step ||
      planned.id !== block.episode ||
      !linked ||
      parent.input.position !== input.position ||
      parent.input.pool !== address
    )
      throw new Error(
        "Redistribuição em blocos parada, bloco diferente ou já enviado.",
      );
    episode = planned;
    index = block.step;
    strategy = planned.strategy;
    manualOf = parent;
  }
  const step = episode.steps[index];
  input.strategy = strategy;
  input.reshapeMode = "full";
  const position = await pool.getPosition(
    new PublicKey(required(input.position, "Posição")),
  );
  const d = position.positionData;
  if (
    (input.minBin !== undefined && input.minBin !== d.lowerBinId) ||
    (input.maxBin !== undefined && input.maxBin !== d.upperBinId)
  )
    throw new Error(
      "A faixa da posição mudou. Atualize antes de redistribuir os bins.",
    );
  const built = await buildReshapeBlock(pool, position, user, {
    target: episode.target,
    window: { minBin: step.minBin, maxBin: step.maxBin },
    ...(step.remove ? { remove: step.remove } : {}),
    ...(step.add ? { add: step.add } : {}),
    available: {
      x: BigInt(episode.transit.x || "0"),
      y: BigInt(episode.transit.y || "0"),
    },
    rebuild,
    ...(emptyEdge ? { emptyEdge } : {}),
    // The plan capped it, or no block after it takes that token: it may
    // take all the episode has in the wallet, scaled down, never more.
    cap: (() => {
      const later = episode.steps
        .slice(index + 1)
        .filter((s) => s.state === "todo" || s.state === "sent");
      const lastToTake = (plan: "planX" | "planY") =>
        !later.some((s) => BigInt(s[plan] ?? "0") < 0n);
      return {
        x: !!step.cap?.x || lastToTake("planX"),
        y: !!step.cap?.y || lastToTake("planY"),
      };
    })(),
    ...(feeTokenRefusal ? { feeTokenRefusal } : {}),
  });
  input.minBin = built.range.minBin;
  input.maxBin = built.range.maxBin;
  build.transactions = built.transactions;
  build.reshapeGroups = {
    mode: "full",
    blocks: undefined,
    range: built.window,
    setupInstructions: built.setupInstructions,
    atomicInstructions: built.atomicInstructions,
    preview: { active: built.active, bins: built.previewBins },
    snapshotSlot: built.snapshotSlot,
    minimumContextSlot: built.minimumContextSlot,
  };
  const units = (raw: bigint | string, decimals: number) =>
    new Decimal(raw.toString()).div(new Decimal(10).pow(decimals)).toString();
  Object.assign(details, built.window, {
    position: position.publicKey.toBase58(),
    strategy,
    reshape: true,
    // Accounted as one block of an episode, the Auto Grid's or the
    // owner's: the funding gate, the liquidity flows and the
    // verification read the mode from here.
    reshapeMode: "grid-block",
    decimalsX: info.x.decimals,
    decimalsY: info.y.decimals,
    activeId: built.active,
    bins: built.window.maxBin - built.window.minBin + 1,
    gridBlockEpisode: episode.id,
    gridBlockStep: index,
    gridBlockKind: rebuild ? "rebuild" : "rebalance",
    ...(manualOf ? { reshapeEpisodeOf: manualOf.id } : {}),
    gridBlockRemoves: JSON.stringify(built.removes),
    gridBlockAdds: JSON.stringify(built.adds),
    // The liquidity this block hands to the wallet (+) or takes (-), the
    // fees it claims with it (a rebuild) and what the program lets it
    // take: atomic units.
    gridBlockNetXRaw: built.net.x.toString(),
    gridBlockNetYRaw: built.net.y.toString(),
    gridBlockFeesXRaw: built.fees.x.toString(),
    gridBlockFeesYRaw: built.fees.y.toString(),
    gridBlockMaxDepositXRaw: built.maxDeposit.x.toString(),
    gridBlockMaxDepositYRaw: built.maxDeposit.y.toString(),
    gridBlockWrapXRaw: built.wrapped.x.toString(),
    gridBlockWrapYRaw: built.wrapped.y.toString(),
    gridBlockAfterMinBin: built.rangeAfter.minBin,
    gridBlockAfterMaxBin: built.rangeAfter.maxBin,
    gridBlockClaimsFees: built.claim,
    ...(built.capped.x ? { gridBlockCappedX: true } : {}),
    ...(built.capped.y ? { gridBlockCappedY: true } : {}),
    ...(built.crossed
      ? {
          gridBlockCrossedMinBin: built.crossed.minBin,
          gridBlockCrossedMaxBin: built.crossed.maxBin,
        }
      : {}),
    amountX: units(built.hold.x, info.x.decimals),
    amountY: units(built.hold.y, info.y.decimals),
    remainderX: units(built.remainderXRaw, info.x.decimals),
    remainderY: units(built.remainderYRaw, info.y.decimals),
    minPrice: binPrice(
      built.window.minBin,
      info.binStep,
      info.x.decimals,
      info.y.decimals,
    ),
    maxPrice: binPrice(
      built.window.maxBin,
      info.binStep,
      info.x.decimals,
      info.y.decimals,
    ),
    rentEstimateSol: built.rentEstimateSol,
  });
  const real = episode.steps.filter((s) => s.state !== "skipped");
  const draws = built.net.x < 0n || built.net.y < 0n;
  // The owner's count: the blocks that landed and the ones its plan
  // still sends (a new plan leaves out the ones already in shape).
  const progress = manualOf
    ? reshapeEpisodeProgress(manualOf.reshapeEpisode!)
    : undefined;
  build.summary = manualOf
    ? `Redistribuir ${info.name} em blocos (${strategyLabels[strategy]} numa rampa só): bloco ${Math.min(progress!.total, progress!.done + 1)} de ${progress!.total}, bins ${built.window.minBin} a ${built.window.maxBin}, sem swap, no mesmo endereço da posição. Retira e deposita o bloco na mesma transação${draws ? ", usando só o que os blocos anteriores devolveram à carteira" : ""}.`
    : `Rebalancear ${info.name} em blocos (Auto Grid): bloco ${real.indexOf(step) + 1} de ${real.length}, bins ${built.window.minBin} a ${built.window.maxBin}, sem swap, no mesmo endereço da posição. Retira e deposita o bloco na mesma transação${draws ? ", usando só o que os blocos anteriores devolveram à carteira" : ""}.`;
}

/** buildOperation's other "reshape": the owner's, the Auto Grid's or the
 * dual's redistribution of the whole range, in one transaction, in blocks or
 * in its two sides. The owner's reshape in blocks holds no transaction: its
 * plan is returned (and stored, unless persist is false), and buildOperation
 * returns it as it is. */
export async function buildReshapeAction(build: BuildContext) {
  const {
    input,
    wallet,
    options,
    buildStarted,
    deliveryRead,
    user,
    address,
    pool,
    info,
    details,
    worldQuote,
  } = build;
  let gridRule: RangeFollowRule | null = null;
  let dualRule: Awaited<ReturnType<typeof assertDualLink>> | null = null;
  if (input.followRuleId) {
    // An Auto Grid rebalance: only the follower builds it, for its own
    // position, while it watches; always the whole range, in its shape.
    const rule = await get<RangeFollowRule>(
      "range-follow",
      input.followRuleId,
      wallet,
    );
    const linked =
      rule?.state === "watching" ||
      (rule?.state === "moving" &&
        !!options.refreshOf &&
        rule.pendingOperation === options.refreshOf);
    if (
      !rule?.grid ||
      !linked ||
      rule.position !== input.position ||
      rule.pool !== address
    )
      throw new Error("Auto Grid inativo ou posição diferente.");
    if (options.reshapeRanges)
      throw new Error("O Auto Grid redistribui a faixa inteira.");
    gridRule = rule;
    // The grid's shape (its settings), whatever the input says.
    input.strategy = autoGridStrategy(rule.grid.settings);
    // Always the whole range: in one transaction, or (range-follow asks
    // for it only after the compute limit refused that) cut at the
    // active bin into its two sides.
    input.reshapeMode = input.reshapeMode === "sides" ? "sides" : "full";
  } else if (input.autoGridDual) {
    // The dual's rebalance: the same band, the shape it was asked in, the
    // whole range in one transaction or cut at the active bin into its two
    // sides (auto-grid-dual-follower.ts picks which), never a swap.
    dualRule = await assertDualLink(input, wallet, address, options.refreshOf);
    if (options.reshapeRanges)
      throw new Error("O Auto Grid dual redistribui a faixa inteira.");
    const dual = input.autoGridDual;
    if (dual.kind !== "rebalance")
      throw new Error("Operação do Auto Grid dual inválida.");
    input.strategy = dualStrategyOf(dual.shape);
    // A band (or a side of it) wider than one transaction goes in blocks:
    // one profile over the whole band, block after block (reshape-episode.ts).
    input.reshapeMode =
      input.reshapeMode === "sides" || input.reshapeMode === "blocks"
        ? input.reshapeMode
        : "full";
  }
  const position = await pool.getPosition(
    new PublicKey(required(input.position, "Posição")),
  );
  const strategy = required(input.strategy, "Preset");
  const dualShape =
    input.autoGridDual?.kind === "rebalance"
      ? input.autoGridDual.shape
      : undefined;
  const d = position.positionData;
  if (
    (input.minBin !== undefined && input.minBin !== d.lowerBinId) ||
    (input.maxBin !== undefined && input.maxBin !== d.upperBinId)
  )
    throw new Error(
      "A faixa da posição mudou. Atualize antes de redistribuir os bins.",
    );
  // The owner's reshape in blocks: one profile over the whole range,
  // the single reshape's (reshape-episode-plan.ts), its blocks sent one
  // after another after his click (reshape-episode.ts). The plan is all
  // this review holds: no block is built before the one before it
  // landed. Kept on the older plan of separate blocks, below: the
  // pending blocks of such a plan (reshapeRanges), and a token with a
  // transfer fee, which every hand-back and draw between blocks would
  // pay twice (each block with its own ramp, said so).
  const feeToken = reshapeBlocksKeepSeparate({
    x: pool.tokenX.mint,
    y: pool.tokenY.mint,
  });
  if (dualRule && input.reshapeMode === "blocks" && feeToken)
    throw new Error(
      "Token com taxa de transferência: o Auto Grid dual não redistribui em blocos (o que um bloco devolve à carteira e o próximo põe de volta pagaria a taxa duas vezes). Nada foi enviado.",
    );
  if (
    input.reshapeMode === "blocks" &&
    !gridRule &&
    !options.reshapeRanges &&
    !feeToken
  ) {
    const read = await readReshapeBins(pool, position, user);
    let reviewed: ReturnType<typeof reviewReshapeEpisode>;
    try {
      reviewed = reviewReshapeEpisode({
        ...read,
        binStep: info.binStep,
        strategy,
        ...(dualShape?.kind === "mix"
          ? { bidaskPercent: dualShape.bidaskPercent }
          : {}),
        token: {
          decimalsX: info.x.decimals,
          decimalsY: info.y.decimals,
          symbolX: info.x.symbol,
        },
      });
    } catch (error) {
      // The dual's own rebalance already in its shape: handled, not sent.
      if (dualRule && error instanceof ReshapeEpisodeNothing)
        throw new DualAlreadyShaped(DUAL_ALREADY_SHAPED_TEXT);
      throw error;
    }
    if (dualRule && input.autoGridDual?.kind === "rebalance") {
      // The same checks as the dual's rebalance in one transaction, on the
      // plan of the whole band: the preview the owner confirmed, a half
      // still due, the trigger (or the price still out of the band) at the
      // price it is planned on, something to move, the leftover ceiling.
      const dual = input.autoGridDual;
      if (dual.at !== undefined) {
        const drift = rebalanceNowDriftRefusal(
          dual.at,
          read.active,
          info.binStep,
        );
        if (drift) throw new PriceMovedDuringBuild(drift);
      }
      if (
        dual.finishHalf === true &&
        dual.now !== true &&
        !dualHalfRedoDue(dualRule, read.active)
      )
        throw new PriceMovedDuringBuild(
          "O preço saiu da faixa enquanto o rebalanceamento que ficou pela metade era refeito. Nada foi enviado; a próxima leitura decide de novo.",
          true,
        );
      assertDualAutoRebalance(
        dualRule,
        dual,
        {
          active: read.active,
          bins: reviewed.previewBins,
          amountXRaw: reviewed.total.x.toString(),
          amountYRaw: reviewed.total.y.toString(),
          remainderXRaw: reviewed.plan.leftover.x.toString(),
          remainderYRaw: reviewed.plan.leftover.y.toString(),
        },
        info.binStep,
      );
    }
    input.minBin = read.range.minBin;
    input.maxBin = read.range.maxBin;
    const units = (raw: bigint, decimals: number) =>
      new Decimal(raw.toString()).div(new Decimal(10).pow(decimals)).toString();
    Object.assign(details, read.range, {
      position: position.publicKey.toBase58(),
      strategy,
      reshape: true,
      // Not "blocks" (the older plan of separate blocks, one transaction
      // each on this operation): this one holds no transaction.
      reshapeMode: "episode",
      decimalsX: info.x.decimals,
      decimalsY: info.y.decimals,
      activeId: read.active,
      bins: read.range.maxBin - read.range.minBin + 1,
      amountX: units(reviewed.total.x, info.x.decimals),
      amountY: units(reviewed.total.y, info.y.decimals),
      // The rounding the profile cannot place: back to the wallet at the
      // end, as the single reshape's remainder.
      remainderX: units(reviewed.plan.leftover.x, info.x.decimals),
      remainderY: units(reviewed.plan.leftover.y, info.y.decimals),
      reshapeBlockCount: reshapeEpisodeTransactions(reviewed.episode),
      // The dual's budget reserves its blocks (auto-grid-dual-follower.ts
      // dualCostReservation); the same band takes no new account.
      ...(dualRule ? { rentEstimateSol: 0 } : {}),
      minPrice: binPrice(
        read.range.minBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
      maxPrice: binPrice(
        read.range.maxBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
    });
    build.summary = dualRule
      ? `Auto Grid dual: rebalancear ${info.name} em blocos (${strategyLabels[strategy]} numa rampa só sobre a faixa inteira), mantendo a faixa e o endereço da posição, sem swap: ${reshapeEpisodeTransactions(reviewed.episode)} bloco(s), um depois do outro, cada um uma transação. O que um bloco devolve à carteira vai para o próximo e nunca é vendido nem varrido; se um bloco falhar, o Auto Grid dual tenta de novo sozinho.`
      : `Redistribuir ${info.name} com ${strategyLabels[strategy]} em blocos, mantendo a faixa e o endereço da posição. ${reshapeEpisodeReviewText(reviewed.episode)}`;
    const now = Date.now();
    const operation: Operation = {
      id: randomUUID(),
      wallet,
      network,
      // Only the dollar world writes it: SOL operations stay
      // byte-identical.
      ...(worldQuote === "USDC" ? { quote: "USDC" as const } : {}),
      input,
      summary: build.summary,
      details,
      delivery: await deliveryRead,
      metrics: {
        schemaVersion: 1,
        engineVersion: EXECUTION_ENGINE_VERSION,
        buildMs: Math.round(performance.now() - buildStarted),
      },
      reshapePreview: { active: read.active, bins: reviewed.previewBins },
      reshapeEpisode: reviewed.episode,
      status: "review",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + planTtlMs()).toISOString(),
      steps: [],
    };
    assertOperationQuote(operation);
    if (options.persist !== false)
      await put("operation", operation.id, wallet, operation);
    return operation;
  }
  const built = await buildPositionReshape(
    pool,
    position,
    {
      strategy,
      mode: input.reshapeMode,
      selectedRanges: options.reshapeRanges,
      belowFloorToken:
        gridRule?.grid &&
        (input.rebalanceNow === true || input.belowFloorExit === true) &&
        viewBin(gridRule, pool.lbPair.activeId) < gridRule.minBin
          ? gridRule.solSide === "x"
            ? "y"
            : "x"
          : undefined,
      // The dual redeposits in the shape of the request (a Bid-Ask +
      // Spot with its own split included).
      ...(dualShape
        ? {
            depositsFor: (
              range: { minBin: number; maxBin: number },
              active: number,
              binStep: number,
              x: BN,
              y: BN,
            ) => dualDeposits(range, active, binStep, x, y, dualShape),
          }
        : // A grid with room above the price (headroom.ts): while it holds only
          // SOL, that goes only under the price.
          headroomEdge(gridRule)
          ? {
              depositsFor: (
                range: { minBin: number; maxBin: number },
                active: number,
                binStep: number,
                x: BN,
                y: BN,
              ) => headroomDeposits(range, active, binStep, x, y, strategy),
            }
          : {}),
    },
    user,
  );
  // The owner confirmed a preview of the dual's rebalance at one price: a
  // build at a price that moved past the drift limit from it is not what
  // he saw.
  if (
    dualRule &&
    input.autoGridDual?.kind === "rebalance" &&
    input.autoGridDual.at !== undefined
  ) {
    const drift = rebalanceNowDriftRefusal(
      input.autoGridDual.at,
      built.active,
      info.binStep,
    );
    if (drift) throw new PriceMovedDuringBuild(drift);
  }
  // The follower finishing a rebalance one side of which stayed undone:
  // the half must still be due at the price this is built on.
  if (
    dualRule &&
    input.autoGridDual?.kind === "rebalance" &&
    input.autoGridDual.finishHalf === true &&
    input.autoGridDual.now !== true &&
    !dualHalfRedoDue(dualRule, built.active)
  )
    throw new PriceMovedDuringBuild(
      "O preço saiu da faixa enquanto o rebalanceamento que ficou pela metade era refeito. Nada foi enviado; a próxima leitura decide de novo.",
      true,
    );
  // The dual's OWN automatic rebalance (built now or rebuilt before
  // signing) is only what its trigger asks for at the active bin it is
  // built on, and only when it would move something.
  if (dualRule && input.autoGridDual?.kind === "rebalance")
    assertDualAutoRebalance(
      dualRule,
      input.autoGridDual,
      {
        active: built.active,
        bins: built.preview.bins,
        amountXRaw: built.amountXRaw,
        amountYRaw: built.amountYRaw,
        remainderXRaw: built.remainderXRaw,
        remainderYRaw: built.remainderYRaw,
      },
      info.binStep,
    );
  // An Auto Grid rebalance (built now or rebuilt before signing) is
  // only what its trigger asks for at the active bin it is built on
  // (or the owner's explicit "Rebalancear agora", in the range):
  // otherwise nothing is built, and the next observation decides.
  if (gridRule?.grid) {
    // The rule's view (mirrored for a SOL-TOKEN grid: grid-mirror.ts); the
    // build is on real bins.
    const viewActive = viewBin(gridRule, built.active);
    let decision = autoGridDecision(
      {
        ...gridRule.grid.settings,
        minBin: gridRule.minBin,
        maxBin: gridRule.maxBin,
        lastBin: gridRule.grid.lastBin,
        lastDirection: gridRule.grid.lastDirection,
      },
      viewActive,
      info.binStep,
      Date.now(),
      // Only the owner's explicit request skips the trigger (the price
      // still has to be inside the range, or under the floor with only
      // token); the follower's own exit under the floor is the other.
      {
        rebalanceNow: input.rebalanceNow === true,
        belowFloorExit: input.belowFloorExit === true,
      },
    );
    // The follower finishing a rebalance that one side of left undone:
    // the price need not be at the trigger, but the half must still be
    // due at the price this is built on (inside the range, within its
    // tries and its window).
    if (
      decision.kind === "wait" &&
      input.finishHalf === true &&
      gridHalfRedoDue(gridRule, viewActive, Date.now())
    )
      decision = {
        kind: "rebalance",
        direction: viewActive >= gridRule.grid.lastBin ? "up" : "down",
      };
    if (decision.kind !== "rebalance")
      throw new PriceMovedDuringBuild(
        input.rebalanceNow === true
          ? "O preço subiu acima do topo da faixa enquanto o rebalanceamento era montado. Nada foi enviado; acima do topo o Auto Grid refaz a faixa."
          : input.belowFloorExit === true
            ? "O preço voltou para a faixa enquanto a redistribuição abaixo do piso era montada. Nada foi enviado; a próxima leitura decide de novo."
            : input.finishHalf === true
              ? "O preço saiu da faixa enquanto o rebalanceamento que ficou pela metade era refeito. Nada foi enviado; a próxima leitura decide de novo."
              : "O preço saiu do gatilho do Auto Grid enquanto o rebalanceamento era montado. Nada foi enviado; a próxima leitura decide de novo.",
        true,
      );
    // Under the floor the whole position is token: the redistribution
    // may leave at most a hair of it in the wallet (the units the shape
    // cannot place), and the follower's own one is not even sent when
    // the position is already in the grid's shape.
    if (decision.kind === "rebalance" && decision.belowFloor) {
      // Under the floor the position is all token: X, or Y in SOL-TOKEN.
      const [[tokenLeft, tokenAll]] = viewPair(
        gridRule,
        [built.remainderXRaw, built.amountXRaw],
        [built.remainderYRaw, built.amountYRaw],
      );
      if (belowFloorLeftoverTooBig(tokenLeft, tokenAll))
        throw new BelowFloorLeftoverRefused(BELOW_FLOOR_LEFTOVER_MESSAGE);
      if (
        input.belowFloorExit === true &&
        (reshapeUnchanged(built.preview.bins) ||
          reshapeMovedBps(built.preview.bins) < 50)
      )
        throw new BelowFloorAlreadyShaped(
          "A posição já está na forma do grid: a redistribuição abaixo do piso não mudaria nada relevante. Nada foi enviado.",
        );
    }
  }
  // The owner confirmed a preview at one price: a build (or the rebuild
  // before signing) at a price that moved past the drift limit from it is
  // not what he saw.
  if (input.rebalanceNow === true && input.rebalanceNowAt !== undefined) {
    // The preview's active bin is in the rule's view (mirrored for a
    // SOL-TOKEN grid: grid-mirror.ts).
    const drift = rebalanceNowDriftRefusal(
      input.rebalanceNowAt,
      gridRule ? viewBin(gridRule, built.active) : built.active,
      info.binStep,
    );
    if (drift) throw new PriceMovedDuringBuild(drift);
  }
  input.minBin = built.range.minBin;
  input.maxBin = built.range.maxBin;
  build.transactions = built.transactions;
  build.reshapeGroups = built;
  if (
    reshapeRetryEnabled() &&
    built.mode === "full" &&
    !gridRule &&
    !dualRule
  ) {
    const shares = reshapeShares(d.positionBinData);
    if (shares) details.reshape6004Shares = shares;
  }
  Object.assign(details, built.range, {
    position: position.publicKey.toBase58(),
    strategy,
    reshape: true,
    // The two sides of a grid are accounted as blocks (one independent,
    // self-funded transaction each): operation-funding, the liquidity
    // flows and the verification read the mode from here.
    reshapeMode: built.mode === "sides" ? "blocks" : built.mode,
    decimalsX: info.x.decimals,
    decimalsY: info.y.decimals,
    activeId: built.active,
    bins: built.range.maxBin - built.range.minBin + 1,
    amountX: new Decimal(built.amountXRaw)
      .div(new Decimal(10).pow(info.x.decimals))
      .toString(),
    amountY: new Decimal(built.amountYRaw)
      .div(new Decimal(10).pow(info.y.decimals))
      .toString(),
    remainderX: new Decimal(built.remainderXRaw)
      .div(new Decimal(10).pow(info.x.decimals))
      .toString(),
    remainderY: new Decimal(built.remainderYRaw)
      .div(new Decimal(10).pow(info.y.decimals))
      .toString(),
    residualNetX: new Decimal(built.residualNetXRaw)
      .div(new Decimal(10).pow(info.x.decimals))
      .toString(),
    residualNetY: new Decimal(built.residualNetYRaw)
      .div(new Decimal(10).pow(info.y.decimals))
      .toString(),
    residualTaxX: new Decimal(built.residualTaxXRaw)
      .div(new Decimal(10).pow(info.x.decimals))
      .toString(),
    residualTaxY: new Decimal(built.residualTaxYRaw)
      .div(new Decimal(10).pow(info.y.decimals))
      .toString(),
    transferFeeMode: built.transferFeeMode,
    ...(built.transferFeeEpoch === null
      ? {}
      : { transferFeeEpoch: built.transferFeeEpoch }),
    minPrice: binPrice(
      built.range.minBin,
      info.binStep,
      info.x.decimals,
      info.y.decimals,
    ),
    maxPrice: binPrice(
      built.range.maxBin,
      info.binStep,
      info.x.decimals,
      info.y.decimals,
    ),
    rentEstimateSol: built.rentEstimateSol,
  });
  build.summary =
    built.mode === "blocks"
      ? `Redistribuir ${info.name} com ${strategyLabels[strategy]} dentro de cada bloco de até 35 bins, mantendo a faixa e o endereço da posição: cada bloco com a sua própria rampa, o resultado difere da faixa inteira${feeToken ? " (taxa de transferência num dos tokens, ou não confirmada: uma rampa só pagaria a taxa duas vezes entre blocos)" : ""}. Cada bloco retira e redeposita atomicamente; os blocos são executados em sequência.`
      : built.mode === "sides"
        ? `Redistribuir ${info.name} com ${strategyLabels[strategy]}, mantendo a faixa e o endereço da posição, em duas transações independentes: o lado do token (do bin ativo para cima) e o lado do ${saleOutputOf(worldQuote).name} (abaixo dele). Cada lado retira e redeposita toda a sua liquidez.`
        : `Redistribuir ${info.name} com ${strategyLabels[strategy]}, mantendo a faixa e o endereço da posição. Retirada e redepósito na mesma transação.`;
}
