import { randomUUID } from "node:crypto";
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import BN from "bn.js";
import type DlmmClient from "@meteora-ag/dlmm";
import { logDiscardedError } from "./diagnostic-log";
import { burnHeldMints, type HeldMints } from "./dust-burn-io";
import { KeepListUnreadableError, readSellKeepList } from "./keep-list";
import {
  assertLimitPlaceTransaction,
  assertLimitRedeemTransaction,
  binArrayAddress,
  type LimitPlaceLimits,
  type LimitRedeemLimits,
} from "./limit-order-guard";
import { accountRent, type RentReader } from "./account-rent";
import {
  ladderBinArrays,
  ladderPremiums,
  ladderSpanBinArrays,
  ladderProceedsAtomic,
  limitOrderIntentOf,
  limitSaleLadder,
  limitSaleTargetsFor,
  LIMIT_SALE_SHARES,
  LIMIT_SALE_TARGETS,
  LIMIT_SALE_TTL_MS,
  orderRentLamports,
  orderBytes,
  type LimitOrderPlace,
  type LimitOrderRedeem,
  type LimitSaleSide,
} from "./limit-sale";
import {
  network,
  poolClient,
  poolInfo,
  pools,
  programId,
  rpc,
} from "./meteora";
import { noteSimulationRefusal } from "./operation-log";
import { POOL_PRICE_REFERENCE_MINTS } from "./pool-price";
import { simulationRefusal } from "./protective-sale";
import { lbPairActiveId } from "./range-follow-monitor";
import { withRpcBackgroundPriority } from "./rpc-scheduler";
import { serverEnv } from "./runtime-config";
import {
  isSupportLimitOrder,
  limitOrderFilter,
  limitOrderOwnerFilter,
} from "./sdk";
import { assertVaultUnlocked, newVaultPosition } from "./server-wallet";
import { appendAudit, put } from "./store";
import { SOL } from "./tokens";
import { localTransactionFee } from "./transaction-codec";
import type { Operation, Pool } from "./types";

/** "📈 Venda na rede": what the engine reads and writes (engine process
 * only). The decisions are in limit-sale.ts, the signing guard in
 * limit-order-guard.ts. Only the bot's own flow calls these: the generic
 * planner refuses the action (execution-build-guards.ts). */

export const LIMIT_SALE_ENGINE_VERSION = "limit-v1";
/** Candidate pools loaded (on chain) to find one with limit orders. */
const POOL_CANDIDATES = 3;
const SIMULATION_UNITS = 1_400_000;
/** Bin arrays the pool's own bitmap covers (the SDK's BIN_ARRAY_BITMAP_SIZE):
 * one outside needs the pool's bitmap extension account. */
const BITMAP_BIN_ARRAYS = 512;
export const LIMIT_SALE_NEEDS_NEW_BIN_ARRAY =
  "A escada passaria por uma parte da pool que ainda não existe (criá-la custaria SOL que não volta): escolha um alvo menor.";

/** The token a redeem hands back is a loose token of the wallet again. */
export const REDEEM_SWEEP_NOTE =
  "Com a varredura automática ligada, o token que voltar pode ser vendido por ela: para ficar com ele, marque 🔒 Não vender antes.";
type Deps = {
  connection: Pick<
    Connection,
    | "getMultipleAccountsInfo"
    | "getAccountInfo"
    | "getLatestBlockhash"
    | "simulateTransaction"
    | "getProgramAccounts"
  > &
    Partial<RentReader>;
  pool: (address: string) => Promise<DlmmClient>;
  search: typeof pools;
  info: (address: string, client: DlmmClient) => Promise<Pool>;
  /** A new order account the vault derives (its nonce stored). */
  newOrder: (grant: string, wallet: string) => Promise<string>;
  keep: (wallet: string) => Promise<{ mint: string }[]>;
  held: (wallet: string, exceptOperation?: string) => Promise<HeldMints>;
  put: typeof put;
  audit: typeof appendAudit;
  unlocked: (grant: string, wallet: string) => void;
  maxPriorityFeeLamports: () => number;
  dlmmProgram: string;
};
const defaults = (): Deps => ({
  connection: rpc(),
  pool: poolClient,
  search: pools,
  info: (address, client) => poolInfo(address, client),
  newOrder: newVaultPosition,
  keep: (wallet) => readSellKeepList(wallet, network),
  held: (wallet, except) => burnHeldMints(wallet, except, false),
  put,
  audit: appendAudit,
  unlocked: assertVaultUnlocked,
  maxPriorityFeeLamports: () => serverEnv().MAX_PRIORITY_FEE_LAMPORTS,
  dlmmProgram: programId.toBase58(),
});

