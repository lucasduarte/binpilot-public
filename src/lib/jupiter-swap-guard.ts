import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { localTransactionFee, lookupTable } from "./transaction-codec";
import { ownTokenAccounts } from "./signing-policy";
import { toAtomic } from "./math";
import { SOL, USDC, USDT } from "./tokens";
import { outputFloorDecimals } from "./sale-output";
import type { OperationInput } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** Signing guard for Jupiter /order swaps (manual swaps, Zap Out children,
 * TP/SL exits). The transaction comes from a third-party HTTP response, so
 * before it is ever signed every top-level instruction (ALTs resolved) must be
 * one of: compute budget; the wallet's own ATAs (of the two mints, and at
 * most MAX_EXTRA_OWN_ACCOUNTS of another mint, created if missing); SPL Token on the wallet's own
 * accounts; SOL wrapping into the wallet's wSOL ATA or a tip to a known
 * Jito/Nozomi account within the approved fee cap; one Jupiter V2 route whose
 * signer is the wallet, whose output lands in the wallet's own account and
 * whose arguments stay within the reviewed quote. */
export const UNAUTHORIZED_SWAP_MESSAGE =
  "Transação da Jupiter com instrução não autorizada; conversão pausada.";
export const SWAP_OUTSIDE_QUOTE_MESSAGE =
  "Transação da Jupiter fora da cotação aprovada; conversão pausada.";
export class UnauthorizedSwapError extends Error {
  constructor(message = UNAUTHORIZED_SWAP_MESSAGE) {
    super(message);
    this.name = "UnauthorizedSwapError";
  }
}
/** The effect of the route on the wallet's other token accounts could not be
 * verified (a read or a simulation failed, or the accounts moved while they
 * were read). Never a verdict: nothing is signed, the caller retries with a
 * fresh quote. Deliberately not an UnauthorizedSwapError, which pauses. */
export const SWAP_EFFECT_UNVERIFIED_MESSAGE =
  "Não foi possível verificar o efeito da rota da Jupiter nas contas da carteira; tentando de novo com uma cotação nova.";
export class SwapEffectUnverifiedError extends Error {
  constructor(message = SWAP_EFFECT_UNVERIFIED_MESSAGE) {
    super(message);
    this.name = "SwapEffectUnverifiedError";
  }
}
export const MAX_JUPITER_FEE_BPS = 50;

export const MAX_EXTRA_OWN_ACCOUNTS = 2;

export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** Where a Jupiter v6 route instruction takes its accounts from: the signing
 * transfer authority, the user's source and destination token accounts and,
 * in the layouts that have it, the optional destination that overrides the
 * user's (the program id itself means none). `platformFee`, when set, is the
 * optional platform fee account, which must say none. */
export type JupiterRouteSlots = {
  authority: number;
  source: number;
  destination: number;
  optional?: number;
  platformFee?: number;
};
export const JUPITER_V2_ROUTES: Record<
  string,
  JupiterRouteSlots & { args: 8 | 9 }
> = {
  // route_v2 / shared_accounts_route_v2 (the shared variant has a u8 id
  // first)
  bb64facc31c4af14: {
    authority: 0,
    source: 1,
    destination: 2,
    optional: 7,
    args: 8,
  },
  d19853937cfed8e9: { authority: 1, source: 2, destination: 5, args: 9 },
};
/** The v1 layouts of /swap/v1/swap-instructions, which only the atomic Zap
 * Out composes (never allowed for /order, above): there the Zap program
 * patches the input amount and an SPL guard checks the output account once
 * the swap ran (atomic-zap.ts). */
