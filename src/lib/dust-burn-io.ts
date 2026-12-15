import { randomUUID } from "node:crypto";
import {
  PublicKey,
  type Connection,
  type VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  buildBurnTransaction,
  BURN_POSITION_REASON,
  burnAccountCheck,
  openPositionMints,
  DUST_BURN_MAX,
  DUST_BURN_TTL_MS,
  storeBurnItems,
  storedBurnItems,
  type BurnItem,
} from "./dust-burn";
import {
  assertBurnTransaction,
  burnProgramId,
  type BurnLimits,
  type BurnProgram,
} from "./dust-burn-guard";
import { KeepListUnreadableError, readSellKeepList } from "./keep-list";
import { sweepAlwaysProtected } from "./keep-mints";
import { network, rpc } from "./meteora";
import { noteSimulationRefusal } from "./operation-log";
import { simulationRefusal } from "./protective-sale";
import { serverEnv } from "./runtime-config";
import { assertVaultUnlocked } from "./server-wallet";
import { appendAudit, put } from "./store";
import { localTransactionFee } from "./transaction-codec";
import type { Operation } from "./types";
import { lockedMints, SWEEP_KEPT_TEXT, sweepLocks } from "./wallet-sweep";

/** "Queimar poeira e recuperar o rent": what the engine reads and writes
 * (engine process only). The decisions are in dust-burn.ts, the signing
 * guard in dust-burn-guard.ts. Only the manual wallet sweep of the bot
 * calls the planner; the generic planner refuses the action and the
 * automatic sweep has no way here. */

export const BURN_ENGINE_VERSION = "burn-v1";
export type BurnRequestItem = {
  mint: string;
  program: BurnProgram;
  /** The balance the caller judged as dust: burned only if it is still
   * exactly the account's balance. */
  amountAtomic: string;
};
export type BurnRefusal = { mint: string; reason: string };
type BurnDeps = {
  connection: Pick<
    Connection,
    "getMultipleAccountsInfo" | "getLatestBlockhash" | "simulateTransaction"
  >;
  keep: (wallet: string) => Promise<{ mint: string }[]>;
  /** Mint → why it must not be burned now: held by an operation or a rule
   * (the sweep's own locks), or a token of an open position. Throws when
   * that cannot be read: nothing is burned without it. */
  held: (wallet: string, exceptOperation?: string) => Promise<HeldMints>;
  /** What writes the transaction (the planner checks its output against
   * the guard whatever wrote it). */
  build: typeof buildBurnTransaction;
  put: typeof put;
  audit: typeof appendAudit;
  unlocked: (grant: string, wallet: string) => void;
  maxPriorityFeeLamports: () => number;
};
export type HeldMints = Map<string, string>;
/** What the wallet's operations, rules and open positions hold right now,
 * from the engine's own records: the locks every sweep obeys (sweepLocks:
 * something running, a Zap Out that has not ended, a TP/SL exit that
 * fired, a follower moving) and the base, quote and reward mints of every
 * open position. A held pool whose mints cannot be read throws. */