const isReference = (mint: string) => POOL_PRICE_REFERENCE_MINTS.includes(mint);
/** A bin array that exists: an account of the DLMM program. An address that
 * only holds lamports would still be created by its initialization. */
const isBinArray = (
  info: { owner: PublicKey } | null | undefined,
  program: PublicKey,
) => !!info && info.owner.equals(program);
/** The pool's side of `mint` and its other token, or undefined when the
 * pool is not the token against a reference asset. */
function sideOf(
  pool: { x: { mint: string }; y: { mint: string } },
  mint: string,
) {
  if (pool.x.mint === mint && isReference(pool.y.mint) && !isReference(mint))
    return "ask" as const;
  if (pool.y.mint === mint && isReference(pool.x.mint) && !isReference(mint))
    return "bid" as const;
  return undefined;
}
/** What a pool client must offer for a sale of `mint` on `side`, or why
 * not. */
function poolRefusal(client: DlmmClient, mint: string, side: LimitSaleSide) {
  if (!isSupportLimitOrder(client.lbPair))
    return "esta pool não aceita ordens limite";
  if (client.lbPair.status !== 0) return "pool desativada";
  const token = side === "ask" ? client.tokenX : client.tokenY;
  if (token.publicKey.toBase58() !== mint) return "token fora da pool";
  if (!token.owner.equals(TOKEN_PROGRAM_ID))
    return "token Token-2022 ainda não vende na rede";
  return undefined;
}

export type LimitSalePool = {
  address: string;
  pair: string;
  side: LimitSaleSide;
  tokenSymbol: string;
  tokenDecimals: number;
  referenceMint: string;
  referenceSymbol: string;
  referenceDecimals: number;
  binStep: number;
};
function describe(pool: Pool, side: LimitSaleSide): LimitSalePool {
  const [token, reference] =
    side === "ask" ? [pool.x, pool.y] : [pool.y, pool.x];
  return {
    address: pool.address,
    pair: `${pool.x.symbol}-${pool.y.symbol}`,
    side,
    tokenSymbol: token.symbol,
    tokenDecimals: token.decimals,
    referenceMint: reference.mint,
    referenceSymbol: reference.symbol,
    referenceDecimals: reference.decimals,
    binStep: pool.binStep,
  };
}

/** The pool a token is sold in: its DLMM pools against SOL first, then
 * USDC/USDT, biggest TVL first, the first of POOL_CANDIDATES that takes
 * limit orders (read on chain). Throws when none does. */
export async function findLimitSalePool(
  mint: string,
  overrides: Partial<Deps> = {},
) {
  const d = { ...defaults(), ...overrides };
  if (isReference(mint))
    throw new Error("SOL, USDC e USDT não se vendem aqui.");
  const found = await d.search(mint, "tvl:desc", 1, {
    filterBy: "is_blacklisted=false",
    pageSize: 50,
  });
  const candidates = found.pools
    .map((pool) => ({ pool, side: sideOf(pool, mint) }))
    .filter((c): c is { pool: Pool; side: LimitSaleSide } => !!c.side)
    .sort(
      (a, b) =>
        Number(referenceOf(a) !== SOL) - Number(referenceOf(b) !== SOL) ||
        (b.pool.tvl ?? 0) - (a.pool.tvl ?? 0),
    )
    .slice(0, POOL_CANDIDATES);
  let reason = "nenhuma pool DLMM deste token contra SOL, USDC ou USDT";
  for (const { pool, side } of candidates) {
    const client = await d.pool(pool.address);
    const refusal = poolRefusal(client, mint, side);
    if (refusal) {
      reason = refusal;
      continue;
    }
    return { pool: describe(pool, side), client };
  }
  throw new Error(`Venda na rede indisponível: ${reason}.`);
}
const referenceOf = (c: { pool: Pool; side: LimitSaleSide }) =>
  c.side === "ask" ? c.pool.y.mint : c.pool.x.mint;

/** The wallet's balance of an SPL Token mint (its associated account), in
 * atomic units; 0 without one. */
