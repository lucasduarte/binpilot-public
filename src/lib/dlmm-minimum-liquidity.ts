import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import type DLMM from "@meteora-ag/dlmm";
import type {
  BinArray,
  BinDepositState,
  LiquidityParameterByStrategy,
  PositionData,
  RebalanceAddLiquidityParam,
} from "@meteora-ag/dlmm";
import type { AccountInfo, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { binArrayOf, BINS_PER_BIN_ARRAY } from "./bin-array-rule";
import { RefusalError } from "./refusal";
import { createReshapeReadScope } from "./reshape-read-scope";
import {
  decodeAccount,
  deriveBinArray,
  findBinsBelowMinimumLiquidity,
  StrategyType,
  toAmountIntoBins,
  toAmountsBothSideByStrategy,
} from "./sdk";

type Amount = Parameters<typeof findBinsBelowMinimumLiquidity>[0][number];
type Snapshot = Pick<DLMM, "lbPair" | "clock">;
type Simulation = Parameters<DLMM["rebalancePosition"]>[0];
type Range = { minBinId: number | null; maxBinId: number | null; bps: number };

/** Meteora's 6068, seen before the simulation: some bin of the plan would
 * hold less than the program's minimum liquidity. */
export class MinimumLiquidityError extends RefusalError {
  constructor(message: string) {
    super("limit", message);
    this.name = "MinimumLiquidityError";
  }
}
/** SDK 1.9.17 treats a missing entry as an empty bin. An absent observation
 * must instead be left to the authoritative transaction simulation. */
export function assertMinimumLiquidity(
  { lbPair, clock }: Snapshot,
  amounts: Amount[],
  states: Map<number, BinDepositState>,
  stage: string,
) {
  const known = amounts.filter(({ binId }) => states.has(binId));
  const failed = findBinsBelowMinimumLiquidity(known, lbPair, clock, states);
  if (!failed.length) return;
  const sample = failed
    .slice(0, 5)
    .map(({ binId }) => binId)
    .join(", ");
  // The ids never stand alone between parentheses: "(503)" reads as an HTTP
  // status of the provider (transient-failure.ts).
  throw new MinimumLiquidityError(
    `${stage} · Meteora 6068. Liquidez abaixo do mínimo em ${failed.length === 1 ? "1 bin (id" : `${failed.length} bins (ids`} ${sample}${failed.length > 5 ? "…" : ""}). Reduza a faixa ou aumente o aporte. Nada foi enviado.`,
  );
}

/** The wire format packs signs in bitFlag. Decode each actual add, including
 * mixed strategies, instead of splitting a merged preset a second time.
 * These coefficients describe amounts inside the pool, already net of fees. */
export function rebalanceAmounts(
  pair: DLMM["lbPair"],
  add: RebalanceAddLiquidityParam,
) {
  const signed = (value: BN, flag: number) =>
    add.bitFlag & flag ? value.neg() : value;
  return toAmountIntoBins(
    new BN(pair.activeId),
    new BN(add.minDeltaId),
    new BN(add.maxDeltaId),
    signed(add.deltaX, 4),
    signed(add.deltaY, 8),
    signed(add.x0, 1),
    signed(add.y0, 2),
    new BN(pair.binStep),
    add.favorXInActiveId,
  ).map(({ binId, amountX, amountY }) => ({
    binId: binId.toNumber(),
    amountX,
    amountY,
  }));
}

function decodeBins(
  client: DLMM,
  accounts: readonly (AccountInfo<Buffer> | null)[],
) {
  const states = new Map<number, BinDepositState>();
  for (const account of accounts) {
    if (!account?.owner.equals(client.program.programId)) continue;
    const array = decodeAccount<BinArray>(
      client.program,
      "binArray",
      account.data,
    );
    if (!array.lbPair.equals(client.pubkey))
      throw new Error("Conta de bins de outra pool.");
    const first = array.index.toNumber() * BINS_PER_BIN_ARRAY;
    array.bins.forEach(({ amountX, amountY, liquiditySupply }, index) => {
      states.set(first + index, {
        xAmount: amountX,
        yAmount: amountY,
        supply: liquiditySupply,
      });
    });
  }
  return states;
}

/** Only the first write to a given bin has a known pre-state. Never guess
 * the shares minted or composition fees of an overlapping previous add. */
function checkLeg(
  snapshot: Snapshot,
  amounts: Amount[],
  states: Map<number, BinDepositState>,
  stage: string,
) {
  assertMinimumLiquidity(snapshot, amounts, states, stage);
  for (const amount of amounts)
    if (!amount.amountX.isZero() || !amount.amountY.isZero())
      states.delete(amount.binId);
}

export function assertOpeningLiquidity(
  pool: DLMM,
  transactions: Transaction[],
  arrays: (AccountInfo<Buffer> | null)[],
  position?: PositionData,
) {
  // An adapter without the program's coder can only use the final simulation.
  if (!pool.program?.coder?.instruction || !pool.program.coder.accounts) return;
  const states = decodeBins(pool, arrays);
  for (const bin of position?.positionBinData ?? []) {
    const state = states.get(bin.binId);
    if (state) state.positionShare = new BN(bin.positionLiquidity);
  }
  const coder = pool.program.coder.instruction as BorshInstructionCoder;
  let leg = 0;
  for (const tx of transactions)
    for (const ix of tx.instructions) {
      if (!ix.programId.equals(pool.program.programId)) continue;
      const decoded = coder.decode(ix.data);
      if (decoded?.name === "rebalanceLiquidity") {
        const { params } = decoded.data as {
          params: { adds: RebalanceAddLiquidityParam[] };
        };
        for (const add of params.adds)
          checkLeg(
            pool,
            rebalanceAmounts(pool.lbPair, add),
            states,
            `Depósito ${++leg}`,
          );
      } else if (decoded?.name === "addLiquidityByStrategy2") {
        const { liquidityParameter: p } = decoded.data as {
          liquidityParameter: LiquidityParameterByStrategy;
        };
        const { minBinId, maxBinId, strategyType } = p.strategyParameters;
        const strategy =
          "spotImBalanced" in strategyType
            ? StrategyType.Spot
            : "curveImBalanced" in strategyType
              ? StrategyType.Curve
              : "bidAskImBalanced" in strategyType
                ? StrategyType.BidAsk
                : undefined;
        if (strategy === undefined) continue;
        const active = states.get(p.activeId);
        // Unlike rebalance coefficients, this instruction holds the gross inputs.
        // The SDK applies the epoch's Token-2022 fee before distributing them.
        const amounts = toAmountsBothSideByStrategy(
          p.activeId,
          pool.lbPair.binStep,
          minBinId,
          maxBinId,
          p.amountX,
          p.amountY,
          active?.xAmount ?? new BN(0),
          active?.yAmount ?? new BN(0),
          strategy,
          pool.tokenX.mint,
          pool.tokenY.mint,
          pool.clock,
        );
        checkLeg(pool, amounts, states, `Depósito ${++leg}`);
      }
    }
}

export function afterWithdrawal(
  bin: PositionData["positionBinData"][number],
  removes: Range[],
): BinDepositState | undefined {
  const hits = removes.filter(
    ({ minBinId, maxBinId }) =>
      minBinId !== null &&
      maxBinId !== null &&
      bin.binId >= minBinId &&
      bin.binId <= maxBinId,
  );
  if (hits.length > 1 || (hits.length && hits[0].bps !== 10000)) return;
  if (
    ![
      bin.binXAmount,
      bin.binYAmount,
      bin.binLiquidity,
      bin.positionLiquidity,
    ].every((n) => /^\d+$/.test(n))
  )
    return;
  const removed = hits.length > 0;
  const share = new BN(bin.positionLiquidity);
  const supply = new BN(bin.binLiquidity);
  if (share.gt(supply)) return;
  const remaining = (value: string, own: string) =>
    removed ? new BN(value).sub(new BN(own)) : new BN(value);
  const xAmount = remaining(bin.binXAmount, bin.positionXAmount);
  const yAmount = remaining(bin.binYAmount, bin.positionYAmount);
  if (xAmount.isNeg() || yAmount.isNeg()) return;
  return {
    xAmount,
    yAmount,
    supply: removed ? supply.sub(share) : supply,
    positionShare: removed ? new BN(0) : share,
  };
}

/** Use the original position's reserves and shares before SDK simulation.
 * A follow move may reach beyond it. Batch only those extra arrays, reusing
 * the scoped connection's existing reads for block reshapes. */
export async function assertRebalanceLiquidity(
  client: DLMM,
  position: PositionData,
  response: Simulation,
) {
  const { rebalancePosition: rebalance, simulationResult: result } = response;
  if (!result.depositParams?.length || !rebalance?.lbPair) return;
  const batches = result.depositParams.map((add) =>
    rebalanceAmounts(rebalance.lbPair, add),
  );
  const outside = new Set<number>();
  for (const amounts of batches)
    for (const { binId } of amounts)
      if (binId < position.lowerBinId || binId > position.upperBinId)
        outside.add(binArrayOf(binId));
  const states = new Map<number, BinDepositState>();
  if (outside.size) {
    if (
      !client.program?.coder?.accounts ||
      !client.program.provider?.connection
    )
      return;
    const keys = [...outside].map(
      (index) =>
        deriveBinArray(
          client.pubkey,
          new BN(index),
          client.program.programId,
        )[0],
    );
    const arrays =
      await client.program.provider.connection.getMultipleAccountsInfo(
        keys,
        "confirmed",
      );
    if (arrays.length !== keys.length)
      throw new Error("Leitura incompleta dos bins do novo intervalo.");
    for (const [id, state] of decodeBins(client, arrays))
      if (id < position.lowerBinId || id > position.upperBinId)
        states.set(id, state);
  }
  for (const bin of position.positionBinData) {
    const state = afterWithdrawal(bin, result.withdrawParams);
    if (state) states.set(bin.binId, state);
  }
  const snapshot = {
    lbPair: rebalance.lbPair,
    clock: { ...client.clock, unixTimestamp: rebalance.currentTimestamp },
  };
  batches.forEach((amounts, i) =>
    checkLeg(snapshot, amounts, states, `Redistribuição ${i + 1}`),
  );
}

/** For a move, the SDK already reads the destination arrays when assembling
 * the unsigned instructions. Validate against those same accounts before
 * releasing the plan. Never carry this scope over to a new price or retry. */
export async function buildCheckedMove(
  client: DLMM,
  position: PositionData,
  ...args: Parameters<DLMM["rebalancePosition"]>
) {
  const scoped =
    client.program?.provider?.connection && client.program.coder?.accounts
      ? createReshapeReadScope(client).client
      : client;
  const instructions = await scoped.rebalancePosition(...args);
  await assertRebalanceLiquidity(scoped, position, args[0]);
  return instructions;
}