export const JUPITER_V1_ROUTES: Record<string, JupiterRouteSlots> = {
  // route: token_program, user_transfer_authority,
  // user_source_token_account, user_destination_token_account,
  // destination_token_account (optional), destination_mint,
  // platform_fee_account (optional), event_authority, program
  e517cb977ae3ad2a: {
    authority: 1,
    source: 2,
    destination: 3,
    optional: 4,
    platformFee: 6,
  },
  // shared_accounts_route: token_program, program_authority,
  // user_transfer_authority, source_token_account,
  // program_source_token_account, program_destination_token_account,
  // destination_token_account, source_mint, destination_mint,
  // platform_fee_account (optional), token_2022_program (optional),
  // event_authority, program
  c1209b3341d69c81: {
    authority: 2,
    source: 3,
    destination: 6,
    platformFee: 9,
  },
};
/** Whether a route instruction holds, in its slots, the wallet as the
 * signing authority (and the only signer), a source among `sources`, a
 * destination among `destinations`, in the optional destination slot the
 * program id (none) or one of `overrides`, and no platform fee account. */
export function jupiterRouteAccountsAllowed(
  keys: readonly { pubkey: PublicKey; isSigner: boolean }[],
  slots: JupiterRouteSlots,
  allowed: {
    wallet: PublicKey;
    sources: readonly PublicKey[];
    destinations: readonly PublicKey[];
    overrides?: readonly PublicKey[];
  },
) {
  const authority = keys[slots.authority];
  const optional =
    slots.optional === undefined ? undefined : keys[slots.optional]?.pubkey;
  return (
    !!authority?.isSigner &&
    authority.pubkey.equals(allowed.wallet) &&
    !keys.some((k) => k.isSigner && !k.pubkey.equals(allowed.wallet)) &&
    includes(allowed.sources, keys[slots.source]?.pubkey) &&
    includes(allowed.destinations, keys[slots.destination]?.pubkey) &&
    (slots.optional === undefined ||
      (!!optional &&
        (optional.toBase58() === JUPITER_PROGRAM ||
          includes(allowed.overrides ?? [], optional)))) &&
    (slots.platformFee === undefined ||
      keys[slots.platformFee]?.pubkey.toBase58() === JUPITER_PROGRAM)
  );
}
/** The writable accounts of a route instruction outside `placed` (and the
 * wallet itself): its legs' pools and vaults, or a token account of the
 * wallet that the wallet's signature, passed to every leg, would let a leg
 * spend. Only an on-chain read tells them apart (noOtherOwnAccounts). */
export function unplacedRouteAccounts(
  keys: readonly { pubkey: PublicKey; isWritable: boolean }[],
  wallet: PublicKey,
  placed: readonly PublicKey[],
) {
  const unplaced: PublicKey[] = [];
  for (const { pubkey, isWritable } of keys)
    if (
      isWritable &&
      !pubkey.equals(wallet) &&
      !includes(placed, pubkey) &&
      !includes(unplaced, pubkey)
    )
      unplaced.push(pubkey);
  return unplaced;
}
/** True when none of `accounts`, as read on chain, is a token account the
 * wallet owns. A read failure throws (the caller's read error, retried,
 * never a verdict). */
export async function noOtherOwnAccounts(
  accounts: readonly PublicKey[],
  wallet: string,
  connection: Pick<Connection, "getMultipleAccountsInfo">,
) {
  if (!accounts.length) return true;
  const infos = await connection.getMultipleAccountsInfo([...accounts], {
    commitment: "confirmed",
  });
  return ownTokenAccounts(accounts, infos, wallet).length === 0;
}
export type JupiterRouteArguments = {
  inAmount: bigint;
  quotedOutAmount: bigint;
  slippageBps: number;
  platformFeeBps: number;
};
/** Amount arguments of an allowed Jupiter route instruction, read from their
 * fixed offsets exactly as the program parses them, or undefined for any
 * other data. */