async function tokenBalance(
  connection: Deps["connection"],
  wallet: string,
  mint: string,
) {
  const account = getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(wallet),
    true,
    TOKEN_PROGRAM_ID,
  );
  const [info] = await connection.getMultipleAccountsInfo(
    [account],
    "confirmed",
  );
  if (!info || !info.owner.equals(TOKEN_PROGRAM_ID) || info.data.length < 72)
    return 0n;
  return info.data.readBigUInt64LE(64);
}
/** Why `mint` must not leave the wallet now, or undefined: the owner's
 * "🔒 Não vender" list (an Auto Grid's token is on it) and what the
 * engine's operations and rules hold. Unreadable: it throws. */
async function saleRefusal(
  d: Deps,
  wallet: string,
  mint: string,
  except?: string,
) {
  let keep: Set<string>;
  try {
    keep = new Set((await d.keep(wallet)).map((token) => token.mint));
  } catch (error) {
    throw error instanceof KeepListUnreadableError
      ? error
      : new KeepListUnreadableError(error);
  }
  if (keep.has(mint))
    return "marcado como 🔒 Não vender: tire da lista para vender na rede";
  const held = await d.held(wallet, except);
  return held.get(mint);
}

export type LimitSaleChoice = {
  mint: string;
  pool: LimitSalePool;
  balanceAtomic: string;
  activeId: number;
  /** Targets the pool's bin step allows (limitSaleTargetsFor) whose bin
   * arrays all exist. */
  targets: number[];
  /** Targets the bin step allows but left out: their ladder would pass
   * through a bin array that does not exist yet (never created). */
  withoutNewArrays: number[];
  /** Why it cannot be sold now (kept, in use), if so. */
  refusal?: string;
};
/** The screen of a token: its pool, balance and the targets it allows. */
export async function limitSaleChoice(
  wallet: string,
  mint: string,
  overrides: Partial<Deps> = {},
): Promise<LimitSaleChoice> {
  const d = { ...defaults(), ...overrides };
  const { pool, client } = await findLimitSalePool(mint, d);
  const activeId = client.lbPair.activeId;
  const binStep = client.lbPair.binStep;
  const allowed = limitSaleTargetsFor(activeId, binStep, pool.side);
  const spans = allowed.map((target) =>
    ladderSpanBinArrays(activeId, binStep, pool.side, target),
  );
  const indexes = [...new Set(spans.flat())];
  const poolKey = new PublicKey(pool.address);
  const program = new PublicKey(d.dlmmProgram);
  const [balance, refusal, arrayInfos] = await Promise.all([
    tokenBalance(d.connection, wallet, mint),
    saleRefusal(d, wallet, mint),
    indexes.length
      ? d.connection.getMultipleAccountsInfo(
          indexes.map((index) => binArrayAddress(poolKey, index, program)),
          "confirmed",
        )
      : [],
  ]);
  // Past the pool's own bitmap a bin array also needs its extension
  // account: without it, that part of the pool counts as missing too.
  const existing = new Set(
    indexes.filter(
      (index, i) =>
        isBinArray(arrayInfos[i], program) &&
        (client.binArrayBitmapExtension ||
          (index >= -BITMAP_BIN_ARRAYS && index < BITMAP_BIN_ARRAYS)),
    ),
  );
  const fits = (k: number) => spans[k].every((index) => existing.has(index));
  return {
    mint,
    pool,
    balanceAtomic: balance.toString(),
    activeId,
    targets: allowed.filter((_, k) => fits(k)),
    withoutNewArrays: allowed.filter((_, k) => !fits(k)),
    ...(refusal ? { refusal } : {}),
  };
}

