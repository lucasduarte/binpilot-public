import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  JUPITER_PROGRAM,
  JUPITER_V2_ROUTES,
  assertLegEffects,
  jupiterRouteArguments,
  unplacedRouteAccounts,
  UnauthorizedSwapError,
  type LegEffectConnection,
} from "./jupiter-swap-guard";
import { localTransactionFee } from "./transaction-codec";
import { jupiterTipAccounts } from "./transaction-delivery";
import { SOL } from "./tokens";

/** Signing guard for the isolated sale of a protective exit
 * (sale-isolated.ts): a transaction assembled here from the loose
 * instructions of Jupiter's `/swap/v2/build`, with the source of the swap
 * replaced by a temporary token account. Separate from jupiter-swap-guard
 * (the `/order` format), which stays as strict as it was.
 *
 * Exact allowlist, checked on the compiled bytes about to be signed (lookup
 * tables resolved from our own RPC):
 * - compute budget: one unit limit and one unit price, the priority they
 *   add up to within the approved cap;
 * - createIdempotent of the wallet's own associated accounts: its wSOL one
 *   and at most `maxExtraAccounts` of other mints, never the mint sold;
 * - one Jupiter V2 route: the wallet its only signer, the temporary account
 *   its source, the wallet's wSOL account its destination, and arguments
 *   equal to the quote (exact input, quoted output, slippage);
 * - closeAccount of the wallet's wSOL account, to the wallet;
 * - no System transfer in RPC mode. Historical plans require exactly their
 *   approved tip to a known account, last.
 * Nothing else, and the wallet's ordinary account of the mint sold appears
 * nowhere in the transaction: no instruction can take a token from it.
 * The wallet still signs every leg of the route, so the other writable
 * accounts of its legs are judged on chain by their effect, as the `/order`
 * guard judges them (assertLegEffects, in assertBuildSaleSignable), the
 * temporary account among them; an effect that cannot be read is no
 * verdict here, never a pass. */
export const UNAUTHORIZED_BUILD_MESSAGE =
  "Transação da Jupiter com instrução não autorizada (venda isolada).";
export const BUILD_OUTSIDE_QUOTE_MESSAGE =
  "Transação da Jupiter fora da cotação aprovada (venda isolada).";
export const BUILD_LEG_EFFECT_MESSAGE =
  "Transação da Jupiter com instrução não autorizada (venda isolada): a rota alteraria outra conta de token da carteira.";
export class UnauthorizedBuildError extends UnauthorizedSwapError {
  constructor(message = UNAUTHORIZED_BUILD_MESSAGE) {
    super(message);
    this.name = "UnauthorizedBuildError";
  }
}
/** A leg of the route would leave another token account of the wallet
 * otherwise than it found it, or the temporary account closed or with
 * another owner, delegate or close authority: `accounts` are those. */
export class BuildLegEffectError extends UnauthorizedBuildError {
  readonly accounts: string[];
  constructor(accounts: readonly PublicKey[]) {
    super(BUILD_LEG_EFFECT_MESSAGE);
    this.name = "BuildLegEffectError";
    this.accounts = accounts.map((key) => key.toBase58());
  }
}
/** Cap for historical plans only. New RPC sends have no tip. */
export const MAX_BUILD_TIP_LAMPORTS = 1_000_000;
/** Own accounts of intermediate mints one sale may create. */
export const MAX_BUILD_EXTRA_ACCOUNTS = 2;

export type BuildSaleLimits = {
  wallet: string;
  inputMint: string;
  /** The temporary account the sale takes its tokens from. */
  account: string;
  /** Exactly what the temporary account holds. */
  inAmount: bigint;
  /** The quote the transaction was built from. */
  quotedOut: bigint;
  minimumOut: bigint;
  /** The step of the ladder: the route's slippage is never above it. */
  maxSlippageBps: number;
  /** Cap for the compute-unit priority (the tip is apart). */
  maxPriorityLamports: number;
  tipLamports: number;
  maxExtraAccounts?: number;
};

const TOKEN_PROGRAMS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
const TIP_ACCOUNTS = new Set(jupiterTipAccounts);