export function jupiterRouteArguments(
  bytes: Uint8Array,
): JupiterRouteArguments | undefined {
  const data = Buffer.from(bytes);
  const layout = JUPITER_V2_ROUTES[data.subarray(0, 8).toString("hex")];
  if (!layout) return undefined;
  const offset = layout.args;
  // Amounts, slippage, both fees and the route plan's u32 length.
  if (data.length < offset + 26) return undefined;
  return {
    inAmount: data.readBigUInt64LE(offset),
    quotedOutAmount: data.readBigUInt64LE(offset + 8),
    slippageBps: data.readUInt16LE(offset + 16),
    platformFeeBps: data.readUInt16LE(offset + 18),
  };
}
/** Official Jito and Nozomi tip accounts (docs.jito.wtf, use.temporal.xyz). */
export const KNOWN_TIP_ACCOUNTS = new Set([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
  "TEMPaMeCRFAS9EKF53Jd6KpHxgL47uWLcpFArU1Fanq",
  "noz3jAjPiHuBPqiSPkkugaJDkJscPuRhYnSpbi8UvC4",
  "noz3str9KXfpKknefHji8L1mPgimezaiUyCHYMDv1GE",
  "noz6uoYCDijhu1V7cutCpwxNiSovEwLdRHPwmgCGDNo",
  "noz9EPNcT7WH6Sou3sr3GGjHQYVkN3DNirpbvDkv9YJ",
  "nozc5yT15LazbLTFVZzoNZCwjh3yUtW86LoUyqsBu4L",
  "nozFrhfnNGoyqwVuwPAW4aaGqempx4PU6g6D9CJMv7Z",
  "nozievPk7HyK1Rqy1MPJwVQ7qQg2QoJGyP71oeDwbsu",
  "noznbgwYnBLDHu8wcQVCEw6kDrXkPdKkydGJGNXGvL7",
  "nozNVWs5N8mgzuD3qigrCG2UoKxZttxzZ85pvAQVrbP",
  "nozpEGbwx4BcGp6pvEdAh1JoC2CQGZdU6HbNP1v2p6P",
  "nozrhjhkCr3zXT3BiT4WCodYCUFeQvcdUkM7MqhKqge",
  "nozrwQtWhEdrA6W8dkbt9gnUaMs52PdAv5byipnadq3",
  "nozUacTVWub3cL4mJmGCYjKZTnE9RbdY5AP46iQgbPJ",
  "nozWCyTPppJjRuw2fpzDhhWbW355fzosWSzrrMYB1Qk",
  "nozWNju6dY353eMkMqURqwQEoM3SFgEKC6psLCSfUne",
  "nozxNBgWohjR75vdspfxR5H9ceC7XXH99xpxhVGt3Bb",
]);

export type SwapLimits = {
  wallet: string;
  inputMint: string;
  outputMint: string;
  /** SOL the transaction may wrap: the swap input when it is SOL, else 0. */
  maxWrapLamports: bigint;
  /** Approved cap for compute-unit priority plus tips, in lamports. */
  priorityFeeLamports: number;
  /** What the route arguments must match: the exact input, a minimum at or
   * above the reviewed one, slippage and platform fee within the review. */
  route: {
    inAmount: bigint;
    minimumOut: bigint;
    maxSlippageBps: number;
    maxPlatformFeeBps: number;
  };
};
/** The reviewed quote in atomic units, as quoteSwap stores it in the
 * operation's details (covered by the review hash). */
export type ApprovedSwapQuote = {
  inAmountAtomic?: unknown;
  minimumOutputAtomic?: unknown;
  feeBps?: unknown;
};
const atomic = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value) && BigInt(value) > 0n
    ? BigInt(value)
    : undefined;