/** A transaction of these instructions with the compute budget first. */
function compose(
  wallet: PublicKey,
  blockhash: string,
  instructions: readonly TransactionInstruction[],
  units: number,
  priorityFeeLamports: number,
) {
  // Floored: the fee charged never passes the approved priority.
  const microLamports =
    (BigInt(Math.max(0, priorityFeeLamports)) * 1_000_000n) / BigInt(units);
  return new VersionedTransaction(
    new TransactionMessage({
      payerKey: wallet,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units }),
        ...(microLamports > 0n
          ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })]
          : []),
        ...instructions,
      ],
    }).compileToV0Message(),
  );
}
async function buildChecked(
  d: Deps,
  wallet: string,
  instructions: readonly TransactionInstruction[],
  priorityFeeLamports: number,
  check: (encoded: string) => void,
  label: string,
) {
  const payer = new PublicKey(wallet);
  const block = await d.connection.getLatestBlockhash("confirmed");
  const simulate = async (tx: VersionedTransaction) => {
    let bytes: Uint8Array;
    try {
      bytes = tx.serialize();
    } catch {
      throw new Error("A transação da venda na rede passa de 1232 bytes.");
    }
    if (bytes.length > 1232)
      throw new Error("A transação da venda na rede passa de 1232 bytes.");
    check(Buffer.from(bytes).toString("base64"));
    const sim = await d.connection.simulateTransaction(tx, {
      sigVerify: false,
      commitment: "confirmed",
    });
    if (sim.value.err) {
      noteSimulationRefusal(label, sim.value, { slot: sim.context?.slot });
      throw new Error(
        `A venda na rede não passou na simulação: ${simulationRefusal(sim.value.err, sim.value.logs)}`,
      );
    }
    return { sim, bytes };
  };
  const first = await simulate(
    compose(payer, block.blockhash, instructions, SIMULATION_UNITS, 0),
  );
  const consumed = first.sim.value.unitsConsumed ?? SIMULATION_UNITS;
  const units = Math.min(SIMULATION_UNITS, Math.ceil(consumed * 1.2) + 10_000);
  const tx = compose(
    payer,
    block.blockhash,
    instructions,
    units,
    priorityFeeLamports,
  );
  const started = performance.now();
  const final = await simulate(tx);
  return {
    tx,
    bytes: final.bytes,
    block,
    sim: final.sim,
    simulationMs: Math.round(performance.now() - started),
  };
}
const stepOf = (
  label: string,
  built: Awaited<ReturnType<typeof buildChecked>>,
): Operation["steps"][number] => ({
  index: 0,
  label,
  buildContextSlot: built.sim.context.slot,
  transaction: Buffer.from(built.bytes).toString("base64"),
  blockhash: built.block.blockhash,
  lastValidBlockHeight: built.block.lastValidBlockHeight,
  status: "ready",
  simulation: "passed",
  feeLamports: localTransactionFee(built.tx.message) ?? 5000,
  metrics: {
    provider: "rpc",
    bytes: built.bytes.length,
    unitsConsumed: built.sim.value.unitsConsumed,
    simulationSlot: built.sim.context.slot,
    simulationMs: built.simulationMs,
  },
  balanceChanges: [],
});
function assertPriority(d: Deps, priorityFeeLamports: number) {
  if (
    !Number.isSafeInteger(priorityFeeLamports) ||
    priorityFeeLamports < 0 ||
    priorityFeeLamports > d.maxPriorityFeeLamports()
  )
    throw new Error("Priority fee acima do limite configurado.");
}
const tokenText = (atomic: string, decimals: number) => {
  const value = Number(atomic) / 10 ** decimals;
  return value >= 1
    ? value.toLocaleString("en-US", { maximumFractionDigits: 2 })
    : value.toLocaleString("en-US", { maximumSignificantDigits: 3 });
};
const percentText = (value: number) =>
  `${value.toLocaleString("en-US", { maximumFractionDigits: value < 10 ? 1 : 0 })}%`;

/** Plan the sale: the pool read now, the token not kept nor in use, the
 * ladder of `sharePercent` of the balance up to `targetPercent`, a new
 * order account from the vault, the SDK's transaction recomposed, checked
 * against the guard and simulated, stored as an operation under review.
 * Nothing is signed here. */
