import {
  ComputeBudgetProgram,
  Transaction,
  type Connection,
  type PublicKey,
} from "@solana/web3.js";
import type { Operation, TxStep } from "./types";
import { MOTION_SLOTS, poolBinPriorityPct } from "./pool-bin-motion";
import { noteSimulationRefusal } from "./operation-log";
import {
  compileTransaction,
  decodeTransaction,
  messageFee,
} from "./transaction-codec";
import {
  lamportRefusal,
  noteReserveNotCovered,
  ordinaryMetrics,
  protectiveCapLamports,
  protectiveReserveLamports,
  reserveNotCovered,
  type ProtectiveFallback,
} from "./protective-priority";
import {
  assertSimulationContext,
  contextFloor,
  contextOptions,
  heliusPriorityEstimate,
  isContextLag,
  recentFeeMarket,
  recentPrioritySamples,
  SimulationRejected,
  type PriorityLevel,
} from "./transaction-rpc";

// A load-balanced RPC node can lag a few slots behind the state this review
// already observed (answering from an older bank, or refusing minContextSlot).
// Wait for it instead of failing the preparation: up to 5 retries, ~6 s.
const LAG_RETRIES = 5;
export async function simulateWhenSynced<
  T extends { context: { slot: number }; value: { err: unknown } },
>(
  simulate: () => Promise<T>,
  floor: number,
  pause: (ms: number) => Promise<unknown> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const sim = await simulate();
      assertSimulationContext(sim, floor);
      return sim;
    } catch (error) {
      if (!isContextLag(error) || attempt >= LAG_RETRIES) throw error;
      await pause(400 * (attempt + 1));
    }
  }
}

// ProgramFailedToComplete alone is opaque; the runtime log names the cause
// when the simulation (already at the 1.4M CU maximum) ran out of compute.
export { COMPUTE_LIMIT_HINT } from "./compute-limit";
import { COMPUTE_LIMIT_HINT } from "./compute-limit";
import { logSwallowed } from "./diagnostic-log";
export const exceededComputeMeter = (value: { logs?: string[] | null }) =>
  !!value.logs?.some((line) => line.includes("exceeded CUs meter"));
/** The compute budget of a queued step, measured with the others before the
 * first left, fell short in the simulation of its exact bytes. Nothing of it
 * was sent: it is measured again on its own, once, neither a pause nor a
 * renewal. A step measured on its own is refused as always. */
export const budgetFellShort = (
  step: Pick<TxStep, "status" | "submittedAt" | "error" | "metrics">,
) =>
  !!step.metrics?.measuredInQueue &&
  step.status === "failed" &&
  !step.submittedAt &&
  /exceeded CUs meter|ComputationalBudgetExceeded/.test(step.error || "");