export function swapLimits(
  input: Pick<
    OperationInput,
    | "inputMint"
    | "outputMint"
    | "swapAmount"
    | "priorityFeeLamports"
    | "slippageBps"
    | "zapMinOutputSol"
    | "quote"
  >,
  wallet: string,
  quote: ApprovedSwapQuote,
): SwapLimits {
  if (!input.inputMint || !input.outputMint || !input.swapAmount)
    throw new UnauthorizedSwapError();
  const outside = (): never => {
    throw new UnauthorizedSwapError(SWAP_OUTSIDE_QUOTE_MESSAGE);
  };
  const inAmount = atomic(quote.inAmountAtomic) ?? outside();
  let minimumOut = atomic(quote.minimumOutputAtomic) ?? outside();
  const fee = quote.feeBps;
  if (
    typeof fee !== "number" ||
    !Number.isSafeInteger(fee) ||
    fee < 0 ||
    fee > MAX_JUPITER_FEE_BPS ||
    !Number.isSafeInteger(input.slippageBps) ||
    input.slippageBps < 0 ||
    input.slippageBps > 10000
  )
    outside();
  // A Zap Out/TP-SL child also owes its share of the approved SOL minimum.
  if (input.zapMinOutputSol !== undefined) {
    // The floor is in the output's own unit: SOL (9 decimals) or USDC (6).
    const decimals = outputFloorDecimals(input.outputMint, input.quote);
    if (decimals === undefined) outside();
    let share = 0n;
    try {
      share = BigInt(toAtomic(input.zapMinOutputSol, decimals!));
    } catch {
      outside();
    }
    if (share > minimumOut) minimumOut = share;
  }
  return {
    wallet,
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    maxWrapLamports:
      input.inputMint === SOL ? BigInt(toAtomic(input.swapAmount, 9)) : 0n,
    priorityFeeLamports: input.priorityFeeLamports,
    route: {
      inAmount,
      minimumOut,
      maxSlippageBps: input.slippageBps,
      maxPlatformFeeBps: fee as number,
    },
  };
}

const TOKEN_PROGRAMS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
/** The wallet's ATAs of a mint (SOL means its wSOL ATA). */
function ownAccounts(mint: string, wallet: PublicKey) {
  if (mint === SOL)
    return [getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true)];
  return TOKEN_PROGRAMS.map((program) =>
    getAssociatedTokenAddressSync(new PublicKey(mint), wallet, true, program),
  );
}
const includes = (keys: readonly PublicKey[], key: PublicKey | undefined) =>
  !!key && keys.some((candidate) => candidate.equals(key));

/** Pure check of a decoded swap (instructions with lookup tables resolved).
 * Throws UnauthorizedSwapError on the first instruction outside the
 * allowlist (or route arguments outside the reviewed quote); never mutates
 * the transaction. Returns the route's writable accounts it could not place
 * (unplacedRouteAccounts; the ATAs it creates among them) for the caller to
 * judge on chain (assertLegEffects). */