export async function planLimitSale(
  request: {
    wallet: string;
    grant: string;
    mint: string;
    /** Absent: the pool findLimitSalePool picks (the token screen's). */
    pool?: string;
    targetPercent: number;
    sharePercent: number;
    priorityFeeLamports: number;
  },
  overrides: Partial<Deps> = {},
): Promise<Operation> {
  const d = { ...defaults(), ...overrides };
  const { wallet, mint } = request;
  d.unlocked(request.grant, wallet);
  const started = performance.now();
  if (
    !LIMIT_SALE_TARGETS.includes(
      request.targetPercent as (typeof LIMIT_SALE_TARGETS)[number],
    ) ||
    !LIMIT_SALE_SHARES.includes(
      request.sharePercent as (typeof LIMIT_SALE_SHARES)[number],
    )
  )
    throw new Error("Alvo ou parte do saldo inválidos.");
  assertPriority(d, request.priorityFeeLamports);
  const refusal = await saleRefusal(d, wallet, mint);
  if (refusal) throw new Error(`Não vende na rede: ${refusal}.`);
  const address =
    request.pool ?? (await findLimitSalePool(mint, d)).pool.address;
  const client = await d.pool(address);
  const pool = await d.info(address, client);
  const side = sideOf(pool, mint);
  if (!side)
    throw new Error("Esta pool não é do token contra SOL, USDC ou USDT.");
  const poolProblem = poolRefusal(client, mint, side);
  if (poolProblem)
    throw new Error(`Venda na rede indisponível: ${poolProblem}.`);
  const described = describe(pool, side);
  const balance = await tokenBalance(d.connection, wallet, mint);
  const amount = (balance * BigInt(request.sharePercent)) / 100n;
  const activeId = client.lbPair.activeId;
  const binStep = client.lbPair.binStep;
  const bins = limitSaleLadder({
    activeId,
    binStep,
    side,
    targetPercent: request.targetPercent,
    amountAtomic: amount,
  });
  const poolKey = new PublicKey(address);
  const program = new PublicKey(d.dlmmProgram);
  const arrays = ladderBinArrays(bins.map((bin) => bin.id));
  const arrayInfos = await d.connection.getMultipleAccountsInfo(
    arrays.map((index) => binArrayAddress(poolKey, index, program)),
    "confirmed",
  );
  // The SDK would create the pool's bitmap extension first: an instruction
  // the guard does not take. Said here, before anything is built.
  if (
    !client.binArrayBitmapExtension &&
    arrays.some(
      (index) => index < -BITMAP_BIN_ARRAYS || index >= BITMAP_BIN_ARRAYS,
    )
  )
    throw new Error(
      "Venda na rede indisponível nesta pool: a escada cai numa faixa de preço que pede uma conta extra da pool.",
    );
  // The owner's rule: never create a bin array, whose rent never comes back.
  // The token screen only offers targets whose bin arrays exist; one that
  // went missing since (or a target typed by hand) stops here.
  if (arrays.some((_, i) => !isBinArray(arrayInfos[i], program)))
    throw new Error(LIMIT_SALE_NEEDS_NEW_BIN_ARRAY);
  const order = await d.newOrder(request.grant, wallet);
  const place: LimitOrderPlace = {
    kind: "place",
    pool: address,
    order,
    mint,
    side,
    amountAtomic: amount.toString(),
    targetPercent: request.targetPercent,
    activeId,
    binStep,
    bins,
  };
  const owner = new PublicKey(wallet);
  const sdkTx = await client.placeLimitOrder({
    owner,
    payer: owner,
    sender: owner,
    limitOrder: new PublicKey(order),
    params: {
      isAskSide: side === "ask",
      relativeBin: null,
      bins: bins.map((bin) => ({ id: bin.id, amount: new BN(bin.amount) })),
    },
  });
  const limits: LimitPlaceLimits = {
    wallet,
    dlmmProgram: d.dlmmProgram,
    place,
    priorityFeeLamports: request.priorityFeeLamports,
  };
  const built = await buildChecked(
    d,
    wallet,
    sdkTx.instructions,
    request.priorityFeeLamports,
    (encoded) => assertLimitPlaceTransaction(encoded, limits),
    "limit-place-build",
  );
  const premiums = ladderPremiums(place);
  const rent = d.connection.getMinimumBalanceForRentExemption
    ? await accountRent(d.connection as RentReader, orderBytes(bins.length))
    : orderRentLamports(bins.length);
  const op: Operation = {
    id: randomUUID(),
    wallet,
    network,
    input: {
      action: "limit-order",
      pool: address,
      limitOrder: place,
      slippageBps: 0,
      priorityFeeLamports: request.priorityFeeLamports,
    },
    metrics: {
      schemaVersion: 1,
      engineVersion: LIMIT_SALE_ENGINE_VERSION,
      buildMs: Math.round(performance.now() - started),
    },
    // Plain RPC: a tip would be one more instruction, and the guard has none.
    delivery: { transport: "rpc", tipLamports: 0 },
    status: "review",
    summary: `Vender ${tokenText(place.amountAtomic, described.tokenDecimals)} ${described.tokenSymbol} na rede (${described.pair}), em ${bins.length} faixas de +${percentText(premiums.first)} a +${percentText(premiums.last)}: cada faixa vende quando o preço passa por ela e não volta atrás.`,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + LIMIT_SALE_TTL_MS).toISOString(),
    details: {
      limitSale: JSON.stringify(described),
      limitOrderRentLamports: rent,
      limitProceedsAtomic: String(Math.floor(ladderProceedsAtomic(place))),
      limitAveragePercent: Math.round(premiums.average * 10) / 10,
      transactionCount: 1,
      transport: "rpc",
    },
    steps: [stepOf("Colocar a ordem de venda na rede", built)],
  };
  await d.put("operation", op.id, wallet, op);
  await d.audit({
    wallet,
    operation: op.id,
    category: "operation",
    level: "info",
    message: "Venda na rede preparada.",
    data: {
      action: "limit-order",
      kind: "place",
      pool: address,
      mint,
      side,
      amountAtomic: place.amountAtomic,
      targetPercent: place.targetPercent,
      bins: bins.length,
    },
  });
  return op;
}

