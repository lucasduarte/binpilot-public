import { accountRent } from "./account-rent";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import BN from "bn.js";
import Decimal from "decimal.js";
import {
  PublicKey,
  Transaction,
  TransactionInstruction,
  SystemProgram,
  ComputeBudgetProgram,
  type AccountMeta,
  type Connection,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import type DLMM from "@meteora-ag/dlmm";
import {
  ACCOUNT_SIZE,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  getAssociatedTokenAddressSync,
  createInitializeAccount3Instruction,
  createCloseAccountInstruction,
  createTransferInstruction,
} from "@solana/spl-token";
import { compileTransaction, lookupTable } from "./transaction-codec";
import { enforceExitQuote, DEFAULT_ZAP_IMPACT_BPS } from "./jupiter";
import { runtimeSettings, serverEnv, zapOutSaleRoute } from "./runtime-config";
import { toAtomic } from "./math";
import type { ExitPreview, OperationInput } from "./types";
import { atomicInputAccountSize } from "./atomic-zap-token";
import {
  AtomicZapError,
  type AtomicZapFallbackCode,
  type AtomicZapFallbackStage,
} from "./atomic-zap-fallback";
import { keepsMint } from "./kept-tokens";
import { jupiterFetch } from "./jupiter-budget";
import { noteSimulationRefusal } from "./operation-log";
import { logDiscardedError } from "./diagnostic-log";
import {
  DLMM_AMOUNT_IN_OFFSET,
  dlmmSaleAccounts,
  dlmmSaleDirection,
  dlmmSalePayloadAllowed,
  dlmmSaleRouteAllowed,
  type DlmmSalePair,
} from "./dlmm-sale-guard";
import {
  JUPITER_PROGRAM,
  JUPITER_V1_ROUTES,
  JUPITER_V2_ROUTES,
  jupiterRouteAccountsAllowed,
  noOtherOwnAccounts,
  unplacedRouteAccounts,
} from "./jupiter-swap-guard";

/** Compiled atomic transaction, or `transaction_too_large` when it does not
 * fit the 1232-byte packet. With lookup tables the message compiles at any
 * size; an oversized one only fails in `serialize()`, with a RangeError
 * instead of a length, so both steps share the same guard. */
export function compileAtomicZap(
  candidate: Transaction,
  payer: PublicKey,
  blockhash: string,
  tables: AddressLookupTableAccount[],
) {
  let bytes: number;
  let encoded;
  try {
    encoded = compileTransaction(candidate, payer, blockhash, tables);
    bytes = encoded.serialize().length;
  } catch (error) {
    throw new AtomicZapError("transaction_too_large", "composition", error);
  }
  if (bytes > 1232)
    throw new AtomicZapError("transaction_too_large", "composition");
  return encoded;
}

async function atomicRead<T>(
  code: AtomicZapFallbackCode,
  stage: AtomicZapFallbackStage,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AtomicZapError) throw error;
    throw new AtomicZapError(code, stage, error);
  }
}

function assertJupiterResponse(
  response: Response,
  code: AtomicZapFallbackCode,
  stage: AtomicZapFallbackStage,
) {
  if (response.ok) return;
  throw new AtomicZapError(
    response.status === 401 || response.status === 403
      ? "jupiter_auth"
      : response.status === 429
        ? "jupiter_rate_limit"
        : code,
    stage,
    new Error(`Jupiter HTTP ${response.status}`),
  );
}

const jupiterProgram = new PublicKey(JUPITER_PROGRAM);
/** How long each Jupiter request of the atomic exit (its quote, then its
 * route's instructions) may take, each on its own clock. */
const JUPITER_REQUEST_MS = 6000;
type WireInstruction = {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
};
type Quote = {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  priceImpactPct: string;
  swapMode: string;
  platformFee?: { feeBps: number } | null;
  routePlan: unknown[];
};
type SwapInstructions = {
  swapInstruction: WireInstruction;
  setupInstructions?: WireInstruction[];
  otherInstructions?: WireInstruction[];
  cleanupInstruction?: WireInstruction;
  addressLookupTableAddresses?: string[];
};
type Replacement = { original: PublicKey; temporary: PublicKey };
const isOriginal = (key: PublicKey, replacements: Replacement[]) =>
  replacements.some((r) => r.original.equals(key));
const remap = (ix: TransactionInstruction, replacements: Replacement[]) =>
  new TransactionInstruction({
    programId: ix.programId,
    data: Buffer.from(ix.data),
    keys: ix.keys.map((k) => ({
      ...k,
      pubkey:
        replacements.find((r) => r.original.equals(k.pubkey))?.temporary ||
        k.pubkey,
    })),
  });

