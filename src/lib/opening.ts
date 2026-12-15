import type DLMM from "@meteora-ag/dlmm";
import {
  ComputeBudgetProgram,
  type Keypair,
  TransactionInstruction,
  Transaction,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
} from "@solana/spl-token";
import {
  DEFAULT_BIN_PER_POSITION,
  MAX_BINS_PER_POSITION,
  MAX_ACTIVE_BIN_SLIPPAGE,
  MAX_RESIZE_LENGTH,
  StrategyType,
} from "./sdk";
import type { Strategy } from "./types";
import BN from "bn.js";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import {
  buildLiquidityStrategyParameters,
  getLiquidityStrategyParameterBuilder,
  chunkDepositWithRebalanceEndpoint,
  getAndCapMaxActiveBinSlippage,
} from "./sdk";

// Both profiles are linear in the same bin coordinate. Sum coefficients instead
// of encoding thousands of rounded weights or depositing the range twice.
export function mixedParameters(
  params: OpeningParams,
  activeId: number,
  binStep: number,
) {
  const parts = splitMixedCapital(params);
  const min = new BN(params.strategy.minBinId - activeId),
    max = new BN(params.strategy.maxBinId - activeId);
  const build = (p: OpeningParams) =>
    buildLiquidityStrategyParameters(
      p.totalXAmount,
      p.totalYAmount,
      min,
      max,
      new BN(binStep),
      params.strategy.singleSidedX ?? params.totalYAmount.isZero(),
      new BN(activeId),
      getLiquidityStrategyParameterBuilder(p.strategy.strategyType),
    );
  const a = build(parts.spot),
    b = build(parts.bidask);
  return {
    x0: a.x0.add(b.x0),
    y0: a.y0.add(b.y0),
    deltaX: a.deltaX.add(b.deltaX),
    deltaY: a.deltaY.add(b.deltaY),
  };
}
async function buildMixedTransactions(
  pool: DLMM,
  params: OpeningParams,
  initialize: boolean,
) {
  const strategy = {
    ...params.strategy,
    singleSidedX: params.strategy.singleSidedX ?? params.totalYAmount.isZero(),
  };
  const slippage = params.slippage ?? 0.5;
  const groups = await chunkDepositWithRebalanceEndpoint(
    pool,
    strategy,
    slippage,
    getAndCapMaxActiveBinSlippage(
      slippage,
      pool.lbPair.binStep,
      MAX_ACTIVE_BIN_SLIPPAGE,
    ),
    params.positionPubKey,
    strategy.minBinId,
    strategy.maxBinId,
    mixedParameters(params, pool.lbPair.activeId, pool.lbPair.binStep),
    params.user,
    params.user,
    false,
  );
  const transactions = groups.map((ixs) => new Transaction().add(...ixs));
  // The non-parallel SDK helper creates native ATAs, but expects other ATAs
  // to exist. Idempotent creation also supports deposits into old positions.
  const atas = [pool.tokenX, pool.tokenY]
    .filter((token) => !token.publicKey.equals(NATIVE_MINT))
    .map((token) =>
      createAssociatedTokenAccountIdempotentInstruction(
        params.user,
        getAssociatedTokenAddressSync(
          token.publicKey,
          params.user,
          false,
          token.owner,
        ),
        params.user,
        token.publicKey,
        token.owner,
      ),
    );
  if (initialize) {
    const init = await pool.program.methods
      .initializePosition(
        strategy.minBinId,
        Math.min(
          DEFAULT_BIN_PER_POSITION.toNumber(),
          strategy.maxBinId - strategy.minBinId + 1,
        ),
      )
      .accountsPartial({
        position: params.positionPubKey,
        lbPair: pool.pubkey,
        owner: params.user,
        payer: params.user,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .instruction();
    transactions.unshift(
      new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }),
        init,
        ...atas,
      ),
    );
  } else if (atas.length) {
    transactions.unshift(
      new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100000 }),
        ...atas,
      ),
    );
  }
  return transactions;
}

type OpeningParams = Parameters<
  DLMM["initializePositionAndAddLiquidityByStrategy"]
>[0];
export const maxParallelOpeningBins =
  DEFAULT_BIN_PER_POSITION.toNumber() + MAX_RESIZE_LENGTH.toNumber() * 5;