// Swap legs (Jupiter routes, Meteora zap swaps) can take a different route
// or tick path between simulation and execution, so they get a wider margin:
// 1.3x with at least +50k CU (idea: mgalihpp/auto-rebalance-dlmm-bot, idea
// only). Priority price is per CU and capped by the approved total in
// priorityPrice(), so a larger limit lowers the price ceiling instead of
// raising the total priority fee above the approved maximum.
export const SWAP_PROGRAM_IDS = new Set([
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  "zapvX9M3uf5pvy4wRPAbQgdQsM1xmuiFnkfHKPvwMiz",
]);
export function hasSwapInstruction(
  instructions: readonly { programId: { toBase58(): string } }[],
) {
  return instructions.some((ix) =>
    SWAP_PROGRAM_IDS.has(ix.programId.toBase58()),
  );
}
// No setLoadedAccountsDataSizeLimit: the priority fee is limit x price and
// does not depend on loaded data size, so it would not lower what is paid
// (only the scheduler cost estimate). A safe limit needs the exact size of
// every loaded account (programs, ProgramData, ALT entries) = extra RPC reads,
// and a low guess fails the transaction on-chain. web3.js 1.99 also exposes
// no helper for it.
export function computeLimit(used: number, options: { swap?: boolean } = {}) {
  if (!Number.isSafeInteger(used) || used < 1 || used > 1400000)
    throw new Error("Consumo de computação inválido.");
  if (options.swap)
    return Math.min(
      1400000,
      Math.max(10000, Math.ceil((used * 13) / 10), used + 50000),
    );
  return Math.min(1400000, Math.max(10000, Math.ceil((used * 11) / 10) + 1000));
}
// Small non-zero bid (µL/CU): an all-zero or missing sample set must not
// produce a transaction without any priority, nor jump to the user's ceiling.
export const PRIORITY_FLOOR_MICROLAMPORTS = 10000n;
export function priorityPrice(
  samples: number[],
  units: number,
  cap: number,
  options: { fallback?: bigint; minimum?: bigint } = {},
) {
  const sorted = samples
    .filter((v) => Number.isSafeInteger(v) && v >= 0)
    .sort((a, b) => a - b);
  const maximum = (BigInt(cap) * 1000000n) / BigInt(units);
  const market = sorted.length
    ? BigInt(
        sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))],
      )
    : undefined;
  let estimate =
    market !== undefined
      ? market > PRIORITY_FLOOR_MICROLAMPORTS
        ? market
        : PRIORITY_FLOOR_MICROLAMPORTS
      : (options.fallback ?? PRIORITY_FLOOR_MICROLAMPORTS);
  if (options.minimum !== undefined && options.minimum > estimate)
    estimate = options.minimum;
  return estimate < maximum ? estimate : maximum;
}
// Last ordinary estimate per connection and pool. A volatile pool's
// market price or raised bid must not leak to another pool on RPC failure.
const lastGoodPrice = new WeakMap<
  Connection,
  Map<string, { until: number; value: bigint }>
>();
const LAST_GOOD_TTL_MS = 10000;
function ordinaryFallback(
  connection: Connection,
  op: Operation,
  ordinary?: number,
) {
  let prices = lastGoodPrice.get(connection);
  const pool = op.input.pool ?? "";
  const cached = prices?.get(pool);
  if (
    ordinary !== undefined &&
    Number.isSafeInteger(ordinary) &&
    ordinary >= 0
  ) {
    if (!prices) {
      prices = new Map();
      lastGoodPrice.set(connection, prices);
    }
    prices.delete(pool);
    prices.set(pool, {
      until: Date.now() + LAST_GOOD_TTL_MS,
      value: priorityPrice([ordinary], 1, Number.MAX_SAFE_INTEGER),
    });
    if (prices.size > 256) prices.delete(prices.keys().next().value!);
  }
  return cached && cached.until > Date.now() ? cached.value : undefined;
}
// A verified idle market uses the floor. Missing data permits a fallback.
function idleMarket(
  samples: Awaited<ReturnType<typeof recentPrioritySamples>>,
  knownSlot: number,
) {
  return samples.some(
    (s) =>
      Number.isSafeInteger(s.slot) &&
      s.slot >= Math.max(0, knownSlot - 30) &&
      s.prioritizationFee === 0,
  )
    ? 0
    : undefined;
}
/** Market bid (µL/CU) for these writable accounts: Helius' own estimate when
 * the RPC is Helius (VeryHigh on renewals), else the recent non-zero fees.
 * Undefined when neither is available (the caller's fallback applies). The
 * approved total still caps the final price in priorityPrice(). */
