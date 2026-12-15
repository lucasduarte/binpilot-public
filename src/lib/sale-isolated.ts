import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccount3Instruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { compileTransaction } from "./transaction-codec";
import {
  PROTECTIVE_DOUBT_CEILING_BPS,
  PROTECTIVE_SEND_INTERVAL_MS,
} from "./protective-sale";
import { MAX_BUILD_TIP_LAMPORTS } from "./jupiter-build-guard";
import { jupiterTipAccounts } from "./transaction-delivery";
import type { IsolatedTx } from "./types";

export type SaleIsolatedConfig = {
  on: boolean;
  /** Attempts in the air at once. */
  maxInFlight: number;
  /** Between two attempts. */
  intervalMs: number;
  /** Below this estimated value the fixed tip is not worth it. */
  minSol: number;
};
export const SALE_ISOLATED_MAX_IN_FLIGHT = 3;
/** tx.jup.ag asks for exactly this much inside the transaction; it is paid
 * only by the sale that enters a block. */
export const SALE_ISOLATED_TIP_LAMPORTS = MAX_BUILD_TIP_LAMPORTS;
export const SALE_ISOLATED_TIPS_LAMPORTS = 2 * SALE_ISOLATED_TIP_LAMPORTS;
/** The tips are at most 1% of what the sale brings: the first step of the
 * ladder itself tolerates 1%, and tips above that cost more than the
 * slippage the faster sale is meant to save. */
export const SALE_ISOLATED_MIN_SOL = 0.2;
/** Sales in a row accepted for sending that expired with nothing entering
 * a block: one whole set in the air (each went out by tx.jup.ag and by our
 * own node and had about a minute). The channel is not delivering, which
 * no wider slippage fixes: the ordinary path (/order + /execute, another
 * channel) takes over, with its own eleven minutes of patience ahead. */
export const SALE_ISOLATED_EXPIRED_SALES = 3;
/** The whole isolated path, from its start: the patience the ordinary sale
 * has for failures that are not the market (one minute fast, ten slow).
 * Past it the sale pauses and the owner is told, whatever it was doing. */
export const SALE_ISOLATED_MAX_MS = 11 * 60_000;
/** Closings in a row that did not confirm before the owner is told the
 * temporary account is still open; from then on one is tried every
 * SALE_ISOLATED_CLOSE_RETRY_MS (each costs a fee only when it enters). */
export const SALE_ISOLATED_CLOSE_FAILURES = 3;
/** How long the network may give no verdict about the sale (answers from a
 * bank older than the finalized height they are compared with, or without
 * their slot) before it stops for the owner. A healthy node gives one
 * every proof (about 1.5 s) and finality is some 13 s behind: 45 s is
 * thirty proofs and three finality windows with not one usable answer,
 * which is the provider and not jitter; and it is well inside the 76 s
 * the first fall to the ordinary path takes, so the owner is told before
 * the sale would have moved on. */
export const SALE_ISOLATED_NO_VERDICT_MS = 45_000;
/** Sales in a row that entered a block and failed there for a reason that
 * is not the price: the simulation passed and the chain refused, three
 * times, each paying its fee. The route as /build makes it is not working
 * for this token: the ordinary path (another builder) takes over. */
export const SALE_ISOLATED_CHAIN_FAILURES = 3;
export const SALE_ISOLATED_CLOSE_RETRY_MS = 5 * 60_000;
/** A closing refused in its simulation counts as one that did not confirm
 * at most once per this long (and once per bank the node answers from):
 * about the time a closing that was sent takes to be proven expired, so
 * refusals of every cycle, or of a node behind, are not three failures in
 * seconds. */
export const SALE_ISOLATED_CLOSE_REFUSAL_MS = 60_000;
/** Attempts in a row that produced nothing for a reason that is not the
 * market (Jupiter's /build down, an answer the guard refuses, a simulation
 * that fails), or sends in a row tx.jup.ag refused: the sale goes back to
 * the ordinary path. */
