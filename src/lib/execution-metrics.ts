import type { Operation, TxStep } from "./types";

// Tag only newly built operations. Missing historical versions stay unknown.
export const EXECUTION_ENGINE_VERSION = "dlmm-v5";
export const SWAP_ENGINE_VERSION = "jupiter-v2";
export const UNVERSIONED_ENGINE = "unversioned";
// With nearest-rank P95, fewer than 20 observations give only the maximum.
export const MIN_P95_SAMPLES = 20;

const validDuration = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;

export function durationSummary(values: (number | undefined)[]) {
  const samples = values.filter(validDuration).sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  return {
    samples: samples.length,
    missing: values.length - samples.length,
    p50Ms: samples.length
      ? samples.length % 2
        ? samples[middle]
        : (samples[middle - 1] + samples[middle]) / 2
      : undefined,
    p95Ms: samples.length
      ? samples[Math.ceil(samples.length * 0.95) - 1]
      : undefined,
  };
}

function uniqueOperations(operations: Operation[]) {
  const seen = new Set<string>();
  return operations.filter((op) => {
    if (!op.id) return true;
    const key = JSON.stringify([op.network, op.wallet, op.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Current steps win over an older copy in previousAttempts. A confirmed copy
// must never regress to pending when the same signature appears in two records.
export function measuredExecutionSteps(operations: Operation[]) {
  const unique = new Map<string, TxStep>();
  for (const op of uniqueOperations(operations)) {
    for (const step of [...(op.previousAttempts ?? []), ...op.steps]) {
      if (!step.signature || !step.submittedAt) continue;
      const key = JSON.stringify([op.network, step.signature]);
      const previous = unique.get(key);
      if (previous?.status === "confirmed" && step.status !== "confirmed")
        continue;
      unique.set(key, step);
    }
  }
  return [...unique.values()];
}

/** Group signatures by the strategy used, never by the provider that
 * happened to answer first. Historical settings cannot be reconstructed. */
function measuredTransport(step: TxStep) {
  if (step.metrics?.provider !== "jito") return step.metrics?.provider;
  const dispatch = step.metrics.jitoDispatch;
  if (!dispatch) return step.parallelRpc ? "jito-rpc-unknown" : "jito-unknown";
  if (dispatch.parallelRpc)
    return dispatch.multiRegion ? "jito-multi-rpc" : "jito-rpc";
  return dispatch.multiRegion ? "jito-multi" : "jito";
}

export function executionIdentity(op: Operation) {
  const submitted = measuredExecutionSteps([op]);
  const providers = new Set(
    submitted
      .map(measuredTransport)
      .filter(
        (provider): provider is NonNullable<typeof provider> => !!provider,
      ),
  );
  const planned = op.delivery?.transport ?? op.steps[0]?.metrics?.provider;
  const transport =
    providers.size > 1
      ? "mixed"
      : providers.size === 1 &&
          submitted.every((step) => step.metrics?.provider)
        ? [...providers][0]
        : submitted.length
          ? "unknown"
          : planned === "jito"
            ? "jito-unknown"
            : (planned ?? "unknown");
  const action =
    op.input?.action === "close" && op.input.zapOut
      ? "zap-out"
      : (op.input?.action ?? "unknown");
  // The atomic Zap Out by the route that sold (its own cohort: the pool's
  // sale is another workload); "atomic" is Jupiter's, a record from before
  // the pool's route existed included.
  const path =
    action === "zap-out"
      ? op.details.atomicZap
        ? op.details.atomicZapRoute === "meteora"
          ? "atomic-meteora"
          : "atomic"
        : "withdrawal-recovery"
      : op.details.parallelOpening
        ? "parallel"
        : "sequential";
  return {
    engine:
      op.metrics?.schemaVersion === 1 && op.metrics.engineVersion
        ? op.metrics.engineVersion
        : UNVERSIONED_ENGINE,
    network: op.network || "unknown",
    action,
    transport,
    path,
  };
}
export type ExecutionIdentity = ReturnType<typeof executionIdentity>;
export type ExecutionFilters = Partial<
  Pick<ExecutionIdentity, "action" | "transport" | "network">
>;
export function filterExecutionOperations(
  operations: Operation[],
  filters: ExecutionFilters = {},
) {
  return uniqueOperations(operations).filter((op) => {
    const identity = executionIdentity(op);
    return Object.entries(filters).every(
      ([key, value]) =>
        !value || identity[key as keyof ExecutionFilters] === value,
    );
  });
}

// Only use persisted observations; never infer missing times from wall-clock age.
export function executionMetrics(input: Operation[]) {
  const operations = uniqueOperations(input);
  const optimized = operations.filter((op) => op.details?.optimizedExecution);
  const unique = measuredExecutionSteps(operations);
  const confirmation = durationSummary(
    unique
      .filter((s) => s.status === "confirmed")
      .map((s) => s.metrics?.confirmationMs),
  );
  // Jito reports one acceptance for a whole bundle. Only the first
  // signature represents that request. The rest still count confirmations.
  const dispatches = unique
    .flatMap((step) => step.metrics?.jitoDispatch ?? [])
    .filter((d) => !d.bundleFollower);
  const providers = [
    ...new Set(unique.map(measuredTransport).filter((provider) => !!provider)),
  ].map((provider) => {
    const samples = unique.filter(
      (step) => measuredTransport(step) === provider,
    );
    const confirmed = durationSummary(
      samples
        .filter((step) => step.status === "confirmed")
        .map((step) => step.metrics?.confirmationMs),
    );
    return {
      provider,
      sent: samples.length,
      confirmed: confirmed.samples,
      p50Ms: confirmed.p50Ms,
      p95Ms: confirmed.p95Ms,
    };
  });
  return {
    providers,
    phases: {
      build: durationSummary(operations.map((op) => op.metrics?.buildMs)),
      prepare: durationSummary(operations.map((op) => op.metrics?.prepareMs)),
      walletApproval: durationSummary(
        operations.map((op) => op.metrics?.walletApprovalMs),
      ),
      rpcBuildQueue: durationSummary(
        operations.map((op) => op.metrics?.rpcBuild?.queueMs),
      ),
      rpcPrepareQueue: durationSummary(
        operations.map((op) => op.metrics?.rpcPrepare?.queueMs),
      ),
      rpcSendQueue: durationSummary(
        unique.map((step) => step.metrics?.rpc?.queueMs),
      ),
      quote: durationSummary(operations.map((op) => op.metrics?.quoteMs)),
      sign: durationSummary(operations.map((op) => op.metrics?.signMs)),
      simulation: durationSummary(
        unique.map((step) => step.metrics?.simulationMs),
      ),
      queue: durationSummary(unique.map((step) => step.metrics?.queueMs)),
      firstAccept: durationSummary(dispatches.map((d) => d.firstAccept?.ms)),
      firstAcceptJito: durationSummary(
        dispatches
          .filter((d) => d.firstAccept?.via === "jito")
          .map((d) => d.firstAccept?.ms),
      ),
      firstAcceptRpc: durationSummary(
        dispatches
          .filter((d) => d.firstAccept?.via === "rpc")
          .map((d) => d.firstAccept?.ms),
      ),
      send: durationSummary(unique.map((step) => step.metrics?.sendMs)),
      total: durationSummary(operations.map((op) => op.metrics?.totalMs)),
      workflow: durationSummary(
        operations
          .filter((op) => op.input?.zapOut)
          .map((op) => op.metrics?.workflowMs),
      ),
    },
    samples: confirmation.samples,
    p50Ms: confirmation.p50Ms,
    p95Ms: confirmation.p95Ms,
    savedTransactions: optimized.reduce((sum, op) => {
      const original = Number(
        op.details.originalTransactionCount ?? op.steps.length,
      );
      return (
        sum +
        (Number.isSafeInteger(original)
          ? Math.max(0, original - op.steps.length)
          : 0)
      );
    }, 0),
    rebroadcasts: unique.reduce(
      (sum, step) =>
        sum +
        (Number.isSafeInteger(step.broadcastAttempts)
          ? Math.max(0, step.broadcastAttempts! - 1)
          : 0),
      0,
    ),
    failedAttempts: unique.filter((step) =>
      ["failed", "expired"].includes(step.status),
    ).length,
  };
}

// Only receipts with verified costs contribute lamports. Count each
// signature once, including failed transactions that really paid a fee.
export function executionResources(operations: Operation[]) {
  const ops = uniqueOperations(operations);
  const steps = measuredExecutionSteps(ops);
  const receipts = new Map(
    ops.flatMap((op) =>
      (op.events ?? [])
        .filter(
          (event) =>
            event.receiptVerified &&
            event.costsComplete &&
            event.signature &&
            [
              event.feeLamports,
              event.tipLamports,
              event.rentLockedLamports,
              event.rentReturnedLamports,
            ].every((n) => Number.isSafeInteger(n) && n! >= 0),
        )
        .map(
          (event) =>
            [JSON.stringify([op.network, event.signature]), event] as const,
        ),
    ),
  );
  const summary = (values: (number | undefined)[]) => {
    const { samples, p50Ms, p95Ms } = durationSummary(values);
    return { samples, p50: p50Ms, p95: p95Ms };
  };
  const actual = [...receipts.values()];
  return {
    receipts: actual.length,
    feeLamports: actual.reduce((sum, e) => sum + e.feeLamports, 0),
    tipLamports: actual.reduce((sum, e) => sum + e.tipLamports!, 0),
    rentLockedLamports: actual.reduce(
      (sum, e) => sum + e.rentLockedLamports!,
      0,
    ),
    rentReturnedLamports: actual.reduce(
      (sum, e) => sum + e.rentReturnedLamports!,
      0,
    ),
    bytes: summary(steps.map((s) => s.metrics?.bytes)),
    simulatedUnits: summary(steps.map((s) => s.metrics?.unitsConsumed)),
    requestedUnits: summary(steps.map((s) => s.metrics?.unitsRequested)),
    blocksAtSubmit: summary(steps.map((s) => s.metrics?.blocksAtSubmit)),
    expired: steps.filter((s) => s.status === "expired").length,
    v1Simulated: ops.filter((o) => o.details.v1Preview === "simulated").length,
    v1Unavailable: ops.filter((o) => o.details.v1Preview === "unavailable")
      .length,
  };
}

export function executionCohorts(
  operations: Operation[],
  filters: ExecutionFilters = {},
) {
  const groups = new Map<
    string,
    { identity: ExecutionIdentity; operations: Operation[] }
  >();
  for (const op of filterExecutionOperations(operations, filters)) {
    const identity = executionIdentity(op);
    const key = JSON.stringify(identity);
    const group = groups.get(key) ?? { identity, operations: [] };
    group.operations.push(op);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const steps = measuredExecutionSteps(group.operations);
      return {
        key,
        ...group.identity,
        operations: group.operations.length,
        completed: group.operations.filter(
          (op) =>
            op.status === "completed" &&
            (!op.input?.zapOut || op.zapOut?.state === "completed"),
        ).length,
        attempts: steps.length,
        resources: executionResources(group.operations),
        confirmation: durationSummary(
          steps
            .filter((step) => step.status === "confirmed")
            .map((step) => step.metrics?.confirmationMs),
        ),
        phases: executionMetrics(group.operations).phases,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}
export type ExecutionCohort = ReturnType<typeof executionCohorts>[number];

// Matching network/action/path/transport prevents mixing unrelated workloads.
// Differences are descriptive observations, never a causal performance claim.
export function compareExecutionCohorts(
  cohorts: ExecutionCohort[],
  baselineEngine: string,
  currentEngine: string,
) {
  const identity = (cohort: ExecutionCohort) =>
    JSON.stringify([
      cohort.network,
      cohort.action,
      cohort.transport,
      cohort.path,
    ]);
  return cohorts
    .filter((cohort) => cohort.engine === currentEngine)
    .map((current) => {
      const baseline = cohorts.find(
        (cohort) =>
          cohort.engine === baselineEngine &&
          identity(cohort) === identity(current),
      );
      const validIdentity =
        current.network !== "unknown" &&
        !["unknown", "mixed", "jito-unknown", "jito-rpc-unknown"].includes(
          current.transport,
        ) &&
        current.action !== "unknown";
      const compare = (
        before: ReturnType<typeof durationSummary> | undefined,
        after: ReturnType<typeof durationSummary>,
      ) => {
        if (
          !validIdentity ||
          baselineEngine === currentEngine ||
          !before?.samples ||
          !after.samples
        )
          return undefined;
        return {
          baselineSamples: before.samples,
          currentSamples: after.samples,
          p50DeltaMs: after.p50Ms! - before.p50Ms!,
          p95DeltaMs: after.p95Ms! - before.p95Ms!,
          p50ChangePercent:
            before.p50Ms! > 0
              ? ((after.p50Ms! - before.p50Ms!) / before.p50Ms!) * 100
              : undefined,
        };
      };
      return {
        current,
        baseline,
        confirmation: compare(baseline?.confirmation, current.confirmation),
        firstAccept: compare(
          baseline?.phases.firstAccept,
          current.phases.firstAccept,
        ),
        total: compare(baseline?.phases.total, current.phases.total),
        workflow: compare(baseline?.phases.workflow, current.phases.workflow),
      };
    });
}
