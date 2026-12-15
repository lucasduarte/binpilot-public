import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  type AccountInfo,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAccountLenForMint,
  getAccountLen,
  getAccountTypeOfMintType,
  getExtensionTypes,
  ExtensionType,
  decodeTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import { POSITION_BIN_DATA_SIZE } from "./sdk";
import { dlmmProgram, programId } from "./meteora";
import type { Operation, RangeFollowRule } from "./types";
import { get } from "./store";
import { AUTO_GRID_BLOCK_BINS } from "./auto-grid-policy";
import { reshapeBlockAllowance } from "./reshape-episode-access";
import { assertSolReserveForUsdcOpen } from "./usdc-limits";
import { decodeTransaction, localTransactionFee } from "./transaction-codec";
import { contextOptions } from "./transaction-rpc";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";

export class InsufficientOperationFunds extends Error {}
const atomic = (value: unknown): bigint => {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw new Error("Reserva de capital inválida.");
  return BigInt(text);
};
/** Inverse of the SDK's getSlippageMaxAmount (floor(amount * (1 + slippage))):
 * the smallest amount that can have produced `max`. Rounds up, so it never
 * exceeds the simulated amount. Without a valid slippage, `max` is kept. */
export function withoutSlippage(max: unknown, slippageBps: unknown): bigint {
  const cap = atomic(max);
  if (
    typeof slippageBps !== "number" ||
    !Number.isSafeInteger(slippageBps) ||
    slippageBps <= 0 ||
    slippageBps >= 10000
  )
    return cap;
  const divisor = BigInt(10000 + slippageBps);
  return (cap * 10000n + divisor - 1n) / divisor;
}
const lamports = (value: number): bigint => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Não foi possível conferir o saldo com precisão.");
  return BigInt(value);
};
// Rent per size is a cluster constant: one read per endpoint/size per hour.
// Failed reads are not cached.
const rentCache = new WeakMap<
  Pick<Connection, "getMinimumBalanceForRentExemption">,
  Map<number, { until: number; value: Promise<bigint> }>
>();
function rentExemption(
  connection: Pick<Connection, "getMinimumBalanceForRentExemption">,
  size: number,
) {
  let sizes = rentCache.get(connection);
  if (!sizes) {
    sizes = new Map();
    rentCache.set(connection, sizes);
  }
  const cached = sizes.get(size);
  if (cached && cached.until > Date.now()) return cached.value;
  const entry = {
    until: Date.now() + 3600000,
    value: connection
      .getMinimumBalanceForRentExemption(size, "confirmed")
      .then(lamports),
  };
  sizes.set(size, entry);
  entry.value.catch(() => {
    if (sizes!.get(size) === entry) sizes!.delete(size);
  });
  return entry.value;
}

/** What a block of a wide Auto Grid's rebalance may take from the wallet
 * (auto-grid-blocks.ts), read from its rule right before it is signed: the
 * liquidity the episode's earlier blocks handed back and no later one took
 * (`transit`), the window it was planned for and whether it is a rebuild.
 * Refused unless the rule still links this very operation to that step. */
async function gridBlockAllowance(op: Operation) {
  const block = op.input.gridBlock;
  const rule =
    block && op.input.followRuleId
      ? await get<RangeFollowRule>(
          "range-follow",
          op.input.followRuleId,
          op.wallet,
        )
      : null;
  const episode = rule?.grid?.episode;
  const step = block ? episode?.steps[block.step] : undefined;
  if (
    !block ||
    !rule ||
    !episode ||
    !step ||
    episode.id !== block.episode ||
    op.details.gridBlockEpisode !== episode.id ||
    op.details.gridBlockStep !== block.step ||
    rule.position !== op.input.position ||
    rule.pool !== op.input.pool ||
    // Built while the rule watched (todo, nothing signed); signed only once
    // the rule links this operation to the step (sent).
    !(
      (step.state === "sent" && step.operation === op.id) ||
      (step.state === "todo" && !op.steps.some((s) => s.signature))
    ) ||
    step.maxBin - step.minBin + 1 > AUTO_GRID_BLOCK_BINS
  )
    throw new Error(
      "Bloco do Auto Grid sem episódio correspondente. Nada foi assinado.",
    );
  const amount = (value: string) => {
    if (!/^\d+$/.test(value || "0"))
      throw new Error("Saldo em trânsito do Auto Grid inválido.");
    return BigInt(value || "0");
  };
  return {
    window: { minBin: step.minBin, maxBin: step.maxBin },
    transit: { x: amount(episode.transit.x), y: amount(episode.transit.y) },
    rebuild: episode.kind === "rebuild",
  };
}