// Only redirect SDK withdrawal destinations. Never rewrite an arbitrary transfer
// or close an existing wallet account. Temporary accounts start at zero on-chain.
export function isolateWithdrawal(
  transactions: Transaction[],
  dlmmProgram: PublicKey,
  replacements: Replacement[],
) {
  const result: TransactionInstruction[] = [];
  for (const ix of transactions.flatMap((tx) => tx.instructions)) {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
    if (
      ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
      [0, 1, undefined].includes(ix.data[0]) &&
      ix.keys[1] &&
      isOriginal(ix.keys[1].pubkey, replacements)
    )
      continue;
    if (
      (ix.programId.equals(TOKEN_PROGRAM_ID) ||
        ix.programId.equals(TOKEN_2022_PROGRAM_ID)) &&
      ix.data[0] === 9 &&
      ix.keys[0] &&
      isOriginal(ix.keys[0].pubkey, replacements)
    )
      continue;
    if (!ix.programId.equals(dlmmProgram))
      throw new AtomicZapError("withdrawal_unsupported", "composition");
    result.push(remap(ix, replacements));
  }
  if (!result.length)
    throw new AtomicZapError("withdrawal_unsupported", "composition");
  return result;
}

/** The exit limits (price impact, as every Zap Out sale) on a route's
 * quote, whichever route quoted it. */
function enforceAtomicExitQuote(
  input: OperationInput,
  mint: string,
  amount: string,
  quote: {
    minimumOutputAtomic: string;
    expectedOutputAtomic: string;
    priceImpactPercent: number;
  },
) {
  try {
    enforceExitQuote(
      {
        outputMint: NATIVE_MINT.toBase58(),
        zapMaxPriceImpactBps:
          input.zapMaxPriceImpactBps ?? DEFAULT_ZAP_IMPACT_BPS,
      },
      {
        minimumOutputAtomic: quote.minimumOutputAtomic,
        priceImpactPercent: quote.priceImpactPercent,
      },
      {
        source: "atomic-exit",
        mint,
        amountAtomic: amount,
        expectedOutputAtomic: quote.expectedOutputAtomic,
        slippageBps: input.slippageBps,
        rule: input.exitRuleId,
        position: input.position,
      },
    );
  } catch (error) {
    throw new AtomicZapError("price_impact_limit", "quote", error);
  }
}

export function validateAtomicQuote(
  quote: Quote,
  mint: string,
  amount: string,
  input: OperationInput,
) {
  // The minimum is Jupiter's word too: it must be the quote's own output less
  // its slippage (as the program computes it), never a lower figure that
  // would let the on-chain guard below pass a fraction of the sale.
  if (
    !quote ||
    quote.inputMint !== mint ||
    quote.outputMint !== NATIVE_MINT.toBase58() ||
    quote.inAmount !== amount ||
    quote.swapMode !== "ExactIn" ||
    !/^\d+$/.test(quote.outAmount) ||
    !/^\d+$/.test(quote.otherAmountThreshold) ||
    !Number.isSafeInteger(quote.slippageBps) ||
    quote.slippageBps < 0 ||
    quote.slippageBps > 10000 ||
    BigInt(quote.otherAmountThreshold) <= 0n ||
    BigInt(quote.otherAmountThreshold) <
      (BigInt(quote.outAmount) * BigInt(10000 - quote.slippageBps)) / 10000n ||
    BigInt(quote.otherAmountThreshold) > BigInt(quote.outAmount) ||
    quote.slippageBps !== input.slippageBps ||
    (quote.platformFee?.feeBps || 0) !== 0 ||
    quote.routePlan?.length !== 1
  )
    throw new AtomicZapError("quote_incompatible", "quote");
  enforceAtomicExitQuote(input, mint, amount, {
    minimumOutputAtomic: quote.otherAmountThreshold,
    expectedOutputAtomic: quote.outAmount,
    priceImpactPercent: Number(quote.priceImpactPct) * 100,
  });
}

export function isolatedJupiterInstruction(
  wire: WireInstruction,
  quote: Quote,
  user: PublicKey,
  replacements: Replacement[],
  version: "v1" | "v2" = "v1",
) {
  const data = Buffer.from(wire.data, "base64");
  const discriminator = data.subarray(0, 8).toString("hex");
  const v2 = JUPITER_V2_ROUTES[discriminator];
  const slots = version === "v2" ? v2 : JUPITER_V1_ROUTES[discriminator];
  const offset = version === "v2" ? v2?.args : data.length - 19;
  if (
    wire.programId !== jupiterProgram.toBase58() ||
    offset < 8 ||
    data.length < offset + 19 ||
    !slots ||
    data.readBigUInt64LE(offset).toString() !== quote.inAmount ||
    data.readBigUInt64LE(offset + 8).toString() !== quote.outAmount ||
    data.readUInt16LE(offset + 16) !== quote.slippageBps ||
    (version === "v2" &&
      (data.length < offset + 26 ||
        data.readUInt32LE(offset + 18) !== 0 ||
        data.readUInt32LE(offset + 22) !== 1)) ||
    data[offset + 18] !== 0
  )
    throw new AtomicZapError("route_unsupported", "instructions");
  const instruction = new TransactionInstruction({
    programId: jupiterProgram,
    data,
    keys: wire.accounts.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
  });
  // The withdrawal's accounts (the token sold, then WSOL) in the slots the
  // program reads them from, as the /order guard checks: the sale from the
  // wallet's account of the token, its SOL into the wallet's WSOL account
  // (each replaced by its isolated account below, the WSOL one checked by
  // the output guard) and no destination override. Anywhere else, they
  // prove nothing about where the output goes.
  const [source, destination] = replacements.map((r) => r.original);
  if (
    replacements.length !== 2 ||
    !jupiterRouteAccountsAllowed(instruction.keys, slots, {
      wallet: user,
      sources: [source],
      destinations: [destination],
    }) ||
    replacements.some(
      (r) =>
        !instruction.keys.some(
          (k) => k.isWritable && k.pubkey.equals(r.original),
        ),
    )
  )
    throw new AtomicZapError("route_unsupported", "instructions");
  return {
    instruction: remap(instruction, replacements),
    offset,
    // The legs' writable accounts besides the two replaced: read on chain
    // before composing (buildAtomicZap), never another account of the
    // wallet's.
    unplaced: unplacedRouteAccounts(instruction.keys, user, [
      source,
      destination,
    ]),
  };
}

