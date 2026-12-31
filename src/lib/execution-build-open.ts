import { accountRent, observeRentEpoch } from "./account-rent";
import { POSITION_BIN_DATA_SIZE } from "./sdk";
import { RefusalError } from "./refusal";
import { assertOpeningLiquidity } from "./dlmm-minimum-liquidity";
import type { PositionData } from "@meteora-ag/dlmm";
import { SOL_MINT } from "./quote";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import {
  buildOpeningTransactions,
  buildDepositTransactions,
  buildParallelOpeningTransactions,
} from "./opening";
import { strategyLabels } from "./strategies";
import { estimatedTipLamports } from "./transaction-delivery";
import {
  network,
  dlmmProgram,
  strategyType,
  maxInitialBins,
  programId,
} from "./meteora";
import { toAtomic, binPrice } from "./math";
import { NewBinArrayError, assertRangeBinArraysExist } from "./bin-array-rule";
import {
  entryLimitCheck,
  clockSlot,
  newAccountRent,
  startOpeningReviewChecks,
  readOpeningSettings,
} from "./opening-checks-io";
import { hasTransferFeeSetting } from "./token-transfer-tax";
import {
  activeBinTolerance,
  prepareFollowOpening,
} from "./range-follow-policy";
import {
  AUTO_GRID_MAX_BINS,
  autoGridRange,
  autoGridSettingsProblem,
  autoGridStrategy,
  autoGridTriggerMode,
  autoGridWide,
} from "./auto-grid-policy";
import {
  buildDualOpeningTransactions,
  dualOpeningSequential,
  prepareDualOpening,
} from "./auto-grid-dual-opening";
import type { BuildContext } from "./execution";
import { buildSplitLadderPartTransactions } from "./split-ladder-opening";
import { buildHeadroomOpeningTransactions } from "./headroom-opening";
import { headroomPercent, oneSidedOver } from "./headroom";
import { gridSolSide, viewBin, viewPair, viewRange } from "./grid-mirror";
import { openingSequential } from "./opening-parameters";
import { openingDepthReader } from "./lp-concentration";
import { required } from "./execution-common";

/** buildOperation's "open" and "add": the deposit in its range (the Auto
 * Grid's, the dual's or a followed opening's own), its review checks,
 * transactions, details and summary. */
