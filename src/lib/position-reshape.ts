import BN from "bn.js";
import type DLMM from "@meteora-ag/dlmm";
import type {
  LbPosition,
  RebalanceWithDeposit,
  StrategyType as SDKStrategyType,
} from "@meteora-ag/dlmm";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  calculateFee,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getEpochFee,
  getTransferFeeConfig,
  getTransferHook,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  unpackAccount,
  type TransferFeeConfig,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  TransactionInstruction,
  SYSVAR_CLOCK_PUBKEY,
} from "@solana/web3.js";
import {
  buildLiquidityStrategyParameters,
  getLiquidityStrategyParameterBuilder,
  MAX_BINS_PER_POSITION,
  StrategyType,
  deriveBinArray,
  getRebalanceBinArrayIndexesAndBitmapCoverage,
} from "./sdk";
import type { Strategy } from "./types";
import { oneSidedOver } from "./headroom";
import { createReshapeReadScope } from "./reshape-read-scope";
import { takeReshapeSnapshot } from "./reshape-prefetch";
import { assertRebalanceLiquidity } from "./dlmm-minimum-liquidity";
import { reshapeInstructions } from "./reshape-instructions";
import {
  BELOW_FLOOR_LEFTOVER_MESSAGE,
  belowFloorLeftoverTooBig,
  SIDES_BELOW_RANGE_MESSAGE,
} from "./rebalance-now";
import {
  BelowFloorLeftoverRefused,
  PriceMovedDuringBuild,
} from "./follow-rebalance";
import { isTransferHookAllowedMint } from "./transfer-hook-allowlist";
import { assertHookProfilePinned } from "./transfer-hook-allowance";

const strategies = {
  spot: StrategyType.Spot,
  curve: StrategyType.Curve,
  bidask: StrategyType.BidAsk,
};

/** One nonoverlapping deposit, including the 50/50 sum of two linear profiles. */
export function reshapeDeposits(
  range: { minBin: number; maxBin: number },
  active: number,
  binStep: number,
  x: BN,
  y: BN,
  strategy: Strategy,
  /** "bidask-spot" only: the share of each token that goes in the Bid-Ask
   * (the rest in the Spot). 50, as always, when absent. */
  bidaskPercent = 50,
): RebalanceWithDeposit[] {
  const width = range.maxBin - range.minBin + 1;
  if (
    !Number.isSafeInteger(range.minBin) ||
    !Number.isSafeInteger(range.maxBin) ||
    !Number.isSafeInteger(active) ||
    !Number.isSafeInteger(binStep) ||
    binStep <= 0 ||
    width < 1 ||
    width > MAX_BINS_PER_POSITION.toNumber() ||
    x.isNeg() ||
    y.isNeg() ||
    (x.isZero() && y.isZero())
  )
    throw new Error("Faixa ou liquidez inválida para redistribuir a posição.");
  if (
    (!x.isZero() && range.maxBin < active) ||
    (!y.isZero() && range.minBin > active) ||
    (width === 1 && !x.isZero() && !y.isZero())
  )
    throw new Error(
      "A composição atual não pode ser redistribuída nesta faixa sem trocar ativos. Atualize a posição.",
    );
  if (strategy !== "bidask-spot" && !(strategy in strategies))
    throw new Error("Preset de redistribuição inválido.");
  const favorXInActiveBin =
    !x.isZero() && (y.isZero() || (active === range.maxBin && width > 1));
  const minDeltaId = new BN(range.minBin - active);
  const maxDeltaId = new BN(range.maxBin - active);
  const build = (amountX: BN, amountY: BN, type: SDKStrategyType) =>
    buildLiquidityStrategyParameters(
      amountX,
      amountY,
      minDeltaId,
      maxDeltaId,
      new BN(binStep),
      favorXInActiveBin,
      new BN(active),
      getLiquidityStrategyParameterBuilder(type),
    );
  let parameters;
  if (strategy === "bidask-spot") {
    if ([x, y].some((n) => !n.isZero() && n.ltn(2)))
      throw new Error(
        "O preset mesclado precisa de pelo menos 2 unidades mínimas de cada ativo utilizado.",
      );
    if (
      !Number.isInteger(bidaskPercent) ||
      bidaskPercent < 1 ||
      bidaskPercent > 99
    )
      throw new Error("A % do Bid-Ask do preset mesclado vai de 1 a 99.");
    const share = (n: BN) =>
      bidaskPercent === 50 ? n.divn(2) : n.muln(bidaskPercent).divn(100);
    const bidX = share(x),
      bidY = share(y);
    const bid = build(bidX, bidY, StrategyType.BidAsk);
    const spot = build(x.sub(bidX), y.sub(bidY), StrategyType.Spot);
    parameters = {
      x0: bid.x0.add(spot.x0),
      y0: bid.y0.add(spot.y0),
      deltaX: bid.deltaX.add(spot.deltaX),
      deltaY: bid.deltaY.add(spot.deltaY),
    };
  } else parameters = build(x, y, strategies[strategy]);
  return [{ minDeltaId, maxDeltaId, favorXInActiveBin, ...parameters }];
}