export function preserveParallelRange(
  pool: Pick<DLMM, "program">,
  transactions: Transaction[],
) {
  const coder = pool.program.coder.instruction as BorshInstructionCoder;
  return transactions.map((tx) =>
    new Transaction().add(
      ...tx.instructions.map((ix) => {
        if (!ix.programId.equals(pool.program.programId)) return ix;
        const decoded = coder.decode(ix.data);
        if (decoded?.name !== "rebalanceLiquidity") return ix;
        const data = decoded.data as { params: Record<string, unknown> };
        // SDK 1.9.14 compares an index with chunkBinRange.length (function arity),
        // not the array length, so the third packet can shrink the right side.
        // Keep both approved edges in every independently executed packet. This
        // is safe in any landing order and preserves the entire reviewed range.
        return new TransactionInstruction({
          ...ix,
          data: coder.encode(decoded.name, {
            ...data,
            params: { ...data.params, shrinkMode: 3 },
          }),
        });
      }),
    ),
  );
}
export async function buildParallelOpeningTransactions(
  pool: DLMM,
  params: OpeningParams,
  strategy?: Strategy,
) {
  params = {
    ...params,
    strategy: {
      ...params.strategy,
      singleSidedX:
        params.strategy.singleSidedX ?? params.totalYAmount.isZero(),
    },
  };
  const width = params.strategy.maxBinId - params.strategy.minBinId + 1;
  if (
    !Number.isSafeInteger(width) ||
    width <= 70 ||
    width > maxParallelOpeningBins
  )
    throw new Error(
      `Abertura paralela exige de 71 a ${maxParallelOpeningBins} bins na mesma posição. Use a abertura sequencial para faixas maiores.`,
    );
  const unsignedPosition = {
    publicKey: params.positionPubKey,
    get secretKey(): Uint8Array {
      throw new Error("A posição só pode ser assinada no cofre local.");
    },
  } as Keypair;
  if (strategy !== "bidask-spot") {
    const response =
      await pool.initializeMultiplePositionAndAddLiquidityByStrategy2(
        async (count) => {
          if (count !== 1)
            throw new Error(
              "Esta faixa exige várias posições; use a abertura sequencial.",
            );
          return [unsignedPosition];
        },
        params.totalXAmount,
        params.totalYAmount,
        params.strategy,
        params.user,
        params.user,
        params.slippage ?? 0.5,
      );
    if (
      response.instructionsByPositions.length !== 1 ||
      !response.lookupTableAddress ||
      !response.instructionsByPositions[0].positionKeypair.publicKey.equals(
        params.positionPubKey,
      )
    )
      throw new Error("Plano paralelo do SDK inconsistente.");
    return preserveParallelRange(
      pool,
      response.instructionsByPositions[0].transactionInstructions.map((ixs) =>
        new Transaction().add(...ixs),
      ),
    );
  }
  const init = await pool.program.methods
    .initializePosition2(params.strategy.minBinId, 70)
    .accountsPartial({
      position: params.positionPubKey,
      lbPair: pool.pubkey,
      owner: params.user,
      payer: params.user,
    })
    .instruction();
  const resize: TransactionInstruction[] = [];
  for (
    let upper = params.strategy.minBinId + 69;
    upper < params.strategy.maxBinId;

  ) {
    upper = Math.min(
      params.strategy.maxBinId,
      upper + MAX_RESIZE_LENGTH.toNumber(),
    );
    resize.push(
      await pool.program.methods
        .increasePositionLength2(upper)
        .accountsPartial({
          position: params.positionPubKey,
          lbPair: pool.pubkey,
          owner: params.user,
          funder: params.user,
        })
        .instruction(),
    );
  }
  const slippage = params.slippage ?? 0.5;
  const groups = await chunkDepositWithRebalanceEndpoint(
    pool,
    params.strategy,
    slippage,
    getAndCapMaxActiveBinSlippage(
      slippage,
      pool.lbPair.binStep,
      MAX_ACTIVE_BIN_SLIPPAGE,
    ),
    params.positionPubKey,
    params.strategy.minBinId,
    params.strategy.maxBinId,
    mixedParameters(params, pool.lbPair.activeId, pool.lbPair.binStep),
    params.user,
    params.user,
    true,
  );
  return preserveParallelRange(
    pool,
    groups.map((ixs) =>
      new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
        init,
        ...resize,
        ...ixs,
      ),
    ),
  );
}

