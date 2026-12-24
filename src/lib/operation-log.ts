import { errorText, logSwallowed, operationTrail } from "./diagnostic-log";
import { currentHistoryOrigin } from "./history-capture";
import { logContext, operationScope, withLogContext } from "./log-context";
import type {
  Operation,
  PositionExitRule,
  RangeFollowRule,
  TxStep,
} from "./types";

/** The single timeline of an operation.
 *
 * Every write of an operation or of an automation rule goes through the
 * store, so the milestones are derived there, from the difference between the
 * record before and after: created, each step simulated, signed, sent,
 * confirmed or failed, receipts read, the closing finalized, each conversion
 * swap, pauses, renewals. Each line carries the operation id (and its parent,
 * rule and position), the time it was written (`at`), the time the event
 * itself reports (`eventAt`) and the slot, when the record has them.
 *
 * Nothing here reads the network, and nothing here can reach the caller: a
 * milestone that cannot be derived or written is dropped. */
export type Mark = {
  mark: string;
  /** When it happened according to the record (a send, a confirmation, a
   * block time); `at` on the line is when it was noticed. */
  eventAt?: string;
  slot?: number;
  [field: string]: unknown;
};

const same = (a: unknown, b: unknown) =>
  a === b || JSON.stringify(a) === JSON.stringify(b);
const text = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;

/** Review hashes approve the execution of a stored plan: they identify
 * nothing an investigation needs and stay out of the trail. */
const APPROVAL_HASH = /hash$/i;
function evidenceDetails(details: Operation["details"] | undefined) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details ?? {}))
    if (!APPROVAL_HASH.test(key)) out[key] = value;
  return out;
}
export function operationIdentity(op: Operation) {
  return {
    operation: op.id,
    parent: text(op.details?.zapParentId) ?? operationScope(op.id).parent,
    rule: op.input?.exitRuleId ?? op.input?.followRuleId,
    position: op.input?.position ?? text(op.details?.position),
    pool: op.input?.pool ?? text(op.details?.pool),
    wallet: op.wallet,
    action: op.input?.action,
  };
}

export function operationParameters(op: Operation) {
  const preview = op.exitPreview;
  return {
    input: op.input,
    delivery: op.delivery,
    expiresAt: op.expiresAt,
    engine: op.metrics?.engineVersion,
    ...(preview
      ? {
          exitPreview: {
            // (Dollar world: the `*Sol` amounts below are US$.)
            ...(preview.quote ? { quote: preview.quote } : {}),
            scope: preview.scope,
            status: preview.status,
            quotedAt: preview.quotedAt,
            nativeSol: preview.nativeSol,
            expectedOutputSol: preview.expectedOutputSol,
            minimumOutputSol: preview.minimumOutputSol,
            blockedTokens: preview.blockedTokens,
            tokens: preview.tokens,
          },
        }
      : {}),
  };
}

function stepFields(step: TxStep) {
  return {
    step: step.index,
    label: step.label,
    signature: step.signature,
    provider: step.metrics?.provider,
    ...(step.reshapeBlock ? { block: step.reshapeBlock } : {}),
  };
}
function stepMarks(before: TxStep | undefined, after: TxStep): Mark[] {
  const marks: Mark[] = [];
  const base = stepFields(after);
  const m = after.metrics ?? {};
  if (before && before.simulation !== "passed" && after.simulation === "passed")
    marks.push({
      mark: "step-simulated",
      ...base,
      slot: m.simulationSlot,
      simulationMs: m.simulationMs,
      unitsConsumed: m.unitsConsumed,
    });
  if (!before || before.status !== after.status) {
    // A step is created "ready": that is the `created` mark, not one more.
    if (before || after.status !== "ready")
      marks.push({
        mark: `step-${after.status}`,
        ...base,
        from: before?.status,
        ...(after.status === "submitted"
          ? {
              eventAt: after.submittedAt,
              buildSlot: after.buildContextSlot,
              minContextSlot: after.minContextSlot,
              queueMs: m.queueMs,
              sendMs: m.sendMs,
              bytes: m.bytes,
              tipLamports: m.tipLamports,
              bundle: after.bundleId,
              lastValidBlockHeight: after.lastValidBlockHeight,
              sendUntilBlockHeight: after.sendUntilBlockHeight,
              blockhashReadAt: after.blockhashReadAt,
              blocksBeforeSigning: m.blocksBeforeSigning,
              signingMarginBlocks: m.signingMarginBlocks,
              blocksAtSubmit: m.blocksAtSubmit,
              submitMarginBlocks: m.submitMarginBlocks,
            }
          : {}),
        ...(after.status === "confirmed"
          ? {
              eventAt: m.confirmedAt,
              slot: m.confirmedSlot,
              confirmationMs: m.confirmationMs,
              feeLamports: after.feeLamports,
            }
          : {}),
        ...(after.error ? { error: after.error } : {}),
      });
  } else {
    if (before.signature !== after.signature && after.signature)
      marks.push({
        mark: "step-resigned",
        ...base,
        previousSignature: before.signature,
      });
    if ((after.broadcastAttempts ?? 0) > (before.broadcastAttempts ?? 0))
      marks.push({
        mark: "step-rebroadcast",
        ...base,
        eventAt: after.lastBroadcastAt,
        attempts: after.broadcastAttempts,
      });
    if (after.error && before.error !== after.error)
      marks.push({ mark: "step-error", ...base, error: after.error });
  }
  if (!before?.bundleQuarantinedAt && after.bundleQuarantinedAt)
    marks.push({
      mark: "bundle-quarantined",
      ...base,
      eventAt: after.bundleQuarantinedAt,
      bundle: after.bundleId,
    });
  if (!before?.rejectedBeforeLanding && after.rejectedBeforeLanding)
    marks.push({
      mark: "step-rejected-before-landing",
      ...base,
      eventAt: after.rejectedBeforeLanding.at,
      bundle: after.rejectedBeforeLanding.bundleId,
    });
  return marks;
}