export function assertSwapInstructions(
  tx: VersionedTransaction,
  instructions: TransactionInstruction[],
  limits: SwapLimits,
) {
  const reject = (): never => {
    throw new UnauthorizedSwapError();
  };
  const wallet = new PublicKey(limits.wallet);
  // The wallet is the only signer and pays the fee.
  if (
    tx.message.header.numRequiredSignatures !== 1 ||
    !tx.message.staticAccountKeys[0]?.equals(wallet)
  )
    reject();
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true);
  const inputs = ownAccounts(limits.inputMint, wallet);
  const outputs = ownAccounts(limits.outputMint, wallet);
  const own = [...inputs, ...outputs, wsol];
  let wrapped = 0n,
    tips = 0n,
    routes = 0,
    extraAccounts = 0;
  const created: PublicKey[] = [];
  let routeInstruction: TransactionInstruction | undefined;
  for (const ix of instructions) {
    const program = ix.programId;
    const data = Buffer.from(ix.data);
    const key = (index: number) => ix.keys[index]?.pubkey;
    if (program.equals(ComputeBudgetProgram.programId)) {
      // Heap frame, unit limit, unit price, loaded data size.
      if (![1, 2, 3, 4].includes(data[0])) reject();
      continue;
    }
    if (program.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // create / createIdempotent of one of the wallet's own ATAs.
      if (
        (data.length > 0 && ![0, 1].includes(data[0])) ||
        data.length > 1 ||
        ix.keys.length !== 6 ||
        !key(0)!.equals(wallet) ||
        !key(2)!.equals(wallet) ||
        !key(4)!.equals(SystemProgram.programId) ||
        !includes(TOKEN_PROGRAMS, key(5))
      )
        reject();
      if (!includes(own, key(1))) {
        // An account of a third mint that a pool of the route pays into
        // (pump.fun credits its own token to the seller). Only the
        // wallet's real ATA of that mint, created if missing: it is owned
        // by the wallet and costs its rent once, so a few are tolerated.
        if (
          data[0] !== 1 ||
          ++extraAccounts > MAX_EXTRA_OWN_ACCOUNTS ||
          !key(1)!.equals(
            getAssociatedTokenAddressSync(key(3)!, wallet, true, key(5)!),
          )
        )
          reject();
        created.push(key(1)!);
      }
      continue;
    }
    if (includes(TOKEN_PROGRAMS, program)) {
      const tag = data[0];
      if (tag === 17 && data.length === 1) {
        // SyncNative of the wallet's wSOL ATA.
        if (ix.keys.length !== 1 || !key(0)!.equals(wsol)) reject();
      } else if (tag === 9 && data.length === 1) {
        // CloseAccount of an own account, rent back to the wallet.
        if (
          ix.keys.length !== 3 ||
          !includes(own, key(0)) ||
          !key(1)!.equals(wallet) ||
          !key(2)!.equals(wallet)
        )
          reject();
      } else if (tag === 3 && data.length === 9) {
        // Transfer between the wallet's own accounts.
        if (
          ix.keys.length !== 3 ||
          !includes(own, key(0)) ||
          !includes(own, key(1)) ||
          !key(2)!.equals(wallet)
        )
          reject();
      } else if (tag === 12 && data.length === 10) {
        // TransferChecked between the wallet's own accounts.
        if (
          ix.keys.length !== 4 ||
          !includes(own, key(0)) ||
          !includes(own, key(2)) ||
          !key(3)!.equals(wallet)
        )
          reject();
      } else reject();
      continue;
    }
    if (program.equals(SystemProgram.programId)) {
      // Transfer only: wrapping into the wSOL ATA or a known tip account.
      if (
        data.length !== 12 ||
        data.readUInt32LE(0) !== 2 ||
        ix.keys.length !== 2 ||
        !key(0)!.equals(wallet)
      )
        reject();
      const lamports = data.readBigUInt64LE(4);
      if (key(1)!.equals(wsol)) wrapped += lamports;
      else if (KNOWN_TIP_ACCOUNTS.has(key(1)!.toBase58())) tips += lamports;
      else reject();
      continue;
    }
    if (program.toBase58() === JUPITER_PROGRAM) {
      const layout = JUPITER_V2_ROUTES[data.subarray(0, 8).toString("hex")];
      if (
        !layout ||
        ++routes > 1 ||
        !jupiterRouteAccountsAllowed(ix.keys, layout, {
          wallet,
          sources: inputs,
          destinations: outputs,
          overrides: outputs,
        })
      )
        reject();
      routeInstruction = ix;
      // The program's minimum is quoted_out_amount less slippage_bps; the
      // floor here is never above it.
      const args = jupiterRouteArguments(data);
      const route = limits.route;
      if (
        !args ||
        args.inAmount !== route.inAmount ||
        args.slippageBps > route.maxSlippageBps ||
        args.platformFeeBps > route.maxPlatformFeeBps ||
        (args.quotedOutAmount * BigInt(10000 - args.slippageBps)) / 10000n <
          route.minimumOut
      )
        throw new UnauthorizedSwapError(SWAP_OUTSIDE_QUOTE_MESSAGE);
      continue;
    }
    reject(); // any other program
  }
  if (routes !== 1 || wrapped > limits.maxWrapLamports) reject();
  // Compute-unit priority plus tips within the approved cap (+1 lamport of
  // rounding: Jupiter floors the fee, the runtime rounds it up).
  const fee = localTransactionFee(tx.message);
  if (fee === undefined) reject();
  const priority = BigInt(fee!) - 5000n;
  if (priority + tips > BigInt(limits.priorityFeeLamports) + 1n) reject();
  // The wallet's accounts a leg may write without a read: the swap's own.
  // Those "created" here are read too: createIdempotent is a no-op on an
  // account that exists, so only one that does not exist yet is new.
  return {
    unplaced: unplacedRouteAccounts(routeInstruction!.keys, wallet, own),
    created,
  };
}

