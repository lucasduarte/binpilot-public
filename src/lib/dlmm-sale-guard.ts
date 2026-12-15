import { PublicKey, type AccountMeta } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  IDL,
  deriveBinArray,
  deriveBinArrayBitmapExtension,
  deriveEventAuthority,
  deriveOracle,
  deriveReserve,
} from "@meteora-ag/dlmm";


export const MEMO_PROGRAM = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);
export const DLMM_SWAP2_DISCRIMINATOR = Buffer.from(
  (
    IDL as unknown as {
      instructions: { name: string; discriminator: number[] }[];
    }
  ).instructions.find((ix) => ix.name === "swap2")!.discriminator,
);
/** amount_in u64 right after the discriminator: where the Zap program
 * writes the withdrawn amount (the SDK's AMOUNT_IN_DLMM_OFFSET). */
export const DLMM_AMOUNT_IN_OFFSET = 8;
/** discriminator, amount_in, min_amount_out, an empty slice list (no
 * transfer hook accounts: the atomic exit refuses hooked tokens). */
export const DLMM_SALE_PAYLOAD_LENGTH = 8 + 8 + 8 + 4;
/** Bin arrays one sale may cross (the quote's, plus one extra). */
export const DLMM_SALE_MAX_BIN_ARRAYS = 8;
export const DLMM_SALE_FIXED_ACCOUNTS = 16;

/** The pool's side of the sale, from its decoded state. */
export type DlmmSalePair = {
  program: PublicKey;
  lbPair: PublicKey;
  tokenXMint: PublicKey;
  tokenYMint: PublicKey;
  reserveX: PublicKey;
  reserveY: PublicKey;
  oracle: PublicKey;
  tokenXProgram: PublicKey;
  tokenYProgram: PublicKey;
};

/** Whether the token sold is the pool's X (sold for Y = SOL), its Y (sold
 * for X = SOL), or undefined: the pool does not pair it with SOL and the
 * route is unavailable. */
export function dlmmSaleDirection(
  pair: Pick<DlmmSalePair, "tokenXMint" | "tokenYMint">,
  inputMint: PublicKey,
) {
  if (inputMint.equals(NATIVE_MINT)) return undefined;
  if (pair.tokenXMint.equals(inputMint) && pair.tokenYMint.equals(NATIVE_MINT))
    return true;
  if (pair.tokenYMint.equals(inputMint) && pair.tokenXMint.equals(NATIVE_MINT))
    return false;
  return undefined;
}

export function dlmmSaleAccounts(
  pair: DlmmSalePair,
  sale: {
    user: PublicKey;
    source: PublicKey;
    destination: PublicKey;
    bitmapExtension?: PublicKey;
    binArrays: readonly PublicKey[];
  },
): AccountMeta[] {
  const meta = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  const [eventAuthority] = deriveEventAuthority(pair.program);
  return [
    meta(pair.lbPair, true),
    meta(sale.bitmapExtension ?? pair.program, true),
    meta(pair.reserveX, true),
    meta(pair.reserveY, true),
    meta(sale.source, true),
    meta(sale.destination, true),
    meta(pair.tokenXMint, false),
    meta(pair.tokenYMint, false),
    meta(pair.oracle, true),
    meta(pair.program, true),
    meta(sale.user, false, true),
    meta(pair.tokenXProgram, false),
    meta(pair.tokenYProgram, false),
    meta(MEMO_PROGRAM, false),
    meta(eventAuthority, false),
    meta(pair.program, false),
    ...sale.binArrays.map((key) => meta(key, true)),
  ];
}

const isTokenProgram = (key: PublicKey) =>
  key.equals(TOKEN_PROGRAM_ID) || key.equals(TOKEN_2022_PROGRAM_ID);