// SPL Token validates amount before its self-transfer no-op. On an isolated
// WSOL account this enforces the combined withdrawal + swap floor on-chain.
// https://github.com/solana-program/token/blob/main/program/src/processor.rs
export function atomicOutputGuard(
  account: PublicKey,
  user: PublicKey,
  minimum: bigint,
) {
  if (minimum <= 0n || minimum > 0xffffffffffffffffn)
    throw new AtomicZapError("output_below_minimum", "composition");
  return createTransferInstruction(account, account, user, minimum);
}

/** Lamports of a SOL amount as the store keeps it, or undefined. */
function lamports(sol: string) {
  try {
    return BigInt(toAtomic(sol, 9));
  } catch {
    return undefined;
  }
}

export type AtomicZapRoute = "jupiter" | "meteora";
/** The owner's setting (runtime-config `zapOutSaleRoute`): one route, or
 * "best" (both quoted, the higher minimum first, the other if it fails). */
export type AtomicZapRouteSetting = AtomicZapRoute | "best";
/** The parts of the position's pool client (DLMM SDK) the Meteora route
 * reads: its state, its bin arrays and its quote. */
export type AtomicDlmmPool = Pick<
  DLMM,
  | "pubkey"
  | "lbPair"
  | "tokenX"
  | "tokenY"
  | "binArrayBitmapExtension"
  | "getBinArrayForSwap"
  | "swapQuote"
>;

export type AtomicZapRequest = {
  connection: Connection;
  input: OperationInput;
  wallet: PublicKey;
  dlmmProgram: PublicKey;
  withdrawals: Transaction[];
  inputMint: PublicKey;
  inputTokenProgram?: PublicKey;
  amountAtomic: string;
  nativeAmountAtomic: string;
  preview: ExitPreview;
  tables: AddressLookupTableAccount[];
  tip?: TransactionInstruction;
  tipLamports: number;
  /** The position's pool client: without it the Meteora route is
   * unavailable. */
  pool?: AtomicDlmmPool;
  /** The sale route; the owner's setting when omitted. */
  route?: AtomicZapRouteSetting;
};
export type AtomicZapResult = {
  transaction: Transaction;
  tables: AddressLookupTableAccount[];
  preview: ExitPreview;
  minimumNetSol: string;
  guardLamports: string;
  quoteMs: number;
  /** The route that sold the token in this transaction. */
  route: AtomicZapRoute;
  block?: {
    blockhash: string;
    lastValidBlockHeight: number;
    blockhashReadAt?: string;
  };
  measured?: { unitsConsumed: number; slot: number };
};

/** A route's quote, before its instruction is built. */
type RouteQuote = {
  route: AtomicZapRoute;
  quotedAt: string;
  quoteMs: number;
  outAmount: bigint;
  /** The route's own minimum: its output less the slippage. */
  minimumOut: bigint;
  priceImpactPercent: number;
  /** Builds the leg (instruction, checks, reads). */
  sale: () => Promise<SaleLeg>;
};
/** A route's leg as the Zap program runs it, checked. */
type SaleLeg = {
  ammProgram: PublicKey;
  accounts: AccountMeta[];
  payload: Buffer;
  offset: number;
  tables: AddressLookupTableAccount[];
  rent: number[];
};

