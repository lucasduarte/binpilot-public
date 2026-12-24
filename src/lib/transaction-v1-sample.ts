import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Candidate } from "./transaction-v1-preview";
import type { V1Action, V1Record } from "./transaction-comparison";
import type { TxStep } from "./types";
import {
  V1PreviewError,
  v1FailureCode,
  v1FailureReason,
} from "./transaction-v1-error";
import { VersionedTransaction } from "@solana/web3.js";
import { localTransactionFee } from "./transaction-codec";
import { v1WritePending, writeV1Record } from "./transaction-v1-history";
import { withLogContext } from "./log-context";
import { measureRpc } from "./rpc-measurement";
import { rpcSchedulerStatus, withRpcBackgroundPriority } from "./rpc-scheduler";

type Sample = {
  endpoint: string;
  slot: number;
  candidate: Candidate;
  group?: () => { plan: Plan; candidate: Candidate };
  planBytes: number;
  steps: number;
};

export type Plan = Pick<
  V1Record,
  | "action"
  | "pair"
  | "steps"
  | "planBytes"
  | "planUnits"
  | "engine"
  | "planFee"
  | "partial"
  | "planId"
> & {
  wallet: string;
  network: string;
};
type Probe = {
  bytes: number;
  units?: number;
  accounts?: number;
  previewFee?: number;
  selected?: boolean;
  decisionReason?: V1Record["decisionReason"];
};
type Outcome = Pick<
  V1Record,
  | "outcome"
  | "reason"
  | "elapsedMs"
  | "previewBytes"
  | "previewUnits"
  | "accounts"
  | "code"
  | "previewFee"
  | "selected"
  | "decisionReason"
  | "previewSteps"
>;

/** Select scalars now, before a new revision can change the steps. Never
 * compare the CU of just the first step with a whole grouped V1 plan. */
export function v1Plan(
  wallet: string,
  network: string,
  action: V1Action,
  details: Record<string, string | number | boolean>,
  steps: Pick<TxStep, "metrics" | "transaction">[],
  engine: string,
): Plan {
  let planBytes = 0;
  let units = 0;
  let fees = 0;
  for (const step of steps) {
    const bytes = step.metrics?.bytes;
    planBytes +=
      bytes && Number.isSafeInteger(bytes) && bytes > 0
        ? bytes
        : Buffer.byteLength(step.transaction, "base64");
    const cu = step.metrics?.unitsConsumed;
    units += cu && Number.isSafeInteger(cu) && cu > 0 ? cu : NaN;
    try {
      const message = VersionedTransaction.deserialize(
        Buffer.from(step.transaction, "base64"),
      ).message;
      const quote = localTransactionFee(message);
      // A successor awaiting its first optimization carries the entire
      // priority ceiling. Compare against its base fee only. Never claim
      // that an unused ceiling was money saved by the new plan.
      fees +=
        quote === undefined
          ? NaN
          : steps.length > 1 && !step.metrics?.optimizedAt && step !== steps[0]
            ? message.header.numRequiredSignatures * 5000
            : quote;
    } catch {
      fees = NaN;
    }
  }
  // Two short symbols only. A token's metadata may carry arbitrary text.
  const symbol = (value: unknown) =>
    typeof value === "string" && /^[\p{L}\p{N}\p{M}._$+-]{1,24}$/u.test(value)
      ? value
      : "?";
  return {
    wallet,
    network,
    action,
    engine,
    pair: symbol(details.symbolX) + "/" + symbol(details.symbolY),
    steps: steps.length,
    planBytes,
    planUnits: Number.isSafeInteger(units) && units > 0 ? units : undefined,
    planFee:
      Number.isSafeInteger(fees) && fees > 0
        ? fees + Number(details.tipPerTransactionLamports ?? 0) * steps.length
        : undefined,
  };
}

let pendingInserts = 0;
let explicitPreviews = 0;
function save(
  plan: Plan | undefined,
  mode: V1Record["mode"],
  outcome: Outcome,
  write = writeV1Record,
) {
  if (!plan) return;
  // Defer SQLite work, including when an interval check refuses a sample.
  // Never retain a candidate, endpoint, error or operation in the callback.
  pendingInserts++;
  setImmediate(() => {
    try {
      const { wallet, network, ...record } = plan;
      write(wallet, network, {
        id: randomUUID(),
        at: Date.now(),
        ...record,
        mode,
        ...outcome,
      });
    } catch {
      // The diagnostic sink must never invalidate a plan or retry a send.
    } finally {
      pendingInserts--;
    }
  });
}

function success(result: Probe, elapsedMs: number): Outcome {
  return {
    outcome: "simulated",
    elapsedMs,
    previewBytes: result.bytes,
    previewUnits: result.units,
    accounts: result.accounts,
    previewFee: result.previewFee,
    selected: result.selected,
    decisionReason: result.decisionReason,
    previewSteps: 1,
  };
}

/** Explicit mode waits for the existing simulation only. The same measured
 * result feeds the review and the durable history, with no second probe. */
export async function recordV1Preview<T extends Probe>(
  plan: Plan,
  preview: () => Promise<T>,
) {
  const start = performance.now();
  explicitPreviews++;
  try {
    const result = await preview();
    save(plan, "on", success(result, Math.round(performance.now() - start)));
    return result;
  } catch (error) {
    save(plan, "on", {
      outcome: "failed",
      reason: v1FailureReason(error),
      code: v1FailureCode(error),
      elapsedMs: Math.round(performance.now() - start),
    });
    throw error;
  } finally {
    explicitPreviews--;
  }
}