export function splitMixedCapital(params: OpeningParams) {
  for (const amount of [params.totalXAmount, params.totalYAmount]) {
    if (amount.isNeg() || (!amount.isZero() && amount.ltn(2)))
      throw new Error(
        "O preset mesclado precisa de pelo menos 2 unidades mínimas de cada ativo utilizado.",
      );
  }
  // Keep integer precision: the odd atomic unit belongs to Spot.
  const bidX = params.totalXAmount.divn(2);
  const bidY = params.totalYAmount.divn(2);
  return {
    spot: {
      ...params,
      totalXAmount: params.totalXAmount.sub(bidX),
      totalYAmount: params.totalYAmount.sub(bidY),
      strategy: { ...params.strategy, strategyType: StrategyType.Spot },
    },
    bidask: {
      ...params,
      totalXAmount: bidX,
      totalYAmount: bidY,
      strategy: { ...params.strategy, strategyType: StrategyType.BidAsk },
    },
  };
}

export async function buildDepositTransactions(
  pool: DLMM,
  params: OpeningParams,
  strategy?: Strategy,
): Promise<Transaction[]> {
  if (strategy !== "bidask-spot")
    return pool.addLiquidityByStrategyChunkable(params);
  if (pool.program && pool.lbPair)
    return buildMixedTransactions(pool, params, false);
  const parts = splitMixedCapital(params);
  return [
    ...(await pool.addLiquidityByStrategyChunkable(parts.spot)),
    ...(await pool.addLiquidityByStrategyChunkable(parts.bidask)),
  ];
}

export async function buildOpeningTransactions(
  pool: DLMM,
  params: OpeningParams,
  strategy?: Strategy,
): Promise<Transaction[]> {
  const width = params.strategy.maxBinId - params.strategy.minBinId + 1;
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    width > MAX_BINS_PER_POSITION.toNumber()
  )
    throw new Error(
      `A faixa deve conter de 1 a ${MAX_BINS_PER_POSITION.toNumber()} bins.`,
    );
  if (strategy === "bidask-spot") {
    if (pool.program && pool.lbPair)
      return buildMixedTransactions(pool, params, true);
    const parts = splitMixedCapital(params);
    // Initialize this position only once, then add Bid-Ask to the same bins.
    // Both sets of instructions are persisted together for ordered recovery.
    return [
      ...(await buildOpeningTransactions(pool, parts.spot)),
      ...(await pool.addLiquidityByStrategyChunkable(parts.bidask)),
    ];
  }
  if (width <= DEFAULT_BIN_PER_POSITION.toNumber())
    return [await pool.initializePositionAndAddLiquidityByStrategy(params)];

  // SDK 1.9.14 reads only publicKey when building these unsigned instructions.
  // The position secret stays in the local backend. Fail explicitly if a future SDK
  // tries to sign while building; never fabricate or send a private key.
  const unsignedPosition = {
    publicKey: params.positionPubKey,
    get secretKey(): Uint8Array {
      throw new Error("A conta de posição deve ser assinada no backend local.");
    },
  } as Keypair;
  const result = await pool.initializeMultiplePositionAndAddLiquidityByStrategy(
    async (count) => {
      if (count !== 1)
        throw new Error(
          "A faixa excede uma posição. Prepare uma abertura separada.",
        );
      return [unsignedPosition];
    },
    params.totalXAmount,
    params.totalYAmount,
    params.strategy,
    params.user,
    params.user,
    params.slippage ?? 0.5,
  );
  if (result.instructionsByPositions.length !== 1)
    throw new Error("O SDK retornou um número inesperado de posições.");
  const instructions = result.instructionsByPositions[0];
  if (
    !instructions.positionKeypair.publicKey.equals(params.positionPubKey) ||
    !instructions.addLiquidityIxs.length
  )
    throw new Error("O SDK retornou uma abertura inconsistente.");
  // Create only once. Deposit chunks then extend this same position in order.
  // Each group remains a separate transaction, simulated after its predecessor.
  return [
    new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 100000 }),
      instructions.initializePositionIx,
      ...instructions.initializeAtaIxs,
    ),
    ...instructions.addLiquidityIxs.map((ixs) => new Transaction().add(...ixs)),
  ];
}