/** Pure check of the decoded transaction. Throws on the first thing outside
 * the allowlist; never mutates the transaction. Returns the route's
 * writable accounts it could not place (the ATAs it creates among them),
 * for assertLegEffects to judge on chain. */
export function assertBuildSaleInstructions(
  tx: VersionedTransaction,
  instructions: TransactionInstruction[],
  limits: BuildSaleLimits,
) {
  const reject = (): never => {
    throw new UnauthorizedBuildError();
  };
  const outside = (): never => {
    throw new UnauthorizedBuildError(BUILD_OUTSIDE_QUOTE_MESSAGE);
  };
  const wallet = new PublicKey(limits.wallet);
  const mint = new PublicKey(limits.inputMint);
  const account = new PublicKey(limits.account);
  if (
    tx.message.header.numRequiredSignatures !== 1 ||
    !tx.message.staticAccountKeys[0]?.equals(wallet) ||
    !Number.isSafeInteger(limits.tipLamports) ||
    limits.tipLamports < 0 ||
    limits.tipLamports > MAX_BUILD_TIP_LAMPORTS ||
    !Number.isSafeInteger(limits.maxPriorityLamports) ||
    limits.maxPriorityLamports < 0 ||
    !Number.isSafeInteger(limits.maxSlippageBps) ||
    limits.maxSlippageBps < 0 ||
    limits.maxSlippageBps > 10_000 ||
    limits.inAmount <= 0n ||
    limits.minimumOut <= 0n ||
    limits.minimumOut > limits.quotedOut ||
    limits.inputMint === NATIVE_MINT.toBase58()
  )
    reject();
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true);
  // The wallet's ordinary accounts of the mint sold, under either token
  // program: referenced by nothing in this transaction.
  const ordinary = TOKEN_PROGRAMS.map((program) =>
    getAssociatedTokenAddressSync(mint, wallet, true, program),
  );
  if (
    ordinary.some((key) => key.equals(account)) ||
    account.equals(wsol) ||
    account.equals(wallet)
  )
    reject();
  const touches = (key: PublicKey) =>
    ordinary.some((candidate) => candidate.equals(key));
  let limitSeen = 0,
    priceSeen = 0,
    routes = 0,
    closes = 0,
    tips = 0,
    wsolCreates = 0,
    extraAccounts = 0;
  const maxExtra = limits.maxExtraAccounts ?? MAX_BUILD_EXTRA_ACCOUNTS;
  const created: PublicKey[] = [];
  let route: TransactionInstruction | undefined;
  instructions.forEach((ix, position) => {
    const program = ix.programId;
    const data = Buffer.from(ix.data);
    const key = (index: number) => ix.keys[index]?.pubkey;
    if (touches(program) || ix.keys.some((k) => touches(k.pubkey))) reject();
    if (program.equals(ComputeBudgetProgram.programId)) {
      if (ix.keys.length) reject();
      if (data[0] === 2 && data.length === 5) limitSeen++;
      else if (data[0] === 3 && data.length === 9) priceSeen++;
      else reject();
      if (limitSeen > 1 || priceSeen > 1) reject();
      return;
    }
    if (program.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // createIdempotent only, of the wallet's own associated account.
      const owned = key(3);
      const tokenProgram = key(5);
      if (
        data.length !== 1 ||
        data[0] !== 1 ||
        ix.keys.length !== 6 ||
        !key(0)!.equals(wallet) ||
        !key(2)!.equals(wallet) ||
        !owned ||
        owned.equals(mint) ||
        !key(4)!.equals(SystemProgram.programId) ||
        !tokenProgram ||
        !TOKEN_PROGRAMS.some((candidate) => candidate.equals(tokenProgram)) ||
        !key(1)!.equals(
          getAssociatedTokenAddressSync(owned, wallet, true, tokenProgram),
        ) ||
        ix.keys.some((k) => k.isSigner && !k.pubkey.equals(wallet))
      )
        reject();
      if (key(1)!.equals(wsol)) {
        if (++wsolCreates > 1) reject();
      } else if (++extraAccounts > maxExtra) reject();
      else created.push(key(1)!);
      return;
    }
    if (program.equals(TOKEN_PROGRAM_ID)) {
      // closeAccount of the wallet's wSOL account, rent and proceeds to the
      // wallet. No transfer, approval or authority change of any kind.
      if (
        data.length !== 1 ||
        data[0] !== 9 ||
        ix.keys.length !== 3 ||
        !key(0)!.equals(wsol) ||
        !key(1)!.equals(wallet) ||
        !key(2)!.equals(wallet) ||
        ++closes > 1
      )
        reject();
      return;
    }
    if (program.equals(SystemProgram.programId)) {
      // Historical tip only. Even a zero-value transfer is refused in RPC mode.
      if (
        limits.tipLamports === 0 ||
        data.length !== 12 ||
        data.readUInt32LE(0) !== 2 ||
        ix.keys.length !== 2 ||
        !key(0)!.equals(wallet) ||
        !TIP_ACCOUNTS.has(key(1)!.toBase58()) ||
        data.readBigUInt64LE(4) !== BigInt(limits.tipLamports) ||
        position !== instructions.length - 1 ||
        ++tips > 1
      )
        reject();
      return;
    }
    if (program.toBase58() === JUPITER_PROGRAM) {
      const layout = JUPITER_V2_ROUTES[data.subarray(0, 8).toString("hex")];
      if (!layout || ++routes > 1) reject();
      const authority = ix.keys[layout!.authority];
      const optional =
        layout!.optional === undefined ? undefined : key(layout!.optional);
      if (
        !authority?.isSigner ||
        !authority.pubkey.equals(wallet) ||
        ix.keys.some((k) => k.isSigner && !k.pubkey.equals(wallet)) ||
        !key(layout!.source)?.equals(account) ||
        !ix.keys[layout!.source].isWritable ||
        !key(layout!.destination)?.equals(wsol) ||
        (optional &&
          optional.toBase58() !== JUPITER_PROGRAM &&
          !optional.equals(wsol))
      )
        reject();
      // The same three values at the same offsets as the quote: the input
      // is the whole temporary account, and the program's own minimum
      // (quoted output less slippage) is the quote's.
      const args = jupiterRouteArguments(data);
      if (
        !args ||
        args.inAmount !== limits.inAmount ||
        args.quotedOutAmount !== limits.quotedOut ||
        args.slippageBps > limits.maxSlippageBps ||
        args.platformFeeBps !== 0 ||
        (args.quotedOutAmount * BigInt(10000 - args.slippageBps)) / 10000n <
          limits.minimumOut
      )
        outside();
      route = ix;
      return;
    }
    reject(); // any other program
  });
  if (
    routes !== 1 ||
    tips !== (limits.tipLamports > 0 ? 1 : 0) ||
    limitSeen !== 1 ||
    priceSeen !== 1
  )
    reject();
  const fee = localTransactionFee(tx.message);
  if (fee === undefined) reject();
  if (BigInt(fee!) - 5000n > BigInt(limits.maxPriorityLamports) + 1n) reject();
  let bytes = 0;
  try {
    bytes = tx.serialize().length;
  } catch {
    reject();
  }
  if (bytes > 1232) reject();
  // The sale's own accounts, not judged as the others: the temporary
  // account it sells (judged as the route's source), the wSOL account it
  // is paid in and the ordinary one, which nothing here references. An
  // intermediate mint's account "created" here is read too:
  // createIdempotent is a no-op on one that exists.
  return {
    unplaced: unplacedRouteAccounts(route!.keys, wallet, [
      account,
      wsol,
      ...ordinary,
    ]),
    created,
  };
}