/** Mints whose account of the wallet an intermediate hop may write when the
 * hop's effect cannot be read (besides the swap's own two). */
const COMMON_HOP_MINTS = [SOL, USDC, USDT];
/** Addresses one RPC call reads (getMultipleAccounts, a simulation's
 * account readback). */
const MAX_READ_ACCOUNTS = 100;
type WalletAccount = { key: PublicKey; program: PublicKey; data: Buffer };
/** Of `keys`, the token accounts whose owner is `wallet`, with their data. */
function walletAccounts(
  keys: readonly PublicKey[],
  infos: readonly ({ owner: PublicKey; data: Uint8Array } | null)[],
  wallet: string,
): WalletAccount[] {
  return ownTokenAccounts(
    keys,
    infos as Parameters<typeof ownTokenAccounts>[1],
    wallet,
  ).map((key) => {
    const info = infos[keys.findIndex((candidate) => candidate.equals(key))]!;
    return { key, program: info.owner, data: Buffer.from(info.data) };
  });
}
/** Whether a token account ends as it began for the wallet: still the
 * wallet's, with the same delegate and close authority, and no fewer
 * tokens. An intermediate hop of an honest route nets at least zero; the
 * swap's own source (`spent`) may lose any of its tokens, nothing else. */
function untouched(
  before: WalletAccount,
  after: WalletAccount | undefined,
  spent = false,
) {
  if (!after || !after.program.equals(before.program)) return false;
  const field = (data: Buffer, from: number, to: number) =>
    data.subarray(from, to).toString("hex");
  return (
    after.data.length >= 165 &&
    field(after.data, 32, 64) === field(before.data, 32, 64) &&
    field(after.data, 72, 108) === field(before.data, 72, 108) &&
    field(after.data, 129, 165) === field(before.data, 129, 165) &&
    (spent || after.data.readBigUInt64LE(64) >= before.data.readBigUInt64LE(64))
  );
}
/** The two reads the leg check makes: a web3.js Connection, or the isolated
 * sale's own view of one (sale-isolated-run). */