/** LimitOrder account: discriminator, lb_pair (8), owner (40). */
const ORDER_DISCRIMINATOR = Buffer.from([137, 183, 212, 91, 115, 29, 141, 227]);
function orderAccount(
  info: { owner: PublicKey; data: Buffer } | null,
  program: string,
) {
  if (
    !info ||
    info.owner.toBase58() !== program ||
    info.data.length < 72 ||
    !info.data.subarray(0, 8).equals(ORDER_DISCRIMINATOR)
  )
    return undefined;
  return {
    pool: new PublicKey(info.data.subarray(8, 40)).toBase58(),
    owner: new PublicKey(info.data.subarray(40, 72)).toBase58(),
  };
}

export type LimitOrderView = {
  order: string;
  pool: string;
  pair: string;
  side: LimitSaleSide;
  tokenSymbol: string;
  referenceSymbol: string;
  /** UI amounts of the token: placed, sold, still on sale. */
  placed: number;
  sold: number;
  unsold: number;
  /** What the redemption takes back: the token (unsold) and the other
   * token (proceeds and fee share), UI amounts. */
  withdrawToken: number;
  withdrawReference: number;
  /** Bins that still hold something (the redemption's). */
  bins: number[];
  binCount: number;
  /** Its pool could not be read now (the amounts are unknown). */
  unreadable?: true;
};
/** The wallet's limit orders (one getProgramAccounts by owner, then each
 * pool's own reading of its orders), in the background lane. */
export async function readLimitOrders(
  wallet: string,
  overrides: Partial<Deps> = {},
): Promise<LimitOrderView[]> {
  const d = { ...defaults(), ...overrides };
  return withRpcBackgroundPriority(async () => {
    const owner = new PublicKey(wallet);
    const accounts = await d.connection.getProgramAccounts(
      new PublicKey(d.dlmmProgram),
      { filters: [limitOrderFilter(), limitOrderOwnerFilter(owner)] },
    );
    const byPool = new Map<string, string[]>();
    for (const { pubkey, account } of accounts) {
      const decoded = orderAccount(account, d.dlmmProgram);
      if (decoded?.owner !== wallet) continue;
      byPool.set(decoded.pool, [
        ...(byPool.get(decoded.pool) ?? []),
        pubkey.toBase58(),
      ]);
    }
    const views: LimitOrderView[] = [];
    for (const [address, orders] of byPool) {
      const before = views.length;
      try {
        await readPoolOrders(d, owner, address, views);
      } catch (error) {
        // One pool that cannot be read (an RPC failure, an order the SDK
        // cannot parse) never hides the others: its orders are listed as
        // unread, and their redemption reads them again.
        views.length = before;
        logDiscardedError("limit-sale", error, { pool: address });
        const short = `${address.slice(0, 4)}…`;
        for (const order of orders)
          views.push({
            order,
            pool: address,
            pair: `pool ${short}`,
            side: "ask",
            tokenSymbol: short,
            referenceSymbol: "",
            placed: 0,
            sold: 0,
            unsold: 0,
            withdrawToken: 0,
            withdrawReference: 0,
            bins: [],
            binCount: 0,
            unreadable: true,
          });
      }
    }
    return views;
  });
}
/** One pool's orders of the wallet, appended to `views`. */
async function readPoolOrders(
  d: Deps,
  owner: PublicKey,
  address: string,
  views: LimitOrderView[],
) {
  const client = await d.pool(address);
  const pool = await d.info(address, client);
  for (const {
    publicKey,
    limitOrderData: data,
  } of await client.getLimitOrderByUserAndLbPair(owner)) {
    const ask = data.limitOrderBinData.some((bin) => bin.isAskSide);
    const side: LimitSaleSide = ask ? "ask" : "bid";
    const [token, reference] = ask ? [pool.x, pool.y] : [pool.y, pool.x];
    const num = (value: string) => Number(value) || 0;
    views.push({
      order: publicKey.toBase58(),
      pool: address,
      pair: `${pool.x.symbol}-${pool.y.symbol}`,
      side,
      tokenSymbol: token.symbol,
      referenceSymbol: reference.symbol,
      placed: num(ask ? data.totalDepositAmountX : data.totalDepositAmountY),
      sold: num(ask ? data.totalFilledAmountX : data.totalFilledAmountY),
      unsold: num(ask ? data.totalUnfilledAmountX : data.totalUnfilledAmountY),
      withdrawToken: num(
        ask
          ? data.transferFeeExcludedWithdrawableAmountX
          : data.transferFeeExcludedWithdrawableAmountY,
      ),
      withdrawReference: num(
        ask
          ? data.transferFeeExcludedWithdrawableAmountY
          : data.transferFeeExcludedWithdrawableAmountX,
      ),
      bins: data.limitOrderBinData
        .filter((bin) => !bin.empty)
        .map((bin) => bin.binId)
        .sort((a, b) => a - b),
      binCount: data.limitOrderBinData.length,
    });
  }
}