export async function buildOpenAction(build: BuildContext) {
  const {
    input,
    wallet,
    options,
    c,
    user,
    address,
    pool,
    info,
    details,
    worldQuote,
  } = build;
  const position = new PublicKey(required(input.position, "Posição"));
  let minBin = required(input.minBin, "Bin inferior"),
    maxBin = required(input.maxBin, "Bin superior");
  if (minBin > maxBin) throw new Error("Faixa de bins inválida.");
  if (maxBin - minBin + 1 > maxInitialBins)
    throw new Error(
      `A faixa não pode ultrapassar ${maxInitialBins} bins por posição.`,
    );
  const x = new BN(toAtomic(input.amountX || "0", info.x.decimals)),
    y = new BN(toAtomic(input.amountY || "0", info.y.decimals));
  if (x.isZero() && y.isZero())
    throw new Error("Informe capital em pelo menos um dos tokens.");
  if (input.autoGridDual) {
    // The dual's own band: the token X above the price and the token Y
    // below it, drawn around the active bin read now (auto-grid-dual-
    // opening.ts). A token with a transfer tax is not moved by it.
    const dual = input.autoGridDual;
    if (dual.kind !== "open" || input.action !== "open")
      throw new Error("O Auto Grid dual é escolhido na abertura da posição.");
    if (
      info.x.transferTax?.status === "configured" ||
      info.y.transferTax?.status === "configured"
    )
      throw new RefusalError(
        "limit",
        "Um dos tokens desta pool cobra taxa de transferência: o Auto Grid dual ainda não move esse tipo de token. Nada foi aberto.",
      );
    const prepared = prepareDualOpening(dual.settings, {
      binStep: info.binStep,
      activeId: pool.lbPair.activeId,
    });
    minBin = input.minBin = prepared.range.minBin;
    maxBin = input.maxBin = prepared.range.maxBin;
    input.followAnchorBin = undefined;
    input.strategy = prepared.strategy;
    Object.assign(details, prepared.details);
  }
  if (input.splitLadderPart) {
    // A ladder part (split-ladder-policy.ts): its range is the part's own,
    // kept as planned, SOL only below the price; no other automation rides
    // on it.
    if (
      input.action !== "open" ||
      input.followRange ||
      input.autoGrid ||
      input.autoGridDual ||
      input.exitTrigger
    )
      throw new Error(
        "Uma parte da escada é só uma abertura, sem outra automação.",
      );
    const solX = input.splitLadderPart.solSide === "x";
    if ((solX ? info.x.mint : info.y.mint) !== SOL_MINT)
      throw new Error("A parte da escada não confere com os tokens da pool.");
    if (!(solX ? y : x).isZero())
      throw new Error(
        "Uma parte da escada fica abaixo do preço e recebe só SOL.",
      );
    input.followAnchorBin = undefined;
    Object.assign(details, {
      splitLadder: true,
      splitLadderPart: input.splitLadderPart.part + 1,
    });
  }
  if (input.nextFloor) {
    // A "próximo andar" (next-floor.ts): like a ladder part, its range is
    // kept as planned, SOL only below the price, its deposit the line read
    // from the position above it; no automation rides on it.
    if (
      input.action !== "open" ||
      input.splitLadderPart ||
      input.followRange ||
      input.autoGrid ||
      input.autoGridDual ||
      input.exitTrigger
    )
      throw new Error("O próximo andar é só uma abertura, sem automação.");
    const solX = input.nextFloor.solSide === "x";
    if ((solX ? info.x.mint : info.y.mint) !== SOL_MINT)
      throw new Error("O próximo andar não confere com os tokens da pool.");
    if (!(solX ? y : x).isZero())
      throw new Error("O próximo andar fica abaixo do preço e recebe só SOL.");
    input.followAnchorBin = undefined;
    Object.assign(details, {
      nextFloor: true,
      nextFloorSource: input.nextFloor.source,
    });
  }
  if (input.autoGrid) {
    // The grid's own range: its width below the price, its shape, up to
    // what one position holds (auto-grid-policy.ts); wider than one
    // transaction it rebalances in blocks.
    if (input.action !== "open" || !input.followRange)
      throw new Error("O Auto Grid é escolhido na abertura da posição.");
    if (input.autoGrid.accumulate) {
      const { accumulate: _legacy, ...plain } = input.autoGrid;
      input.autoGrid = plain;
    }
    const problem = autoGridSettingsProblem(input.autoGrid, info.binStep);
    if (problem) throw new Error(problem);
    // In a SOL-TOKEN pool the grid is drawn in the mirrored view
    // (grid-mirror.ts): its SOL sits ABOVE the active bin, in token X.
    const gridSide = {
      solSide: gridSolSide({ mintX: info.x.mint, mintY: info.y.mint }),
    };
    const range = viewRange(
      gridSide,
      autoGridRange(
        input.autoGrid.widthPercent,
        info.binStep,
        viewBin(gridSide, pool.lbPair.activeId),
        headroomPercent(input.autoGrid),
      ),
    );
    minBin = input.minBin = range.minBin;
    maxBin = input.maxBin = range.maxBin;
    // A grid rebalanced in blocks hands liquidity to the wallet and takes
    // it back between its blocks: a token with a transfer tax would pay
    // it twice at every rebalance. Refused before anything is built.
    if (
      autoGridWide(range.width) &&
      (hasTransferFeeSetting(pool.tokenX.mint) ||
        hasTransferFeeSetting(pool.tokenY.mint))
    )
      throw new RefusalError(
        "limit",
        `Um dos tokens desta pool cobra taxa de transferência: o Auto Grid de ${range.width} bins rebalanceia em blocos e pagaria essa taxa duas vezes a cada rebalanceamento. Use uma faixa de até ${AUTO_GRID_MAX_BINS} bins. Nada foi aberto.`,
      );
    input.followAnchorBin = undefined;
    // Its shape: Bid-Ask, or Bid-Ask + Spot (50/50) when chosen.
    input.strategy = autoGridStrategy(input.autoGrid);
    // For the review (details are flat values).
    Object.assign(details, {
      autoGridWidthPercent: input.autoGrid.widthPercent,
      autoGridTriggerPercent: input.autoGrid.triggerPercent,
      autoGridTriggerMode: autoGridTriggerMode(input.autoGrid),
      autoGridRebuildAbovePercent: input.autoGrid.rebuildAbovePercent,
      autoGridRebuildAboveMinutes: input.autoGrid.rebuildAboveMinutes,
      autoGridBins: range.width,
      // Room above the price (headroom.ts); absent as in every plan before.
      ...(headroomPercent(input.autoGrid)
        ? { autoGridAbovePercent: headroomPercent(input.autoGrid) }
        : {}),
      // The tip each of its sends would reserve (the transport now): the
      // review's cost and a wide grid's budget warning.
      autoGridTipLamports: estimatedTipLamports(),
    });
  }
  if (input.followRange) {
    // An Auto Grid in a SOL-TOKEN pool is checked in its mirrored view
    // (grid-mirror.ts): SOL (token X) only, above the price. A plain
    // follower is never mirrored (it stays refused there).
    const followSide = {
      solSide: input.autoGrid
        ? gridSolSide({ mintX: info.x.mint, mintY: info.y.mint })
        : undefined,
    };
    const [quoteMint] = viewPair(
      followSide,
      pool.tokenY.publicKey.toBase58(),
      pool.tokenX.publicKey.toBase58(),
    );
    const [viewX, viewY] = viewPair(followSide, x.toString(), y.toString());
    const viewed = viewRange(followSide, {
      minBin: input.minBin!,
      maxBin: input.maxBin!,
    });
    const prepared = prepareFollowOpening(
      {
        ...input,
        ...viewed,
        followAnchorBin:
          input.followAnchorBin === undefined
            ? undefined
            : viewBin(followSide, input.followAnchorBin),
      },
      quoteMint,
      viewX,
      viewY,
      viewBin(followSide, pool.lbPair.activeId),
      worldQuote ?? "SOL",
      input.autoGrid && headroomPercent(input.autoGrid)
        ? viewed.maxBin - viewBin(followSide, pool.lbPair.activeId)
        : 0,
    );
    const range = {
      ...prepared,
      ...viewRange(followSide, {
        minBin: prepared.minBin,
        maxBin: prepared.maxBin,
      }),
      anchor: pool.lbPair.activeId,
    };
    if (range.adjusted)
      Object.assign(details, {
        followRangeAdjusted: true,
        requestedMinBin: minBin,
        requestedMaxBin: maxBin,
      });
    minBin = input.minBin = range.minBin;
    maxBin = input.maxBin = range.maxBin;
    input.followAnchorBin = range.anchor;
  }
  if (input.headroom) {
    // One token, with bins of its own side and of the other one around the
    // price of this read (headroom-opening.ts judges it again).
    if (x.isZero() === y.isZero())
      throw new Error(
        "A faixa com espaço acima recebe um token só: deixe o outro em zero.",
      );
    if (
      !oneSidedOver({ minBin, maxBin }, pool.lbPair.activeId, {
        x: !x.isZero(),
        y: !y.isZero(),
      })
    )
      throw new Error(
        "O preço saiu da faixa durante a preparação. Atualize a pool e revise a faixa.",
      );
    details.headroom = true;
  }
  if (maxBin < pool.lbPair.activeId && !x.isZero())
    throw new Error(`Abaixo do bin ativo, use somente ${info.y.symbol}.`);
  if (minBin > pool.lbPair.activeId && !y.isZero())
    throw new Error(`Acima do bin ativo, use somente ${info.x.symbol}.`);
  // The owner's rule: never a bin array created (its rent never comes
  // back). A range through one that does not exist is refused here, before
  // anything is built, with the part of it that fits.
  const binAccounts: Awaited<ReturnType<typeof c.getMultipleAccountsInfo>> = [];
  await assertRangeBinArraysExist({
    read: async (keys) => {
      const accounts = await c.getMultipleAccountsInfo(keys, "confirmed");
      binAccounts.push(...accounts);
      return accounts;
    },
    pool: pool.pubkey,
    program: programId,
    minBin,
    maxBin,
    activeId: pool.lbPair.activeId,
    binStep: info.binStep,
    hasBitmapExtension: !!pool.binArrayBitmapExtension,
  });
  // The review's checks (opening-checks-io.ts) read while the deposit is
  // built and simulated, over the snapshot it is anchored to. Bounded,
  // they never fail the plan.
  const checkSettings = await readOpeningSettings(wallet);
  // "🛡 Limites de entrada": a limit broken refuses before anything is
  // built.
  Object.assign(
    details,
    await entryLimitCheck(
      { address: input.pool!, x: info.x, y: info.y },
      checkSettings,
    ),
  );
  build.reviewChecks = startOpeningReviewChecks(
    {
      wallet,
      network,
      pool: info,
      activeId: pool.lbPair.activeId,
      slot: clockSlot(pool),
      settings: checkSettings,
      address,
    },
    options.replan
      ? { cachedOnly: true }
      : {
          depth: openingDepthReader({
            connection: c,
            pool,
            activeId: pool.lbPair.activeId,
            binStep: info.binStep,
            x: info.x,
            y: info.y,
            wallet,
          }),
        },
  );
  if (pool.clock?.epoch != null)
    observeRentEpoch(c, BigInt(pool.clock.epoch.toString()));
  const strategy = {
    minBinId: minBin,
    maxBinId: maxBin,
    strategyType:
      strategyType[
        input.strategy === "bidask-spot" ? "spot" : input.strategy || "spot"
      ],
  };
  let previous: PositionData | undefined;
  if (input.action === "add") {
    const existing = await pool.getPosition(position);
    previous = existing.positionData;
    if (!existing.positionData.owner.equals(user))
      throw new Error("Essa posição não pertence à carteira conectada.");
    details.feeOwner = existing.positionData.feeOwner.equals(PublicKey.default)
      ? user.toBase58()
      : existing.positionData.feeOwner.toBase58();
    build.transactions = await buildDepositTransactions(
      pool,
      {
        positionPubKey: position,
        totalXAmount: x,
        totalYAmount: y,
        strategy,
        user,
        slippage: input.slippageBps / 100,
      },
      input.strategy,
    );
  } else {
    if (await c.getAccountInfo(position))
      throw new Error(
        "A posição já existe. Consulte o histórico antes de tentar novamente.",
      );
    // Position rent is returned on close. Pool accounts are never created.
    const space =
      dlmmProgram(c).account.positionV2.size +
      Math.max(0, maxBin - minBin + 1 - 70) * POSITION_BIN_DATA_SIZE;
    details.rentEstimateSol = (await accountRent(c, space)) / 1e9;
    const dualSettings =
      input.autoGridDual?.kind === "open"
        ? input.autoGridDual.settings
        : undefined;
    const openingParams = {
      positionPubKey: position,
      totalXAmount: x,
      totalYAmount: y,
      strategy,
      user,
      slippage: input.slippageBps / 100,
    };
    const headroom = input.headroom || headroomPercent(input.autoGrid) > 0;
    const ladderPart = input.splitLadderPart;
    const floor = input.nextFloor;
    build.transactions = ladderPart
      ? await buildSplitLadderPartTransactions(
          pool,
          openingParams,
          ladderPart.target,
          ladderPart.solSide,
        )
      : floor
        ? await buildSplitLadderPartTransactions(
            pool,
            openingParams,
            floor.target,
            floor.solSide,
            "floor",
          )
        : dualSettings
          ? await buildDualOpeningTransactions(
              pool,
              openingParams,
              dualSettings,
            )
          : headroom
            ? await buildHeadroomOpeningTransactions(
                pool,
                openingParams,
                input.strategy || "spot",
              )
            : await (
                input.openingMode === "parallel"
                  ? buildParallelOpeningTransactions
                  : buildOpeningTransactions
              )(pool, openingParams, input.strategy);
    // The dual's band opens in independent packets, or in sequence when it
    // is too wide for them (auto-grid-dual-opening.ts dualOpeningSequential).
    details.parallelOpening =
      ladderPart || headroom
        ? !openingSequential(strategy.maxBinId - strategy.minBinId + 1)
        : dualSettings
          ? !dualOpeningSequential(strategy.maxBinId - strategy.minBinId + 1)
          : input.openingMode === "parallel";
  }
  assertOpeningLiquidity(pool, build.transactions, binAccounts, previous);
  // The rule again over what was built (the range was read above): any
  // bin array or bitmap extension its instructions would create, whatever
  // built them, refuses the plan. The SDK's idempotent initialization of
  // one that exists passes.
  const created = await newAccountRent(
    build.transactions,
    programId,
    (data) =>
      (dlmmProgram(c).coder.instruction as BorshInstructionCoder).decode(data),
    (keys) => c.getMultipleAccountsInfo(keys, "confirmed"),
  );
  if (created.binArrays || created.bitmap)
    throw new NewBinArrayError(created.binArrays, created.bitmap);
  Object.assign(details, {
    position: position.toBase58(),
    // What the slippage is for a deposit: bins the active bin may move
    // before the program refuses it (the same conversion the builders
    // send). Reviewed with the plan and kept for the landed-range log.
    maxActiveBinSlippage: activeBinTolerance(input.slippageBps, info.binStep),
    minBin,
    maxBin,
    bins: maxBin - minBin + 1,
    minPrice: binPrice(minBin, info.binStep, info.x.decimals, info.y.decimals),
    maxPrice: binPrice(maxBin, info.binStep, info.x.decimals, info.y.decimals),
    amountX: input.amountX || "0",
    amountY: input.amountY || "0",
    symbolX: info.x.symbol,
    symbolY: info.y.symbol,
    strategy: input.strategy || "spot",
  });
  build.summary = `${input.action === "open" ? "Abrir posição" : "Adicionar liquidez"} em ${info.name}. Depósito de ${input.amountX || "0"} ${info.x.symbol} e ${input.amountY || "0"} ${info.y.symbol}.`;
  if (input.strategy === "bidask-spot")
    build.summary += ` ${strategyLabels[input.strategy]} de cada ativo, na mesma faixa e posição.`;
}
