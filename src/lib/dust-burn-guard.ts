import {
  ComputeBudgetProgram,
  PublicKey,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { isSweepMint, sweepAlwaysProtected } from "./keep-mints";
import { localTransactionFee } from "./transaction-codec";

/** Signing guard of "queimar poeira e recuperar o rent" (dust-burn.ts). The
 * transaction is built here, not by a third party, and it destroys tokens
 * for good: before it is simulated and again right before the key touches
 * it, every instruction must be one of
 * - compute budget: one unit limit and at most one unit price, within the
 *   approved priority fee;
 * - Burn / BurnChecked of exactly the approved amount, from the wallet's
 *   own associated account of an approved mint, signed by the wallet;
 * - CloseAccount of that same account, after its burn, rent to the wallet.
 * One burn and one close per approved mint, nothing else, no lookup table,
 * the wallet as the only signer. It shares nothing with the Jupiter guard
 * (jupiter-swap-guard.ts), which refuses every burn. */
export const UNAUTHORIZED_BURN_MESSAGE =
  "Transação de queima com instrução não autorizada; nada foi assinado.";
export class UnauthorizedBurnError extends Error {
  constructor(message = UNAUTHORIZED_BURN_MESSAGE) {
    super(message);
    this.name = "UnauthorizedBurnError";
  }
}

export type BurnProgram = "spl-token" | "token-2022";
export const burnProgramId = (program: BurnProgram) =>
  program === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
/** One approved burn: the whole balance of the wallet's associated account
 * of `mint`, as read when the transaction was built. */
export type BurnLimitItem = {
  mint: string;
  program: BurnProgram;
  amountAtomic: string;
  decimals: number;
};
export type BurnLimits = {
  wallet: string;
  items: readonly BurnLimitItem[];
  /** Approved cap for the compute-unit priority, in lamports. */
  priorityFeeLamports: number;
};
/** Most accounts one transaction burns and closes (dust-burn.ts explains
 * the size); the guard refuses more whatever the caller approved. */
export const BURN_GUARD_MAX_ITEMS = 8;

/** Pure check of the burn transaction. Throws UnauthorizedBurnError on the
 * first thing outside the allowlist; never mutates the transaction. */
export function assertBurnInstructions(
  tx: VersionedTransaction,
  limits: BurnLimits,
) {
  const reject = (): never => {
    throw new UnauthorizedBurnError();
  };
  const message = tx.message;
  let wallet: PublicKey;
  try {
    wallet = new PublicKey(limits.wallet);
  } catch {
    return reject();
  }
  if (
    !limits.items.length ||
    limits.items.length > BURN_GUARD_MAX_ITEMS ||
    !Number.isSafeInteger(limits.priorityFeeLamports) ||
    limits.priorityFeeLamports < 0
  )
    reject();
  // The wallet is the only signer and pays the fee; every account is named
  // in the message itself (a lookup table could hide another one).
  if (
    message.header.numRequiredSignatures !== 1 ||
    !message.staticAccountKeys[0]?.equals(wallet) ||
    message.addressTableLookups.length
  )
    reject();
  type Slot = {
    item: BurnLimitItem;
    program: PublicKey;
    mint: PublicKey;
    account: PublicKey;
    amount: bigint;
    burned: boolean;
    closed: boolean;
  };
  const slots: Slot[] = [];
  for (const item of limits.items) {
    if (
      !isSweepMint(item.mint) ||
      // SOL, USDC and USDT are never burned, whoever approved it.
      sweepAlwaysProtected(item.mint) ||
      !/^\d+$/.test(item.amountAtomic) ||
      !Number.isInteger(item.decimals) ||
      item.decimals < 0 ||
      item.decimals > 255 ||
      (item.program !== "spl-token" && item.program !== "token-2022") ||
      slots.some((slot) => slot.item.mint === item.mint)
    )
      reject();
    const amount = BigInt(item.amountAtomic);
    if (amount <= 0n || amount > 0xffff_ffff_ffff_ffffn) reject();
    const program = burnProgramId(item.program);
    let mint: PublicKey;
    let account: PublicKey;
    try {
      mint = new PublicKey(item.mint);
      account = getAssociatedTokenAddressSync(mint, wallet, true, program);
    } catch {
      return reject();
    }
    slots.push({
      item,
      program,
      mint,
      account,
      amount,
      burned: false,
      closed: false,
    });
  }
  const keys = message.staticAccountKeys;
  let unitLimits = 0,
    unitPrices = 0;
  for (const ix of message.compiledInstructions) {
    const program = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const key = (index: number) => keys[ix.accountKeyIndexes[index]];
    if (!program) reject();
    if (program.equals(ComputeBudgetProgram.programId)) {
      if (ix.accountKeyIndexes.length) reject();
      if (data[0] === 2 && data.length === 5) {
        if (++unitLimits > 1) reject();
      } else if (data[0] === 3 && data.length === 9) {
        if (++unitPrices > 1) reject();
      } else reject(); // heap frame, loaded data size, anything else
      continue;
    }
    if (
      !program.equals(TOKEN_PROGRAM_ID) &&
      !program.equals(TOKEN_2022_PROGRAM_ID)
    )
      reject(); // system (tips, transfers), ATA, memo, any other program
    const target = key(0);
    const slot = target
      ? slots.find(
          (candidate) =>
            candidate.program.equals(program) &&
            candidate.account.equals(target),
        )
      : undefined;
    // Not an approved account, or an approved one under the other program.
    if (!slot) return reject();
    const tag = data[0];
    const burn =
      (tag === 8 && data.length === 9) || (tag === 15 && data.length === 10);
    if (burn) {
      // Burn / BurnChecked: account, mint, owner. No multisig signers.
      if (
        ix.accountKeyIndexes.length !== 3 ||
        slot.burned ||
        slot.closed ||
        !key(1)?.equals(slot.mint) ||
        !key(2)?.equals(wallet) ||
        data.readBigUInt64LE(1) !== slot.amount ||
        (tag === 15 && data[9] !== slot.item.decimals)
      )
        reject();
      slot.burned = true;
    } else if (tag === 9 && data.length === 1) {
      // CloseAccount: account, destination, owner. Only after its burn, and
      // the rent goes nowhere but the wallet.
      if (
        ix.accountKeyIndexes.length !== 3 ||
        !slot.burned ||
        slot.closed ||
        !key(1)?.equals(wallet) ||
        !key(2)?.equals(wallet)
      )
        reject();
      slot.closed = true;
    } else reject();
  }
  // Every approved account burned and closed: no burn without its close
  // (tokens destroyed and the rent still locked), no close without its burn.
  if (slots.some((slot) => !slot.burned || !slot.closed)) reject();
  // One explicit unit limit: the priority below is then exactly what the
  // network charges.
  if (unitLimits !== 1) reject();
  const fee = localTransactionFee(message);
  if (fee === undefined) return reject();
  if (BigInt(fee) - 5000n > BigInt(limits.priorityFeeLamports)) reject();
}

/** Decodes and checks an encoded burn transaction before any signature. */
export function assertBurnTransaction(encoded: string, limits: BurnLimits) {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
  } catch {
    throw new UnauthorizedBurnError();
  }
  assertBurnInstructions(tx, limits);
  return tx;
}