// Check the actual remaining instructions, not the original input capital:
// a resumed mixed/wide position must not reserve deposits already confirmed.
// No RPC method in this helper signs, simulates or broadcasts a transaction.
export async function assertDepositFunding(
  op: Operation,
  connection: Connection,
) {
  const reshape = op.input.action === "reshape";
  if (op.input.action !== "open" && op.input.action !== "add" && !reshape)
    return;
  const pending = op.steps.filter((step) => step.status !== "confirmed");
  if (!pending.length) return;
  // A block of a reshape in blocks with one profile (reshape-blocks.ts): a
  // wide Auto Grid's rebalance, or the owner's "Redistribuir por blocos"
  // (its plan operation holds the episode). The one reshape that may take
  // from the wallet, and only what its own episode handed back (capped
  // below, per token, against the episode as stored now). Every other
  // reshape stays self-funded exactly as before.
  const gridBlock =
    reshape && op.details.reshapeMode === "grid-block"
      ? op.input.reshapeBlock && !op.input.gridBlock
        ? await reshapeBlockAllowance(op)
        : await gridBlockAllowance(op)
      : undefined;
  if (reshape && !gridBlock && (op.input.gridBlock || op.input.reshapeBlock))
    throw new Error("Bloco da redistribuição incompleto. Nada foi assinado.");
  const decodedTransactions = await Promise.all(
    pending.map((step) => decodeTransaction(step.transaction, connection)),
  );
  const transactions = decodedTransactions.map(({ instructions }) =>
    new Transaction().add(...instructions),
  );
  if (
    !reshape &&
    !transactions.some((tx) =>
      tx.instructions.some((ix) => ix.programId.equals(programId)),
    )
  )
    return;
  // Cached per connection: building an Anchor program parses the whole IDL.
  const program = dlmmProgram(connection);
  const payer = new PublicKey(op.wallet);
  if (
    reshape &&
    decodedTransactions.some(
      ({ tx }) => !tx.message.staticAccountKeys[0].equals(payer),
    )
  )
    throw new Error("Pagador da redistribuição diferente da operação.");
  const reshapePool = reshape ? new PublicKey(op.input.pool!) : undefined;
  const reshapeMints = reshape
    ? [op.details.tokenX, op.details.tokenY].map((mint) => {
        if (typeof mint !== "string")
          throw new Error("Tokens da redistribuição indisponíveis.");
        return new PublicKey(mint);
      })
    : [];
  if (
    reshape &&
    (!Number.isSafeInteger(op.input.minBin) ||
      !Number.isSafeInteger(op.input.maxBin) ||
      op.input.minBin! > op.input.maxBin! ||
      op.input.maxBin! - op.input.minBin! + 1 > 1400)
  )
    throw new Error("Faixa original da redistribuição inválida.");
  const isWalletAta = (
    address: PublicKey,
    mint: PublicKey,
    tokenProgram: PublicKey,
  ) =>
    [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some((key) =>
      key.equals(tokenProgram),
    ) &&
    reshapeMints.some((key) => key.equals(mint)) &&
    address.equals(
      getAssociatedTokenAddressSync(mint, payer, true, tokenProgram),
    );
  const accounts = new Map<string, PublicKey>();
  const rentSizes = new Map<string, number>();
  const atas = new Map<string, { mint: PublicKey; tokenProgram: PublicKey }>();
  const deposits = new Map<string, { mint: PublicKey; amount: bigint }>();
  const wraps = new Map<string, bigint>();
  let nativeTransfers = 0n;
  let lower = Number.POSITIVE_INFINITY,
    upper = Number.NEGATIVE_INFINITY;
  let rangeSlippage = 0;
  let positionAddress: PublicKey | undefined = reshape
    ? new PublicKey(op.input.position!)
    : undefined;
  if (reshape) {
    lower = op.input.minBin!;
    upper = op.input.maxBin!;
  }
  // A block of a rebuild may take bins past the position's edge (its window):
  // their bin arrays and rent are judged on the window too.
  if (gridBlock) {
    lower = Math.min(lower, gridBlock.window.minBin);
    upper = Math.max(upper, gridBlock.window.maxBin);
  }
  const remember = (key: PublicKey) => accounts.set(key.toBase58(), key);
  // Read native balance alongside token accounts, instead of another getBalance
  // round trip. Every invocation still takes a new confirmed snapshot.
  remember(payer);
  if (positionAddress) remember(positionAddress);
  const tips = new Set<Transaction>();
  let reshapeRebalances = 0;
  /** What a block of an episode may take, per token. */
  const blockDeposits = { x: 0n, y: 0n };
  const addDeposit = (account: PublicKey, mint: PublicKey, amount: unknown) => {
    remember(account);
    const address = account.toBase58();
    const existing = deposits.get(address);
    if (existing && !existing.mint.equals(mint))
      throw new Error("Mint de depósito inconsistente.");
    deposits.set(address, {
      mint,
      amount: (existing?.amount || 0n) + atomic(amount),
    });
  };
  for (const [txIndex, tx] of transactions.entries())
    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (ix.programId.equals(SystemProgram.programId)) {
        if (SystemInstruction.decodeInstructionType(ix) !== "Transfer")
          throw new Error(
            "Instrução de financiamento não reconhecida. Prepare uma nova revisão.",
          );
        const transfer = SystemInstruction.decodeTransfer(ix);
        if (!transfer.fromPubkey.equals(payer))
          throw new Error("Pagador de financiamento diferente da operação.");
        const amount = atomic(transfer.lamports);
        const nativeAta = gridBlock
          ? [TOKEN_PROGRAM_ID].map((tokenProgram) =>
              getAssociatedTokenAddressSync(
                NATIVE_MINT,
                payer,
                true,
                tokenProgram,
              ),
            )[0]
          : undefined;
        if (
          gridBlock &&
          nativeAta &&
          reshapeMints.some((mint) => mint.equals(NATIVE_MINT)) &&
          transfer.toPubkey.equals(nativeAta) &&
          !wraps.has(nativeAta.toBase58()) &&
          amount > 0n
        ) {
          nativeTransfers += amount;
          wraps.set(nativeAta.toBase58(), amount);
          continue;
        }
        if (
          reshape &&
          (amount !== lamports(op.delivery?.tipLamports || 0) ||
            !amount ||
            tips.has(tx) ||
            transfer.toPubkey.equals(payer) ||
            reshapeMints.some((mint) =>
              [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some((tokenProgram) =>
                transfer.toPubkey.equals(
                  getAssociatedTokenAddressSync(
                    mint,
                    payer,
                    true,
                    tokenProgram,
                  ),
                ),
              ),
            ))
        )
          throw new Error("A redistribuição não pode aportar SOL da carteira.");
        tips.add(tx);
        nativeTransfers += amount;
        const destination = transfer.toPubkey.toBase58();
        wraps.set(destination, (wraps.get(destination) || 0n) + amount);
        continue;
      }
      if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
        if (ix.data.length && ix.data[0] > 1)
          throw new Error("Instrução de conta de token não reconhecida.");
        if (!ix.keys[0].pubkey.equals(payer))
          throw new Error("Pagador de conta de token inválido.");
        const address = ix.keys[1].pubkey,
          mint = ix.keys[3].pubkey;
        if (
          reshape &&
          (!ix.keys[2]?.pubkey.equals(payer) ||
            !isWalletAta(address, mint, ix.keys[5].pubkey))
        )
          throw new Error("Conta de token incompatível com a redistribuição.");
        remember(address);
        remember(mint);
        atas.set(address.toBase58(), { mint, tokenProgram: ix.keys[5].pubkey });
        continue;
      }
      if (
        ix.programId.equals(TOKEN_PROGRAM_ID) ||
        ix.programId.equals(TOKEN_2022_PROGRAM_ID)
      ) {
        if (reshape) {
          // SyncNative of the wallet's wrapped SOL right after a block's own
          // wrap (checked above): it moves nothing, it records the lamports.
          if (
            gridBlock &&
            ix.data.length === 1 &&
            ix.data[0] === 17 &&
            ix.programId.equals(TOKEN_PROGRAM_ID) &&
            ix.keys.length === 1 &&
            wraps.has(ix.keys[0].pubkey.toBase58()) &&
            ix.keys[0].pubkey.equals(
              getAssociatedTokenAddressSync(NATIVE_MINT, payer, true),
            )
          )
            continue;
          if (ix.data[0] !== 12)
            throw new Error(
              "A redistribuição não pode movimentar capital externo.",
            );
          const guard = decodeTransferCheckedInstruction(ix, ix.programId);
          if (
            !guard.keys.source.pubkey.equals(guard.keys.destination.pubkey) ||
            !guard.keys.owner.pubkey.equals(payer) ||
            !guard.keys.owner.isSigner ||
            guard.keys.multiSigners.length ||
            !isWalletAta(
              guard.keys.source.pubkey,
              guard.keys.mint.pubkey,
              ix.programId,
            )
          )
            throw new Error("Proteção de saldo inválida na redistribuição.");
          continue;
        }
        if (![9, 17].includes(ix.data[0]))
          throw new Error(
            "Instrução de token não reconhecida para a reserva do depósito.",
          );
        continue;
      }
      if (!ix.programId.equals(programId))
        throw new Error(
          "Não foi possível determinar o custo completo deste depósito.",
        );
      const decoded = (
        program.coder.instruction as BorshInstructionCoder
      ).decode(ix.data);
      if (!decoded) throw new Error("Instrução DLMM inválida.");
      const data = decoded.data as Record<string, unknown>;
      if (
        decoded.name === "initializeBinArray" ||
        decoded.name === "initializeBinArrayBitmapExtension"
      ) {
        if (
          reshape &&
          (!ix.keys[0]?.pubkey.equals(reshapePool!) ||
            !ix.keys[2]?.pubkey.equals(payer))
        )
          throw new Error(
            "Preparação de bins incompatível com a redistribuição.",
          );
        const address = ix.keys[1].pubkey;
        if (reshape) {
          let seeds: Buffer[];
          if (decoded.name === "initializeBinArray") {
            const index = BigInt(String(data.index));
            if (
              index < BigInt(Math.floor(lower / 70)) ||
              index > BigInt(Math.floor(upper / 70))
            )
              throw new Error("Preparação de bins fora da faixa original.");
            const encodedIndex = Buffer.alloc(8);
            encodedIndex.writeBigInt64LE(index);
            seeds = [
              Buffer.from("bin_array"),
              reshapePool!.toBuffer(),
              encodedIndex,
            ];
          } else seeds = [Buffer.from("bitmap"), reshapePool!.toBuffer()];
          if (
            !address.equals(
              PublicKey.findProgramAddressSync(seeds, programId)[0],
            )
          )
            throw new Error("Conta de bins incompatível com a redistribuição.");
        }
        remember(address);
        rentSizes.set(
          address.toBase58(),
          decoded.name === "initializeBinArray"
            ? program.account.binArray.size
            : program.account.binArrayBitmapExtension.size,
        );
        continue;
      }
      if (
        decoded.name === "initializePosition" ||
        decoded.name === "initializePosition2"
      ) {
        if (reshape)
          throw new Error(
            "A redistribuição deve preservar a posição original.",
          );
        positionAddress = ix.keys[1].pubkey;
        lower = Math.min(lower, Number(data.lowerBinId));
        upper = Math.max(
          upper,
          Number(data.lowerBinId) + Number(data.width) - 1,
        );
        remember(positionAddress);
        continue;
      }
      if (decoded.name === "increasePositionLength2") {
        if (reshape)
          throw new Error(
            "A redistribuição não pode expandir a faixa original.",
          );
        const position = ix.keys[2].pubkey;
        if (
          !ix.keys[0].pubkey.equals(payer) ||
          !ix.keys[3].pubkey.equals(payer) ||
          (positionAddress && !positionAddress.equals(position))
        )
          throw new Error(
            "Expansão paralela incompatível com a posição autorizada.",
          );
        positionAddress = position;
        upper = Math.max(upper, Number(data.minimumUpperBinId));
        remember(position);
        continue;
      }
      if (
        decoded.name !== "addLiquidityByStrategy2" &&
        decoded.name !== "rebalanceLiquidity"
      )
        throw new Error(
          `Custo da instrução ${decoded.name} não suportado. Prepare uma nova revisão.`,
        );
      const position = ix.keys[0].pubkey;
      if (positionAddress && !positionAddress.equals(position))
        throw new Error("Posição de depósito inconsistente.");
      positionAddress = position;
      remember(position);
      const params = (data.liquidityParameter ?? data.params) as Record<
        string,
        unknown
      >;
      if (!params) throw new Error("Parâmetros de capital indisponíveis.");
      if (decoded.name === "addLiquidityByStrategy2") {
        if (reshape)
          throw new Error("A redistribuição não aceita novos depósitos.");
        addDeposit(ix.keys[3].pubkey, ix.keys[7].pubkey, params.amountX);
        addDeposit(ix.keys[4].pubkey, ix.keys[8].pubkey, params.amountY);
        const strategy = params.strategyParameters as {
          minBinId: number;
          maxBinId: number;
        };
        lower = Math.min(lower, strategy.minBinId);
        upper = Math.max(upper, strategy.maxBinId);
      } else {
        // Rebalance caps already include transfer fees and slippage. Never sum the
        // requested input a second time on top of these encoded maximum debits.
        // The encoded maximum is the simulated deposit times (1 + slippage);
        // the program debits what the bins need and only refuses above the
        // maximum. The wallet must cover the deposit the owner asked for, not
        // the slippage headroom (500 USDC asked, 500.12 held, max 502.5).
        // Reshapes deposit nothing (maximum 0), so only open/add are relaxed.
        const headroom = (amount: unknown) =>
          reshape ? amount : withoutSlippage(amount, op.input.slippageBps);
        addDeposit(
          ix.keys[3].pubkey,
          ix.keys[7].pubkey,
          headroom(params.maxDepositXAmount),
        );
        addDeposit(
          ix.keys[4].pubkey,
          ix.keys[8].pubkey,
          headroom(params.maxDepositYAmount),
        );
        rangeSlippage = Math.max(
          rangeSlippage,
          Number(params.maxActiveBinSlippage),
        );
        const adds = params.adds as {
          minDeltaId: number;
          maxDeltaId: number;
        }[];
        const removes = params.removes as {
          minBinId: number;
          maxBinId: number;
          bps: number;
        }[];
        if (gridBlock) {
          // A block of an episode: its window's bins of the position
          // withdrawn (all of each) and its slice of the target deposited, at
          // most two pieces each (the bins the price crossed stay out), the
          // active bin pinned, its own shrink and claim, and at most what
          // the episode handed back per token.
          const inWindow = (minBin: number, maxBin: number) =>
            Number.isSafeInteger(minBin) &&
            Number.isSafeInteger(maxBin) &&
            minBin <= maxBin &&
            minBin >= gridBlock.window.minBin &&
            maxBin <= gridBlock.window.maxBin;
          if (
            !ix.keys[1]?.pubkey.equals(reshapePool!) ||
            !ix.keys[9]?.pubkey.equals(payer) ||
            !ix.keys[10]?.pubkey.equals(payer) ||
            !ix.keys[7]?.pubkey.equals(reshapeMints[0]) ||
            !ix.keys[8]?.pubkey.equals(reshapeMints[1]) ||
            !isWalletAta(
              ix.keys[3].pubkey,
              ix.keys[7].pubkey,
              ix.keys[11].pubkey,
            ) ||
            !isWalletAta(
              ix.keys[4].pubkey,
              ix.keys[8].pubkey,
              ix.keys[12].pubkey,
            ) ||
            atomic(params.maxDepositXAmount) > gridBlock.transit.x ||
            atomic(params.maxDepositYAmount) > gridBlock.transit.y ||
            params.shrinkMode !== (gridBlock.rebuild ? 0 : 3) ||
            params.maxActiveBinSlippage !== 0 ||
            (!gridBlock.rebuild && params.shouldClaimFee !== false) ||
            params.shouldClaimReward !== false ||
            !Number.isSafeInteger(params.activeId) ||
            removes.length > 2 ||
            adds.length > 2 ||
            (!removes.length && !adds.length) ||
            removes.some(
              (r) =>
                r.bps !== 10000 ||
                !inWindow(r.minBinId, r.maxBinId) ||
                r.minBinId < op.input.minBin! ||
                r.maxBinId > op.input.maxBin!,
            ) ||
            adds.some(
              (a) =>
                !Number.isSafeInteger(a.minDeltaId) ||
                !Number.isSafeInteger(a.maxDeltaId) ||
                !inWindow(
                  Number(params.activeId) + a.minDeltaId,
                  Number(params.activeId) + a.maxDeltaId,
                ),
            ) ||
            reshapeRebalances > 0
          )
            throw new Error(
              "Bloco incompatível com a faixa e o que o episódio devolveu.",
            );
          reshapeRebalances++;
          blockDeposits.x += atomic(params.maxDepositXAmount);
          blockDeposits.y += atomic(params.maxDepositYAmount);
        } else if (reshape) {
          const step = pending[txIndex];
          const block = step.reshapeBlock;
          const region = removes[0];
          if (
            !ix.keys[1]?.pubkey.equals(reshapePool!) ||
            !ix.keys[9]?.pubkey.equals(payer) ||
            !ix.keys[10]?.pubkey.equals(payer) ||
            !ix.keys[7]?.pubkey.equals(reshapeMints[0]) ||
            !ix.keys[8]?.pubkey.equals(reshapeMints[1]) ||
            !isWalletAta(
              ix.keys[3].pubkey,
              ix.keys[7].pubkey,
              ix.keys[11].pubkey,
            ) ||
            !isWalletAta(
              ix.keys[4].pubkey,
              ix.keys[8].pubkey,
              ix.keys[12].pubkey,
            ) ||
            atomic(params.maxDepositXAmount) !== 0n ||
            atomic(params.maxDepositYAmount) !== 0n ||
            params.shrinkMode !== 3 ||
            params.maxActiveBinSlippage !== 0 ||
            params.shouldClaimFee !== false ||
            params.shouldClaimReward !== false ||
            !Number.isSafeInteger(params.activeId) ||
            removes.length !== 1 ||
            adds.length !== 1 ||
            !Number.isSafeInteger(region.minBinId) ||
            !Number.isSafeInteger(region.maxBinId) ||
            region.bps !== 10000 ||
            region.minBinId > region.maxBinId ||
            region.minBinId < lower ||
            region.maxBinId > upper ||
            !Number.isSafeInteger(adds[0].minDeltaId) ||
            !Number.isSafeInteger(adds[0].maxDeltaId) ||
            Number(params.activeId) + adds[0].minDeltaId !== region.minBinId ||
            Number(params.activeId) + adds[0].maxDeltaId !== region.maxBinId ||
            (op.details.reshapeMode === "blocks"
              ? !block ||
                block.kind !== "liquidity" ||
                block.minBin !== region.minBinId ||
                block.maxBin !== region.maxBinId ||
                (op.input.reshapeMode === "sides"
                  ? // An Auto Grid side, exactly: the token side is the active
                    // bin through the position's top bin, the SOL side the
                    // position's bottom bin through the bin below the active.
                    !(
                      (region.minBinId === Number(params.activeId) &&
                        region.maxBinId === upper) ||
                      (region.minBinId === lower &&
                        region.maxBinId === Number(params.activeId) - 1)
                    )
                  : region.maxBinId - region.minBinId + 1 > 35)
              : region.minBinId !== lower || region.maxBinId !== upper)
          )
            throw new Error(
              "Redistribuição incompatível com a faixa e o capital aprovados.",
            );
          reshapeRebalances++;
        } else if (removes.length || !adds.length)
          throw new Error("Rebalanceamento com retiradas exige outra revisão.");
        for (const add of adds) {
          lower = Math.min(lower, Number(params.activeId) + add.minDeltaId);
          upper = Math.max(upper, Number(params.activeId) + add.maxDeltaId);
        }
      }
    }
  if (
    !positionAddress ||
    !Number.isSafeInteger(lower) ||
    !Number.isSafeInteger(upper)
  )
    throw new Error("Não foi possível determinar a reserva da posição.");
  if (reshape && !reshapeRebalances)
    throw new Error("Redistribuição restante sem instrução de liquidez.");
  if (gridBlock) {
    const nativeSide = reshapeMints[0].equals(NATIVE_MINT)
      ? "x"
      : reshapeMints[1].equals(NATIVE_MINT)
        ? "y"
        : undefined;
    const wrapped =
      wraps.get(
        getAssociatedTokenAddressSync(NATIVE_MINT, payer, true).toBase58(),
      ) || 0n;
    const tip = lamports(op.delivery?.tipLamports || 0);
    if (
      blockDeposits.x > gridBlock.transit.x ||
      blockDeposits.y > gridBlock.transit.y ||
      (wrapped > 0n &&
        (!nativeSide ||
          wrapped > blockDeposits[nativeSide] ||
          wrapped > gridBlock.transit[nativeSide])) ||
      nativeTransfers > wrapped + (tips.size ? tip : 0n)
    )
      throw new Error(
        "O bloco tiraria da carteira mais do que o episódio devolveu. Nada foi assinado.",
      );
  }
  const infos = new Map<string, AccountInfo<Buffer> | null>();
  const keys = [...accounts.values()];
  for (let offset = 0; offset < keys.length; offset += 100) {
    const batch = keys.slice(offset, offset + 100);
    const found = await connection.getMultipleAccountsInfo(batch, {
      commitment: "confirmed",
      ...contextOptions(op),
    });
    batch.forEach((key, index) => infos.set(key.toBase58(), found[index]));
  }
  const positionInfo = infos.get(positionAddress.toBase58());
  if (reshape)
    for (const address of rentSizes.keys()) {
      const info = infos.get(address);
      if (info && !info.owner.equals(programId))
        throw new Error("Programa da conta de bins inválido.");
    }
  if (positionInfo) {
    if (!positionInfo.owner.equals(programId))
      throw new Error("Conta de posição inválida.");
    const stored = program.coder.accounts.decode(
      "positionV2",
      positionInfo.data,
    ) as {
      lowerBinId: number;
      upperBinId: number;
      owner: PublicKey;
      lbPair: PublicKey;
    };
    if (
      reshape &&
      (!stored.owner.equals(payer) ||
        !stored.lbPair.equals(reshapePool!) ||
        stored.lowerBinId !== (gridBlock ? op.input.minBin : lower) ||
        stored.upperBinId !== (gridBlock ? op.input.maxBin : upper))
    )
      throw new Error(
        "A faixa ou o titular da posição mudou. Prepare uma nova revisão.",
      );
    lower = Math.min(lower, stored.lowerBinId);
    upper = Math.max(upper, stored.upperBinId);
  } else if (reshape)
    throw new Error("Posição original indisponível para redistribuição.");
  const width = upper - lower + 1;
  if (width < 1 || width > 1400) throw new Error("Reserva de faixa inválida.");
  // Relative rebalance bins may move within the approved active-bin slippage.
  // Reserve the possible extra span without exceeding the protocol position cap.
  const reservedWidth = Math.min(1400, width + 2 * rangeSlippage);
  rentSizes.set(
    positionAddress.toBase58(),
    program.account.positionV2.size +
      Math.max(0, reservedWidth - 70) * POSITION_BIN_DATA_SIZE,
  );
  for (const [address, ata] of atas) {
    const info = infos.get(address);
    if (info) {
      if (!info.owner.equals(ata.tokenProgram))
        throw new Error("Programa da conta de token inválido.");
      continue;
    }
    const mintInfo = infos.get(ata.mint.toBase58());
    if (!mintInfo) throw new Error("Mint indisponível ao calcular aluguel.");
    const mint = unpackMint(ata.mint, mintInfo, ata.tokenProgram);
    rentSizes.set(
      address,
      ata.tokenProgram.equals(TOKEN_2022_PROGRAM_ID)
        ? getAccountLen([
            ...getExtensionTypes(mint.tlvData).map(getAccountTypeOfMintType),
            ExtensionType.ImmutableOwner,
          ])
        : getAccountLenForMint(mint),
    );
  }
  const rentAccounts = [...rentSizes].filter(
    ([address]) =>
      !infos.get(address) || address === positionAddress.toBase58(),
  );
  const rents = new Map<number, bigint>();
  const uniqueSizes = [...new Set(rentAccounts.map(([, size]) => size))];
  // Rent quotes are independent; bound concurrency instead of serializing
  // position, ATA, bin array and bitmap network round trips.
  for (let offset = 0; offset < uniqueSizes.length; offset += 3)
    await Promise.all(
      uniqueSizes.slice(offset, offset + 3).map(async (size) => {
        rents.set(size, await rentExemption(connection, size));
      }),
    );
  let rent = 0n;
  for (const [address, size] of rentAccounts) {
    // Existing bin arrays/ATAs are already funded. Position growth is the only
    // rent top-up; confirmed initialization must never be charged a second time.
    const info = infos.get(address);
    const required = rents.get(size)! - lamports(info?.lamports || 0);
    if (required > 0n) rent += required;
  }
  for (const [address, deposit] of deposits) {
    if (!deposit.amount) continue;
    const info = infos.get(address);
    if (
      info &&
      !info.owner.equals(TOKEN_PROGRAM_ID) &&
      !info.owner.equals(TOKEN_2022_PROGRAM_ID)
    )
      throw new Error("Programa da conta de capital inválido.");
    const token = info
      ? unpackAccount(new PublicKey(address), info, info.owner)
      : null;
    if (
      token &&
      (!token.owner.equals(payer) ||
        !token.mint.equals(deposit.mint) ||
        !token.isInitialized ||
        token.isFrozen)
    )
      throw new Error("Conta de capital incompatível com o depósito.");
    // A block of an episode wraps only what its wrapped SOL lacks: the
    // wrap never exceeds the draw, and the account plus the wrap covers it.
    if (gridBlock && deposit.mint.equals(NATIVE_MINT)) {
      const wrap = wraps.get(address) || 0n;
      if (
        wrap > deposit.amount ||
        (token?.amount || 0n) + wrap < deposit.amount
      )
        throw new InsufficientOperationFunds(
          `O bloco precisa de ${deposit.amount} lamports de SOL embrulhado e a carteira tem ${token?.amount || 0n}${wrap ? ` mais ${wrap} a embrulhar` : ""}.`,
        );
      continue;
    }
    // SDK SOL wrapping always transfers the encoded SOL amount even if WSOL
    // already exists. A prefunded WSOL account cannot replace that native debit.
    if (deposit.mint.equals(NATIVE_MINT) && (wraps.get(address) || 0n) > 0n)
      continue;
    if ((token?.amount || 0n) < deposit.amount)
      throw new InsufficientOperationFunds(
        `Saldo insuficiente do token ${deposit.mint.toBase58()} para todas as etapas restantes. Necessário: ${deposit.amount} unidades mínimas; disponível: ${token?.amount || 0n}.`,
      );
  }
  let fees = 0n;
  for (const [index, tx] of transactions.entries()) {
    // prepareOpeningBatch refreshed these quotes for the same instructions.
    const fee =
      pending[index].feeLamports ||
      localTransactionFee(decodedTransactions[index].tx.message) ||
      (
        await connection.getFeeForMessage(
          decodedTransactions[index].tx.message,
          "confirmed",
        )
      ).value;
    if (fee === null)
      throw new Error(
        "Não foi possível conferir as taxas do lote. Atualize a revisão.",
      );
    let reservedFee = lamports(fee);
    if (op.details.optimizedExecution) {
      // Successors may select a higher market fee within the approved ceiling.
      // Reserve that ceiling before initialization, rather than discovering a
      // fee shortfall after part of the liquidity has already been deposited.
      let units = 0n,
        price = 0n;
      for (const ix of tx.instructions) {
        if (!ix.programId.equals(ComputeBudgetProgram.programId)) continue;
        if (ix.data[0] === 2) units = BigInt(ix.data.readUInt32LE(1));
        if (ix.data[0] === 3) price = ix.data.readBigUInt64LE(1);
      }
      const quotedPriority = (units * price + 999999n) / 1000000n;
      const ceiling = lamports(op.input.priorityFeeLamports);
      if (quotedPriority > ceiling || quotedPriority > reservedFee)
        throw new Error(
          "A cotação de taxas diverge do teto aprovado. Atualize a revisão.",
        );
      reservedFee = reservedFee - quotedPriority + ceiling;
    }
    fees += reservedFee;
  }
  const balance = lamports(infos.get(payer.toBase58())?.lamports || 0);
  const required = nativeTransfers + rent + fees;
  if (balance < required)
    throw new InsufficientOperationFunds(
      `Saldo SOL insuficiente para o lote restante: capital, aluguel das contas e taxas exigem ${Number(required) / 1e9} SOL; disponível ${Number(balance) / 1e9} SOL.`,
    );
  if (
    (op.input.action === "open" || op.input.action === "add") &&
    (op.quote ?? op.input.quote) === "USDC"
  )
    assertSolReserveForUsdcOpen(
      balance,
      required,
      op.input.action === "add" ? "add" : "open",
    );
}