export async function burnHeldMints(
  wallet: string,
  exceptOperation?: string,
  /** false: only the locks (operations and rules), not the tokens of the
   * open positions (the venda na rede sells those on purpose). */
  openPositions = true,
): Promise<HeldMints> {
  const [store, exits, followers, feesAbove, meteora] = await Promise.all([
    import("./store"),
    import("./position-exit"),
    import("./range-follow"),
    import("./fees-above-engine"),
    import("./meteora"),
  ]);
  const [operations, exitRules, followRules, feesRules, portfolio] =
    await Promise.all([
      store.list<Operation>("operation", wallet),
      exits.listPositionExits(wallet),
      followers.listRangeFollowers(wallet),
      feesAbove.listFeesAbove(wallet),
      meteora.portfolio(wallet, false, { maxAgeMs: 10_000 }),
    ]);
  const locks = sweepLocks(
    operations.filter(
      (op) => op.id !== exceptOperation && op.network === network,
    ),
    { exits: exitRules, followers: followRules, feesAbove: feesRules },
  );
  const poolMints = new Map<string, string[]>();
  for (const position of portfolio.positions)
    poolMints.set(position.pool.address, [
      position.pool.x.mint,
      position.pool.y.mint,
    ]);
  for (const address of locks.pools.keys())
    if (!poolMints.has(address)) {
      const info = await meteora.poolInfo(address);
      poolMints.set(address, [info.x.mint, info.y.mint]);
    }
  const held: HeldMints = new Map();
  for (const [mint, reason] of lockedMints(locks, poolMints))
    held.set(mint, `em uso (${reason})`);
  if (openPositions)
    for (const mint of openPositionMints(portfolio.positions))
      if (!held.has(mint)) held.set(mint, BURN_POSITION_REASON);
  return held;
}
const defaults = (): BurnDeps => ({
  connection: rpc(),
  // With the token of every live Auto Grid (never burned).
  keep: (wallet) => readSellKeepList(wallet, network),
  held: burnHeldMints,
  build: buildBurnTransaction,
  put,
  audit: appendAudit,
  unlocked: assertVaultUnlocked,
  maxPriorityFeeLamports: () => serverEnv().MAX_PRIORITY_FEE_LAMPORTS,
});

/** The accounts and mints of `items` as the chain has them now, checked one
 * by one: what may be burned and what is refused. */
async function readItems(
  wallet: string,
  items: readonly BurnRequestItem[],
  connection: BurnDeps["connection"],
) {
  const owner = new PublicKey(wallet);
  const keys: PublicKey[] = [];
  for (const item of items) {
    const mint = new PublicKey(item.mint);
    keys.push(
      getAssociatedTokenAddressSync(
        mint,
        owner,
        true,
        burnProgramId(item.program),
      ),
      mint,
    );
  }
  const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
  if (infos.length !== keys.length)
    throw new Error("Leitura das contas incompleta. Tente de novo.");
  return items.map((item, index) => ({
    mint: item.mint,
    check: burnAccountCheck({
      wallet,
      mint: item.mint,
      program: item.program,
      expectedAmountAtomic: item.amountAtomic,
      account: infos[index * 2] ?? null,
      mintAccount: infos[index * 2 + 1] ?? null,
    }),
  }));
}
const limitsOf = (
  wallet: string,
  items: readonly BurnItem[],
  priorityFeeLamports: number,
): BurnLimits => ({ wallet, items, priorityFeeLamports });

/** Plan the burn of the marked dust: reads the owner's list and the
 * accounts now, refuses what must not be burned, builds one transaction for
 * the rest (BurnChecked of each whole balance + CloseAccount, rent to the
 * wallet), checks it against the burn guard, simulates it and stores it as
 * an ordinary operation under review. Nothing is signed here. `op` is
 * absent when every item was refused. An unreadable "🔒 Não vender" list
 * throws: nothing is burned on a list that could not be read. */