/** The deposits of a position with room above the price (headroom.ts): with
 * only one token in it and the range going past the price, that token goes
 * only in the bins of its own side, never in the active bin (there the pool
 * would take part of it as a swap), and the window still covers the whole
 * range, so its empty bins stay in the position. With both tokens, or a range
 * wholly on one side of the price, exactly reshapeDeposits. */
export function headroomDeposits(
  range: { minBin: number; maxBin: number },
  active: number,
  binStep: number,
  x: BN,
  y: BN,
  strategy: Strategy,
  bidaskPercent?: number,
): RebalanceWithDeposit[] {
  const side = oneSidedOver(range, active, { x: !x.isZero(), y: !y.isZero() });
  if (!side)
    return reshapeDeposits(
      range,
      active,
      binStep,
      x,
      y,
      strategy,
      bidaskPercent,
    );
  const [deposit] = reshapeDeposits(
    side === "y"
      ? { minBin: range.minBin, maxBin: active - 1 }
      : { minBin: active + 1, maxBin: range.maxBin },
    active,
    binStep,
    x,
    y,
    strategy,
    bidaskPercent,
  );
  return [
    {
      ...deposit,
      minDeltaId: new BN(range.minBin - active),
      maxDeltaId: new BN(range.maxBin - active),
      favorXInActiveBin: side === "y",
    },
  ];
}

export function assertSupportedMint(token: DLMM["tokenX"], epoch?: BN) {
  if (
    !token.owner.equals(TOKEN_PROGRAM_ID) &&
    !token.owner.equals(TOKEN_2022_PROGRAM_ID)
  )
    throw new Error("Programa do token não suportado para redistribuição.");
  const tlv = token.mint.tlvData;
  if (!tlv)
    throw new Error(
      "Não foi possível confirmar as extensões do token. Atualize a posição.",
    );
  for (let offset = 0; offset < tlv.length; ) {
    if (offset + 4 > tlv.length) {
      if (tlv.subarray(offset).some((byte) => byte !== 0))
        throw new Error("Extensões do token inválidas. Atualize a posição.");
      break;
    }
    const next = offset + 4 + tlv.readUInt16LE(offset + 2);
    if (next > tlv.length)
      throw new Error("Extensões do token inválidas. Atualize a posição.");
    offset = next;
  }
  const fee = getTransferFeeConfig(token.mint);
  if (fee) {
    if (!epoch || !/^\d+$/.test(epoch.toString()))
      throw new Error(
        "Não foi possível confirmar a taxa de transferência na época atual. Atualize a posição.",
      );
  }
  const hook = getTransferHook(token.mint);
  if (
    hook &&
    (!hook.programId.equals(PublicKey.default) ||
      !hook.authority.equals(PublicKey.default))
  ) {
    // Only a mint of the owner's audited allowlist passes, and only exactly
    // as audited (no hook program set, same authority and extensions, not
    // paused): this builder moves liquidity the position already holds
    // (withdraw and redeposit of the same tokens), the owner accepted the
    // risk when opening. Anything else stays refused as it always was.
    if (!isTransferHookAllowedMint(token.publicKey.toBase58()))
      throw new Error(
        "Token com transfer hook não é suportado para redistribuição.",
      );
    assertHookProfilePinned(token);
  }
  return fee;
}