/** Plan "↩ Resgatar": the order read now (the wallet's, of the DLMM
 * program), every bin that still holds something cancelled (the unsold
 * token and the proceeds back to the wallet) and the order closed (its
 * rent back), checked and simulated, stored under review. */
export async function planLimitRedeem(
  request: {
    wallet: string;
    grant: string;
    order: string;
    priorityFeeLamports: number;
  },
  overrides: Partial<Deps> = {},
): Promise<Operation> {
  const d = { ...defaults(), ...overrides };
  const { wallet } = request;
  d.unlocked(request.grant, wallet);
  const started = performance.now();
  assertPriority(d, request.priorityFeeLamports);
  const orderKey = new PublicKey(request.order);
  const info = await d.connection.getAccountInfo(orderKey, "confirmed");
  const decoded = orderAccount(info, d.dlmmProgram);
  if (!decoded) throw new Error("Ordem não encontrada (já resgatada?).");
  if (decoded.owner !== wallet)
    throw new Error("Esta ordem não é da carteira.");
  const client = await d.pool(decoded.pool);
  const pool = await d.info(decoded.pool, client);
  const { limitOrderData: data } = await client.getLimitOrder(orderKey);
  const bins = data.limitOrderBinData
    .filter((bin) => !bin.empty)
    .map((bin) => bin.binId)
    .sort((a, b) => a - b);
  const redeem: LimitOrderRedeem = {
    kind: "redeem",
    pool: decoded.pool,
    order: request.order,
    bins,
  };
  const owner = new PublicKey(wallet);
  const sdkTx = bins.length
    ? await client.cancelLimitOrder({
        limitOrderPubkey: orderKey,
        owner,
        rentReceiver: owner,
        binIds: bins,
      })
    : await client.closeLimitOrderIfEmpty({
        limitOrder: orderKey,
        owner,
        rentReceiver: owner,
      });
  const limits: LimitRedeemLimits = {
    wallet,
    dlmmProgram: d.dlmmProgram,
    redeem,
    mintX: client.tokenX.publicKey.toBase58(),
    mintY: client.tokenY.publicKey.toBase58(),
    tokenXProgram: client.tokenX.owner.toBase58(),
    tokenYProgram: client.tokenY.owner.toBase58(),
    priorityFeeLamports: request.priorityFeeLamports,
  };
  const built = await buildChecked(
    d,
    wallet,
    sdkTx.instructions,
    request.priorityFeeLamports,
    (encoded) => assertLimitRedeemTransaction(encoded, limits),
    "limit-redeem-build",
  );
  const ask = data.limitOrderBinData.some((bin) => bin.isAskSide);
  const side: LimitSaleSide = ask ? "ask" : "bid";
  const described = describe(pool, side);
  const withdrawToken = ask
    ? data.transferFeeExcludedWithdrawableAmountX
    : data.transferFeeExcludedWithdrawableAmountY;
  const withdrawReference = ask
    ? data.transferFeeExcludedWithdrawableAmountY
    : data.transferFeeExcludedWithdrawableAmountX;
  const op: Operation = {
    id: randomUUID(),
    wallet,
    network,
    input: {
      action: "limit-order",
      pool: decoded.pool,
      limitOrder: redeem,
      slippageBps: 0,
      priorityFeeLamports: request.priorityFeeLamports,
    },
    metrics: {
      schemaVersion: 1,
      engineVersion: LIMIT_SALE_ENGINE_VERSION,
      buildMs: Math.round(performance.now() - started),
    },
    delivery: { transport: "rpc", tipLamports: 0 },
    status: "review",
    summary: `Resgatar a venda na rede de ${described.tokenSymbol} (${described.pair}): o que não vendeu e o que já vendeu voltam para a carteira, e a ordem é fechada (o aluguel volta).${Number(withdrawToken) > 0 ? ` ${REDEEM_SWEEP_NOTE}` : ""}`,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + LIMIT_SALE_TTL_MS).toISOString(),
    details: {
      limitSale: JSON.stringify(described),
      limitMintX: limits.mintX,
      limitMintY: limits.mintY,
      limitTokenXProgram: limits.tokenXProgram,
      limitTokenYProgram: limits.tokenYProgram,
      limitWithdrawToken: withdrawToken,
      limitWithdrawReference: withdrawReference,
      limitOrderRentLamports: info!.lamports,
      transactionCount: 1,
      transport: "rpc",
    },
    steps: [stepOf("Resgatar a venda na rede", built)],
  };
  await d.put("operation", op.id, wallet, op);
  await d.audit({
    wallet,
    operation: op.id,
    category: "operation",
    level: "info",
    message: "Resgate da venda na rede preparado.",
    data: {
      action: "limit-order",
      kind: "redeem",
      pool: decoded.pool,
      order: request.order,
      bins: bins.length,
    },
  });
  return op;
}