export async function priorityMarket(
  connection: Connection,
  writable: PublicKey[],
  level: PriorityLevel,
  knownSlot = 0,
) {
  return (await readBid(connection, writable, level, knownSlot))?.value;
}
async function readBid(
  connection: Connection,
  writable: PublicKey[],
  level: PriorityLevel,
  knownSlot: number,
) {
  const estimate = await heliusPriorityEstimate(connection, writable, level);
  if (estimate !== undefined) return { value: estimate, samples: undefined };
  try {
    const samples = await recentPrioritySamples(
      connection,
      writable,
      level === "VeryHigh",
    );
    const value =
      recentFeeMarket(samples, 0.75, knownSlot) ??
      idleMarket(samples, knownSlot);
    return { value, samples };
  } catch (error) {
    logSwallowed("transaction-optimization:priorityMarket", error);
    return undefined;
  }
}
// The generic RPC estimate may rest on a sparse 150-slot history. Only
// increase it when at least three distinct, recent banks also show demand.
// Helius supplies one account-specific estimate instead of individual slots.
function motionBid(
  connection: Connection,
  op: Operation,
  writable: PublicKey[],
  slot: number,
  bid: Awaited<ReturnType<typeof readBid>>,
) {
  const pool = op.input.pool;
  if (
    !pool ||
    pool !== op.details.pool ||
    !writable.some((key) => key.toBase58() === pool) ||
    !bid?.value ||
    !Number.isSafeInteger(bid.value) ||
    bid.value <= Number(PRIORITY_FLOOR_MICROLAMPORTS)
  )
    return 0;
  const pct = poolBinPriorityPct(connection, pool, slot, op.details.binStep);
  if (!pct || !bid.samples) return pct;
  const activeSlots = new Set(
    bid.samples
      .filter(
        (s) =>
          Number.isSafeInteger(s.slot) &&
          s.slot <= slot &&
          s.slot > slot - MOTION_SLOTS &&
          Number.isSafeInteger(s.prioritizationFee) &&
          s.prioritizationFee > Number(PRIORITY_FLOOR_MICROLAMPORTS),
      )
      .map((s) => s.slot),
  );
  return activeSlots.size >= 3 ? pct : 0;
}
// A renewal after expiry bids 1.5x the previous attempt of the same step.
function renewalMinimum(op: Operation, step: TxStep) {
  let previous = 0n;
  for (const attempt of op.previousAttempts ?? []) {
    if (attempt.index !== step.index) continue;
    try {
      const price = BigInt(attempt.metrics?.priorityMicroLamports || "0");
      if (price > previous) previous = price;
    } catch {
      /* Malformed history never raises the bid. */
    }
  }
  return previous ? (previous * 3n) / 2n : undefined;
}
/** Protective market (µL/CU) for these writable accounts: Helius'
 * VeryHigh, else the dearest of the recent slots. `ordinary`: what
 * priorityMarket(…, "High") reads from the same samples, when it can be
 * told without another request (the samples, not Helius). */
