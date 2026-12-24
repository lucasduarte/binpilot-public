import {
  ComputeBudgetProgram,
  type Transaction,
  type TransactionInstruction,
  type PublicKey,
} from "@solana/web3.js";
import type { Operation, TxStep } from "./types";
import type { V1DecisionReason } from "./transaction-comparison";
import { localTransactionFee } from "./transaction-codec";
import {
  assertV1Execution,
  compileV1Wire,
  decodeV1Wire,
} from "./transaction-v1-wire";
import { simulateV1Wire, v1SimulationError } from "./transaction-v1-simulation";
import { v1FailureCode, V1PreviewError } from "./transaction-v1-error";
import {
  congested,
  mayTrySmaller,
  recordV1Preview,
  v1Sampler,
  type Plan,
} from "./transaction-v1-sample";
import { v1CandidateBytes, type Candidate } from "./transaction-v1-preview";
import { contextFloor } from "./transaction-rpc";

type Selection = {
  operation: Operation;
  payer: PublicKey;
  endpoint: string;
  diagnostics?: boolean;
  transactions: Transaction[];
  tip?: TransactionInstruction;
  plan: (count: number) => Plan;
  depositCount: (
    groups: { instructions: TransactionInstruction[] }[],
  ) => number;
};

const maxUnits = 1_400_000;
const page = 32_768;
const maxData = 64 * 1024 * 1024;
const budgetMs = 2200;

// Only the tip object appended by the packer may be collapsed. Never match
// transfers by amount, program or recipient alone. No business ix is removed.
export function groupedInstructions(
  transactions: Transaction[],
  tip?: TransactionInstruction,
) {
  const instructions = transactions.flatMap((tx) => {
    if (!tip) return tx.instructions;
    if (
      tx.instructions.at(-1) !== tip ||
      tx.instructions.slice(0, -1).includes(tip)
    )
      throw new V1PreviewError(
        "invalid",
        "Gorjeta divergente.",
        "invalid:compile",
      );
    return tx.instructions.slice(0, -1);
  });
  if (tip) instructions.push(tip);
  return instructions;
}

// Prefixes have monotonically increasing wire size and account/ix counts.
// Find the largest candidate locally, without simulating dependent tails.
function fittingPrefix(min: number, max: number, measure: (n: number) => void) {
  let best = min - 1;
  while (min <= max) {
    const n = Math.floor((min + max) / 2);
    try {
      measure(n);
      best = n;
      min = n + 1;
    } catch (error) {
      if (!mayTrySmaller(error)) throw error;
      max = n - 1;
    }
  }
  return best;
}

// V1 indexes exclude the compute budget directives. A Jito tip is
// emitted only once, so it never counts as a boundary between steps.
function prefixBeforeFailure(
  transactions: Transaction[],
  count: number,
  error: unknown,
  tip?: TransactionInstruction,
) {
  const index = v1FailureCode(error)?.match(/^ix:(\d+):/);
  if (!index) return Math.max(2, Math.ceil(count / 2));
  let left = Number(index[1]);
  for (let i = 0; i < count; i++) {
    for (const ix of transactions[i].instructions) {
      if (ix === tip || ix.programId.equals(ComputeBudgetProgram.programId))
        continue;
      if (left-- === 0) return Math.max(2, i);
    }
  }
  return count - 1;
}