/** Right before the key touches a stored limit order: the operation is
 * still what was reviewed, the bytes pass the guard again with the limits
 * the review hash covers, and a sale's token is still free to leave (not
 * kept, not held by an operation or a rule since). Anything else throws and
 * nothing is signed: an order is never adjusted at the last moment. */
export async function assertLimitOrderBeforeSign(
  op: Operation,
  wallet: string,
  overrides: Partial<Deps> = {},
) {
  const d = { ...defaults(), ...overrides };
  const refuse = (why: string): never => {
    throw new Error(`Venda na rede não assinada: ${why}. Prepare de novo.`);
  };
  const intent = limitOrderIntentOf(op.input.limitOrder);
  const step = op.steps[0];
  if (
    op.input.action !== "limit-order" ||
    !intent ||
    op.wallet !== wallet ||
    op.steps.length !== 1 ||
    !step
  )
    return refuse("o plano não é o que foi revisado");
  if (Date.parse(op.expiresAt) < Date.now()) refuse("a revisão expirou");
  const priorityFeeLamports = op.input.priorityFeeLamports;
  if (intent!.kind === "place") {
    assertLimitPlaceTransaction(step.transaction, {
      wallet,
      dlmmProgram: d.dlmmProgram,
      place: intent as LimitOrderPlace,
      priorityFeeLamports,
    });
    // The price read now: no bin may already be at or past it (an ask at
    // or below the active bin, a bid at or above it), whatever the program
    // would make of it. Unreadable: nothing is signed.
    const place = intent as LimitOrderPlace;
    const pool = await d.connection.getAccountInfo(
      new PublicKey(place.pool),
      "confirmed",
    );
    const activeId =
      pool?.owner.toBase58() === d.dlmmProgram
        ? lbPairActiveId(pool.data)
        : undefined;
    if (activeId === undefined)
      refuse("não deu para ler o preço da pool agora");
    if (
      place.side === "ask"
        ? place.bins[0].id <= activeId!
        : place.bins[place.bins.length - 1].id >= activeId!
    )
      refuse("o preço já chegou à primeira faixa desde a revisão");
    const refusal = await saleRefusal(d, wallet, intent!.mint, op.id);
    if (refusal) refuse(refusal);
    return;
  }
  assertLimitRedeemTransaction(step.transaction, {
    wallet,
    dlmmProgram: d.dlmmProgram,
    redeem: intent as LimitOrderRedeem,
    mintX: String(op.details.limitMintX),
    mintY: String(op.details.limitMintY),
    tokenXProgram: String(op.details.limitTokenXProgram),
    tokenYProgram: String(op.details.limitTokenYProgram),
    priorityFeeLamports,
  });
}

/** The wallet's SPL Token balances a venda na rede may sell: not SOL, USDC
 * or USDT, never Token-2022 (not supported yet). */
export async function limitSaleTokens<
  H extends {
    mint: string;
    program: string;
    amountAtomic: string;
    frozen?: boolean;
  },
>(wallet: string, read: (wallet: string) => Promise<{ holdings: H[] }>) {
  const { holdings } = await read(wallet);
  return holdings.filter(
    (holding) =>
      holding.program === "spl-token" &&
      !holding.frozen &&
      !isReference(holding.mint) &&
      /^\d+$/.test(holding.amountAtomic) &&
      BigInt(holding.amountAtomic) > 0n,
  );
}