const METRICS = [
  "buildMs",
  "prepareMs",
  "quoteMs",
  "signMs",
  "walletApprovalMs",
  "totalMs",
  "workflowMs",
] as const;

/** Milestones between two versions of an operation (`before` absent: it was
 * just created). Pure. */
export function operationMarks(
  before: Operation | null | undefined,
  after: Operation,
): Mark[] {
  const marks: Mark[] = [];
  if (!before) {
    marks.push({
      mark: "created",
      status: after.status,
      summary: after.summary,
      steps: after.steps?.length ?? 0,
      eventAt: after.createdAt,
      slot: after.steps?.[0]?.buildContextSlot,
      activeBin: after.details?.activeId,
      buildMs: after.metrics?.buildMs,
      quoteMs: after.metrics?.quoteMs,
      details: evidenceDetails(after.details),
      parameters: operationParameters(after),
    });
  } else {
    if (before.status !== after.status)
      marks.push({
        mark: "status",
        from: before.status,
        to: after.status,
        summary: after.summary,
      });
    if (!before.cancelledAt && after.cancelledAt)
      marks.push({ mark: "cancelled", eventAt: after.cancelledAt });
    if (!before.verified && after.verified) marks.push({ mark: "verified" });
    if (before.openingApproval !== after.openingApproval)
      marks.push({ mark: "approval", to: after.openingApproval });
    const changed: Record<string, unknown> = {};
    const details = evidenceDetails(after.details);
    const previous = evidenceDetails(before.details);
    for (const key of new Set([
      ...Object.keys(details),
      ...Object.keys(previous),
    ]))
      if (previous[key] !== details[key])
        changed[key] = { from: previous[key], to: details[key] };
    if (Object.keys(changed).length) marks.push({ mark: "details", changed });
    const timings: Record<string, unknown> = {};
    for (const key of METRICS)
      if (
        after.metrics?.[key] !== undefined &&
        before.metrics?.[key] !== after.metrics[key]
      )
        timings[key] = after.metrics[key];
    if (Object.keys(timings).length)
      marks.push({
        mark: "timings",
        ...timings,
        startedAt: after.metrics?.startedAt,
        completedAt: after.metrics?.completedAt,
      });
    if (
      !same(before.input, after.input) ||
      !same(before.delivery, after.delivery)
    )
      marks.push({
        mark: "parameters",
        parameters: operationParameters(after),
      });
  }
  const attempts = after.previousAttempts?.length ?? 0;
  if (attempts > (before?.previousAttempts?.length ?? 0))
    marks.push({
      mark: "renewed",
      attempts,
      replaced: after
        .previousAttempts!.slice(before?.previousAttempts?.length ?? 0)
        .map((step) => ({
          step: step.index,
          status: step.status,
          signature: step.signature,
          error: step.error,
        })),
    });
  const old = new Map((before?.steps ?? []).map((step) => [step.index, step]));
  for (const step of after.steps ?? [])
    marks.push(...stepMarks(before ? old.get(step.index) : undefined, step));
  if (after.bundle?.id && before?.bundle?.id !== after.bundle.id)
    marks.push({
      mark: "bundle",
      bundle: after.bundle.id,
      eventAt: after.bundle.lastBroadcastAt,
      attempts: after.bundle.attempts,
      steps: after.bundle.indices,
    });
  const receipts = new Map(
    (before?.events ?? []).map((event) => [event.signature, event]),
  );
  for (const event of after.events ?? []) {
    const known = receipts.get(event.signature);
    if (known && !!known.receiptVerified === !!event.receiptVerified) continue;
    marks.push({
      mark: known ? "receipt-verified" : "receipt",
      signature: event.signature,
      // Block time: when the chain says it happened.
      eventAt: event.timestamp,
      slot: event.slot,
      receiptVerified: event.receiptVerified,
      solDelta: event.solDelta,
      tokens: event.tokens,
      feeLamports: event.feeLamports,
      tipLamports: event.tipLamports,
      rentLockedLamports: event.rentLockedLamports,
      rentReturnedLamports: event.rentReturnedLamports,
      costsComplete: event.costsComplete,
    });
  }
  const zap = after.zapOut;
  if (zap) {
    const was = before?.zapOut;
    if (was?.state !== zap.state || was.message !== zap.message)
      marks.push({
        // The conversion only starts once the closing is finalized: the
        // real transition is out of "waiting" (or of nothing). Resuming a
        // pause also goes back to "swapping", and finalizes nothing.
        mark:
          zap.state === "swapping" && (!was || was.state === "waiting")
            ? "zap-closing-finalized"
            : "zap-state",
        from: was?.state,
        to: zap.state,
        message: zap.message,
      });
    const tokens = new Map((was?.tokens ?? []).map((t) => [t.mint, t]));
    for (const token of zap.tokens ?? []) {
      const known = tokens.get(token.mint);
      if (same(known, token)) continue;
      marks.push({
        mark: !known
          ? "zap-token"
          : token.completed && !known.completed
            ? "zap-token-completed"
            : token.paused && !known.paused
              ? "zap-token-paused"
              : token.operationId && token.operationId !== known.operationId
                ? "zap-swap-created"
                : "zap-token-updated",
        mint: token.mint,
        amount: token.amount,
        child: token.operationId,
        attempts: token.attempts,
        attemptSequence: token.attemptSequence,
        minimumOutputSol: token.minimumOutputSol,
        pauseReason: token.pauseReason,
      });
    }
  }
  if (after.recovery && !same(before?.recovery, after.recovery))
    marks.push({ mark: "recovery", ...after.recovery });
  if (after.closedPnl && !before?.closedPnl)
    marks.push({ mark: "closed-pnl", closedPnl: after.closedPnl });
  return marks;
}