// Rebalance's actualAmount*Withdrawn is the gross transfer of only the surplus
// after internal vault netting, not the position's full withdrawn liquidity.
// Use SPL's integer rounding/cap at the mint snapshot's epoch for this transfer.
export function reshapeResidualTransfer(
  gross: BN,
  fee: TransferFeeConfig | null,
  epoch?: BN,
) {
  if (gross.isNeg() || gross.bitLength() > 64)
    throw new Error("Sobra inválida na simulação de redistribuição.");
  if (fee && (!epoch || !/^\d+$/.test(epoch.toString())))
    throw new Error(
      "Não foi possível confirmar a taxa de transferência na época atual.",
    );
  const raw = BigInt(gross.toString());
  const currentEpoch = fee ? BigInt(epoch!.toString()) : null;
  const tax = fee ? calculateFee(getEpochFee(fee, currentEpoch!), raw) : 0n;
  if (tax < 0n || tax > raw)
    throw new Error(
      "Taxa de transferência inválida na simulação de redistribuição.",
    );
  return {
    grossRaw: raw.toString(),
    taxRaw: tax.toString(),
    netRaw: (raw - tax).toString(),
    epoch: currentEpoch?.toString() ?? null,
  };
}

async function residualGuards(
  client: DLMM,
  wallet: PublicKey,
  sides: {
    token: DLMM["tokenX"];
    fee: TransferFeeConfig | null;
    netRaw: string;
  }[],
  baselines: Map<string, bigint>,
) {
  const guarded = sides
    .filter((side) => side.fee)
    .map((side) => ({
      ...side,
      ata: getAssociatedTokenAddressSync(
        side.token.publicKey,
        wallet,
        true,
        side.token.owner,
      ),
    }));
  if (!guarded.length) return [];
  const missing = guarded.filter((side) => !baselines.has(side.ata.toBase58()));
  let accounts = [] as Awaited<
    ReturnType<
      DLMM["program"]["provider"]["connection"]["getMultipleAccountsInfo"]
    >
  >;
  try {
    if (missing.length)
      accounts =
        await client.program.provider.connection.getMultipleAccountsInfo(
          missing.map((side) => side.ata),
          "confirmed",
        );
  } catch {
    throw new Error(
      "Não foi possível conferir o saldo dos tokens taxados. Atualize a revisão.",
    );
  }
  if (
    accounts.length !== missing.length ||
    accounts.some((account) => account === undefined)
  )
    throw new Error(
      "O RPC retornou dados incompletos dos tokens taxados. Atualize a revisão.",
    );
  missing.forEach((side, i) => {
    const info = accounts[i];
    let baseline = 0n;
    if (info) {
      const account = unpackAccount(side.ata, info, side.token.owner);
      if (
        !account.owner.equals(wallet) ||
        !account.mint.equals(side.token.publicKey) ||
        !account.isInitialized ||
        account.isFrozen
      )
        throw new Error("Conta do token incompatível com a redistribuição.");
      baseline = account.amount;
    }
    baselines.set(side.ata.toBase58(), baseline);
  });
  return guarded.map((side) => {
    // Every block uses this same initial wallet snapshot, never residuals from
    // preceding blocks. The protocol's NET minWithdraw is the primary guard.
    const minimum = baselines.get(side.ata.toBase58())! + BigInt(side.netRaw);
    if (minimum > 0xffffffffffffffffn)
      throw new Error("Saldo excede o limite do token após redistribuição.");
    // Token-2022 process_transfer validates the source balance, mint and owner,
    // then returns for self-transfer BEFORE modifying balances or withholding a
    // fee. This enforces the reviewed NET minimum even if Meteora's threshold is
    // gross or a fee schedule changes before landing; failure rolls everything
    // back. It neither sweeps the wallet nor charges an additional transfer tax.
    return createTransferCheckedInstruction(
      side.ata,
      side.token.publicKey,
      side.ata,
      wallet,
      minimum,
      side.token.mint.decimals,
      [],
      side.token.owner,
    );
  });
}

/** A caller's own shape for the redeposit (the Auto Grid dual's Bid-Ask +
 * Spot with a chosen split): given the region, the active bin, the bin step
 * and the amounts, the deposits to send. Absent, `reshapeDeposits` of the
 * preset, as always. */
export type ReshapeDepositsFor = (
  range: { minBin: number; maxBin: number },
  active: number,
  binStep: number,
  x: BN,
  y: BN,
) => RebalanceWithDeposit[];

export const RESHAPE_BLOCK_BIN_LIMIT = 35;
/** "sides" (Auto Grid only, when the whole range does not fit one transaction
 * of compute): the redistribution is cut at the active bin into the two
 * regions that never exchange liquidity, because the token X lives only at
 * the active bin and above and the token Y at the active bin and below.
 * Each region withdraws its own liquidity and redeposits all of it, with the
 * same preset and the same bin shape the single transaction would give it, so
 * no leg draws on the wallet or leaves a residual in it (maxDeposit 0 on the
 * program) and either leg landing alone leaves the position consistent. */