export async function quoteDlmmSale(context: {
  connection: Pick<Connection, "getMultipleAccountsInfo">;
  pool: AtomicDlmmPool | undefined;
  dlmmProgram: PublicKey;
  input: OperationInput;
  user: PublicKey;
  inputMint: PublicKey;
  inputTokenProgram: PublicKey;
  amountAtomic: string;
  temporary: readonly PublicKey[];
  readRent: () => Promise<number[]>;
}): Promise<RouteQuote> {
  const { pool, dlmmProgram: program, input, user, inputMint } = context;
  const zapSdk = zapSdkModule();
  if (
    !pool ||
    pool.pubkey.toBase58() !== input.pool ||
    !program.equals(zapSdk.DLMM_PROGRAM_ID) ||
    zapSdk.AMOUNT_IN_DLMM_OFFSET !== DLMM_AMOUNT_IN_OFFSET ||
    dlmmSaleDirection(pool.lbPair, inputMint) === undefined
  )
    throw new AtomicZapError("dlmm_route_unavailable", "eligibility");
  // The token sold is X: it goes down the bins for Y (swapForY), never the
  // SDK helper's fixed direction.
  const swapForY = dlmmSaleDirection(pool.lbPair, inputMint)!;
  const amount = BigInt(context.amountAtomic);
  const quotedAt = new Date().toISOString();
  const started = performance.now();
  const { binArrays, quote } = await atomicRead(
    "dlmm_quote_unavailable",
    "quote",
    async () => {
      // Refreshes the pool's state too (active bin, bitmap extension).
      const binArrays = await pool.getBinArrayForSwap(swapForY, 4);
      return {
        binArrays,
        quote: pool.swapQuote(
          new BN(context.amountAtomic),
          swapForY,
          new BN(input.slippageBps),
          binArrays,
          false,
          1,
        ),
      };
    },
  );
  const quoteMs = Math.round(performance.now() - started);
  const outAmount = BigInt(quote.outAmount.toString());
  // The minimum is the quote's output less the slippage, computed here.
  const minimumOut = (outAmount * BigInt(10000 - input.slippageBps)) / 10000n;
  if (
    BigInt(quote.consumedInAmount.toString()) !== amount ||
    outAmount <= 0n ||
    minimumOut <= 0n ||
    minimumOut > outAmount
  )
    throw new AtomicZapError("dlmm_quote_unavailable", "quote");
  const priceImpactPercent = Number(quote.priceImpact.toString());
  enforceAtomicExitQuote(input, inputMint.toBase58(), context.amountAtomic, {
    minimumOutputAtomic: minimumOut.toString(),
    expectedOutputAtomic: outAmount.toString(),
    priceImpactPercent,
  });
  return {
    route: "meteora",
    quotedAt,
    quoteMs,
    outAmount,
    minimumOut,
    priceImpactPercent,
    sale: async () => {
      const pair: DlmmSalePair = {
        program,
        lbPair: pool.pubkey,
        tokenXMint: pool.lbPair.tokenXMint,
        tokenYMint: pool.lbPair.tokenYMint,
        reserveX: pool.lbPair.reserveX,
        reserveY: pool.lbPair.reserveY,
        oracle: pool.lbPair.oracle,
        tokenXProgram: pool.tokenX.owner,
        tokenYProgram: pool.tokenY.owner,
      };
      const [source, destination] = context.temporary;
      const accounts = dlmmSaleAccounts(pair, {
        user,
        source,
        destination,
        bitmapExtension: pool.binArrayBitmapExtension?.publicKey,
        binArrays: (quote.binArraysPubkey as PublicKey[]).map(
          (key) => new PublicKey(key),
        ),
      });
      const payload = zapSdk.createDlmmSwapPayload(
        new BN(context.amountAtomic),
        new BN(minimumOut.toString()),
        { slices: [] },
      );
      if (
        !dlmmSaleRouteAllowed(accounts, pair, {
          user,
          inputMint,
          inputTokenProgram: context.inputTokenProgram,
          source,
          destination,
          binArrays: binArrays.map((b) => ({
            publicKey: b.publicKey,
            index: b.account.index,
          })),
        }) ||
        !dlmmSalePayloadAllowed(payload, amount, minimumOut)
      )
        throw new AtomicZapError("dlmm_route_unsupported", "instructions");
      const [rent, ownsNothing] = await atomicRead(
        "accounts_unavailable",
        "accounts",
        () =>
          Promise.all([
            context.readRent(),
            noOtherOwnAccounts(
              unplacedRouteAccounts(accounts, user, [source, destination]),
              user.toBase58(),
              context.connection,
            ),
          ]),
      );
      if (!ownsNothing)
        throw new AtomicZapError("dlmm_route_unsupported", "instructions");
      return {
        ammProgram: program,
        accounts,
        payload,
        offset: DLMM_AMOUNT_IN_OFFSET,
        tables: [],
        rent,
      };
    },
  };
}

function zapSdkModule() {
  return createRequire(join(process.cwd(), "package.json"))(
    "@meteora-ag/zap-sdk",
  ) as typeof import("@meteora-ag/zap-sdk");
}

/** The routes tried, in order, for a setting and the routes' quotes:
 * "best" puts the higher minimum first (the pool's on a tie: fewer
 * accounts, no API). */
export function orderAtomicRoutes<
  T extends { minimumOut: bigint; route: AtomicZapRoute },