type Rule = PositionExitRule | RangeFollowRule;
const isExitRule = (rule: Rule): rule is PositionExitRule => "config" in rule;

/** Milestones between two versions of a TP/SL or range-follow rule. Pure. A
 * monitor writes its rule on every reading (last PnL, last check): those are
 * in the monitor trail, not here. */
export function ruleMarks(
  kind: "position-exit" | "range-follow",
  before: Rule | null | undefined,
  after: Rule,
): Mark[] {
  const marks: Mark[] = [];
  const exit = isExitRule(after) ? after : undefined;
  const follow = isExitRule(after) ? undefined : after;
  const was = before ?? undefined;
  const wasExit = was && isExitRule(was) ? was : undefined;
  const wasFollow = was && !isExitRule(was) ? was : undefined;
  const settings = exit
    ? { config: exit.config }
    : {
        strategy: follow!.strategy,
        width: follow!.width,
        gap: follow!.gap,
        anchor: follow!.anchor,
        minBin: follow!.minBin,
        maxBin: follow!.maxBin,
        amountY: follow!.amountY,
        limits: follow!.limits,
        priorityFeeLamports: follow!.priorityFeeLamports,
      };
  if (!was)
    marks.push({
      mark: "rule-created",
      kind,
      state: after.state,
      message: after.message,
      openingOperation: after.openingOperation,
      ...settings,
    });
  else {
    if (was.state !== after.state)
      marks.push({
        mark: "rule-state",
        kind,
        from: was.state,
        to: after.state,
        message: after.message,
      });
    if (exit && !same(wasExit?.config, exit.config))
      marks.push({ mark: "rule-config", kind, config: exit.config });
    if (
      follow &&
      wasFollow &&
      (wasFollow.minBin !== follow.minBin ||
        wasFollow.maxBin !== follow.maxBin ||
        wasFollow.anchor !== follow.anchor ||
        wasFollow.moves !== follow.moves ||
        !same(wasFollow.limits, follow.limits))
    )
      marks.push({
        mark: "rule-range",
        kind,
        from: {
          minBin: wasFollow.minBin,
          maxBin: wasFollow.maxBin,
          anchor: wasFollow.anchor,
          moves: wasFollow.moves,
        },
        ...settings,
        moves: follow.moves,
      });
    if (
      follow &&
      wasFollow &&
      wasFollow.deferredReason !== follow.deferredReason
    )
      marks.push({
        mark: "rule-deferred",
        kind,
        reason: follow.deferredReason ?? null,
      });
  }
  if (exit?.trigger && !same(wasExit?.trigger, exit.trigger))
    marks.push({
      mark: "trigger",
      kind,
      trigger: exit.trigger.kind,
      pnlPercent: exit.trigger.pnlPercent,
      pnlSol: exit.trigger.pnlSol,
      pnlUsd: exit.trigger.pnlUsd,
      eventAt: exit.trigger.observedAt,
      slot: exit.trigger.snapshotSlot,
      // The limits this exit runs under.
      config: exit.config,
    });
  if (was?.pendingOperation !== after.pendingOperation)
    marks.push({
      mark: after.pendingOperation
        ? "rule-operation"
        : "rule-operation-cleared",
      kind,
      operation: after.pendingOperation ?? was?.pendingOperation,
      state: after.state,
    });
  if (after.endedAt && !was?.endedAt)
    marks.push({
      mark: "rule-ended",
      kind,
      eventAt: after.endedAt,
      reason: after.endedReason,
    });
  return marks;
}