export async function planDustBurn(
  request: {
    wallet: string;
    grant: string;
    items: readonly BurnRequestItem[];
    priorityFeeLamports: number;
    /** The manual sweep this burn belongs to (`details.sweepId`). */
    sweepId?: string;
  },
  overrides: Partial<BurnDeps> = {},
): Promise<{ op?: Operation; refused: BurnRefusal[] }> {
  const d = { ...defaults(), ...overrides };
  const { wallet } = request;
  d.unlocked(request.grant, wallet);
  const started = performance.now();
  if (
    !request.items.length ||
    request.items.length > DUST_BURN_MAX ||
    new Set(request.items.map((item) => item.mint)).size !==
      request.items.length
  )
    throw new Error("Lista de tokens para queimar inválida.");
  if (
    !Number.isSafeInteger(request.priorityFeeLamports) ||
    request.priorityFeeLamports < 0 ||
    request.priorityFeeLamports > d.maxPriorityFeeLamports()
  )
    throw new Error("Priority fee acima do limite configurado.");
  let keep: Set<string>;
  try {
    keep = new Set((await d.keep(wallet)).map((token) => token.mint));
  } catch (error) {
    throw error instanceof KeepListUnreadableError
      ? error
      : new KeepListUnreadableError(error);
  }
  // Unreadable: it throws, and nothing is planned.
  const held = await d.held(wallet);
  const refused: BurnRefusal[] = [];
  const allowed: BurnRequestItem[] = [];
  for (const item of request.items) {
    if (sweepAlwaysProtected(item.mint))
      refused.push({
        mint: item.mint,
        reason: "protegido (SOL, USDC e USDT nunca são queimados)",
      });
    else if (keep.has(item.mint))
      refused.push({ mint: item.mint, reason: SWEEP_KEPT_TEXT });
    else if (held.has(item.mint))
      refused.push({ mint: item.mint, reason: held.get(item.mint)! });
    else allowed.push(item);
  }
  let items: BurnItem[] = [];
  if (allowed.length)
    for (const { mint, check } of await readItems(
      wallet,
      allowed,
      d.connection,
    )) {
      if (check.ok) items.push(check.item);
      else refused.push({ mint, reason: check.reason });
    }
  if (!items.length) return { refused };

  const block = await d.connection.getLatestBlockhash("confirmed");
  const build = (selected: readonly BurnItem[]) => {
    const tx = d.build({
      wallet,
      items: selected,
      priorityFeeLamports: request.priorityFeeLamports,
      blockhash: block.blockhash,
    });
    // Before the simulation and long before any signature.
    assertBurnTransaction(
      Buffer.from(tx.serialize()).toString("base64"),
      limitsOf(wallet, selected, request.priorityFeeLamports),
    );
    return tx;
  };
  const simulate = (tx: VersionedTransaction) =>
    d.connection.simulateTransaction(tx, {
      sigVerify: false,
      commitment: "confirmed",
    });
  let tx = build(items);
  const simulationStarted = performance.now();
  let sim = await simulate(tx);
  if (sim.value.err && items.length > 1) {
    // One account the program refuses must not hold the others: each is
    // simulated alone, and the ones that pass are planned again together.
    const passing: BurnItem[] = [];
    for (const item of items) {
      const alone = await simulate(build([item]));
      if (alone.value.err)
        refused.push({
          mint: item.mint,
          reason:
            `recusado na simulação: ${simulationRefusal(alone.value.err, alone.value.logs)}`.slice(
              0,
              160,
            ),
        });
      else passing.push(item);
    }
    items = passing;
    if (!items.length) return { refused };
    tx = build(items);
    sim = await simulate(tx);
  }
  if (sim.value.err) {
    noteSimulationRefusal("burn-build", sim.value, { slot: sim.context?.slot });
    throw new Error(
      `A queima não passou na simulação: ${simulationRefusal(sim.value.err, sim.value.logs)}`,
    );
  }
  const simulationMs = performance.now() - simulationStarted;
  const serialized = Buffer.from(tx.serialize());
  const rentLamports = items.reduce((sum, item) => sum + item.rentLamports, 0);
  const op: Operation = {
    id: randomUUID(),
    wallet,
    network,
    input: {
      action: "burn",
      burnMints: items.map((item) => item.mint),
      slippageBps: 0,
      priorityFeeLamports: request.priorityFeeLamports,
    },
    metrics: {
      schemaVersion: 1,
      engineVersion: BURN_ENGINE_VERSION,
      buildMs: Math.round(performance.now() - started),
    },
    // Plain RPC: a tip would be one more instruction, and the guard has none.
    delivery: { transport: "rpc", tipLamports: 0 },
    status: "review",
    summary: `Queimar a poeira de ${items.length} ${items.length === 1 ? "token" : "tokens"} e fechar ${items.length === 1 ? "a conta" : "as contas"}, devolvendo o rent para a carteira. Queimar é irreversível.`,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + DUST_BURN_TTL_MS).toISOString(),
    details: {
      burnItems: storeBurnItems(items),
      burnCount: items.length,
      burnRentLamports: rentLamports,
      transactionCount: 1,
      transport: "rpc",
      ...(request.sweepId ? { sweepId: request.sweepId } : {}),
    },
    steps: [
      {
        index: 0,
        label: "Queimar poeira e fechar contas",
        buildContextSlot: sim.context.slot,
        transaction: serialized.toString("base64"),
        blockhash: block.blockhash,
        lastValidBlockHeight: block.lastValidBlockHeight,
        status: "ready",
        simulation: "passed",
        feeLamports: localTransactionFee(tx.message) ?? 5000,
        metrics: {
          provider: "rpc",
          bytes: serialized.length,
          unitsConsumed: sim.value.unitsConsumed,
          simulationSlot: sim.context.slot,
          simulationMs: Math.round(simulationMs),
        },
        balanceChanges: [],
      },
    ],
  };
  await d.put("operation", op.id, wallet, op);
  await d.audit({
    wallet,
    operation: op.id,
    category: "operation",
    level: "info",
    message: "Queima de poeira preparada (varredura manual).",
    data: {
      action: "burn",
      sweep: request.sweepId,
      items: items.map((item) => ({
        mint: item.mint,
        account: item.account,
        program: item.program,
        amountAtomic: item.amountAtomic,
        rentLamports: item.rentLamports,
      })),
      refused,
    },
  });
  return { op, refused };
}