>(quotes: readonly T[]) {
  return [...quotes].sort((a, b) =>
    a.minimumOut === b.minimumOut
      ? a.route === "meteora"
        ? -1
        : 1
      : a.minimumOut > b.minimumOut
        ? -1
        : 1,
  );
}

export async function buildAtomicZap(
  request: AtomicZapRequest,
): Promise<AtomicZapResult> {
  const { connection: c, input, wallet: user, inputMint, preview } = request;
  // The atomic exit sells this mint in its only transaction: never for a
  // plan that keeps it, whoever asked for it to be built.
  if (keepsMint({ input }, inputMint.toBase58()))
    throw new AtomicZapError("token_kept", "eligibility");
  const inputTokenProgram = request.inputTokenProgram || TOKEN_PROGRAM_ID;
  const inputAccountSize = await atomicInputAccountSize(
    c,
    inputMint,
    inputTokenProgram,
  );
  const quoteAge = Date.now() - Date.parse(preview.quotedAt);
  const token = preview.tokens.find((t) => t.mint === inputMint.toBase58());
  const previewNative = lamports(preview.nativeSol);
  const previewTokenMinimum = lamports(token?.minimumOutputSol ?? "");
  const previewFees = lamports(preview.estimatedNetworkFeeSol);
  if (
    preview.status !== "ready" ||
    preview.scope === "remaining" ||
    preview.wallet !== user.toBase58() ||
    preview.pool !== input.pool ||
    preview.position !== input.position ||
    !Number.isFinite(quoteAge) ||
    quoteAge < 0 ||
    quoteAge > 30000 ||
    !token ||
    token.status !== "ready" ||
    previewNative === undefined ||
    previewTokenMinimum === undefined ||
    previewFees === undefined ||
    !/^\d+$/.test(request.amountAtomic) ||
    BigInt(request.amountAtomic) <= 0n ||
    !/^\d+$/.test(request.nativeAmountAtomic)
  )
    throw new AtomicZapError("preview_unavailable", "eligibility");
  const seeds = [0, 1].map((i) =>
    createHash("sha256")
      .update(`${randomUUID()}:${i}`)
      .digest("hex")
      .slice(0, 24),
  );
  const programs = [inputTokenProgram, TOKEN_PROGRAM_ID];
  const sizes = [inputAccountSize, ACCOUNT_SIZE];
  const temporary = await Promise.all(
    seeds.map((seed, i) => PublicKey.createWithSeed(user, seed, programs[i])),
  );
  const replacements = [inputMint, NATIVE_MINT].map((mint, i) => ({
    original: getAssociatedTokenAddressSync(mint, user, false, programs[i]),
    temporary: temporary[i],
  }));
  const readRent = () => Promise.all(sizes.map((size) => accountRent(c, size)));
  const quoteJupiter = () =>
    quoteJupiterSale(request, user, replacements, readRent);
  const quoteMeteora = () =>
    quoteDlmmSale({
      connection: c,
      pool: request.pool,
      dlmmProgram: request.dlmmProgram,
      input,
      user,
      inputMint,
      inputTokenProgram,
      amountAtomic: request.amountAtomic,
      temporary,
      readRent,
    });
  const compose = async (quote: RouteQuote) =>
    composeAtomicZap(
      request,
      {
        inputTokenProgram,
        token,
        previewNative,
        previewTokenMinimum,
        previewFees,
      },
      { seeds, programs, sizes, temporary, replacements },
      quote,
      await quote.sale(),
    );
  const setting = request.route ?? zapOutSaleRoute();
  if (setting === "jupiter") return compose(await quoteJupiter());
  if (setting === "meteora") return compose(await quoteMeteora());
  // "best": both quoted at once; the higher minimum composed first, the
  // other if that one fails (its leg, its reads or its simulation), then
  // the exit by steps. With neither quoted, Jupiter's reason (the route
  // the other settings know). Each route's failure is logged here with its
  // route and what came after it (the other route, or the steps), so a
  // fallback is never silent; but the error thrown, which the caller logs
  // and records, and a pool that cannot sell this token for SOL at all
  // (expected under "best").
  const rejected = (route: AtomicZapRoute, error: unknown, next: string) =>
    logDiscardedError(
      "atomic-zap",
      error instanceof AtomicZapError ? (error.cause ?? error) : error,
      {
        route,
        code: error instanceof AtomicZapError ? error.code : undefined,
        stage: error instanceof AtomicZapError ? error.stage : undefined,
        next,
        position: input.position,
      },
    );
  const [jupiter, meteora] = await Promise.allSettled([
    quoteJupiter(),
    quoteMeteora(),
  ]);
  const quoted = orderAtomicRoutes(
    [jupiter, meteora].flatMap((r) =>
      r.status === "fulfilled" ? [r.value] : [],
    ),
  );
  if (jupiter.status === "rejected" && quoted.length)
    rejected("jupiter", jupiter.reason, quoted[0].route);
  const unpaired =
    !request.pool?.lbPair ||
    dlmmSaleDirection(request.pool.lbPair, inputMint) === undefined;
  if (
    meteora.status === "rejected" &&
    !(
      unpaired &&
      meteora.reason instanceof AtomicZapError &&
      meteora.reason.code === "dlmm_route_unavailable"
    )
  )
    rejected("meteora", meteora.reason, quoted[0]?.route ?? "steps");
  if (!quoted.length) throw (jupiter as PromiseRejectedResult).reason;
  // Logged once the outcome is known: with every route failed, the first
  // failure is the one thrown.
  const failed: { route: AtomicZapRoute; error: unknown; next: string }[] = [];
  for (const [index, quote] of quoted.entries()) {
    try {
      const result = await compose(quote);
      for (const f of failed) rejected(f.route, f.error, f.next);
      return result;
    } catch (error) {
      failed.push({
        route: quote.route,
        error,
        next: quoted[index + 1]?.route ?? "steps",
      });
    }
  }
  for (const f of failed.slice(1)) rejected(f.route, f.error, f.next);
  throw failed[0].error;
}