/** Write the lines of a record under their own identity. A record written
 * inside the scope of ANOTHER operation (a parent saving its conversion swap,
 * a follower reconciling an opening) must not sign its lines with that
 * scope's parent, rule or position: only what the record itself states. */
function own(operation: string | undefined, write: () => void) {
  const scope = logContext().operation;
  if (scope && operation && scope !== operation) withLogContext({}, write);
  else write();
}

/** Repeats of the same line inside this window are counted, not written: a
 * failing loop (a build retried every cycle, a simulation refused on every
 * attempt) would otherwise push everything else out of the file. */
export const REPEAT_WINDOW_MS = 60_000;
const repeats = new Map<string, { at: number; suppressed: number }>();
/** Write `fields` unless the same (subject, content) was written inside the
 * window; the next line written for it says how many were held back. */
function recordOnce(
  event: string,
  subject: unknown,
  content: unknown,
  fields: Record<string, unknown>,
  now = Date.now(),
) {
  const key = `${event}|${String(subject ?? "")}|${JSON.stringify(content) ?? ""}`;
  const seen = repeats.get(key);
  if (seen && now - seen.at >= 0 && now - seen.at < REPEAT_WINDOW_MS) {
    seen.suppressed++;
    return;
  }
  repeats.delete(key);
  repeats.set(key, { at: now, suppressed: 0 });
  while (repeats.size > 500) repeats.delete(repeats.keys().next().value!);
  operationTrail().record(event, {
    ...fields,
    ...(seen?.suppressed ? { repeatsSinceLast: seen.suppressed } : {}),
  });
}
/** Forget what was written (tests). */
export function resetRepeatWindow() {
  repeats.clear();
}

/** Who made the change: the owner through the bot or the panel, or the
 * engine on its own (monitors, recovery). */
const actor = () => currentHistoryOrigin() ?? "engine";

/** The instructions of each transaction of a new operation, decoded from the
 * bytes to be signed (claim flags, minimum amounts, slippage, compute budget,
 * tip): one `built` line after `created`. The decoder (the Meteora IDL) is
 * loaded on first use, never at start. */
function noteBuilt(op: Operation) {
  try {
    if (!op.steps?.some((step) => step.transaction)) return;
    const identity = operationIdentity(op);
    void import("./built-log")
      .then(({ builtInstructions }) => {
        const steps = op.steps
          .filter((step) => step.transaction)
          .map((step) => ({
            step: step.index,
            label: step.label,
            instructions: builtInstructions(step.transaction),
          }));
        own(identity.operation, () =>
          operationTrail().record("timeline", {
            ...identity,
            actor: actor(),
            mark: "built",
            eventAt: op.createdAt,
            steps,
          }),
        );
      })
      .catch((error) => logSwallowed("operation-log:noteBuilt", error));
  } catch {
    /* diagnostics never break the caller */
  }
}