export const SALE_ISOLATED_PROVIDER_FAILURES = 3;
/** Ended transactions a token keeps on record besides the ones in the air. */
export const SALE_ISOLATED_TXS_KEPT = 60;
/** Said when a protective exit triggers with the switch on: the tip is a
 * cost the owner knows of before it is paid. */
export const SALE_ISOLATED_NOTICE = `Venda isolada ligada: até ${SALE_ISOLATED_MAX_IN_FLIGHT} tentativas de venda no ar, cada uma com a sua cotação. Gorjetas de envio: ${SALE_ISOLATED_TIP_LAMPORTS / 1e9} SOL na criação da conta temporária (paga quando ela entra no bloco, mesmo que depois nada seja vendido por este caminho) e ${SALE_ISOLATED_TIP_LAMPORTS / 1e9} SOL na venda que entrar; se a devolução dos tokens precisar ser repetida, mais ${SALE_ISOLATED_TIP_LAMPORTS / 1e9} SOL. Mais as taxas de rede. Venda estimada abaixo de ${SALE_ISOLATED_MIN_SOL} SOL segue pelo caminho comum, sem gorjeta.`;
export function saleIsolated(
  env: Record<string, string | undefined> = process.env,
): SaleIsolatedConfig {
  return {
    // Only the exact word turns it on.
    on: env.SALE_ISOLATED === "true",
    maxInFlight: SALE_ISOLATED_MAX_IN_FLIGHT,
    intervalMs: PROTECTIVE_SEND_INTERVAL_MS,
    minSol: SALE_ISOLATED_MIN_SOL,
  };
}

export {
  hasIsolatedOpen,
  isolatedBusy,
  isolatedOpen,
  liveTxs,
} from "./sale-isolated-state";

/** One temporary account per operation and mint: two positions of the same
 * token leaving together never share one, and the address can be derived
 * again from the record alone. */
export function isolatedSeed(operationId: string, mint: string) {
  return createHash("sha256")
    .update(`binpilot:isolated-sale:${operationId}:${mint}`)
    .digest("hex")
    .slice(0, 32);
}
export async function isolatedAddress(
  wallet: string,
  operationId: string,
  mint: string,
) {
  const seed = isolatedSeed(operationId, mint);
  return {
    seed,
    account: await PublicKey.createWithSeed(
      new PublicKey(wallet),
      seed,
      TOKEN_PROGRAM_ID,
    ),
  };
}
/** The wallet's ordinary account of an SPL Token mint. */
export const ordinaryAccount = (wallet: string, mint: string) =>
  getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(wallet),
    true,
    TOKEN_PROGRAM_ID,
  );

/** Ladder step of the next attempt. With nothing in the air it is the step
 * the market has proven (`rung`). With attempts in the air it is one above
 * the highest of them without waiting for their result, but only up to
 * PROTECTIVE_DOUBT_CEILING_BPS (15%): tx.jup.ag does not promise protection
 * against a sandwich, the loosest attempt in the air is the exposure, and
 * the steps above sign with almost none. Those are reached by proof that
 * the market refused the ones below, as in the serial sale. Never past the
 * ladder's last step (the rule's ceiling). */
export function parallelRung(
  ladder: number[],
  rung: number,
  live: Pick<IsolatedTx, "rung">[],
) {
  const last = ladder.length - 1;
  const base = Math.min(Math.max(0, rung), last);
  if (!live.length) return base;
  let blind = -1;
  ladder.forEach((bps, index) => {
    if (bps <= PROTECTIVE_DOUBT_CEILING_BPS) blind = index;
  });
  const next = Math.max(...live.map((tx) => tx.rung ?? 0)) + 1;
  return Math.min(Math.max(base, next), Math.max(base, blind), last);
}

const priorityPrice = (lamports: number, units: number) =>
  BigInt(Math.max(0, Math.floor((lamports * 1_000_000) / units)));