export async function protectiveMarket(
  connection: Connection,
  writable: PublicKey[],
  knownSlot = 0,
): Promise<{ bid?: number; ordinary?: number }> {
  const estimate = await heliusPriorityEstimate(
    connection,
    writable,
    "VeryHigh",
  );
  if (estimate !== undefined) return { bid: estimate };
  try {
    const samples = await recentPrioritySamples(connection, writable, true);
    return {
      bid:
        recentFeeMarket(samples, 1, knownSlot) ??
        idleMarket(samples, knownSlot),
      ordinary:
        recentFeeMarket(samples, 0.75, knownSlot) ??
        idleMarket(samples, knownSlot),
    };
  } catch (error) {
    logSwallowed("transaction-optimization:protectiveMarket", error);
    return {};
  }
}
export async function optimizeStep(
  op: Operation,
  step: TxStep,
  connection: Connection,
  measured?: { unitsConsumed: number; slot: number },
) {
  if (!op.details.optimizedExecution || step.submittedAt) return;
  // A protective withdrawal (protective-priority.ts) bids its own total
  // only where its own simulation proves the wallet pays it; otherwise,
  // and for every other step, the budget below is the one it always was.
  // An external measurement (bundle) has no simulation of ours: ordinary.
  const protective = measured ? undefined : protectiveCapLamports(op);
  // A wallet whose reserve was not covered a moment ago goes straight to
  // the ordinary budget (one simulation, as without the setting) until the
  // remembered result lapses; the reason stays on the step.
  let protectiveFallback: ProtectiveFallback | undefined;
  if (protective !== undefined) {
    if (reserveNotCovered(op)) protectiveFallback = "reserve-not-covered";
    else if (await optimizeProtective(op, step, connection, protective)) return;
    else protectiveFallback = "reserve-not-covered";
  }
  const { tx, instructions, tables } = await decodeTransaction(
    step.transaction,
    connection,
  );
  const started = performance.now();
  const business = instructions.filter(
    (ix) =>
      !(
        ix.programId.equals(ComputeBudgetProgram.programId) &&
        [2, 3].includes(ix.data[0])
      ),
  );
  const test = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ...business,
  );
  const writable = [
    ...new Map(
      business.flatMap((ix) =>
        ix.keys
          .filter((key) => key.isWritable)
          .map((key) => [key.pubkey.toBase58(), key.pubkey] as const),
      ),
    ).values(),
  ].slice(0, 128);
  const minimum = renewalMinimum(op, step);
  const [sim, bid] = await Promise.all([
    measured
      ? Promise.resolve({
          context: { slot: measured.slot },
          value: { err: null, unitsConsumed: measured.unitsConsumed },
        })
      : simulateWhenSynced(
          () =>
            connection.simulateTransaction(
              compileTransaction(
                test,
                tx.message.staticAccountKeys[0],
                step.blockhash,
                tables,
              ),
              {
                sigVerify: false,
                commitment: "confirmed",
                ...contextOptions(op, step),
              },
            ),
          contextFloor(op, step),
        ),
    op.input.priorityFeeLamports
      ? readBid(
          connection,
          writable,
          minimum ? "VeryHigh" : "High",
          contextFloor(op, step),
        )
      : Promise.resolve(undefined),
  ]);
  const market = bid?.value;
  const samples = market === undefined ? [] : [market];
  assertSimulationContext(sim, contextFloor(op, step));
  if (sim.value.err) {
    noteSimulationRefusal("optimize", sim.value, {
      operation: op,
      step,
      slot: sim.context?.slot,
    });
    throw new SimulationRejected(
      `Simulação recusada antes da assinatura: ${JSON.stringify(sim.value.err)}.${exceededComputeMeter(sim.value) ? COMPUTE_LIMIT_HINT : ""}`,
      sim.value.err,
      sim.value.logs,
    );
  }
  const units = computeLimit(sim.value.unitsConsumed || 1400000, {
    swap: hasSwapInstruction(business),
  });
  const fallback = ordinaryFallback(
    connection,
    op,
    minimum ? undefined : market,
  );
  const base = priorityPrice(samples, units, op.input.priorityFeeLamports, {
    fallback,
    minimum,
  });
  const pct =
    protective !== undefined || minimum || op.previousAttempts?.length
      ? 0
      : motionBid(connection, op, writable, sim.context.slot, bid);
  const price = pct
    ? priorityPrice(samples, units, op.input.priorityFeeLamports, {
        minimum: base + base / (pct === 25 ? 4n : 8n),
      })
    : base;
  const optimized = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ...(price
      ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })]
      : []),
    ...business,
  );
  const compiled = compileTransaction(
    optimized,
    tx.message.staticAccountKeys[0],
    step.blockhash,
    tables,
  );
  const encoded = Buffer.from(compiled.serialize());
  if (encoded.length > 1232)
    throw new Error("O orçamento final excede o tamanho permitido.");
  step.transaction = encoded.toString("base64");
  step.feeLamports = await messageFee(connection, compiled.message);
  step.metrics = {
    // This budget is the ordinary one: nothing of an earlier protective one
    // stays on the step (protectiveLamportRefusal reads it).
    ...ordinaryMetrics(step.metrics),
    bytes: encoded.length,
    unitsConsumed: sim.value.unitsConsumed,
    unitsRequested: units,
    priorityMicroLamports: price.toString(),
    binMotionPriorityPct: price > base ? pct : undefined,
    ...(protectiveFallback ? { protectiveFallback } : {}),
    simulationMs: Math.round(performance.now() - started),
    simulationSlot: sim.context.slot,
    // Only an own simulation at this blockhash can stand in for the pre-send
    // simulation; an external measurement (bundle/atomic builder) cannot.
    simulationBlockhash: measured ? undefined : step.blockhash,
    optimizedAt: new Date().toISOString(),
    measuredInQueue: undefined,
  };
}

/** The simulation of a protective withdrawal carries a price that makes its
 * fee at least the whole protective total (1.4M CU × ⌈total / 1.4M⌉): a
 * wallet that could not pay it, or could not then pay what the withdrawal
 * creates on its way, fails that simulation. The final budget never costs
 * more (units × price ≤ total). Same requests as the ordinary budget (one
 * simulation, one market read), no balance read. False, with nothing
 * written, when the simulation refuses it: the caller then builds the
 * ordinary budget, exactly the one of before. */