// At most two groups reach the RPC, each measured and checked once.
// Always start at the original head, even after a resource rejection.
export async function adaptiveV1(
  input: Selection,
  simulate = simulateV1Wire,
  policy = async (op: Operation, instructions: TransactionInstruction[]) => {
    const { assertVaultPolicyDryRun } = await import("./server-wallet");
    await assertVaultPolicyDryRun(
      op.wallet,
      instructions,
      op.input.position,
      {},
    );
  },
): Promise<Operation> {
  const { operation: op, transactions, payer, endpoint, tip } = input;
  const steps = op.steps;
  const first = steps[0];
  const delivery = op.delivery;
  const slot = Math.max(
    contextFloor(op, first),
    first?.metrics?.simulationSlot ?? 0,
  );
  const jito = delivery?.transport === "jito";
  if (
    !delivery ||
    (!jito && delivery.transport !== "rpc") ||
    (jito ? !tip || !delivery.tipLamports : tip || delivery.tipLamports) ||
    (op.input.action !== "open" && op.input.action !== "add") ||
    op.details.parallelOpening ||
    op.details.atomicZap ||
    op.previousAttempts?.length ||
    op.status !== "review" ||
    !op.details.optimizedExecution ||
    !Number.isSafeInteger(slot) ||
    slot < 1 ||
    transactions.length !== steps.length ||
    steps.length < 2 ||
    steps.some(
      (s, i) =>
        s.status !== "ready" ||
        s.index !== i ||
        s.signature ||
        s.submittedAt ||
        s.blockhash !== first.blockhash,
    ) ||
    first.simulation !== "passed"
  )
    return op;
  // No waiting behind a congested primary RPC. One wall-clock budget for
  // both groups and both rounds of unsigned simulation.
  const end = performance.now() + budgetMs;
  const deadline = AbortSignal.timeout(budgetMs);
  const timedOut = () => deadline.aborted || performance.now() >= end;
  const valid = () => Date.parse(op.expiresAt) > Date.now();
  const check = () => {
    if (timedOut())
      throw new V1PreviewError("timeout", "Sem tempo para agrupar.");
    if (congested(endpoint))
      throw new V1PreviewError("congested", "RPC ocupado.");
  };
  // The V1 head is submitted separately. Do not turn one Jito bundle
  // into multiple sends, or add a submission to an already split plan.
  const minimum = jito
    ? Math.max(2, steps.length - 5 * (Math.ceil(steps.length / 5) - 1))
    : 2;
  const priority = (units: number) => {
    const cap = op.input.priorityFeeLamports;
    const price = BigInt(first.metrics?.priorityMicroLamports ?? "0");
    if (cap && price <= 0n)
      throw new V1PreviewError(
        "invalid",
        "Prioridade indisponível.",
        "invalid:priority",
      );
    return Math.min(cap, Number((BigInt(units) * price + 999999n) / 1000000n));
  };
  const measure = (count: number) => {
    check();
    const instructions = groupedInstructions(transactions.slice(0, count), tip);
    const candidate: Candidate = {
      payer,
      instructions,
      priorityLamports: priority(maxUnits),
    };
    v1CandidateBytes(candidate);
    return instructions;
  };
  let probed = false;
  let floor = slot;
  let reduced = 0;
  const attempt = async (count: number) => {
    const plan = input.plan(count);
    return recordV1Preview(plan, async () => {
      const instructions = measure(count);
      const probe = async (units: number, dataLimit: number) => {
        check();
        const priorityLamports = priority(units);
        const wire = compileV1Wire(instructions, payer, first.blockhash, {
          units,
          dataLimit,
          priorityLamports,
        });
        const encoded = wire.toString("base64");
        probed = true;
        const response = await simulate(
          endpoint,
          encoded,
          floor,
          false,
          deadline,
        );
        if (
          !Number.isSafeInteger(response.context.slot) ||
          response.context.slot < floor
        )
          throw new V1PreviewError("slot", "RPC atrasado.", "slot:stale");
        // Even a retry with fewer steps must not move back to an older bank.
        floor = response.context.slot;
        if (response.value.err !== null)
          throw v1SimulationError(response.value);
        if (
          !response.value.unitsConsumed ||
          !response.value.loadedAccountsDataSize
        )
          throw new V1PreviewError(
            "invalid",
            "Simulação V1 incompleta.",
            "invalid:usage",
          );
        return {
          encoded,
          bytes: wire.length,
          slot: response.context.slot,
          used: response.value.unitsConsumed,
          loaded: response.value.loadedAccountsDataSize,
          priorityLamports,
        };
      };
      const started = performance.now();
      const sized = await probe(maxUnits, maxData);
      const limit = Math.ceil((sized.used * 11) / 10) + 1000;
      if (limit > maxUnits) {
        // Only a hint for the next probe. Never size or sign by extrapolation.
        reduced = Math.max(2, Math.floor((count * maxUnits) / limit));
        throw new V1PreviewError(
          "limit",
          "Sem margem de computação.",
          "limit:compute",
        );
      }
      const dataLimit = Math.min(
        maxData,
        Math.ceil((sized.loaded * 11) / (10 * page)) * page,
      );
      const final = await probe(limit, dataLimit);
      const { tx: decoded, instructions: verified } = decodeV1Wire(
        final.encoded,
      );
      const fee = localTransactionFee(decoded.message);
      const previewFee =
        fee === undefined ? undefined : fee + delivery.tipLamports;
      const metrics = {
        bytes: final.bytes,
        units: final.used,
        accounts: decoded.message.staticAccountKeys.length,
        previewFee,
      };
      const retain = (decisionReason: V1DecisionReason) => ({
        ...metrics,
        selected: false,
        decisionReason,
        operation: op,
      });
      if (timedOut()) return retain("timeout");
      if (!valid()) return retain("expired");
      if (
        fee === undefined ||
        previewFee === undefined ||
        !Number.isSafeInteger(previewFee) ||
        !plan.planFee ||
        !Number.isSafeInteger(plan.planFee)
      )
        return retain("fee-unknown");
      if (previewFee >= plan.planFee) return retain("no-savings");
      if (
        Math.ceil((final.used * 11) / 10) + 1000 > maxUnits ||
        final.used > limit * 0.95
      )
        return retain("compute-margin");
      if (final.loaded > dataLimit * 0.98) return retain("data-margin");
      const tail = steps.slice(count);
      const head: TxStep = {
        ...first,
        transaction: final.encoded,
        feeLamports: fee,
        simulation: "passed",
        label:
          (op.input.action === "open" ? "Abrir posição" : "Depositar") +
          " · V1 · " +
          count +
          " etapas agrupadas",
        minContextSlot: final.slot,
        metrics: {
          bytes: final.bytes,
          unitsConsumed: final.used,
          unitsRequested: limit,
          priorityMicroLamports: (
            (BigInt(final.priorityLamports) * 1000000n) /
            BigInt(limit)
          ).toString(),
          simulationMs: Math.round(performance.now() - started),
          simulationSlot: final.slot,
          optimizedAt: new Date().toISOString(),
        },
      };
      const next: Operation = {
        ...op,
        steps: [
          head,
          ...tail.map((s, i) => ({
            ...s,
            index: i + 1,
            label:
              "Continuar depósito · grupo " +
              (i + 2) +
              " de " +
              (tail.length + 1),
          })),
        ],
        details: {
          ...op.details,
          v1Execution: true,
          ...(jito ? { v1RpcFanout: true } : {}),
          v1Bytes: final.bytes,
          v1Units: final.used,
          v1Accounts: metrics.accounts,
          v1Limit: limit,
          v1DataLimit: dataLimit,
          v1PriorityLamports: final.priorityLamports,
          v1FeeLamports: previewFee,
          v1SavingsLamports: plan.planFee - previewFee,
          v1ComparedSteps: count,
          transactionCount: tail.length + 1,
          tipTotalLamports: delivery.tipLamports * (1 + tail.length),
          lookupTable: tail.length > 0 && !!op.details.lookupTable,
          depositTransactions: input.depositCount([
            { instructions: verified },
            ...transactions.slice(count),
          ]),
        },
      };
      delete next.details.tipMaxLamports;
      assertV1Execution(next, head.transaction);
      // Re-run the existing vault policy after the accounts of all steps
      // have been compiled together. Signing repeats this check independently.
      let onTimeout!: () => void;
      const expired = new Promise<void>((resolve) => {
        onTimeout = resolve;
      });
      check();
      deadline.addEventListener("abort", onTimeout, { once: true });
      try {
        await Promise.race([policy(next, verified), expired]);
      } catch {
        return retain(timedOut() ? "timeout" : "policy");
      } finally {
        deadline.removeEventListener("abort", onTimeout);
      }
      if (timedOut()) return retain("timeout");
      if (!valid()) return retain("expired");
      return {
        ...metrics,
        selected: true,
        operation: next,
        decisionReason: undefined,
      };
    });
  };
  try {
    let count = steps.length;
    while (count >= minimum) {
      const retry = probed;
      try {
        const result = await attempt(count);
        if (
          retry ||
          count === minimum ||
          (result.decisionReason !== "compute-margin" &&
            result.decisionReason !== "data-margin")
        )
          return result.operation;
        count--;
      } catch (error) {
        if (retry || !mayTrySmaller(error)) return op;
        check();
        if (count === minimum) break;
        // A local size failure does not consume an RPC attempt. The next
        // group can still shrink once on a measured resource limit.
        count = !probed
          ? fittingPrefix(minimum, count - 1, measure)
          : reduced || prefixBeforeFailure(transactions, count, error, tip);
      }
      if (!valid()) return op;
    }
    // A diagnostic group cannot replace a two-step plan or a Jito bundle.
    // Never make the signer wait for it. Only use the opt-in sampler.
    if (input.diagnostics && minimum === steps.length && valid()) {
      check();
      const count = steps.length === 2 ? 1 : 2;
      const plan = input.plan(count);
      const candidate = {
        payer,
        instructions: groupedInstructions(transactions.slice(0, count), tip),
        priorityLamports: op.input.priorityFeeLamports,
        tipLamports: delivery.tipLamports,
      };
      v1Sampler.schedule(
        () => ({
          endpoint,
          slot: floor,
          planBytes: plan.planBytes,
          steps: plan.steps,
          candidate,
        }),
        plan,
      );
    }
  } catch {
    // A failed local search, busy RPC or expired budget leaves the plan intact.
  }
  return op;
}