/** The Jupiter route's quote and leg (v1 or v2, single leg, direct
 * routes): its instruction checked by isolatedJupiterInstruction, its legs'
 * other writable accounts read on chain. */
async function quoteJupiterSale(
  request: AtomicZapRequest,
  user: PublicKey,
  replacements: Replacement[],
  readRent: () => Promise<number[]>,
): Promise<RouteQuote> {
  const { connection: c, input, inputMint } = request;
  const key = runtimeSettings().jupiterApiKey;
  if (!key) throw new AtomicZapError("jupiter_configuration", "quote");
  const env = serverEnv();
  const base = env.JUPITER_API_URL;
  const v2 = env.BINPILOT_ATOMIC_JUPITER === "v2";
  const query = new URLSearchParams({
    inputMint: inputMint.toBase58(),
    outputMint: NATIVE_MINT.toBase58(),
    amount: request.amountAtomic,
    slippageBps: String(input.slippageBps),
    ...(v2
      ? {
          taker: user.toBase58(),
          dynamicSwap: "false",
          wrapAndUnwrapSol: "false",
          // Leave room for the withdrawal, seeds and guard. The composed packet
          // is still serialized and simulated against the real size limit.
          maxBytes: "800",
        }
      : {
          swapMode: "ExactIn",
          onlyDirectRoutes: "true",
          restrictIntermediateTokens: "true",
        }),
    maxAccounts: "32",
  });
  const quotedAt = new Date().toISOString();
  const quoteStarted = performance.now();
  let built: SwapInstructions | undefined;
  const quote: Quote = await atomicRead(
    "quote_unavailable",
    "quote",
    async () => {
      const response = await jupiterFetch(
        `${base}/swap/${v2 ? "v2/build" : "v1/quote"}?${query}`,
        {
          headers: { "x-api-key": key },
          signal: AbortSignal.timeout(JUPITER_REQUEST_MS),
        },
        { origin: "atomic-exit" },
      );
      assertJupiterResponse(response, "quote_unavailable", "quote");
      if (!v2) return response.json();
      const body = await response.json();
      const lookup = body?.addressesByLookupTableAddress ?? {};
      const step = body?.routePlan?.[0]?.swapInfo;
      if (
        !body?.swapInstruction ||
        body.tipInstruction != null ||
        typeof lookup !== "object" ||
        Array.isArray(lookup) ||
        !Array.isArray(body.routePlan) ||
        !step ||
        step.inputMint !== inputMint.toBase58() ||
        step.outputMint !== NATIVE_MINT.toBase58() ||
        step.ammKey === "DynamicSwap11111111111111111111111111111112" ||
        step.candidateSwaps != null ||
        body.routePlan[0].candidateSwaps != null ||
        (!body.priceImpactPct && body.priceImpactPct !== 0)
      )
        throw new AtomicZapError("quote_incompatible", "quote");
      // ALT contents and compute-budget instructions from the service are
      // never trusted. Load the tables from our own RPC and price locally.
      built = { ...body, addressLookupTableAddresses: Object.keys(lookup) };
      return { ...body, swapMode: body.swapMode ?? "ExactIn" };
    },
  );
  const quoteMs = Math.round(performance.now() - quoteStarted);
  await atomicRead("quote_incompatible", "quote", async () =>
    validateAtomicQuote(
      quote,
      inputMint.toBase58(),
      request.amountAtomic,
      input,
    ),
  );
  // Its own deadline, started when the leg is built: under "Melhor cotação"
  // that may be after the other route's leg failed, seconds after this quote
  // (whose age still bounds the transaction: its 30 s expiry counts from
  // `quotedAt`, never from here).
  const sale = async (): Promise<SaleLeg> => {
    const swap: SwapInstructions =
      built ??
      (await atomicRead(
        "instructions_unavailable",
        "instructions",
        async () => {
          const swapResponse = await jupiterFetch(
            `${base}/swap/v1/swap-instructions`,
            {
              method: "POST",
              headers: { "x-api-key": key, "Content-Type": "application/json" },
              signal: AbortSignal.timeout(JUPITER_REQUEST_MS),
              body: JSON.stringify({
                userPublicKey: user.toBase58(),
                quoteResponse: quote,
                wrapAndUnwrapSol: false,
                useSharedAccounts: false,
                skipUserAccountsRpcCalls: true,
                dynamicComputeUnitLimit: false,
              }),
            },
            { origin: "atomic-exit" },
          );
          assertJupiterResponse(
            swapResponse,
            "instructions_unavailable",
            "instructions",
          );
          return swapResponse.json();
        },
      ));
    if (
      swap.otherInstructions?.length ||
      (swap.addressLookupTableAddresses?.length || 0) > 8
    )
      throw new AtomicZapError("route_unsupported", "instructions");
    for (const wire of swap.setupInstructions || []) {
      if (
        wire.programId !== ASSOCIATED_TOKEN_PROGRAM_ID.toBase58() ||
        !replacements.some(
          (r) => r.original.toBase58() === wire.accounts[1]?.pubkey,
        )
      )
        throw new AtomicZapError("route_unsupported", "instructions");
    }
    if (swap.cleanupInstruction) {
      const cleanup = swap.cleanupInstruction;
      if (
        cleanup.programId !== TOKEN_PROGRAM_ID.toBase58() ||
        Buffer.from(cleanup.data, "base64")[0] !== 9 ||
        cleanup.accounts[0]?.pubkey !== replacements[1].original.toBase58()
      )
        throw new AtomicZapError("route_unsupported", "instructions");
    }
    const mapped = isolatedJupiterInstruction(
      swap.swapInstruction,
      quote,
      user,
      replacements,
      v2 ? "v2" : "v1",
    );
    const [rent, routeTables, legsOwnNothing] = await atomicRead(
      "accounts_unavailable",
      "accounts",
      () =>
        Promise.all([
          readRent(),
          Promise.all(
            (swap.addressLookupTableAddresses || []).map((address) =>
              lookupTable(c, new PublicKey(address)),
            ),
          ),
          noOtherOwnAccounts(mapped.unplaced, user.toBase58(), c),
        ]),
    );
    // The wallet signs every leg: none may write another of its token
    // accounts (the sale is isolated to the two replaced ones).
    if (!legsOwnNothing)
      throw new AtomicZapError("route_unsupported", "instructions");
    return {
      ammProgram: jupiterProgram,
      accounts: mapped.instruction.keys,
      payload: mapped.instruction.data,
      offset: mapped.offset,
      tables: routeTables,
      rent,
    };
  };
  return {
    route: "jupiter",
    quotedAt,
    quoteMs,
    outAmount: BigInt(quote.outAmount),
    minimumOut: BigInt(quote.otherAmountThreshold),
    priceImpactPercent: Number(quote.priceImpactPct) * 100,
    sale,
  };
}

