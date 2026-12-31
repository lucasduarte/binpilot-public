// Account mapping adapted from @meteora-ag/dlmm 1.9.14 rebalancePosition.
// Upstream author: McSam; license: ISC. See THIRD_PARTY_NOTICES.md.
import BN from "bn.js";
import type DLMM from "@meteora-ag/dlmm";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { NewBinArrayError } from "./bin-array-rule";
import {
  deriveBinArray,
  getRebalanceBinArrayIndexesAndBitmapCoverage,
  MEMO_PROGRAM_ID,
} from "./sdk";

/** What only a block of a wide Auto Grid changes (auto-grid-blocks.ts):
 * the most it takes from the wallet (what earlier blocks of the same
 * episode handed back), whether it claims the fees of the bins it withdraws
 * and lets the position shrink at its edges (a rebuild above the top). Every
 * other reshape takes nothing, claims nothing and keeps its range. */
export type ReshapeInstructionOptions = {
  maxDepositX?: BN;
  maxDepositY?: BN;
  shouldClaimFee?: boolean;
  /** The program's ShrinkMode: 3 NoShrinkBoth (default), 0 ShrinkBoth. */
  shrinkMode?: 0 | 1 | 2 | 3;
};

/** SDK 1.9.14 rebalancePosition accounts, without its incomplete preliminary CU
 * simulation. Execution simulates the complete setup + rebalance + guards. */
export async function reshapeInstructions(
  client: DLMM,
  response: Awaited<ReturnType<DLMM["simulateRebalancePosition"]>>,
  wallet: PublicKey,
  minimumX: BN,
  minimumY: BN,
  options: ReshapeInstructionOptions = {},
) {
  const { simulationResult: result, rebalancePosition: position } = response;
  const coverage = getRebalanceBinArrayIndexesAndBitmapCoverage(
    result.depositParams,
    result.withdrawParams,
    position.lbPair.activeId,
    client.pubkey,
    client.program.programId,
  );
  const arrays = coverage.binArrayIndexes.map(
    (index) =>
      deriveBinArray(client.pubkey, index, client.program.programId)[0],
  );
  const atas = [client.tokenX, client.tokenY].map((token) =>
    getAssociatedTokenAddressSync(token.publicKey, wallet, true, token.owner),
  );
  const hasBitmap =
    !coverage.binArrayBitmap.equals(client.program.programId) &&
    !coverage.binArrayBitmap.equals(PublicKey.default);
  const keys = [
    ...arrays,
    ...atas,
    ...(hasBitmap ? [coverage.binArrayBitmap] : []),
  ];
  const accounts =
    await client.program.provider.connection.getMultipleAccountsInfo(
      keys,
      "confirmed",
    );
  if (
    accounts.length !== keys.length ||
    accounts.some((account) => account === undefined)
  )
    throw new Error("O RPC retornou dados incompletos para redistribuição.");
  const setup: TransactionInstruction[] = [];
  for (const account of accounts.slice(0, arrays.length))
    if (account && !account.owner.equals(client.program.programId))
      throw new Error("Conta de bins incompatível com a pool.");
  const bitmapAccount = hasBitmap ? accounts.at(-1) : undefined;
  if (bitmapAccount && !bitmapAccount.owner.equals(client.program.programId))
    throw new Error("Bitmap incompatível com a pool.");
  // The owner's rule: a reshape never creates a bin array or the bitmap
  // extension (their rent never comes back). One the new shape needs that
  // does not exist refuses it, before anything is built.
  const missingArrays = accounts
    .slice(0, arrays.length)
    .filter((account) => !account).length;
  const missingBitmap = hasBitmap && !bitmapAccount;
  if (missingArrays || missingBitmap)
    throw new NewBinArrayError(missingArrays, missingBitmap);
  for (const [index, token] of [client.tokenX, client.tokenY].entries()) {
    const info = accounts[arrays.length + index];
    if (info) {
      const account = unpackAccount(atas[index], info, token.owner);
      if (
        !account.owner.equals(wallet) ||
        !account.mint.equals(token.publicKey) ||
        !account.isInitialized ||
        account.isFrozen
      )
        throw new Error("Conta do token incompatível com a redistribuição.");
    } else
      setup.push(
        createAssociatedTokenAccountIdempotentInstruction(
          wallet,
          atas[index],
          wallet,
          token.publicKey,
          token.owner,
        ),
      );
  }
  const instruction = await client.program.methods
    .rebalanceLiquidity(
      {
        adds: result.depositParams,
        removes: result.withdrawParams,
        activeId: position.lbPair.activeId,
        shouldClaimFee: options.shouldClaimFee === true,
        shouldClaimReward: false,
        maxActiveBinSlippage: 0,
        maxDepositXAmount: options.maxDepositX ?? new BN(0),
        maxDepositYAmount: options.maxDepositY ?? new BN(0),
        minWithdrawXAmount: minimumX,
        minWithdrawYAmount: minimumY,
        shrinkMode: options.shrinkMode ?? 3,
        padding: Array(32).fill(0),
      },
      { slices: [] },
    )
    .accountsPartial({
      lbPair: client.pubkey,
      binArrayBitmapExtension: coverage.binArrayBitmap,
      position: position.address,
      owner: wallet,
      userTokenX: atas[0],
      userTokenY: atas[1],
      reserveX: client.lbPair.reserveX,
      reserveY: client.lbPair.reserveY,
      tokenXMint: client.tokenX.publicKey,
      tokenYMint: client.tokenY.publicKey,
      tokenXProgram: client.tokenX.owner,
      tokenYProgram: client.tokenY.owner,
      memoProgram: MEMO_PROGRAM_ID,
      rentPayer: wallet,
    })
    .remainingAccounts(
      arrays.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    )
    .instruction();
  return { setupInstructions: setup, atomicInstructions: [instruction] };
}