export function congested(endpoint: string) {
  const load = rpcSchedulerStatus(endpoint);
  return (
    !!load &&
    (load.queued > 0 || load.cooldownMs > 0 || load.recentRateLimits > 0)
  );
}

// This module never receives an operation, signatures or a keypair. Keep
// Kit's import, both compilations and the two RPC reads off the build path.
async function compare(sample: Sample) {
  const { previewV1, rpcPreview } = await import("./transaction-v1-preview");
  const deadline = AbortSignal.timeout(3000);
  const simulate = rpcPreview(sample.endpoint, sample.slot, deadline);
  return previewV1(sample.candidate, async (wire) => {
    if (congested(sample.endpoint))
      throw new V1PreviewError("congested", "RPC ocupado.");
    return simulate(wire);
  });
}

/** The existing counters cover this process. Persist each outcome separately
 * for the dashboard. Never queue samples for later.
 * Requests stay in the global RPC scheduler but get a separate measurement
 * and no operation scope, even when a background probe fails or times out. */
export function createV1Sampler(
  probe: (sample: Sample) => Promise<Probe> = compare,
  now = () => performance.now(),
  busy = congested,
  write = writeV1Record,
) {
  let running = false;
  let next = 0;
  let skipped = 0,
    failed = 0,
    simulated = 0;
  let planBytes = 0,
    previewBytes = 0,
    steps = 0;
  function schedule(read: () => Sample, plan?: Plan) {
    const record = (outcome: Outcome) => save(plan, "sample", outcome, write);
    if (running || now() < next) {
      skipped++;
      record({ outcome: "skipped", reason: running ? "busy" : "interval" });
      return;
    }
    next = now() + 60_000;
    running = true;
    setImmediate(() => {
      const start = now();
      const elapsed = () => Math.max(0, Math.round(now() - start));
      void withLogContext({}, () =>
        measureRpc(() =>
          withRpcBackgroundPriority(async () => {
            const sample = read();
            const validSlot =
              Number.isSafeInteger(sample.slot) && sample.slot > 0;
            if (!validSlot || busy(sample.endpoint)) {
              skipped++;
              record({
                outcome: "skipped",
                reason: validSlot ? "congested" : "slot",
              });
              return;
            }
            let result: Probe;
            try {
              result = await probe(sample);
            } catch (error) {
              const group = sample.group;
              if (!group || !mayTrySmaller(error) || busy(sample.endpoint))
                throw error;
              failed++;
              record({
                outcome: "failed",
                reason: v1FailureReason(error),
                code: v1FailureCode(error),
                elapsedMs: elapsed(),
              });
              const startGroup = now();
              const sub = group();
              try {
                const smaller = await probe({
                  ...sample,
                  group: undefined,
                  candidate: sub.candidate,
                  planBytes: sub.plan.planBytes,
                  steps: sub.plan.steps,
                });
                save(
                  sub.plan,
                  "sample",
                  success(smaller, Math.max(0, Math.round(now() - startGroup))),
                  write,
                );
              } catch (e) {
                save(
                  sub.plan,
                  "sample",
                  {
                    outcome: "failed",
                    reason: v1FailureReason(e),
                    code: v1FailureCode(e),
                    elapsedMs: Math.max(0, Math.round(now() - startGroup)),
                  },
                  write,
                );
              }
              return;
            }
            if (!plan?.partial) {
              simulated++;
              planBytes += sample.planBytes;
              previewBytes += result.bytes;
              steps += sample.steps;
            }
            record(success(result, elapsed()));
          }),
        ),
      )
        .catch((error: unknown) => {
          failed++;
          record({
            outcome: "failed",
            reason: v1FailureReason(error),
            code: v1FailureCode(error),
            elapsedMs: elapsed(),
          });
        })
        .finally(() => {
          running = false;
        });
    }).unref();
  }
  return {
    schedule,
    status: () => ({
      running,
      skipped,
      failed,
      simulated,
      planBytes,
      previewBytes,
      steps,
    }),
  };
}
export const v1Sampler = createV1Sampler();
export function mayTrySmaller(error: unknown) {
  const code = v1FailureCode(error);
  return (
    v1FailureReason(error) === "limit" ||
    (!!code &&
      (code.endsWith(":ComputationalBudgetExceeded") ||
        code.endsWith(":MaxInstructionTraceLengthExceeded") ||
        code === "tx:MaxLoadedAccountsDataSizeExceeded" ||
        code === "tx:TooManyAccountLocks"))
  );
}
export type V1SampleStatus = ReturnType<typeof v1Sampler.status>;

/** Only during graceful shutdown, after the signing gate is closed. The
 * probe's deadline is three seconds. A stalled provider may not hold the
 * engine lease indefinitely. No idle timer or subscription remains. */
export async function drainV1Samples(graceMs = 3500) {
  const deadline = performance.now() + graceMs;
  while (
    pendingInserts ||
    explicitPreviews ||
    v1Sampler.status().running ||
    v1WritePending()
  ) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    await sleep(Math.min(25, left));
  }
  return true;
}
