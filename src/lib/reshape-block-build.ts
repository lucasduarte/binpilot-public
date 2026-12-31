import BN from "bn.js";
import type DLMM from "@meteora-ag/dlmm";
import type { LbPosition } from "@meteora-ag/dlmm";
import {
  NATIVE_MINT,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  MAX_BINS_PER_POSITION,
  deriveBinArray,
  getRebalanceBinArrayIndexesAndBitmapCoverage,
} from "./sdk";
import { createReshapeReadScope } from "./reshape-read-scope";
import { assertRebalanceLiquidity } from "./dlmm-minimum-liquidity";
import { reshapeInstructions } from "./reshape-instructions";
import { assertSupportedMint } from "./position-reshape";
import { PriceMovedDuringBuild } from "./follow-rebalance";
import { blockShrinkMode } from "./headroom";
import {
  RESHAPE_BLOCK_MAX_BINS,
  reshapeBlockCrossed,
  reshapeBlockDeposit,
  type BlockAmounts,
  type BlockTarget,
  type BlockRange,
} from "./reshape-blocks";

/** The block needs more than the episode handed back to the wallet: nothing
 * built; the episode plans again at the price of now. */
export class BlockShortfall extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockShortfall";
  }
}
export class BlockRangeShrunk extends BlockShortfall {
  constructor(message: string) {
    super(message);
    this.name = "BlockRangeShrunk";
  }
}
/** A rebuild with room above the price (headroom.ts): the price crossed the
 * outer bins this block adds to the position. Left out as any crossed bin,
 * they would not exist at all: the position would end narrower than the plan
 * and the next block could ask for more bins than one transaction adds.
 * Nothing built; the episode plans again, at the price of now. */
export class BlockEdgeCrossed extends BlockShortfall {
  constructor(message: string) {
    super(message);
    this.name = "BlockEdgeCrossed";
  }
}
/** The price crossed every bin the block had to move: nothing to send for it
 * (the block is done as the pool left it). */
export class BlockNothing extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockNothing";
  }
}

const big = (value: BN | string | number) => BigInt(value.toString());
const intersect = (a: BlockRange, b: BlockRange): BlockRange | undefined => {
  const minBin = Math.max(a.minBin, b.minBin),
    maxBin = Math.min(a.maxBin, b.maxBin);
  return minBin <= maxBin ? { minBin, maxBin } : undefined;
};
/** `range` without the bins of `cut`: up to two pieces. */
const without = (range: BlockRange, cut?: BlockRange): BlockRange[] => {
  if (!cut || !intersect(range, cut)) return [range];
  const out: BlockRange[] = [];
  if (range.minBin < cut.minBin)
    out.push({ minBin: range.minBin, maxBin: cut.minBin - 1 });
  if (range.maxBin > cut.maxBin)
    out.push({ minBin: cut.maxBin + 1, maxBin: range.maxBin });
  return out;
};

export type BlockInput = {
  target: BlockTarget;
  window: BlockRange;
  remove?: BlockRange;
  add?: BlockRange;
  /** The episode's liquidity in the wallet: the most this block may take. */
  available: BlockAmounts;
  /** A rebuild above the top: the fees of the bins it withdraws are claimed
   * and the position shrinks at its edges (the follower's move claims them
   * too: bins holding fees could not leave). */
  rebuild: boolean;
  /** A rebuild of a grid with room above the price (headroom.ts): this edge
   * of the position is born empty and is kept as it is; only the other one
   * shrinks. */
  emptyEdge?: "top" | "bottom";
  /** This block may take, of that token, all the episode has in the wallet
   * and no more, its slice of the target scaled down (the last block of the
   * plan to take it, or one the plan capped); otherwise a block short of
   * funds is refused. */
  cap?: { x?: boolean; y?: boolean };
  /** The refusal of a token with a transfer fee, in the words of who asks
   * (pt-BR). A neutral one when absent. */
  feeTokenRefusal?: string;
};