/** Store hook: called with every write of an audited record. */
export function noteRecordChange(
  kind: string,
  id: string,
  before: unknown,
  after: unknown,
) {
  try {
    if (!after || typeof after !== "object") return;
    if (kind === "operation") {
      const op = after as Operation;
      const marks = operationMarks(before as Operation | null, op);
      if (!marks.length) return;
      const identity = operationIdentity(op);
      own(identity.operation, () => {
        for (const mark of marks)
          operationTrail().record("timeline", {
            ...identity,
            actor: actor(),
            ...mark,
          });
      });
      if (!before) noteBuilt(op);
      return;
    }
    if (kind !== "position-exit" && kind !== "range-follow") return;
    const rule = after as Rule;
    const operation = rule.pendingOperation ?? rule.openingOperation;
    own(operation, () => {
      for (const mark of ruleMarks(kind, before as Rule | null, rule))
        operationTrail().record("timeline", {
          rule: id,
          operation,
          position: rule.position,
          pool: rule.pool,
          wallet: rule.wallet,
          actor: actor(),
          ...mark,
        });
    });
  } catch {
    /* a missing milestone never stops the write that produced it */
  }
}

/** An explicit milestone, for what no record change shows. */
export function noteMark(
  mark: string,
  fields: Record<string, unknown> = {},
  op?: Operation,
) {
  try {
    operationTrail().record("timeline", {
      ...(op ? operationIdentity(op) : {}),
      ...fields,
      mark,
    });
  } catch {
    /* diagnostics never break the caller */
  }
}

/** How much of a program log is kept: its end says which instruction failed
 * and with which values. */
export const PROGRAM_LOG_LINES = 40;
export const PROGRAM_LOG_LINE_LENGTH = 400;
export function programLogTail(logs: unknown) {
  if (!Array.isArray(logs)) return undefined;
  return logs
    .slice(-PROGRAM_LOG_LINES)
    .map((line) => String(line).slice(0, PROGRAM_LOG_LINE_LENGTH));
}
const instructionIndexOf = (err: unknown) => {
  const failed =
    err && typeof err === "object"
      ? (err as { InstructionError?: unknown }).InstructionError
      : undefined;
  return Array.isArray(failed) && Number.isInteger(failed[0])
    ? (failed[0] as number)
    : undefined;
};
/** A simulation the cluster refused: the error code AND what the program
 * said. Call it with the simulation value before throwing the short message. */
export function noteSimulationRefusal(
  stage: string,
  value:
    | { err?: unknown; logs?: string[] | null; unitsConsumed?: number }
    | null
    | undefined,
  context: { operation?: Operation; step?: TxStep; slot?: number } = {},
) {
  try {
    if (!value?.err) return;
    const logs = Array.isArray(value.logs) ? value.logs : [];
    const scope = logContext();
    recordOnce(
      "simulation-refused",
      context.operation?.id ?? scope.operation ?? scope.rule ?? scope.position,
      [stage, context.step?.index, value.err],
      {
        ...(context.operation ? operationIdentity(context.operation) : {}),
        ...(context.step ? stepFields(context.step) : {}),
        stage,
        slot: context.slot,
        err: value.err,
        // Which instruction of the transaction failed (a program error is
        // [index, {Custom: code}]).
        instructionIndex: instructionIndexOf(value.err),
        unitsConsumed: value.unitsConsumed,
        logLines: logs.length,
        logs: programLogTail(logs),
      },
    );
  } catch {
    /* diagnostics never break the caller */
  }
}

/** A plan that could not be built, with everything that was asked for: the
 * audit event keeps the safe message, this keeps the values behind it. */
export function noteBuildFailure(
  input: Operation["input"],
  wallet: string,
  error: unknown,
  extra: Record<string, unknown> = {},
) {
  try {
    const failure = errorText(error);
    recordOnce(
      "build-failed",
      input.exitRuleId ?? input.followRuleId ?? input.position ?? input.pool,
      [input.action, failure],
      {
        rule: input.exitRuleId ?? input.followRuleId,
        position: input.position,
        pool: input.pool,
        wallet,
        action: input.action,
        input,
        ...extra,
        error: failure,
      },
    );
  } catch {
    /* diagnostics never break the caller */
  }
}

/** A refusal with the values that were compared: what was expected, what was
 * read and the tolerance between them. `scope` says who refused ("exit",
 * "range-follow", "zap-out") and `reason` is a stable code. A monitor meets
 * the same refusal on every reading: repeats are counted, not written. */