export type ReshapeMode = "full" | "blocks" | "sides";
/** A bin's amount "as it would be" after a reshape: within the dust of a
 * landed rebalance, 0.01% of the bin's amount or ten raw units. */
const closeAmount = (a: string, b: string) => {
  const x = BigInt(a),
    y = BigInt(b),
    gap = x > y ? x - y : y - x;
  return gap <= 10n || gap * 10000n <= (x > y ? x : y);
};
/** The reshape would leave every bin as it is (within that dust): nothing
 * worth a transaction. */
export const reshapeUnchanged = (
  bins: Pick<
    ReshapePreviewBin,
    "beforeXRaw" | "beforeYRaw" | "afterXRaw" | "afterYRaw"
  >[],
) =>
  bins.every(
    (bin) =>
      closeAmount(bin.afterXRaw, bin.beforeXRaw) &&
      closeAmount(bin.afterYRaw, bin.beforeYRaw),
  );
/** How much of the token the reshape moves between bins, in basis points of
 * all of it (the amount that leaves bins that lose it; what the bins that
 * gain it receive is the same amount). */
export function reshapeMovedBps(
  bins: Pick<ReshapePreviewBin, "beforeXRaw" | "afterXRaw">[],
) {
  let total = 0n,
    moved = 0n;
  for (const bin of bins) {
    const before = BigInt(bin.beforeXRaw),
      after = BigInt(bin.afterXRaw);
    total += before;
    if (before > after) moved += before - after;
  }
  return total > 0n ? Number((moved * 10000n) / total) : 0;
}

function sideRegions(
  range: { minBin: number; maxBin: number },
  active: number,
): ReshapeRange[] {
  if (active < range.minBin) throw new Error(SIDES_BELOW_RANGE_MESSAGE);
  // The price rose above the top between the build of the whole range and
  // this one (or before the rebuild ahead of signing): nothing to cut, and
  // above the top the follower rebuilds the range. A race of the price, so
  // the follower retries it as one (never a failure with its backoff). Not
  // `belowTrigger`: the price is above the range, not under every trigger.
  if (active > range.maxBin)
    throw new PriceMovedDuringBuild(
      "O preço subiu acima do topo da faixa enquanto o rebalanceamento em duas transações era montado. Nada foi enviado; acima do topo o Auto Grid refaz a faixa.",
    );
  // The token X side (the active bin and above) first: the order is part of
  // the plan, and the legs are independent of each other.
  const regions: ReshapeRange[] = [{ minBin: active, maxBin: range.maxBin }];
  if (active > range.minBin)
    regions.push({ minBin: range.minBin, maxBin: active - 1 });
  return regions;
}
export interface ReshapePreviewBin {
  binId: number;
  beforeXRaw: string;
  beforeYRaw: string;
  afterXRaw: string;
  afterYRaw: string;
  selected: boolean;
}

export interface ReshapeRange {
  minBin: number;
  maxBin: number;
}

function selectedReshapeRanges(
  range: ReshapeRange,
  mode: "full" | "blocks",
  selected?: ReshapeRange[],
) {
  if (selected !== undefined) {
    if (mode !== "blocks" || !Array.isArray(selected) || !selected.length)
      throw new Error(
        "Selecione pelo menos um bloco pendente para recalcular.",
      );
    let previous = range.minBin - 1;
    for (const item of selected) {
      if (
        !item ||
        !Number.isSafeInteger(item.minBin) ||
        !Number.isSafeInteger(item.maxBin) ||
        item.minBin < range.minBin ||
        item.maxBin > range.maxBin ||
        item.minBin <= previous ||
        item.maxBin < item.minBin ||
        item.maxBin - item.minBin + 1 > RESHAPE_BLOCK_BIN_LIMIT
      )
        throw new Error(
          "Blocos pendentes inválidos, sobrepostos ou fora da faixa original.",
        );
      previous = item.maxBin;
    }
    return selected.map((item) => ({ ...item }));
  }
  if (mode === "full") return [{ ...range }];
  const regions: ReshapeRange[] = [];
  for (let minBin = range.minBin; minBin <= range.maxBin; ) {
    const remaining = range.maxBin - minBin + 1;
    const count =
      remaining === RESHAPE_BLOCK_BIN_LIMIT + 1
        ? RESHAPE_BLOCK_BIN_LIMIT - 1
        : Math.min(RESHAPE_BLOCK_BIN_LIMIT, remaining);
    const maxBin = minBin + count - 1;
    regions.push({ minBin, maxBin });
    minBin = maxBin + 1;
  }
  return regions;
}