export type LegEffectConnection = {
  getMultipleAccountsInfoAndContext: (
    keys: PublicKey[],
    config: { commitment: "confirmed" },
  ) => Promise<{
    context: { slot: number };
    value: readonly ({ owner: PublicKey; data: Uint8Array } | null)[];
  }>;
  simulateTransaction: (
    transaction: VersionedTransaction,
    config: {
      sigVerify: false;
      replaceRecentBlockhash: true;
      commitment: "confirmed";
      minContextSlot?: number;
      accounts: { encoding: "base64"; addresses: string[] };
    },
  ) => Promise<{
    context: { slot: number };
    value: {
      err: unknown;
      accounts?:
        | readonly ({ owner: string; data: readonly string[] } | null)[]
        | null;
    };
  }>;
};
export type LegEffectOptions = {
  /** The guard's own error, from the accounts that decided it. */
  refuse?: (accounts: PublicKey[]) => Error;
  /** No fallback on the mints: an effect that cannot be read is a plain
   * error to retry. For the isolated sale, where that costs one attempt
   * (the ordinary path follows), never a stop loss's pause. */
  strict?: boolean;
  /** With `strict`: the swap's own accounts its route takes the tokens
   * from, judged too. Each must be read as the wallet's before and end
   * still the wallet's, with the same delegate and close authority. */
  sources?: readonly PublicKey[];
};
/** The wallet signs every leg of the route, so a leg could spend any token
 * account of the wallet it writes. Besides the swap's own accounts, those
 * the legs write are judged by their effect, never by what the order says
 * of its route: read before (an account that does not exist yet is new,
 * not the wallet's), then read back from a simulation of these exact bytes,
 * and each must end untouched. When the effect cannot be read (no readback,
 * the transaction failing in simulation, the read before failing), only
 * accounts of the common intermediate mints and of the swap's own two
 * pass. Anything else that cannot be judged (an account of another mint
 * with no readback, nothing read at all, accounts that moved between the
 * read and the simulation) is a SwapEffectUnverifiedError, never a verdict:
 * a stop loss is not paused for an RPC hiccup, nothing is signed, and the
 * caller retries. Only a clean readback, confirmed by a second read of the
 * same accounts, showing the route would take tokens is a verdict.
 *
 * Shared by the /order guard and the isolated sale's (jupiter-build-guard):
 * `legs` is what each one's pure check could not place; `options` holds
 * what the isolated sale asks besides (LegEffectOptions). */
export async function assertLegEffects(
  tx: VersionedTransaction,
  legs: { unplaced: readonly PublicKey[]; created: readonly PublicKey[] },
  swap: { wallet: string; inputMint: string; outputMint: string },
  connection: LegEffectConnection,
  options: LegEffectOptions = {},
) {
  const {
    refuse = () => new UnauthorizedSwapError(),
    strict = false,
    sources = [],
  } = options;
  const unread = () =>
    new Error(
      "Não foi possível conferir na simulação o efeito da rota da Jupiter nas contas da carteira.",
    );
  const { unplaced, created } = legs;
  const targets = [...unplaced, ...sources];
  if (!targets.length) return;
  let before: { slot: number; accounts: WalletAccount[] } | undefined;
  try {
    const chunks: PublicKey[][] = [];
    for (let i = 0; i < targets.length; i += MAX_READ_ACCOUNTS)
      chunks.push(targets.slice(i, i + MAX_READ_ACCOUNTS));
    const reads = await Promise.all(
      chunks.map((keys) =>
        connection.getMultipleAccountsInfoAndContext(keys, {
          commitment: "confirmed",
        }),
      ),
    );
    before = {
      slot: Math.max(...reads.map((read) => read.context.slot)),
      accounts: reads.flatMap((read, i) =>
        walletAccounts(chunks[i], read.value, swap.wallet),
      ),
    };
  } catch (error) {
    logSwallowed("jupiter-swap-guard:assertLegEffects#1", error);
    // Judged below on the simulation alone (not when strict).
  }
  // Strict, the read before is the judgement's base: without it nothing
  // tells a pool from an account of the wallet a leg handed over or closed,
  // and a source not read as the wallet's means a node behind.
  if (
    strict &&
    (!before ||
      sources.some((key) => !before!.accounts.some((a) => a.key.equals(key))))
  )
    throw unread();
  if (before && !before.accounts.length) return;
  const addresses = before ? before.accounts.map((a) => a.key) : [...unplaced];
  let after: (WalletAccount | undefined)[] | undefined;
  if (addresses.length <= MAX_READ_ACCOUNTS)
    try {
      const simulated = await connection.simulateTransaction(tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
        ...(before ? { minContextSlot: before.slot } : {}),
        accounts: {
          encoding: "base64",
          addresses: addresses.map((key) => key.toBase58()),
        },
      });
      const accounts = simulated.value.accounts;
      if (
        !simulated.value.err &&
        accounts?.length === addresses.length &&
        simulated.context.slot >= (before?.slot ?? 0)
      )
        after = accounts.map(
          (account, i) =>
            (account &&
              walletAccounts(
                [addresses[i]],
                [
                  {
                    owner: new PublicKey(account.owner),
                    data: Buffer.from(account.data[0], "base64"),
                  },
                ],
                swap.wallet,
              )[0]) ||
            undefined,
        );
    } catch (error) {
      logSwallowed("jupiter-swap-guard:assertLegEffects#2", error);
      // No readback: the fallback below.
    }
  if (before && after) {
    const touched = before.accounts.filter(
      (account, i) =>
        !untouched(account, after![i], includes(sources, account.key)),
    );
    if (!touched.length) return;
    // A drain only if the accounts still stand as first read: read again,
    // one that moved since (a deposit or a sale of the wallet's own landing
    // between the read and the simulation) or a read that fails shows no
    // drain, only an effect that cannot be judged now.
    if (!(await stillAsRead(before.accounts, connection)))
      throw new SwapEffectUnverifiedError();
    throw refuse(touched.map((account) => account.key));
  }
  if (strict) throw unread();
  // The effect unknown: the wallet's accounts the legs write (as read
  // before or, that read failed, as the simulation leaves them, the ones
  // this transaction creates aside) only of the common mints.
  const own =
    before?.accounts ??
    after?.filter(
      (account): account is WalletAccount =>
        !!account && !includes(created, account.key),
    );
  if (!own)
    throw new SwapEffectUnverifiedError(
      "Não foi possível ler as contas que a rota da Jupiter altera.",
    );
  const common = [...COMMON_HOP_MINTS, swap.inputMint, swap.outputMint];
  // The wallet's account of another mint, and no readback of the effect: not
  // a drain shown, only unverified. Nothing is signed; the caller retries.
  if (
    own.some(
      (account) =>
        !common.includes(
          new PublicKey(account.data.subarray(0, 32)).toBase58(),
        ),
    )
  )
    throw new SwapEffectUnverifiedError();
}
/** Whether the wallet's accounts, read now, are byte for byte as they were
 * read before the simulation. False when they cannot be read. */