/** Decodes the compiled transaction with the given lookup tables (read from
 * our own RPC by the caller, never taken from Jupiter's answer) and checks
 * it against the allowlist. Pure: the signature waits for
 * assertBuildSaleSignable, which also judges the route's legs. */
export function assertBuildSaleTransaction(
  encoded: string,
  tables: AddressLookupTableAccount[],
  limits: BuildSaleLimits,
) {
  let tx: VersionedTransaction;
  let instructions: TransactionInstruction[];
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
    instructions = TransactionMessage.decompile(tx.message, {
      addressLookupTableAccounts: tables,
    }).instructions;
  } catch {
    throw new UnauthorizedBuildError();
  }
  return { tx, legs: assertBuildSaleInstructions(tx, instructions, limits) };
}

/** Everything checked before the isolated sale is signed: the allowlist,
 * then what the route's legs do to the wallet's token accounts, read on
 * chain by the same check as an `/order` swap's, strictly: the temporary
 * account may only lose its tokens, and an effect that cannot be read
 * (reads failing, no readback) is a plain error for the caller to retry,
 * never a pass on the account's mint. A leg refused is a
 * BuildLegEffectError. */
export async function assertBuildSaleSignable(
  encoded: string,
  tables: AddressLookupTableAccount[],
  limits: BuildSaleLimits,
  connection: LegEffectConnection,
) {
  const { tx, legs } = assertBuildSaleTransaction(encoded, tables, limits);
  await assertLegEffects(
    tx,
    legs,
    { wallet: limits.wallet, inputMint: limits.inputMint, outputMint: SOL },
    connection,
    {
      refuse: (accounts) => new BuildLegEffectError(accounts),
      strict: true,
      sources: [new PublicKey(limits.account)],
    },
  );
  return tx;
}