export function noteRefusal(
  scope: string,
  reason: string,
  values: Record<string, unknown> = {},
) {
  try {
    const context = logContext();
    recordOnce(
      "refused",
      values.operation ??
        values.rule ??
        values.position ??
        context.operation ??
        context.rule ??
        context.position,
      // What was read changes on every reading (a countdown, a price):
      // the refusal is the same while what was expected is.
      [scope, reason, values.check, values.expected],
      { ...values, scope, reason },
    );
  } catch {
    /* diagnostics never break the caller */
  }
}

// One line per failed signature: the receipt is read again until verified.
const failedSeen = new Set<string>();
/** A transaction that FAILED on chain, from a `getTransaction` the caller
 * already made to read its receipt: the error and what the program logged.
 * Never a read of its own. */
export function noteFailedTransaction(
  op: Operation,
  step: TxStep,
  tx:
    | {
        slot?: number;
        blockTime?: number | null;
        meta?: {
          err?: unknown;
          logMessages?: string[] | null;
          computeUnitsConsumed?: number;
          fee?: number;
        } | null;
      }
    | null
    | undefined,
) {
  try {
    const meta = tx?.meta;
    if (!meta?.err) return;
    const key = `${op.id}:${step.signature}`;
    if (failedSeen.has(key)) return;
    failedSeen.add(key);
    while (failedSeen.size > 500)
      failedSeen.delete(failedSeen.keys().next().value!);
    const logs = Array.isArray(meta.logMessages) ? meta.logMessages : [];
    operationTrail().record("transaction-failed", {
      ...operationIdentity(op),
      ...stepFields(step),
      slot: tx?.slot,
      eventAt: tx?.blockTime
        ? new Date(tx.blockTime * 1000).toISOString()
        : undefined,
      err: meta.err,
      unitsConsumed: meta.computeUnitsConsumed,
      feeLamports: meta.fee,
      logLines: logs.length,
      logs: programLogTail(logs),
    });
  } catch {
    /* diagnostics never break the caller */
  }
}

// One line per distinct observation: reconciliation re-reads a landed
// position on every cycle until the operation is verified.
const landed = new Map<string, string>();
/** Opening or reposition: the range that was planned against the range the
 * position account shows. `landed` comes from a read the caller already made. */
export function noteLandedRange(
  op: Operation,
  account: { lowerBinId: number; upperBinId: number },
  slot?: number,
) {
  try {
    const planned =
      op.input.minBin !== undefined && op.input.maxBin !== undefined
        ? { minBin: op.input.minBin, maxBin: op.input.maxBin }
        : undefined;
    const seen = `${account.lowerBinId}:${account.upperBinId}`;
    if (landed.get(op.id) === seen) return;
    landed.delete(op.id);
    landed.set(op.id, seen);
    while (landed.size > 500) landed.delete(landed.keys().next().value!);
    const bins = (range: { minBin: number; maxBin: number }) =>
      range.maxBin - range.minBin + 1;
    const real = { minBin: account.lowerBinId, maxBin: account.upperBinId };
    noteMark(
      "landed-range",
      {
        slot,
        planned,
        plannedBins: planned ? bins(planned) : undefined,
        plannedActiveBin: op.details?.activeId,
        plannedAmountX: op.input.amountX,
        plannedAmountY: op.input.amountY,
        strategy: op.input.strategy,
        landed: real,
        landedBins: bins(real),
        matches: planned
          ? planned.minBin === real.minBin && planned.maxBin === real.maxBin
          : undefined,
        shift: planned
          ? {
              minBin: real.minBin - planned.minBin,
              maxBin: real.maxBin - planned.maxBin,
            }
          : undefined,
        toleranceBps: op.input.slippageBps,
        maxActiveBinSlippage: op.details?.maxActiveBinSlippage,
        // Reshape blocks, and the deposit groups of an opening or a
        // deposit: each one lands relative to the active bin of the slot it
        // confirmed in, which is what explains a landed range off the plan.
        groups: op.steps
          .filter(
            (step) =>
              step.reshapeBlock || ["open", "add"].includes(op.input.action),
          )
          .map((step) => ({
            step: step.index,
            ...step.reshapeBlock,
            status: step.status,
            signature: step.signature,
            buildSlot: step.buildContextSlot,
            confirmedSlot: step.metrics?.confirmedSlot,
          })),
      },
      op,
    );
  } catch {
    /* diagnostics never break the caller */
  }
}