async function stillAsRead(
  accounts: readonly WalletAccount[],
  connection: LegEffectConnection,
) {
  try {
    const keys = accounts.map((a) => a.key);
    const chunks: PublicKey[][] = [];
    for (let i = 0; i < keys.length; i += MAX_READ_ACCOUNTS)
      chunks.push(keys.slice(i, i + MAX_READ_ACCOUNTS));
    const now = (
      await Promise.all(
        chunks.map((chunk) =>
          connection.getMultipleAccountsInfoAndContext(chunk, {
            commitment: "confirmed",
          }),
        ),
      )
    ).flatMap((read) => read.value);
    return accounts.every((account, i) => {
      const current = now[i];
      return (
        !!current &&
        current.owner.equals(account.program) &&
        Buffer.from(current.data).equals(account.data)
      );
    });
  } catch (error) {
    logSwallowed("jupiter-swap-guard:stillAsRead", error);
    return false;
  }
}

/** Decodes (resolving lookup tables through `connection`) and checks the
 * encoded Jupiter transaction before any signature. */
export async function assertJupiterSwapTransaction(
  encoded: string,
  limits: SwapLimits,
  connection: Connection,
) {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
  } catch {
    throw new UnauthorizedSwapError();
  }
  // A lookup table that cannot be read (RPC down, rate limit, missing table)
  // is a read failure retried by the caller, never a verdict that pauses.
  const tables = await Promise.all(
    tx.message.addressTableLookups.map((entry) =>
      lookupTable(connection, entry.accountKey),
    ),
  );
  let instructions: TransactionInstruction[];
  try {
    instructions = TransactionMessage.decompile(tx.message, {
      addressLookupTableAccounts: tables,
    }).instructions;
  } catch {
    throw new UnauthorizedSwapError();
  }
  const legs = assertSwapInstructions(tx, instructions, limits);
  await assertLegEffects(tx, legs, limits, connection);
  return tx;
}