/** The isolated sale's own two transactions, checked like Jupiter's are
 * (they are assembled here, and signed only as exactly this):
 * - `fund`: compute budget; createAccountWithSeed of the temporary account
 *   (payer and base the wallet, the seed on record, 165 bytes, the rent,
 *   owned by the SPL Token program); InitializeAccount3 of it for the mint,
 *   owned by the wallet; one TransferChecked of exactly `amount` from the
 *   wallet's own account of the mint into it.
 * - `close`: compute budget; when `amount` is not zero, createIdempotent of
 *   the wallet's own account of the mint and one TransferChecked of exactly
 *   `amount` from the temporary account into it; closeAccount of the
 *   temporary account to the wallet.
 * Historical plans may end with an authorized tip, only in its exact form: one
 * System transfer of `tipLamports` (never above the fixed tip) from the
 * wallet to one of Jupiter's accounts, last. Nothing else, in this order,
 * no lookup table, the wallet the only signer. */
export type LifecycleLimits = {
  kind: "fund" | "close";
  wallet: string;
  mint: string;
  decimals: number;
  account: string;
  seed: string;
  /** Moved in (`fund`) or back (`close`; 0 = a plain closing). */
  amount: bigint;
  rentLamports: number;
  maxPriorityLamports: number;
  /** 0 = no tip in the transaction. */
  tipLamports: number;
};
export function assertLifecycleTransaction(
  encoded: string,
  limits: LifecycleLimits,
) {
  const reject = (): never => {
    throw new UnauthorizedBuildError(
      "Transação da conta temporária fora do formato autorizado.",
    );
  };
  let tx: VersionedTransaction;
  let instructions: TransactionInstruction[];
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
    if (tx.message.addressTableLookups.length) throw new Error("tables");
    instructions = TransactionMessage.decompile(tx.message).instructions;
  } catch {
    return reject();
  }
  const wallet = new PublicKey(limits.wallet);
  const mint = new PublicKey(limits.mint);
  const account = new PublicKey(limits.account);
  const ordinary = getAssociatedTokenAddressSync(mint, wallet, true);
  if (
    tx.message.header.numRequiredSignatures !== 1 ||
    !tx.message.staticAccountKeys[0]?.equals(wallet) ||
    !Number.isSafeInteger(limits.tipLamports) ||
    limits.tipLamports < 0 ||
    limits.tipLamports > MAX_BUILD_TIP_LAMPORTS ||
    limits.amount < 0n ||
    (limits.kind === "fund" && limits.amount === 0n) ||
    account.equals(ordinary) ||
    account.equals(wallet)
  )
    reject();
  const rest = [...instructions];
  const next = (program: PublicKey, keys: number) => {
    const ix = rest.shift();
    if (
      !ix ||
      !ix.programId.equals(program) ||
      ix.keys.length !== keys ||
      ix.keys.some((key) => key.isSigner && !key.pubkey.equals(wallet))
    )
      return reject();
    return {
      data: Buffer.from(ix.data),
      key: (at: number) => ix.keys[at].pubkey,
    };
  };
  const limit = next(ComputeBudgetProgram.programId, 0);
  if (limit.data[0] !== 2 || limit.data.length !== 5) reject();
  const price = next(ComputeBudgetProgram.programId, 0);
  if (price.data[0] !== 3 || price.data.length !== 9) reject();
  const transfer = (from: PublicKey, to: PublicKey) => {
    const ix = next(TOKEN_PROGRAM_ID, 4);
    if (
      ix.data.length !== 10 ||
      ix.data[0] !== 12 ||
      ix.data.readBigUInt64LE(1) !== limits.amount ||
      ix.data[9] !== limits.decimals ||
      !ix.key(0).equals(from) ||
      !ix.key(1).equals(mint) ||
      !ix.key(2).equals(to) ||
      !ix.key(3).equals(wallet)
    )
      reject();
  };
  if (limits.kind === "fund") {
    const create = next(SystemProgram.programId, 2);
    const seed = Buffer.from(limits.seed, "utf8");
    // CreateAccountWithSeed: tag 3, base, seed (length-prefixed), lamports,
    // space, owner.
    const expected = Buffer.alloc(4 + 32 + 8 + seed.length + 8 + 8 + 32);
    expected.writeUInt32LE(3, 0);
    wallet.toBuffer().copy(expected, 4);
    expected.writeBigUInt64LE(BigInt(seed.length), 36);
    seed.copy(expected, 44);
    expected.writeBigUInt64LE(BigInt(limits.rentLamports), 44 + seed.length);
    expected.writeBigUInt64LE(165n, 52 + seed.length);
    TOKEN_PROGRAM_ID.toBuffer().copy(expected, 60 + seed.length);
    if (
      !Number.isSafeInteger(limits.rentLamports) ||
      limits.rentLamports <= 0 ||
      !create.data.equals(expected) ||
      !create.key(0).equals(wallet) ||
      !create.key(1).equals(account)
    )
      reject();
    const init = next(TOKEN_PROGRAM_ID, 2);
    if (
      init.data.length !== 33 ||
      init.data[0] !== 18 ||
      !init.data.subarray(1).equals(wallet.toBuffer()) ||
      !init.key(0).equals(account) ||
      !init.key(1).equals(mint)
    )
      reject();
    transfer(ordinary, account);
  } else {
    if (limits.amount > 0n) {
      const own = next(ASSOCIATED_TOKEN_PROGRAM_ID, 6);
      if (
        own.data.length !== 1 ||
        own.data[0] !== 1 ||
        !own.key(0).equals(wallet) ||
        !own.key(1).equals(ordinary) ||
        !own.key(2).equals(wallet) ||
        !own.key(3).equals(mint) ||
        !own.key(4).equals(SystemProgram.programId) ||
        !own.key(5).equals(TOKEN_PROGRAM_ID)
      )
        reject();
      transfer(account, ordinary);
    }
    const close = next(TOKEN_PROGRAM_ID, 3);
    if (
      close.data.length !== 1 ||
      close.data[0] !== 9 ||
      !close.key(0).equals(account) ||
      !close.key(1).equals(wallet) ||
      !close.key(2).equals(wallet)
    )
      reject();
  }
  if (limits.tipLamports > 0) {
    const tip = next(SystemProgram.programId, 2);
    if (
      tip.data.length !== 12 ||
      tip.data.readUInt32LE(0) !== 2 ||
      tip.data.readBigUInt64LE(4) !== BigInt(limits.tipLamports) ||
      !tip.key(0).equals(wallet) ||
      !TIP_ACCOUNTS.has(tip.key(1).toBase58())
    )
      reject();
  }
  if (rest.length) reject();
  const fee = localTransactionFee(tx.message);
  if (
    fee === undefined ||
    BigInt(fee) - 5000n > BigInt(limits.maxPriorityLamports) + 1n
  )
    reject();
  return tx;
}