const FUND_UNITS = 40_000;
const CLOSE_UNITS = 60_000;
/** The tip tx.jup.ag asks for, to one of its accounts (which one is
 * derived from the temporary account, so the same transaction is always
 * built the same way). */
function tipInstruction(wallet: PublicKey, account: PublicKey) {
  return SystemProgram.transfer({
    fromPubkey: wallet,
    toPubkey: new PublicKey(
      jupiterTipAccounts[account.toBuffer()[0] % jupiterTipAccounts.length],
    ),
    lamports: SALE_ISOLATED_TIP_LAMPORTS,
  });
}
/** Creates the temporary account and moves exactly `amount` into it, in one
 * transaction: the account cannot be created twice, so the tokens cannot be
 * moved twice. */
export function fundInstructions(input: {
  wallet: string;
  mint: string;
  decimals: number;
  account: string;
  seed: string;
  amount: bigint;
  rentLamports: number;
  priorityFeeLamports: number;
  /** Goes by tx.jup.ag too: its tip is the last instruction. */
  tip: boolean;
}) {
  const wallet = new PublicKey(input.wallet);
  const mint = new PublicKey(input.mint);
  const account = new PublicKey(input.account);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: FUND_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({
      // The whole approved fee: these are small and must enter a block.
      microLamports: priorityPrice(input.priorityFeeLamports, FUND_UNITS),
    }),
    SystemProgram.createAccountWithSeed({
      fromPubkey: wallet,
      basePubkey: wallet,
      seed: input.seed,
      newAccountPubkey: account,
      lamports: input.rentLamports,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccount3Instruction(account, mint, wallet),
    createTransferCheckedInstruction(
      ordinaryAccount(input.wallet, input.mint),
      mint,
      account,
      wallet,
      input.amount,
      input.decimals,
    ),
    ...(input.tip ? [tipInstruction(wallet, account)] : []),
  ];
}
/** Closes the temporary account, rent back to the wallet; with `returns`,
 * that amount goes back to the wallet's own account first. A close alone
 * only succeeds on an empty account, and a return only while the tokens are
 * still there: whichever of this and a sale enters a block first, the other
 * fails. */
export function closeInstructions(input: {
  wallet: string;
  mint: string;
  decimals: number;
  account: string;
  returns: bigint;
  priorityFeeLamports: number;
  tip: boolean;
}) {
  const wallet = new PublicKey(input.wallet);
  const mint = new PublicKey(input.mint);
  const account = new PublicKey(input.account);
  const ordinary = ordinaryAccount(input.wallet, input.mint);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CLOSE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({
      // The whole approved fee: these are small and must enter a block.
      microLamports: priorityPrice(input.priorityFeeLamports, CLOSE_UNITS),
    }),
    ...(input.returns > 0n
      ? [
          createAssociatedTokenAccountIdempotentInstruction(
            wallet,
            ordinary,
            wallet,
            mint,
          ),
          createTransferCheckedInstruction(
            account,
            mint,
            ordinary,
            wallet,
            input.returns,
            input.decimals,
          ),
        ]
      : []),
    createCloseAccountInstruction(account, wallet, wallet),
    ...(input.tip ? [tipInstruction(wallet, account)] : []),
  ];
}

/** Jupiter's answer cannot be used (a provider failure, never a verdict
 * about the price). */