async function optimizeProtective(
  op: Operation,
  step: TxStep,
  connection: Connection,
  total: number,
) {
  const { tx, instructions, tables } = await decodeTransaction(
    step.transaction,
    connection,
  );
  const started = performance.now();
  const business = instructions.filter(
    (ix) =>
      !(
        ix.programId.equals(ComputeBudgetProgram.programId) &&
        [2, 3].includes(ix.data[0])
      ),
  );
  // What else the wallet may still have to pay while this one is in
  // flight: the other exits that can fire beside it and this exit's own
  // later steps (protective-priority.ts). Proven together with it.
  const reserve = await protectiveReserveLamports(
    op,
    step,
    total,
    undefined,
    connection,
  );
  const proof = (BigInt(total + reserve) * 1000000n + 1399999n) / 1400000n;
  const test = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: proof }),
    ...business,
  );
  const writable = [
    ...new Map(
      business.flatMap((ix) =>
        ix.keys
          .filter((key) => key.isWritable)
          .map((key) => [key.pubkey.toBase58(), key.pubkey] as const),
      ),
    ).values(),
  ].slice(0, 128);
  const [sim, market] = await Promise.all([
    simulateWhenSynced(
      () =>
        connection.simulateTransaction(
          compileTransaction(
            test,
            tx.message.staticAccountKeys[0],
            step.blockhash,
            tables,
          ),
          {
            sigVerify: false,
            commitment: "confirmed",
            ...contextOptions(op, step),
          },
        ),
      contextFloor(op, step),
    ),
    protectiveMarket(connection, writable, contextFloor(op, step)),
  ]);
  assertSimulationContext(sim, contextFloor(op, step));
  if (sim.value.err) {
    // A wallet short of the total (and of what else it must keep): the
    // ordinary budget decides, with its own simulation. Any other refusal
    // is the one of before, thrown at once.
    if (lamportRefusal(sim.value.err, sim.value.logs)) {
      noteReserveNotCovered(op, step, total, reserve);
      return false;
    }
    noteSimulationRefusal("optimize", sim.value, {
      operation: op,
      step,
      slot: sim.context?.slot,
    });
    throw new SimulationRejected(
      `Simulação recusada antes da assinatura: ${JSON.stringify(sim.value.err)}.${exceededComputeMeter(sim.value) ? COMPUTE_LIMIT_HINT : ""}`,
      sim.value.err,
      sim.value.logs,
    );
  }
  const units = computeLimit(sim.value.unitsConsumed || 1400000, {
    swap: hasSwapInstruction(business),
  });
  // The ordinary operations' fallback is refreshed with the ordinary value
  // when these samples tell it, never with the protective one.
  const fallback = ordinaryFallback(connection, op, market.ordinary);
  // Proven payable: the rule's own total, in full, is the least it bids
  // (the most it could bid before); a renewal still bids 1.5× its last.
  const renewal = renewalMinimum(op, step);
  const ruleInFull =
    (BigInt(op.input.priorityFeeLamports) * 1000000n) / BigInt(units);
  const price = priorityPrice(
    market.bid === undefined ? [] : [market.bid],
    units,
    total,
    {
      fallback,
      minimum:
        renewal !== undefined && renewal > ruleInFull ? renewal : ruleInFull,
    },
  );
  const optimized = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ...(price
      ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })]
      : []),
    ...business,
  );
  const compiled = compileTransaction(
    optimized,
    tx.message.staticAccountKeys[0],
    step.blockhash,
    tables,
  );
  const encoded = Buffer.from(compiled.serialize());
  if (encoded.length > 1232)
    throw new Error("O orçamento final excede o tamanho permitido.");
  step.transaction = encoded.toString("base64");
  step.feeLamports = await messageFee(connection, compiled.message);
  step.metrics = {
    ...ordinaryMetrics(step.metrics),
    bytes: encoded.length,
    unitsConsumed: sim.value.unitsConsumed,
    unitsRequested: units,
    priorityMicroLamports: price.toString(),
    binMotionPriorityPct: undefined,
    priorityCapLamports: total,
    ...(reserve ? { priorityReserveLamports: reserve } : {}),
    simulationMs: Math.round(performance.now() - started),
    simulationSlot: sim.context.slot,
    simulationBlockhash: step.blockhash,
    optimizedAt: new Date().toISOString(),
    measuredInQueue: undefined,
  };
  return true;
}