/** One route's leg in the atomic transaction: the isolated accounts, the
 * withdrawal into them, the Zap program's sale, the output guard and the
 * closes, then the whole transaction simulated. The same for every route. */
async function composeAtomicZap(
  request: AtomicZapRequest,
  read: {
    inputTokenProgram: PublicKey;
    token: ExitPreview["tokens"][number];
    previewNative: bigint;
    previewTokenMinimum: bigint;
    previewFees: bigint;
  },
  isolated: {
    seeds: string[];
    programs: PublicKey[];
    sizes: number[];
    temporary: PublicKey[];
    replacements: Replacement[];
  },
  quote: RouteQuote,
  leg: SaleLeg,
): Promise<AtomicZapResult> {
  const { connection: c, input, wallet: user, inputMint, preview } = request;
  const {
    inputTokenProgram,
    token,
    previewNative,
    previewTokenMinimum,
    previewFees,
  } = read;
  const { seeds, programs, sizes, temporary, replacements } = isolated;
  const rent = leg.rent;
  const tables = [
    ...new Map(
      [...request.tables, ...leg.tables].map((t) => [t.key.toBase58(), t]),
    ).values(),
  ];
  const feeReserve = BigInt(
    5000 + input.priorityFeeLamports + request.tipLamports,
  );
  const gross = BigInt(request.nativeAmountAtomic) + quote.minimumOut;
  const available = gross > feeReserve ? gross - feeReserve : 0n;
  const minimum =
    input.zapMinOutputSol === undefined
      ? available
      : BigInt(toAtomic(input.zapMinOutputSol, 9));
  // Without the owner's own floor the guard is this route's quote. The exit
  // preview is no floor for it (another route, /order with every route,
  // quoted up to 30 s before; the exit by steps sells at its own fresh
  // quotes), only a sanity bound against a made-up quote: the sale's part
  // of this minimum may sit up to its slippage under the preview's (the
  // native SOL is withdrawn, never sold, so no slippage of it), less the
  // difference of the two fee reserves, never far below.
  const feeDifference =
    previewFees > feeReserve
      ? previewFees - feeReserve
      : feeReserve - previewFees;
  const sanity =
    previewNative +
    (previewTokenMinimum * BigInt(10000 - input.slippageBps)) / 10000n -
    previewFees -
    feeDifference;
  if (
    minimum <= 0n ||
    minimum > available ||
    (input.zapMinOutputSol === undefined && minimum < sanity)
  )
    throw new AtomicZapError("output_below_minimum", "composition");
  const setup = temporary.flatMap((address, i) => [
    SystemProgram.createAccountWithSeed({
      fromPubkey: user,
      basePubkey: user,
      seed: seeds[i],
      newAccountPubkey: address,
      lamports: rent[i],
      space: sizes[i],
      programId: programs[i],
    }),
    createInitializeAccount3Instruction(
      address,
      i === 0 ? inputMint : NATIVE_MINT,
      user,
      programs[i],
    ),
  ]);
  // Generic builder avoids the SDK convenience method's catch=>zero balance.
  // The quoted amount caps the sale. A changed composition cannot increase the
  // approved swap size: closing the nonnative account rejects any leftovers.
  const { Zap } = zapSdkModule();
  const zap = await new Zap(c).zapOut({
    userTokenInAccount: temporary[0],
    ammProgram: leg.ammProgram,
    remainingAccounts: leg.accounts,
    preInstructions: [],
    postInstructions: [],
    zapOutParams: {
      percentage: 100,
      offsetAmountIn: leg.offset,
      preUserTokenBalance: new BN(0),
      maxSwapAmount: new BN(request.amountAtomic),
      payloadData: leg.payload,
    },
  });
  if (zap.instructions.length !== 1 || zap.addressLookupTableAccounts.length)
    throw new AtomicZapError("route_unsupported", "instructions");
  const transaction = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
    ...setup,
    ...isolateWithdrawal(
      request.withdrawals,
      request.dlmmProgram,
      replacements,
    ),
    ...zap.instructions,
    atomicOutputGuard(temporary[1], user, minimum + feeReserve),
    createCloseAccountInstruction(
      temporary[0],
      user,
      user,
      [],
      inputTokenProgram,
    ),
    createCloseAccountInstruction(temporary[1], user, user),
  );
  const candidate = new Transaction().add(
    ...transaction.instructions,
    ...(request.tip ? [request.tip] : []),
  );
  const blockhashReadAt = new Date().toISOString();
  const block = await atomicRead("accounts_unavailable", "accounts", () =>
    c.getLatestBlockhash("confirmed"),
  );
  const encoded = compileAtomicZap(candidate, user, block.blockhash, tables);
  const simulated = await atomicRead("simulation_failed", "simulation", () =>
    c.simulateTransaction(encoded, {
      commitment: "confirmed",
      sigVerify: false,
    }),
  );
  if (simulated.value.err || !simulated.value.unitsConsumed) {
    noteSimulationRefusal("atomic-exit", simulated.value, {
      slot: simulated.context?.slot,
    });
    throw new AtomicZapError("simulation_failed", "simulation");
  }
  if (simulated.value.unitsConsumed > 1270000)
    throw new AtomicZapError("compute_limit", "simulation");
  const toSol = (n: bigint) => new Decimal(n.toString()).div(1e9).toFixed();
  const updated: ExitPreview = {
    ...structuredClone(preview),
    quotedAt: quote.quotedAt,
    atomicRoute: quote.route,
    nativeSol: toSol(BigInt(request.nativeAmountAtomic)),
    expectedOutputSol: toSol(
      BigInt(request.nativeAmountAtomic) + quote.outAmount - feeReserve,
    ),
    minimumOutputSol: toSol(available),
    estimatedNetworkFeeSol: toSol(feeReserve),
    tokens: [
      {
        mint: NATIVE_MINT.toBase58(),
        symbol: "SOL",
        amountAtomic: request.nativeAmountAtomic,
        decimals: 9,
        status: "native",
        minimumOutputSol: toSol(BigInt(request.nativeAmountAtomic)),
        expectedOutputSol: toSol(BigInt(request.nativeAmountAtomic)),
      },
      {
        ...token,
        amountAtomic: request.amountAtomic,
        status: "ready",
        minimumOutputSol: toSol(quote.minimumOut),
        expectedOutputSol: toSol(quote.outAmount),
        priceImpactPercent: quote.priceImpactPercent,
      },
    ],
  };
  return {
    transaction,
    tables,
    preview: updated,
    minimumNetSol: toSol(minimum),
    guardLamports: (minimum + feeReserve).toString(),
    quoteMs: quote.quoteMs,
    route: quote.route,
    // Reused by final preparation: one blockhash read and one measurement
    // of these exact instructions instead of repeating both.
    block: { ...block, blockhashReadAt },
    measured: {
      unitsConsumed: simulated.value.unitsConsumed,
      slot: simulated.context.slot,
    },
  };
}