/** Right before the key touches a stored burn: the bytes are checked again
 * against the guard with the items the review hash covers, the owner's list
 * is read again and every account must still be exactly as planned (same
 * balance, same owner, not frozen, closable). Anything else throws and
 * nothing is signed: a burn is never "adjusted" at the last moment. */
export async function assertDustBurnBeforeSign(
  op: Operation,
  wallet: string,
  overrides: Partial<Pick<BurnDeps, "connection" | "keep" | "held">> = {},
) {
  const d = { ...defaults(), ...overrides };
  const refuse = (why: string): never => {
    throw new Error(`Queima não assinada: ${why}. Faça uma nova varredura.`);
  };
  const items = storedBurnItems(op.details);
  const step = op.steps[0];
  if (
    op.input.action !== "burn" ||
    op.wallet !== wallet ||
    op.steps.length !== 1 ||
    !step ||
    !items ||
    JSON.stringify(op.input.burnMints) !==
      JSON.stringify(items.map((item) => item.mint))
  )
    return refuse("o plano não é o que foi revisado");
  assertBurnTransaction(
    step.transaction,
    limitsOf(wallet, items!, op.input.priorityFeeLamports),
  );
  let keep: Set<string>;
  try {
    keep = new Set((await d.keep(wallet)).map((token) => token.mint));
  } catch (error) {
    throw error instanceof KeepListUnreadableError
      ? error
      : new KeepListUnreadableError(error);
  }
  for (const item of items!)
    if (sweepAlwaysProtected(item.mint) || keep.has(item.mint))
      refuse("um dos tokens está protegido ou marcado para não vender");
  // The engine's own reading of what is in use, whoever asked for the
  // signature (the burn's own record is not what holds its tokens).
  const held = await d.held(wallet, op.id);
  for (const item of items!)
    if (held.has(item.mint)) refuse(held.get(item.mint)!);
  const fresh = await readItems(
    wallet,
    items!.map((item) => ({
      mint: item.mint,
      program: item.program,
      amountAtomic: item.amountAtomic,
    })),
    d.connection,
  );
  for (const [index, { check }] of fresh.entries()) {
    if (!check.ok) return refuse(check.reason);
    const planned = items![index];
    if (
      check.item.account !== planned.account ||
      check.item.amountAtomic !== planned.amountAtomic ||
      check.item.decimals !== planned.decimals
    )
      refuse("a conta mudou desde a revisão");
  }
}