export interface ReshapeBlock {
  minBin: number;
  maxBin: number;
  setupInstructions: TransactionInstruction[];
  atomicInstructions: TransactionInstruction[];
  amountXRaw: string;
  amountYRaw: string;
  remainderXRaw: string;
  remainderYRaw: string;
  residualNetXRaw: string;
  residualNetYRaw: string;
  residualTaxXRaw: string;
  residualTaxYRaw: string;
  transferFeeEpoch: string | null;
  transferFeeMode: "net-residual-guarded";
  rentEstimateSol: number;
}

async function buildReshapeRegion(
  client: DLMM,
  position: LbPosition,
  strategy: Strategy,
  wallet: PublicKey,
  range: { minBin: number; maxBin: number },
  x: BN,
  y: BN,
  active: number,
  feeX: TransferFeeConfig | null,
  feeY: TransferFeeConfig | null,
  baselines: Map<string, bigint>,
  syncClock: () => void,
  depositsFor?: ReshapeDepositsFor,
  belowFloorToken?: "x" | "y",
) {
  const data = position.positionData;
  const deposits = depositsFor
    ? depositsFor(range, active, client.lbPair.binStep, x, y)
    : reshapeDeposits(range, active, client.lbPair.binStep, x, y, strategy);
  const response = await client.simulateRebalancePosition(
    position.publicKey,
    data,
    false,
    false,
    deposits,
    [
      {
        minBinId: new BN(range.minBin),
        maxBinId: new BN(range.maxBin),
        bps: new BN(10000),
      },
    ],
  );
  if (response.rebalancePosition.lbPair.activeId !== active)
    throw new PriceMovedDuringBuild(
      "O preço mudou durante o cálculo. Atualize a revisão.",
    );
  syncClock();
  const result = response.simulationResult;
  if (
    result.withdrawParams.length !== 1 ||
    result.withdrawParams[0].minBinId !== range.minBin ||
    result.withdrawParams[0].maxBinId !== range.maxBin ||
    result.withdrawParams[0].bps !== 10000 ||
    result.depositParams.length !== 1 ||
    result.depositParams[0].minDeltaId !== range.minBin - active ||
    result.depositParams[0].maxDeltaId !== range.maxBin - active
  )
    throw new Error(
      "A simulação alterou os limites do bloco de redistribuição.",
    );
  // The SDK's 'actual deposited' fields are NET wallet top-ups, not the gross
  // amounts reallocated inside the vault. Never draw from existing wallet funds.
  if (
    !result.actualAmountXDeposited.isZero() ||
    !result.actualAmountYDeposited.isZero()
  )
    throw new Error(
      "A redistribuição exigiria capital adicional. Atualize a posição.",
    );
  if (
    !result.amountXDeposited.add(result.actualAmountXWithdrawn).eq(x) ||
    !result.amountYDeposited.add(result.actualAmountYWithdrawn).eq(y)
  )
    throw new Error(
      "A simulação tentou utilizar liquidez de fora do bloco de redistribuição.",
    );
  if (
    (!x.isZero() && result.amountXDeposited.isZero()) ||
    (!y.isZero() && result.amountYDeposited.isZero())
  )
    throw new Error(
      "O valor é pequeno demais para redistribuir neste preset sem retirar um dos ativos.",
    );
  // A tiny deposit can fail both checks. When the follower would return
  // too much token to the wallet, its once-per-exit refusal takes priority
  // over a retryable minimum-liquidity failure. Only a whole, token-only
  // position qualifies. On a mirrored SOL-TOKEN pair the token is Y.
  if (
    (belowFloorToken === "x" &&
      active < range.minBin &&
      y.isZero() &&
      belowFloorLeftoverTooBig(
        result.actualAmountXWithdrawn.toString(),
        x.toString(),
      )) ||
    (belowFloorToken === "y" &&
      active > range.maxBin &&
      x.isZero() &&
      belowFloorLeftoverTooBig(
        result.actualAmountYWithdrawn.toString(),
        y.toString(),
      ))
  )
    throw new BelowFloorLeftoverRefused(BELOW_FLOOR_LEFTOVER_MESSAGE);
  await assertRebalanceLiquidity(client, data, response);
  const residualX = reshapeResidualTransfer(
    result.actualAmountXWithdrawn,
    feeX,
    client.clock?.epoch,
  );
  const residualY = reshapeResidualTransfer(
    result.actualAmountYWithdrawn,
    feeY,
    client.clock?.epoch,
  );
  const built = await reshapeInstructions(
    client,
    response,
    wallet,
    new BN(residualX.netRaw),
    new BN(residualY.netRaw),
  );
  const instructions = [
    ...built.setupInstructions,
    ...built.atomicInstructions,
  ];
  const setup = new Set(built.setupInstructions);
  const guards = await residualGuards(
    client,
    wallet,
    [
      { token: client.tokenX, fee: feeX, netRaw: residualX.netRaw },
      { token: client.tokenY, fee: feeY, netRaw: residualY.netRaw },
    ],
    baselines,
  );
  // Execution must reject an oversized/over-budget candidate, never split this
  // group: setup, withdrawal and redeposit all succeed or all roll back together.
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ...instructions,
    ...guards,
  );
  const afterBins = new Map(
    response.rebalancePosition.rebalancePositionBinData.map((bin) => [
      bin.binId,
      bin,
    ]),
  );
  const beforeBins = new Map(
    data.positionBinData.map((bin) => [bin.binId, bin]),
  );
  const previewBins = Array.from(
    { length: range.maxBin - range.minBin + 1 },
    (_, index) => {
      const binId = range.minBin + index;
      const before = beforeBins.get(binId)!;
      const after = afterBins.get(binId);
      return {
        binId,
        beforeXRaw: before.positionXAmount,
        beforeYRaw: before.positionYAmount,
        afterXRaw: after?.amountX.toString() ?? "0",
        afterYRaw: after?.amountY.toString() ?? "0",
        selected: true,
      };
    },
  );
  if (
    previewBins.some(
      (bin) => !/^\d+$/.test(bin.afterXRaw) || !/^\d+$/.test(bin.afterYRaw),
    ) ||
    previewBins.reduce((sum, bin) => sum + BigInt(bin.afterXRaw), 0n) !==
      BigInt(result.amountXDeposited.toString()) ||
    previewBins.reduce((sum, bin) => sum + BigInt(bin.afterYRaw), 0n) !==
      BigInt(result.amountYDeposited.toString())
  )
    throw new Error(
      "A prévia por bin não corresponde à liquidez da transação. Atualize a revisão.",
    );
  return {
    previewBins,
    transactions: [tx],
    setupInstructions: instructions.filter((ix) => setup.has(ix)),
    atomicInstructions: [
      ...instructions.filter((ix) => !setup.has(ix)),
      ...guards,
    ],
    range,
    active,
    amountXRaw: x.toString(),
    amountYRaw: y.toString(),
    remainderXRaw: result.actualAmountXWithdrawn.toString(),
    remainderYRaw: result.actualAmountYWithdrawn.toString(),
    residualNetXRaw: residualX.netRaw,
    residualNetYRaw: residualY.netRaw,
    residualTaxXRaw: residualX.taxRaw,
    residualTaxYRaw: residualY.taxRaw,
    transferFeeEpoch: residualX.epoch ?? residualY.epoch,
    transferFeeMode: "net-residual-guarded" as const,
    rentEstimateSol: 0,
  };
}