export function dlmmSaleRouteAllowed(
  keys: readonly AccountMeta[],
  pair: DlmmSalePair,
  sale: {
    user: PublicKey;
    inputMint: PublicKey;
    inputTokenProgram: PublicKey;
    source: PublicKey;
    destination: PublicKey;
    /** The bin arrays the quote read: their address and their own index. */
    binArrays: readonly {
      publicKey: PublicKey;
      index: { toString(): string };
    }[];
  },
) {
  const swapForY = dlmmSaleDirection(pair, sale.inputMint);
  if (swapForY === undefined) return false;
  const { program, lbPair } = pair;
  // The decoded state must say what the program derives (it checks the
  // relations on chain too): never a reserve or oracle of another pool.
  if (
    !deriveReserve(pair.tokenXMint, lbPair, program)[0].equals(pair.reserveX) ||
    !deriveReserve(pair.tokenYMint, lbPair, program)[0].equals(pair.reserveY) ||
    !deriveOracle(lbPair, program)[0].equals(pair.oracle) ||
    !isTokenProgram(pair.tokenXProgram) ||
    !isTokenProgram(pair.tokenYProgram) ||
    // The token sold under its own program; WSOL under SPL Token.
    !(swapForY ? pair.tokenXProgram : pair.tokenYProgram).equals(
      sale.inputTokenProgram,
    ) ||
    !(swapForY ? pair.tokenYProgram : pair.tokenXProgram).equals(
      TOKEN_PROGRAM_ID,
    )
  )
    return false;
  // The isolated accounts are neither the wallet nor each other.
  if (
    sale.source.equals(sale.destination) ||
    sale.source.equals(sale.user) ||
    sale.destination.equals(sale.user)
  )
    return false;
  const bins = keys.length - DLMM_SALE_FIXED_ACCOUNTS;
  if (bins < 1 || bins > DLMM_SALE_MAX_BIN_ARRAYS) return false;
  const [eventAuthority] = deriveEventAuthority(program);
  const [bitmapExtension] = deriveBinArrayBitmapExtension(lbPair, program);
  const fixed: [PublicKey[], boolean, boolean][] = [
    [[lbPair], true, false],
    [[program, bitmapExtension], true, false],
    [[pair.reserveX], true, false],
    [[pair.reserveY], true, false],
    [[sale.source], true, false],
    [[sale.destination], true, false],
    [[pair.tokenXMint], false, false],
    [[pair.tokenYMint], false, false],
    [[pair.oracle], true, false],
    // host_fee_in: none
    [[program], true, false],
    [[sale.user], false, true],
    [[pair.tokenXProgram], false, false],
    [[pair.tokenYProgram], false, false],
    [[MEMO_PROGRAM], false, false],
    [[eventAuthority], false, false],
    [[program], false, false],
  ];
  for (const [index, [allowed, writable, signer]] of fixed.entries()) {
    const key = keys[index];
    if (
      !key ||
      !allowed.some((candidate) => candidate.equals(key.pubkey)) ||
      key.isWritable !== writable ||
      key.isSigner !== signer
    )
      return false;
  }
  const seen = new Set<string>();
  for (const key of keys.slice(DLMM_SALE_FIXED_ACCOUNTS)) {
    const read = sale.binArrays.find((b) => b.publicKey.equals(key.pubkey));
    if (
      !read ||
      key.isSigner ||
      !key.isWritable ||
      seen.has(key.pubkey.toBase58()) ||
      !/^-?\d+$/.test(read.index.toString()) ||
      !deriveBinArray(lbPair, new BN(read.index.toString()), program)[0].equals(
        key.pubkey,
      )
    )
      return false;
    seen.add(key.pubkey.toBase58());
  }
  // The wallet signs here only, and appears nowhere else.
  return keys.every(
    (key, index) =>
      index === 10 || (!key.isSigner && !key.pubkey.equals(sale.user)),
  );
}

export function dlmmSalePayloadShape(data: Buffer) {
  return (
    data.length === DLMM_SALE_PAYLOAD_LENGTH &&
    data.subarray(0, 8).equals(DLMM_SWAP2_DISCRIMINATOR) &&
    data.readBigUInt64LE(16) > 0n &&
    data.readUInt32LE(24) === 0
  );
}

export function dlmmSalePayloadAllowed(
  data: Buffer,
  amountIn: bigint,
  minimumOut: bigint,
) {
  return (
    dlmmSalePayloadShape(data) &&
    data.readBigUInt64LE(DLMM_AMOUNT_IN_OFFSET) === amountIn &&
    data.readBigUInt64LE(16) === minimumOut
  );
}