/** `deposit` with one token's share scaled by num/den, rounded down, so no
 * bin gets more than that share of what it would have had (the amounts are
 * linear in x0 and deltaX, y0 and deltaY, on their own side of the price). */
function scaleDepositSide(
  deposit: ReturnType<typeof reshapeBlockDeposit>,
  side: "x" | "y",
  num: bigint,
  den: bigint,
) {
  if (den <= 0n) return deposit;
  const scale = (value: BN) => {
    const n = new BN(num.toString()),
      d = new BN(den.toString());
    const product = value.mul(n);
    const q = product.div(d);
    // Rounded toward minus infinity: never more than the share.
    return product.isNeg() && !q.mul(d).eq(product) ? q.subn(1) : q;
  };
  return side === "x"
    ? { ...deposit, x0: scale(deposit.x0), deltaX: scale(deposit.deltaX) }
    : { ...deposit, y0: scale(deposit.y0), deltaY: scale(deposit.deltaY) };
}

export async function buildReshapeBlock(
  client: DLMM,
  position: LbPosition,
  wallet: PublicKey,
  input: BlockInput,
) {
  const data = position.positionData;
  if (!data.owner.equals(wallet))
    throw new Error("A posição não pertence ao cofre.");
  if (position.version !== 1)
    throw new Error(
      "Esta versão da posição não suporta redistribuição atômica.",
    );
  const feeX = assertSupportedMint(client.tokenX, client.clock?.epoch);
  const feeY = assertSupportedMint(client.tokenY, client.clock?.epoch);
  if (feeX || feeY)
    throw new Error(
      input.feeTokenRefusal ??
        "A redistribuição em blocos não aceita token com taxa de transferência: cada bloco pagaria a taxa duas vezes. Nada foi enviado.",
    );
  const raw = await client.program.account.positionV2.fetch(position.publicKey);
  if (!raw.lbPair.equals(client.pubkey) || !raw.owner.equals(wallet))
    throw new Error("A posição não pertence à pool e à carteira selecionadas.");
  const range = { minBin: data.lowerBinId, maxBin: data.upperBinId };
  const { window } = input;
  if (
    raw.lowerBinId !== range.minBin ||
    raw.upperBinId !== range.maxBin ||
    range.maxBin - range.minBin + 1 > MAX_BINS_PER_POSITION.toNumber() ||
    !Number.isSafeInteger(window.minBin) ||
    !Number.isSafeInteger(window.maxBin) ||
    window.minBin > window.maxBin ||
    window.maxBin - window.minBin + 1 > RESHAPE_BLOCK_MAX_BINS ||
    (input.remove &&
      (input.remove.minBin < window.minBin ||
        input.remove.maxBin > window.maxBin)) ||
    (input.add &&
      (input.add.minBin < window.minBin || input.add.maxBin > window.maxBin))
  )
    throw new Error(
      "A faixa da posição mudou ou o bloco é inválido. Nada foi enviado.",
    );
  // The plan withdraws past the position's edge: the edge was trimmed
  // (BlockRangeShrunk). The episode plans again instead of retrying the
  // same block until its hour runs out.
  if (
    input.remove &&
    (input.remove.minBin < range.minBin || input.remove.maxBin > range.maxBin)
  )
    throw new BlockRangeShrunk(
      "A posição encolheu nas pontas desde o plano (bins vazios saem sozinhos). Nada foi enviado; planejo de novo com a faixa de agora.",
    );
  const holdings = new Map<
    number,
    { x: bigint; y: bigint; feeX: bigint; feeY: bigint }
  >();
  for (const bin of data.positionBinData) {
    if (
      !/^\d+$/.test(bin.positionXAmount) ||
      !/^\d+$/.test(bin.positionYAmount) ||
      !/^\d+$/.test(bin.positionFeeXAmount) ||
      !/^\d+$/.test(bin.positionFeeYAmount)
    )
      throw new Error("Liquidez por bin inválida. Atualize a posição.");
    holdings.set(bin.binId, {
      x: BigInt(bin.positionXAmount),
      y: BigInt(bin.positionYAmount),
      feeX: BigInt(bin.positionFeeXAmount),
      feeY: BigInt(bin.positionFeeYAmount),
    });
  }
  const active = client.lbPair.activeId;
  // The bins the price crossed since the anchor: left as the pool left them.
  const crossed = input.add
    ? reshapeBlockCrossed(input.target, input.add, active)
    : undefined;
  const removes = input.remove ? without(input.remove, crossed) : [];
  const adds = input.add ? without(input.add, crossed) : [];
  if (
    input.add &&
    ((input.emptyEdge === "top" &&
      input.add.maxBin > range.maxBin &&
      !adds.some((part) => part.maxBin === input.add!.maxBin)) ||
      (input.emptyEdge === "bottom" &&
        input.add.minBin < range.minBin &&
        !adds.some((part) => part.minBin === input.add!.minBin)))
  )
    throw new BlockEdgeCrossed(
      "O preço passou pelos bins que este bloco ia criar na ponta da faixa. Nada foi enviado; planejo de novo no preço de agora.",
    );
  if (!removes.length && !adds.length)
    throw new BlockNothing(
      "O preço passou por todos os bins deste bloco: ele fica como a pool deixou.",
    );
  const scope = createReshapeReadScope(client);
  const ata = (token: DLMM["tokenX"]) =>
    getAssociatedTokenAddressSync(token.publicKey, wallet, true, token.owner);
  const coverage = getRebalanceBinArrayIndexesAndBitmapCoverage(
    [],
    [...removes, ...adds].map((r) => ({
      minBinId: r.minBin,
      maxBinId: r.maxBin,
      bps: 10000,
      padding: [],
    })),
    active,
    client.pubkey,
    client.program.programId,
  );
  await scope.read([
    client.pubkey,
    SYSVAR_CLOCK_PUBKEY,
    ...coverage.binArrayIndexes.map(
      (index) =>
        deriveBinArray(client.pubkey, index, client.program.programId)[0],
    ),
    deriveBinArray(
      client.pubkey,
      new BN(Math.floor(active / 70)),
      client.program.programId,
    )[0],
    ata(client.tokenX),
    ata(client.tokenY),
    ...(!coverage.binArrayBitmap.equals(client.program.programId) &&
    !coverage.binArrayBitmap.equals(PublicKey.default)
      ? [coverage.binArrayBitmap]
      : []),
  ]);
  scope.syncClock();
  // What the block withdraws and the fees it claims with it (a rebuild only).
  const hold = { x: 0n, y: 0n },
    fees = { x: 0n, y: 0n };
  for (const part of removes)
    for (let bin = part.minBin; bin <= part.maxBin; bin++) {
      const held = holdings.get(bin);
      if (!held) throw new Error("Liquidez por bin incompleta.");
      hold.x += held.x;
      hold.y += held.y;
      fees.x += held.feeX;
      fees.y += held.feeY;
    }
  const claim = input.rebuild && (fees.x > 0n || fees.y > 0n);
  if (!claim) {
    fees.x = 0n;
    fees.y = 0n;
  }
  const sortedRemoves = [...removes].sort((a, b) => a.minBin - b.minBin);
  const sortedAdds = [...adds].sort((a, b) => a.minBin - b.minBin);
  const simulate = async (
    deposits: ReturnType<typeof reshapeBlockDeposit>[],
  ) => {
    const response = await scope.client.simulateRebalancePosition(
      position.publicKey,
      data,
      claim,
      false,
      deposits,
      removes.map((part) => ({
        minBinId: new BN(part.minBin),
        maxBinId: new BN(part.maxBin),
        bps: new BN(10000),
      })),
    );
    if (response.rebalancePosition.lbPair.activeId !== active)
      throw new PriceMovedDuringBuild(
        "O preço mudou enquanto o bloco era calculado. Nada foi enviado; a próxima leitura monta de novo.",
      );
    scope.syncClock();
    const result = response.simulationResult;
    if (
      result.withdrawParams.length !== sortedRemoves.length ||
      result.withdrawParams.some(
        (w, i) =>
          w.minBinId !== sortedRemoves[i].minBin ||
          w.maxBinId !== sortedRemoves[i].maxBin ||
          w.bps !== 10000,
      ) ||
      result.depositParams.length !== deposits.length ||
      result.depositParams.some(
        (d, i) =>
          d.minDeltaId !== sortedAdds[i].minBin - active ||
          d.maxDeltaId !== sortedAdds[i].maxBin - active,
      )
    )
      throw new Error("A simulação alterou os limites do bloco.");
    const deposited = {
      x: big(result.amountXDeposited),
      y: big(result.amountYDeposited),
    };
    // The liquidity the block hands to the wallet (+) or takes from it (−);
    // the program nets it with the claimed fees.
    const net = { x: hold.x - deposited.x, y: hold.y - deposited.y };
    const wallet_ = {
      x:
        big(result.actualAmountXWithdrawn) - big(result.actualAmountXDeposited),
      y:
        big(result.actualAmountYWithdrawn) - big(result.actualAmountYDeposited),
    };
    if (wallet_.x !== net.x + fees.x || wallet_.y !== net.y + fees.y)
      throw new Error(
        "A simulação do bloco não confere com a liquidez lida. Nada foi enviado.",
      );
    return { response, result, deposited, net };
  };
  let deposits = sortedAdds.map((part) =>
    reshapeBlockDeposit(input.target, part, active),
  );
  let simulated = await simulate(deposits);
  const short = (net: BlockAmounts) => ({
    x: net.x < 0n && -net.x > input.available.x,
    y: net.y < 0n && -net.y > input.available.y,
  });
  // A block the wallet's share of the episode does not cover in full: the
  // last of the plan to take that token (or one the plan capped) takes all
  // that is there and its slice of the target is scaled down to it; any
  // other is refused (the episode plans again).
  const capped = { x: false, y: false };
  const original = deposits;
  const planned = simulated.deposited;
  // What may go in of each token: what the block holds and what the episode
  // has in the wallet.
  const room = {
    x: hold.x + input.available.x,
    y: hold.y + input.available.y,
  };
  for (let round = 0; ; round++) {
    const lacks = short(simulated.net);
    if (!lacks.x && !lacks.y) break;
    if ((lacks.x && !input.cap?.x) || (lacks.y && !input.cap?.y) || round === 3)
      throw new BlockShortfall(
        "Este bloco precisaria de mais do que os blocos anteriores devolveram. Nada foi enviado; o rebalanceamento é planejado de novo.",
      );
    for (const key of ["x", "y"] as const)
      if (lacks[key]) {
        // Scaled down from what it would deposit, rounded down per bin; a
        // later round (never needed by the math) asks less by the overshoot.
        room[key] =
          capped[key] && room[key] > 0n
            ? room[key] - (-simulated.net[key] - input.available[key])
            : room[key];
        if (room[key] < 0n) room[key] = 0n;
        capped[key] = true;
      }
    deposits = original.map((deposit) => {
      let next = deposit;
      for (const key of ["x", "y"] as const)
        if (capped[key])
          next = scaleDepositSide(next, key, room[key], planned[key]);
      return next;
    });
    simulated = await simulate(deposits);
  }
  const { response, result, net, deposited } = simulated;
  await assertRebalanceLiquidity(scope.client, data, response);
  const maxDeposit = {
    x: big(result.actualAmountXDeposited),
    y: big(result.actualAmountYDeposited),
  };
  const built = await reshapeInstructions(
    scope.client,
    response,
    wallet,
    result.actualAmountXWithdrawn,
    result.actualAmountYWithdrawn,
    {
      maxDepositX: result.actualAmountXDeposited,
      maxDepositY: result.actualAmountYDeposited,
      shouldClaimFee: claim,
      shrinkMode: blockShrinkMode(input),
    },
  );
  // Wrapped SOL the block takes: only what the wallet's wrapped account
  // lacks of the draw is wrapped (never more than the draw).
  const wraps: TransactionInstruction[] = [];
  const wrapped = { x: 0n, y: 0n };
  for (const [side, token] of [
    ["x", client.tokenX],
    ["y", client.tokenY],
  ] as const) {
    if (!token.publicKey.equals(NATIVE_MINT) || maxDeposit[side] === 0n)
      continue;
    const account = ata(token);
    const [info] = await scope.read([account]);
    const balance = info
      ? unpackAccount(account, info, token.owner).amount
      : 0n;
    if (balance >= maxDeposit[side]) continue;
    wrapped[side] = maxDeposit[side] - balance;
    if (wrapped[side] > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Valor de SOL inválido para o bloco.");
    wraps.push(
      SystemProgram.transfer({
        fromPubkey: wallet,
        toPubkey: account,
        lamports: Number(wrapped[side]),
      }),
      createSyncNativeInstruction(account, token.owner),
    );
  }
  const atomicInstructions = [...wraps, ...built.atomicInstructions];
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ...built.setupInstructions,
    ...atomicInstructions,
  );
  // The range the position lands with: the same one, or (a rebuild) from
  // its first to its last bin with liquidity and the bins deposited.
  const after = new Map(
    response.rebalancePosition.rebalancePositionBinData.map((bin) => [
      bin.binId,
      bin,
    ]),
  );
  let rangeAfter = { ...range };
  if (input.rebuild) {
    let lo = Infinity,
      hi = -Infinity;
    const liquid = new Map<number, boolean>();
    for (const [bin, held] of holdings)
      liquid.set(bin, held.x > 0n || held.y > 0n);
    for (const part of removes)
      for (let bin = part.minBin; bin <= part.maxBin; bin++)
        liquid.set(bin, false);
    for (const part of adds)
      for (let bin = part.minBin; bin <= part.maxBin; bin++) {
        const landed = after.get(bin);
        liquid.set(
          bin,
          !!landed && (!landed.amountX.isZero() || !landed.amountY.isZero()),
        );
        lo = Math.min(lo, bin);
        hi = Math.max(hi, bin);
      }
    for (const [bin, has] of liquid)
      if (has) {
        lo = Math.min(lo, bin);
        hi = Math.max(hi, bin);
      }
    if (input.emptyEdge === "top") hi = Math.max(hi, range.maxBin);
    if (input.emptyEdge === "bottom") lo = Math.min(lo, range.minBin);
    if (Number.isFinite(lo) && Number.isFinite(hi))
      rangeAfter = { minBin: lo, maxBin: hi };
  }
  const previewBins = Array.from(
    { length: window.maxBin - window.minBin + 1 },
    (_, index) => {
      const binId = window.minBin + index;
      const before = holdings.get(binId);
      const landed = after.get(binId);
      const moved =
        removes.some((r) => binId >= r.minBin && binId <= r.maxBin) ||
        adds.some((r) => binId >= r.minBin && binId <= r.maxBin);
      return {
        binId,
        beforeXRaw: (before?.x ?? 0n).toString(),
        beforeYRaw: (before?.y ?? 0n).toString(),
        afterXRaw: moved
          ? (landed?.amountX.toString() ?? "0")
          : (before?.x ?? 0n).toString(),
        afterYRaw: moved
          ? (landed?.amountY.toString() ?? "0")
          : (before?.y ?? 0n).toString(),
        selected: moved,
      };
    },
  );
  return {
    transactions: [tx],
    setupInstructions: built.setupInstructions,
    atomicInstructions,
    range,
    rangeAfter,
    window,
    active,
    removes: sortedRemoves,
    adds: sortedAdds,
    ...(crossed ? { crossed } : {}),
    previewBins,
    hold,
    deposited,
    net,
    fees,
    maxDeposit,
    wrapped,
    claim,
    capped,
    remainderXRaw: result.actualAmountXWithdrawn.toString(),
    remainderYRaw: result.actualAmountYWithdrawn.toString(),
    rentEstimateSol: 0,
    snapshotSlot: scope.snapshotSlot,
    minimumContextSlot: scope.minimumContextSlot,
  };
}