export async function buildPositionReshape(
  client: DLMM,
  position: LbPosition,
  input: {
    strategy: Strategy;
    mode?: ReshapeMode;
    selectedRanges?: ReshapeRange[];
    /** The Auto Grid dual's own shape for the redeposit (see
     * ReshapeDepositsFor); `strategy` stays its label. */
    depositsFor?: ReshapeDepositsFor;
    /** Token side of a requested Auto Grid redistribution below the floor. */
    belowFloorToken?: "x" | "y";
  },
  wallet: PublicKey,
) {
  const mode: ReshapeMode = input.mode ?? "full";
  if (mode !== "full" && mode !== "blocks" && mode !== "sides")
    throw new Error("Modo de redistribuição inválido.");
  if (mode === "sides" && input.selectedRanges !== undefined)
    throw new Error("A redistribuição em duas etapas não aceita blocos.");
  const data = position.positionData;
  if (!data.owner.equals(wallet))
    throw new Error("A posição não pertence ao cofre.");
  if (position.version !== 1)
    throw new Error(
      "Esta versão da posição não suporta redistribuição atômica.",
    );
  const feeX = assertSupportedMint(client.tokenX, client.clock?.epoch);
  const feeY = assertSupportedMint(client.tokenY, client.clock?.epoch);
  // getPosition() does not check its lbPair. Authenticate the raw account before
  // deriving any instructions, and retain the complete original range.
  const snapshot = takeReshapeSnapshot(client, position, wallet);
  const raw = await client.program.account.positionV2.fetch(position.publicKey);
  if (!raw.lbPair.equals(client.pubkey) || !raw.owner.equals(wallet))
    throw new Error("A posição não pertence à pool e à carteira selecionadas.");
  const range = { minBin: data.lowerBinId, maxBin: data.upperBinId };
  const width = range.maxBin - range.minBin + 1;
  if (
    !Number.isSafeInteger(range.minBin) ||
    !Number.isSafeInteger(range.maxBin) ||
    width < 1 ||
    width > MAX_BINS_PER_POSITION.toNumber() ||
    raw.lowerBinId !== range.minBin ||
    raw.upperBinId !== range.maxBin
  )
    throw new Error(
      "A faixa da posição mudou ou é inválida. Atualize antes de redistribuir.",
    );
  const bins = new Map<number, { x: BN; y: BN }>();
  let totalX = new BN(0),
    totalY = new BN(0);
  for (const bin of data.positionBinData) {
    if (
      !Number.isSafeInteger(bin.binId) ||
      bin.binId < range.minBin ||
      bin.binId > range.maxBin ||
      bins.has(bin.binId) ||
      !/^\d+$/.test(bin.positionXAmount) ||
      !/^\d+$/.test(bin.positionYAmount)
    )
      throw new Error("Liquidez por bin inválida. Atualize a posição.");
    const x = new BN(bin.positionXAmount),
      y = new BN(bin.positionYAmount);
    if (x.bitLength() > 64 || y.bitLength() > 64)
      throw new Error("Liquidez por bin excede o limite do token.");
    bins.set(bin.binId, { x, y });
    totalX = totalX.add(x);
    totalY = totalY.add(y);
  }
  if (bins.size !== width)
    throw new Error("Liquidez por bin incompleta. Atualize a posição.");
  if (totalX.isZero() && totalY.isZero())
    throw new Error("A posição não possui liquidez para redistribuir.");
  const active = client.lbPair.activeId;
  const regions =
    mode === "sides"
      ? sideRegions(range, active)
      : selectedReshapeRanges(range, mode, input.selectedRanges);
  const scope = createReshapeReadScope(client, snapshot);
  const coverage = getRebalanceBinArrayIndexesAndBitmapCoverage(
    [],
    regions.map((region) => ({
      minBinId: region.minBin,
      maxBinId: region.maxBin,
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
    ...[client.tokenX, client.tokenY].map((token) =>
      getAssociatedTokenAddressSync(token.publicKey, wallet, true, token.owner),
    ),
    ...(!coverage.binArrayBitmap.equals(client.program.programId) &&
    !coverage.binArrayBitmap.equals(PublicKey.default)
      ? [coverage.binArrayBitmap]
      : []),
  ]);
  scope.syncClock();
  const baselines = new Map<string, bigint>();
  const preview = new Map<number, ReshapePreviewBin>(
    data.positionBinData.map((bin) => [
      bin.binId,
      {
        binId: bin.binId,
        beforeXRaw: bin.positionXAmount,
        beforeYRaw: bin.positionYAmount,
        afterXRaw: bin.positionXAmount,
        afterYRaw: bin.positionYAmount,
        selected: false,
      },
    ]),
  );
  const build = (region: typeof range, x: BN, y: BN) =>
    buildReshapeRegion(
      scope.client,
      position,
      input.strategy,
      wallet,
      region,
      x,
      y,
      active,
      feeX,
      feeY,
      baselines,
      scope.syncClock,
      input.depositsFor,
      mode === "full" ? input.belowFloorToken : undefined,
    );
  if (mode === "full") {
    const { previewBins, ...built } = await build(range, totalX, totalY);
    return {
      ...built,
      mode,
      blocks: undefined as ReshapeBlock[] | undefined,
      preview: { active, bins: previewBins },
      snapshotSlot: scope.snapshotSlot,
      minimumContextSlot: scope.minimumContextSlot,
    };
  }
  const blocks: ReshapeBlock[] = [];
  const transactions: Transaction[] = [];
  const initialized = new Set<string>();
  const candidates: Awaited<ReturnType<typeof build>>[] = [];
  for (const { minBin, maxBin } of regions) {
    let x = new BN(0),
      y = new BN(0);
    for (let bin = minBin; bin <= maxBin; bin++) {
      x = x.add(bins.get(bin)!.x);
      y = y.add(bins.get(bin)!.y);
    }
    if (x.isZero() && y.isZero()) continue;
    // A leg of "sides" with nothing to reshape: the side holding no token it
    // redistributes (X at the active bin and above, Y below it), or one bin,
    // which a redeposit would only put back where it was.
    if (
      mode === "sides" &&
      (maxBin - minBin < 1 || (minBin >= active ? x.isZero() : y.isZero()))
    )
      continue;
    candidates.push(await build({ minBin, maxBin }, x, y));
  }
  // "sides": a leg the position already has as it would be (the other leg of
  // an earlier attempt landed alone) is not sent again. "As it would be" is
  // within the dust of a landed rebalance (the units a shape cannot place are
  // paid to the wallet, so the same holdings shape again a hair differently):
  // 0.01% of a bin's amount, or ten raw units. When no leg changes anything
  // they all stay, so the rebalance still lands as a whole.
  const unchanged = (leg: (typeof candidates)[number]) =>
    reshapeUnchanged(leg.previewBins);
  const legs =
    mode === "sides" && candidates.some((leg) => !unchanged(leg))
      ? candidates.filter((leg) => !unchanged(leg))
      : candidates;
  for (const built of legs) {
    const duplicates = new Set<TransactionInstruction>();
    built.setupInstructions = built.setupInstructions.filter((ix) => {
      // Keep idempotent ATA creation for independent simulation of every block.
      if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) return true;
      const key = `${ix.programId.toBase58()}:${ix.keys.map((meta) => `${meta.pubkey.toBase58()}/${Number(meta.isSigner)}/${Number(meta.isWritable)}`).join(",")}:${ix.data.toString("hex")}`;
      if (initialized.has(key)) {
        duplicates.add(ix);
        return false;
      }
      initialized.add(key);
      return true;
    });
    for (const tx of built.transactions)
      tx.instructions = tx.instructions.filter((ix) => !duplicates.has(ix));
    const {
      transactions: regionTransactions,
      range: region,
      active: _,
      previewBins,
      ...info
    } = built;
    void _;
    for (const bin of previewBins) preview.set(bin.binId, bin);
    blocks.push({ minBin: region.minBin, maxBin: region.maxBin, ...info });
    transactions.push(...regionTransactions);
  }
  if (!blocks.length)
    throw new Error(
      mode === "sides"
        ? "Não há liquidez a redistribuir em duas etapas."
        : "Os blocos selecionados não possuem liquidez para redistribuir.",
    );
  const sum = (
    field:
      | "amountXRaw"
      | "amountYRaw"
      | "remainderXRaw"
      | "remainderYRaw"
      | "residualNetXRaw"
      | "residualNetYRaw"
      | "residualTaxXRaw"
      | "residualTaxYRaw",
  ) => blocks.reduce((n, block) => n + BigInt(block[field]), 0n).toString();
  return {
    mode,
    blocks,
    transactions,
    preview: {
      active,
      bins: [...preview.values()].sort((a, b) => a.binId - b.binId),
    },
    snapshotSlot: scope.snapshotSlot,
    minimumContextSlot: scope.minimumContextSlot,
    // Empty by design: flattening these groups could withdraw multiple regions
    // together. Execution must preserve each block as its own transaction.
    setupInstructions: [] as TransactionInstruction[],
    atomicInstructions: [] as TransactionInstruction[],
    range,
    active,
    amountXRaw: sum("amountXRaw"),
    amountYRaw: sum("amountYRaw"),
    remainderXRaw: sum("remainderXRaw"),
    remainderYRaw: sum("remainderYRaw"),
    residualNetXRaw: sum("residualNetXRaw"),
    residualNetYRaw: sum("residualNetYRaw"),
    residualTaxXRaw: sum("residualTaxXRaw"),
    residualTaxYRaw: sum("residualTaxYRaw"),
    transferFeeEpoch: blocks[0].transferFeeEpoch,
    transferFeeMode: "net-residual-guarded" as const,
    rentEstimateSol: blocks.reduce(
      (sum, block) => sum + block.rentEstimateSol,
      0,
    ),
  };
}