export class BuildUnusable extends Error {}
type Wire = {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
};
export type ParsedBuild = {
  outAmount: bigint;
  minimumOut: bigint;
  slippageBps: number;
  priceImpactPercent: number;
  route: string;
  /** Jupiter's suggested compute-unit price (micro-lamports), if any. */
  unitPrice?: bigint;
  setup: TransactionInstruction[];
  swap: TransactionInstruction;
  cleanup?: TransactionInstruction;
  tip: TransactionInstruction;
  tables: string[];
};
function instruction(raw: unknown): TransactionInstruction {
  const wire = raw as Wire;
  if (
    !wire ||
    typeof wire.programId !== "string" ||
    typeof wire.data !== "string" ||
    !Array.isArray(wire.accounts) ||
    wire.accounts.length > 255 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(wire.data)
  )
    throw new BuildUnusable("Instrução inválida na resposta da Jupiter.");
  try {
    return new TransactionInstruction({
      programId: new PublicKey(wire.programId),
      data: Buffer.from(wire.data, "base64"),
      keys: wire.accounts.map((key) => {
        if (
          typeof key?.pubkey !== "string" ||
          typeof key.isSigner !== "boolean" ||
          typeof key.isWritable !== "boolean"
        )
          throw new Error("account");
        return {
          pubkey: new PublicKey(key.pubkey),
          isSigner: key.isSigner,
          isWritable: key.isWritable,
        };
      }),
    });
  } catch {
    throw new BuildUnusable("Instrução inválida na resposta da Jupiter.");
  }
}
/** Reads a `/swap/v2/build` answer for the sale of `amount` of `mint` to
 * SOL. Everything is checked against what was asked; nothing here is
 * trusted for the signature (the guard reads the compiled bytes). */
export function parseBuild(
  raw: unknown,
  expect: { mint: string; amount: bigint; slippageBps: number },
): ParsedBuild {
  const body = raw as Record<string, unknown> | null;
  const digits = (value: unknown) =>
    (typeof value === "string" || typeof value === "number") &&
    /^\d+$/.test(String(value))
      ? BigInt(String(value))
      : undefined;
  const outAmount = digits(body?.outAmount);
  const minimumOut = digits(body?.otherAmountThreshold);
  const slippageBps = Number(body?.slippageBps);
  if (
    !body ||
    body.inputMint !== expect.mint ||
    body.outputMint !== NATIVE_MINT.toBase58() ||
    digits(body.inAmount) !== expect.amount ||
    (body.swapMode !== undefined && body.swapMode !== "ExactIn") ||
    outAmount === undefined ||
    minimumOut === undefined ||
    minimumOut <= 0n ||
    minimumOut > outAmount ||
    !Number.isSafeInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > expect.slippageBps
  )
    throw new BuildUnusable(
      "A resposta da Jupiter diverge do token, da quantidade ou da slippage pedidos.",
    );
  const list = (value: unknown) =>
    value === undefined || value === null
      ? []
      : Array.isArray(value)
        ? value
        : (() => {
            throw new BuildUnusable("Resposta da Jupiter em formato inválido.");
          })();
  if (list(body.otherInstructions).length)
    throw new BuildUnusable("A Jupiter devolveu instruções não previstas.");
  if (!body.swapInstruction || !body.tipInstruction)
    throw new BuildUnusable("A Jupiter não devolveu o swap com a gorjeta.");
  let unitPrice: bigint | undefined;
  for (const ix of list(body.computeBudgetInstructions).map(instruction)) {
    const data = Buffer.from(ix.data);
    if (
      ix.programId.equals(ComputeBudgetProgram.programId) &&
      data[0] === 3 &&
      data.length === 9
    )
      unitPrice = data.readBigUInt64LE(1);
  }
  const tables = body.addressesByLookupTableAddress;
  if (tables !== undefined && tables !== null && typeof tables !== "object")
    throw new BuildUnusable("Resposta da Jupiter em formato inválido.");
  const impact = Number(body.priceImpactPct) * 100;
  const route = list(body.routePlan)
    .map((step) =>
      String(
        (step as { swapInfo?: { label?: unknown } })?.swapInfo?.label ?? "?",
      ),
    )
    .join(" > ")
    .slice(0, 120);
  return {
    outAmount,
    minimumOut,
    slippageBps,
    priceImpactPercent: impact,
    route,
    unitPrice,
    setup: list(body.setupInstructions).map(instruction),
    swap: instruction(body.swapInstruction),
    ...(body.cleanupInstruction
      ? { cleanup: instruction(body.cleanupInstruction) }
      : {}),
    tip: instruction(body.tipInstruction),
    tables: Object.keys((tables as object | null) ?? {}),
  };
}

