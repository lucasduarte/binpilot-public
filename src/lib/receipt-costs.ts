import {
  SystemInstruction,
  SystemProgram,
  TransactionInstruction,
  PublicKey,
  VersionedTransaction,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  decodeTransferCheckedWithFeeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import type { LedgerEvent, Operation } from "./types";
import { SAME_MOMENT_SLOTS } from "./slot-time";
import { SOL } from "./tokens";
import { jupiterPrices } from "./jupiter-prices";
import { LBCLMM_PROGRAM_IDS } from "./sdk";
import { isJitoTipAccount } from "./transaction-delivery";

// Only an explicit successful TransferCheckedWithFee CPI proves the charged
// fee. Plain TransferChecked and the reviewed estimate are not equivalent proof.
export function extractReceiptTransferFees(
  tx: VersionedTransactionResponse,
  op: Operation,
): LedgerEvent["transferFees"] {
  const meta = tx.meta;
  if (
    op.input.action !== "reshape" ||
    !meta ||
    meta.err ||
    !meta.innerInstructions ||
    !op.input.pool ||
    !op.input.position
  )
    return undefined;
  try {
    const expected = op.steps.find(
      (step) =>
        step.status === "confirmed" &&
        step.signature === tx.transaction.signatures[0],
    );
    if (
      !expected?.transaction ||
      !Buffer.from(
        VersionedTransaction.deserialize(
          Buffer.from(expected.transaction, "base64"),
        ).message.serialize(),
      ).equals(Buffer.from(tx.transaction.message.serialize()))
    )
      return undefined;
    const program = new PublicKey(
      LBCLMM_PROGRAM_IDS[op.network as keyof typeof LBCLMM_PROGRAM_IDS],
    );
    const pair = new PublicKey(op.input.pool);
    const wallet = new PublicKey(op.wallet);
    const position = new PublicKey(op.input.position);
    const keys = tx.transaction.message.getAccountKeys(
      meta.loadedAddresses
        ? { accountKeysFromLookups: meta.loadedAddresses }
        : undefined,
    );
    const instruction = (raw: {
      programIdIndex: number;
      accounts?: number[];
      accountKeyIndexes?: number[];
      data: string | Uint8Array;
    }) =>
      new TransactionInstruction({
        programId: keys.get(raw.programIdIndex)!,
        keys: (raw.accountKeyIndexes || raw.accounts || []).map((index) => ({
          pubkey: keys.get(index)!,
          isSigner: false,
          isWritable: true,
        })),
        data: Buffer.from(
          typeof raw.data === "string" ? bs58.decode(raw.data) : raw.data,
        ),
      });
    const discriminator = Buffer.from([92, 4, 176, 193, 119, 185, 83, 9]);
    const rebalance = tx.transaction.message.compiledInstructions
      .map((raw, index) => ({ ix: instruction(raw), index }))
      .filter(
        ({ ix }) =>
          ix.programId.equals(program) &&
          ix.data.subarray(0, 8).equals(discriminator) &&
          ix.keys[0]?.pubkey.equals(position) &&
          ix.keys[1]?.pubkey.equals(pair) &&
          ix.keys[9]?.pubkey.equals(wallet),
      );
    if (rebalance.length !== 1) return undefined;
    const { ix: parent, index } = rebalance[0];
    const group = meta.innerInstructions.filter((row) => row.index === index);
    if (group.length !== 1) return undefined;
    const fees: NonNullable<LedgerEvent["transferFees"]> = [];
    for (const [
      innerInstructionIndex,
      raw,
    ] of group[0].instructions.entries()) {
      const ix = instruction(raw);
      if (
        !ix.programId.equals(TOKEN_2022_PROGRAM_ID) ||
        ix.data[0] !== 26 ||
        ix.data[1] !== 1
      )
        continue;
      const decoded = decodeTransferCheckedWithFeeInstruction(
        ix,
        TOKEN_2022_PROGRAM_ID,
      );
      const { source, mint, destination, authority } = decoded.keys;
      if (source.pubkey.equals(destination.pubkey)) continue; // Successful self-transfer does not charge its encoded fee.
      const side =
        mint.pubkey.toBase58() === op.details.tokenX
          ? 0
          : mint.pubkey.toBase58() === op.details.tokenY
            ? 1
            : -1;
      if (side < 0) return undefined;
      const reserve = PublicKey.findProgramAddressSync(
        [pair.toBuffer(), mint.pubkey.toBuffer()],
        program,
      )[0];
      if (
        !source.pubkey.equals(reserve) ||
        !authority.pubkey.equals(pair) ||
        !parent.keys[5 + side]?.pubkey.equals(reserve) ||
        !parent.keys[7 + side]?.pubkey.equals(mint.pubkey) ||
        !parent.keys[3 + side]?.pubkey.equals(destination.pubkey) ||
        !parent.keys[11 + side]?.pubkey.equals(TOKEN_2022_PROGRAM_ID) ||
        !destination.pubkey.equals(
          getAssociatedTokenAddressSync(
            mint.pubkey,
            wallet,
            true,
            TOKEN_2022_PROGRAM_ID,
          ),
        )
      )
        return undefined;
      const balance = meta.postTokenBalances?.find((row) =>
        keys.get(row.accountIndex)?.equals(destination.pubkey),
      );
      if (
        !balance ||
        balance.owner !== op.wallet ||
        balance.mint !== mint.pubkey.toBase58() ||
        balance.uiTokenAmount.decimals !== decoded.data.decimals ||
        (balance.programId &&
          balance.programId !== TOKEN_2022_PROGRAM_ID.toBase58()) ||
        decoded.data.fee > decoded.data.amount
      )
        return undefined;
      fees.push({
        source: "spl-transfer-checked-with-fee",
        mint: balance.mint,
        decimals: decoded.data.decimals,
        grossAmountRaw: decoded.data.amount.toString(),
        feeAmountRaw: decoded.data.fee.toString(),
        sourceAccount: source.pubkey.toBase58(),
        destination: destination.pubkey.toBase58(),
        instructionIndex: index,
        innerInstructionIndex,
      });
    }
    return fees;
  } catch {
    return undefined;
  }
}

type Costs = Pick<
  LedgerEvent,
  | "slot"
  | "receiptVerified"
  | "tipLamports"
  | "rentLockedLamports"
  | "rentReturnedLamports"
  | "positionRentRead"
  | "costsComplete"
>;
const safe = (n: number | undefined) => Number.isSafeInteger(n) && n! >= 0;

// Read-only extraction from a mined receipt, never from the estimated plan.
// Unknown rent movements are left unavailable rather than called zero. SOL
// balance deltas remain usable independently; they already include these costs.
export function extractReceiptCosts(
  tx: VersionedTransactionResponse,
  op: Operation,
): Costs {
  const result: Costs = {
    slot: tx.slot,
    receiptVerified: false,
    costsComplete: false,
  };
  const meta = tx.meta;
  if (!meta) return result;
  try {
    const keys = tx.transaction.message.getAccountKeys(
      meta.loadedAddresses
        ? { accountKeysFromLookups: meta.loadedAddresses }
        : undefined,
    );
    const wallet = Array.from({ length: keys.length }, (_, i) => i).find(
      (i) => keys.get(i)?.toBase58() === op.wallet,
    );
    if (
      wallet === undefined ||
      !safe(tx.slot) ||
      !safe(meta.fee) ||
      !safe(meta.preBalances[wallet]) ||
      !safe(meta.postBalances[wallet]) ||
      !Number.isFinite(tx.blockTime) ||
      tx.blockTime! <= 0 ||
      !meta.preTokenBalances ||
      !meta.postTokenBalances
    )
      return result;
    result.receiptVerified = true;
    result.positionRentRead = true;
    if (meta.err)
      return {
        ...result,
        tipLamports: 0,
        rentLockedLamports: 0,
        rentReturnedLamports: 0,
        costsComplete: true,
      };
    const instruction = (raw: {
      programIdIndex: number;
      accounts?: number[];
      accountKeyIndexes?: number[];
      data: string | Uint8Array;
    }) =>
      new TransactionInstruction({
        programId: keys.get(raw.programIdIndex)!,
        keys: (raw.accountKeyIndexes || raw.accounts || []).map((i) => ({
          pubkey: keys.get(i)!,
          isSigner: false,
          isWritable: true,
        })),
        data: Buffer.from(
          typeof raw.data === "string" ? bs58.decode(raw.data) : raw.data,
        ),
      });
    const top = tx.transaction.message.compiledInstructions.map(instruction);
    const all = [
      ...top,
      ...(meta.innerInstructions || []).flatMap((group) =>
        group.instructions.map(instruction),
      ),
    ];
    const addressIndex = new Map(
      Array.from({ length: keys.length }, (_, i) => [
        keys.get(i)!.toBase58(),
        i,
      ]),
    );
    const created = new Set<string>(),
      funded = new Set<string>(),
      returned = new Set<string>();
    let unknown = meta.innerInstructions == null;
    for (const ix of all) {
      if (ix.programId.equals(SystemProgram.programId)) {
        const kind = SystemInstruction.decodeInstructionType(ix);
        if (kind === "Create" || kind === "CreateWithSeed") {
          const info =
            kind === "Create"
              ? SystemInstruction.decodeCreateAccount(ix)
              : SystemInstruction.decodeCreateWithSeed(ix);
          if (info.fromPubkey.toBase58() === op.wallet) {
            created.add(info.newAccountPubkey.toBase58());
            funded.add(info.newAccountPubkey.toBase58());
          }
        } else if (kind === "Transfer") {
          const info = SystemInstruction.decodeTransfer(ix);
          if (info.fromPubkey.toBase58() === op.wallet)
            funded.add(info.toPubkey.toBase58());
        }
      } else if (
        (ix.programId.equals(TOKEN_PROGRAM_ID) ||
          ix.programId.equals(TOKEN_2022_PROGRAM_ID)) &&
        ix.data[0] === 9 &&
        ix.keys[1]?.pubkey.toBase58() === op.wallet
      ) {
        returned.add(ix.keys[0].pubkey.toBase58());
      }
    }
    let tip = op.delivery?.tipLamports ? undefined : 0;
    const last = top.at(-1);
    if (
      op.delivery?.tipLamports &&
      last?.programId.equals(SystemProgram.programId) &&
      SystemInstruction.decodeInstructionType(last) === "Transfer"
    ) {
      const transfer = SystemInstruction.decodeTransfer(last);
      const cap = op.delivery.tipCapLamports;
      if (
        transfer.fromPubkey.toBase58() === op.wallet &&
        (transfer.lamports === BigInt(op.delivery.tipLamports) ||
          // A renewal may have raised a dynamic Jito tip up to its cap.
          (op.delivery.transport === "jito" &&
            !!cap &&
            transfer.lamports > 0n &&
            transfer.lamports <= BigInt(cap) &&
            isJitoTipAccount(transfer.toPubkey.toBase58())))
      ) {
        tip = Number(transfer.lamports);
        funded.delete(transfer.toPubkey.toBase58());
      }
    }
    result.tipLamports = tip;
    const position = op.input.position;
    if (position && op.input.action === "close") {
      const index = addressIndex.get(position);
      if (
        index !== undefined &&
        meta.preBalances[index] > 0 &&
        meta.postBalances[index] === 0
      )
        returned.add(position);
    }
    const tokenBalance = (side: "pre" | "post", index: number) =>
      (side === "pre" ? meta.preTokenBalances : meta.postTokenBalances)?.find(
        (b) => b.accountIndex === index,
      );
    const reserve = (side: "pre" | "post", index: number) => {
      const value = (side === "pre" ? meta.preBalances : meta.postBalances)[
        index
      ];
      if (!safe(value)) throw new Error("Imprecise lamports");
      const token = tokenBalance(side, index);
      const native =
        token?.mint === SOL ? BigInt(token.uiTokenAmount.amount) : 0n;
      const amount = BigInt(value) - native;
      if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("Invalid reserve");
      return Number(amount);
    };
    let locked = 0,
      refunded = 0;
    for (const address of funded) {
      const index = addressIndex.get(address);
      if (index === undefined || returned.has(address)) continue;
      const token = tokenBalance("post", index);
      if (!created.has(address) && address !== position && !token) {
        unknown = true;
        continue;
      }
      const delta = reserve("post", index) - reserve("pre", index);
      if (delta > 0) locked += delta;
      if (delta < 0) unknown = true;
    }
    if (position && op.input.action !== "close" && !funded.has(position)) {
      const index = addressIndex.get(position);
      if (index !== undefined) {
        const before = meta.preBalances[index],
          after = meta.postBalances[index];
        if (!safe(before) || !safe(after)) unknown = true;
        else if (after > 0 && after < before) refunded += before - after;
      }
    }
    for (const address of returned) {
      const index = addressIndex.get(address);
      if (index === undefined || created.has(address)) continue; // Temporary accounts refund their own rent within this receipt.
      if (meta.postBalances[index] !== 0) {
        unknown = true;
        continue;
      }
      refunded += reserve("pre", index);
    }
    if (!unknown && safe(locked) && safe(refunded)) {
      result.rentLockedLamports = locked;
      result.rentReturnedLamports = refunded;
    }
    result.costsComplete = !unknown && tip !== undefined;
    return result;
  } catch {
    return { ...result, costsComplete: false };
  }
}

// Capture evidence while the transaction is recent. This deliberately never
// backfills old cash flows with today's prices. Persist the quote's own slot so
// the cycle calculator can independently recheck temporal proximity later.
export async function executionPriceEvidence(
  tx: Pick<VersionedTransactionResponse, "slot" | "blockTime">,
  tokens: { mint: string; decimals: number }[],
  now = Date.now(),
  lookup = jupiterPrices,
): Promise<LedgerEvent["pricesAtExecution"]> {
  if (
    !safe(tx.slot) ||
    !Number.isFinite(tx.blockTime) ||
    tx.blockTime! <= 0 ||
    now - tx.blockTime! * 1000 > 120000 ||
    now < tx.blockTime! * 1000 - 10000
  )
    return undefined;
  const decimals = new Map([
    [SOL, 9],
    ...tokens.map((t) => [t.mint, t.decimals] as const),
  ]);
  const quote = await lookup([...decimals.keys()]);
  const accepted: NonNullable<LedgerEvent["pricesAtExecution"]> = {};
  for (const [mint, precision] of decimals) {
    const price = quote.prices[mint];
    if (
      price &&
      price.decimals === precision &&
      Math.abs(price.blockId - tx.slot) <= SAME_MOMENT_SLOTS
    )
      accepted[mint] = { usd: price.usd, blockId: price.blockId };
  }
  return Object.keys(accepted).length ? accepted : undefined;
}