/** The sale's instructions with the source of the swap replaced: every
 * occurrence of the wallet's ordinary account of the mint in the swap
 * instruction (one or three, by route) becomes the temporary account. The
 * tip goes last, where the receipt reader looks for it. `units` and
 * `maxPriorityLamports` set the compute budget: Jupiter's price when it
 * fits the cap, else the cap. */
export function saleInstructions(
  build: ParsedBuild,
  input: {
    wallet: string;
    mint: string;
    account: string;
    units: number;
    maxPriorityLamports: number;
  },
) {
  const ordinary = ordinaryAccount(input.wallet, input.mint);
  const account = new PublicKey(input.account);
  let replaced = 0;
  const swap = new TransactionInstruction({
    programId: build.swap.programId,
    data: Buffer.from(build.swap.data),
    keys: build.swap.keys.map((key) => {
      if (!key.pubkey.equals(ordinary)) return key;
      replaced++;
      return { ...key, pubkey: account };
    }),
  });
  if (!replaced)
    throw new BuildUnusable(
      "O swap da Jupiter não usa a conta do token da carteira como origem.",
    );
  const cap = priorityPrice(input.maxPriorityLamports, input.units);
  const price =
    build.unitPrice !== undefined && build.unitPrice < cap
      ? build.unitPrice
      : cap;
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: input.units }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
    ...build.setup,
    swap,
    ...(build.cleanup ? [build.cleanup] : []),
    build.tip,
  ];
}
export function compileIsolated(
  instructions: TransactionInstruction[],
  wallet: string,
  blockhash: string,
  tables: AddressLookupTableAccount[] = [],
) {
  const tx = compileTransaction(
    new Transaction().add(...instructions),
    new PublicKey(wallet),
    blockhash,
    tables,
  );
  const bytes = tx.serialize();
  if (bytes.length > 1232)
    throw new BuildUnusable("A venda não cabe em uma transação.");
  return { tx, encoded: Buffer.from(bytes).toString("base64") };
}

/** Amount of a token account's data (SPL layout: amount at 64). */
export function tokenAmount(data: Uint8Array | Buffer | null | undefined) {
  if (!data || data.length < 72) return undefined;
  return Buffer.from(data).readBigUInt64LE(64);
}
/** Rent an own account of another mint may lock (165 bytes costs
 * 2,039,280; a Token-2022 account with extensions a little more). */
export const OWN_ACCOUNT_RENT_BOUND = 3_000_000n;
/** The simulation of the sale, read as proof before anything is signed:
 * the wallet's ordinary account of the token does not change, the temporary
 * one loses exactly the amount, and the wallet ends with at least the
 * quote's minimum less tip, fees and the rent of new own accounts. Returns
 * why not, or undefined when it holds. */
export function simulationDisproves(
  before: { wallet: bigint; ordinary: bigint; isolated: bigint },
  after: {
    wallet?: bigint;
    ordinary?: bigint;
    isolated?: bigint;
  },
  expect: {
    amount: bigint;
    minimumOut: bigint;
    tipLamports: bigint;
    feeLamports: bigint;
    extraAccounts: number;
  },
) {
  if (
    after.wallet === undefined ||
    after.ordinary === undefined ||
    after.isolated === undefined
  )
    return "a simulação não devolveu as contas conferidas";
  if (after.ordinary !== before.ordinary)
    return "a conta normal do token mudou na simulação";
  if (after.isolated !== before.isolated - expect.amount)
    return "a conta temporária não perdeu exatamente a quantidade vendida";
  const costs =
    expect.tipLamports +
    expect.feeLamports +
    OWN_ACCOUNT_RENT_BOUND * BigInt(expect.extraAccounts);
  if (after.wallet - before.wallet < expect.minimumOut - costs)
    return "a carteira receberia menos que o mínimo da cotação";
  return undefined;
}
