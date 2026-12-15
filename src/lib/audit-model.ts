import type { Operation, PositionExitRule, RangeFollowRule } from "./types";

export type AuditLevel = "info" | "warning" | "error";
export type AuditCategory =
  | "operation"
  | "automation"
  | "api"
  | "vault"
  | "client"
  | "system";
export interface AuditEvent {
  id: string;
  timestamp: string;
  wallet: string;
  category: AuditCategory;
  level: AuditLevel;
  message: string;
  operation?: string;
  position?: string;
  data?: Record<string, unknown>;
}
export type AuditInput = Omit<AuditEvent, "id" | "timestamp">;
export interface AuditQuery {
  before?: string;
  level?: AuditLevel;
  category?: AuditCategory;
  search?: string;
  limit?: number;
}

// The same policy applies to new records and historical reads/exports.
export function isBlockchainAudit(event: AuditInput): boolean {
  if (event.category === "operation") return true;
  if (event.category !== "automation" || !event.position) return false;
  // The switch of an automation that sells (taxas ao sair por cima): who
  // turned it on or off, and when, explains what it did or did not sell.
  if (event.data?.switched === true) return true;
  const changed = event.data?.changed;
  if (!Array.isArray(changed))
    return event.level === "error" || event.level === "warning";
  const after = (event.data?.after || {}) as Record<string, unknown>;
  if (!event.data?.before) return "config" in after;
  const before = event.data.before as Record<string, unknown>;
  return (
    changed.some((key) =>
      [
        "config",
        "trigger",
        "pendingOperation",
        "moves",
        "minBin",
        "maxBin",
        "position",
      ].includes(key),
    ) ||
    (changed.includes("state") &&
      (!!event.operation ||
        !!before.pendingOperation ||
        ["entered", "completed", "moving", "exiting"].includes(
          String(after.state),
        )))
  );
}

// Free-form provider errors can contain credential-bearing URLs. Signed bytes,
// private keys and headers never enter the allowlisted record projections below.
export function auditText(value: string) {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL omitida]")
    .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, "Bearer [omitido]")
    .replace(
      /((?:api[-_ ]?key|password|passphrase|secret(?:key)?|private[-_ ]?key|authorization|cookie|token|mnemonic|seed(?:phrase)?)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[omitido]",
    )
    .replace(/\[(?:\s*\d{1,3}\s*,){31,}\s*\d{1,3}\s*\]/g, "[bytes omitidos]")
    .replace(/\b[A-Za-z0-9+/=_-]{80,}\b/g, "[dados longos omitidos]")
    .slice(0, 2000);
}
function safeData(value: unknown, key = "", depth = 0): unknown {
  if (depth > 8) return "[limite]";
  if (
    /secret|private|password|passphrase|cookie|authorization|apikey|api_key|transaction|ciphertext|session|grant/i.test(
      key,
    )
  )
    return "[omitido]";
  if (typeof value === "string") {
    // A public transaction signature is useful for tracing, but only in its
    // dedicated field. All other long strings are redacted.
    if (key === "signature" && /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(value))
      return value;
    return auditText(value);
  }
  if (Array.isArray(value))
    return value.slice(0, 300).map((item) => safeData(item, key, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([k, v]) => [k, safeData(v, k, depth + 1)]),
    );
  return value;
}
export function sanitizeAudit(input: AuditInput): AuditInput {
  return {
    ...input,
    message: auditText(input.message),
    data: input.data
      ? (safeData(input.data) as Record<string, unknown>)
      : undefined,
  };
}
export const auditedKinds = new Set([
  "operation",
  "range-follow",
  "position-exit",
  "auto-grid-dual",
]);
function projection(
  kind: string,
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value) return undefined;
  if (kind === "operation") {
    const op = value as Operation;
    const step = (s: Operation["steps"][number]) => ({
      index: s.index,
      label: s.label,
      status: s.status,
      signature: s.signature,
      error: s.error,
      simulation: s.simulation,
      broadcastAttempts: s.broadcastAttempts,
      submittedAt: s.submittedAt,
      metrics: s.metrics,
    });
    return {
      action: op.input?.action,
      pool: op.input?.pool || op.details?.pool,
      position: op.input?.position || op.details?.position,
      strategy: op.input?.strategy,
      minBin: op.input?.minBin,
      maxBin: op.input?.maxBin,
      amountX: op.input?.amountX,
      amountY: op.input?.amountY,
      zapRequested: op.input?.zapOut,
      exitTriggerKind: op.details?.exitTrigger,
      exitBlockedTokens: op.details?.exitBlockedTokens,
      executionLimits: {
        // (Dollar world: `zapMinOutputSol` is in US$.)
        ...(op.input?.quote ? { quote: op.input.quote } : {}),
        slippageBps: op.input?.slippageBps,
        priorityFeeLamports: op.input?.priorityFeeLamports,
        zapMaxPriceImpactBps: op.input?.zapMaxPriceImpactBps,
        zapMinOutputSol: op.input?.zapMinOutputSol,
      },
      swap: {
        inputMint: op.input?.inputMint,
        outputMint: op.input?.outputMint,
        amount: op.input?.swapAmount,
      },
      reshapeMode: op.input?.reshapeMode,
      removeBps: op.input?.removeBps,
      removeBins:
        op.input?.removeFromBin !== undefined
          ? [op.input.removeFromBin, op.input.removeToBin]
          : undefined,
      exitTrigger: op.input?.exitTrigger,
      status: op.status,
      summary: op.summary,
      verified: op.verified,
      steps: op.steps?.map(step),
      previousAttempts: op.previousAttempts?.map(step),
      recovery: op.recovery,
      zapOut: op.zapOut,
      metrics: op.metrics,
      receipts: op.events?.map((event) => ({
        signature: event.signature,
        slot: event.slot,
        timestamp: event.timestamp,
        receiptVerified: event.receiptVerified,
        solDelta: event.solDelta,
        tokens: event.tokens,
        feeLamports: event.feeLamports,
        tipLamports: event.tipLamports,
        rentLockedLamports: event.rentLockedLamports,
        rentReturnedLamports: event.rentReturnedLamports,
        costsComplete: event.costsComplete,
        transferFees: event.transferFees,
      })),
    };
  }
  if (kind === "position-exit") {
    const rule = value as PositionExitRule;
    return {
      state: rule.state,
      config: rule.config,
      position: rule.position,
      pool: rule.pool,
      pendingOperation: rule.pendingOperation,
      trigger: rule.trigger,
      lastPnlPercent: rule.lastPnlPercent,
      message: rule.message,
    };
  }
  if (kind === "auto-grid-dual") {
    // The Auto Grid dual's rule (auto-grid-dual-policy.ts), as the range
    // follower's: its state, band, counters, link and settings.
    const rule = value as Record<string, unknown>;
    return {
      state: rule.state,
      position: rule.position,
      pool: rule.pool,
      minBin: rule.minBin,
      maxBin: rule.maxBin,
      referenceBin: rule.referenceBin,
      moves: rule.moves,
      rebalances: rule.rebalances,
      failures: rule.failures,
      pendingOperation: rule.pendingOperation,
      settings: rule.settings,
      currentShape: rule.currentShape,
      message: rule.message,
    };
  }
  if (kind === "range-follow") {
    const rule = value as RangeFollowRule;
    return {
      state: rule.state,
      position: rule.position,
      pool: rule.pool,
      strategy: rule.strategy,
      minBin: rule.minBin,
      maxBin: rule.maxBin,
      moves: rule.moves,
      failures: rule.failures,
      pendingOperation: rule.pendingOperation,
      limits: rule.limits,
      message: rule.message,
    };
  }
}
export function auditRecordChange(
  kind: string,
  id: string,
  wallet: string,
  before: unknown,
  after: unknown,
): AuditInput | undefined {
  if (!auditedKinds.has(kind)) return;
  const old = projection(kind, before);
  const next = projection(kind, after)!;
  const changed = Object.keys(next).filter(
    (key) => JSON.stringify(old?.[key]) !== JSON.stringify(next[key]),
  );
  if (old && !changed.length) return;
  const state = String(next.status || next.state || "atualizada");
  const failed =
    state === "failed" ||
    (next.steps as { status: string }[] | undefined)?.some(
      (s) => s.status === "failed",
    );
  const event: AuditInput = {
    wallet,
    category: kind === "operation" ? "operation" : "automation",
    level: failed
      ? "error"
      : ["partial", "paused", "cancelled"].includes(state)
        ? "warning"
        : "info",
    operation:
      kind === "operation" ? id : (next.pendingOperation as string | undefined),
    position: next.position as string | undefined,
    message: `${kind === "operation" ? `Operação ${next.action || ""}` : kind === "position-exit" ? "TP/SL" : kind === "auto-grid-dual" ? "Auto Grid dual" : "Acompanhamento"} · ${old ? state : "criada"}`,
    data: {
      record: id,
      changed,
      before: old
        ? Object.fromEntries(changed.map((k) => [k, old[k] ?? null]))
        : null,
      after: old
        ? Object.fromEntries(changed.map((k) => [k, next[k] ?? null]))
        : next,
    },
  };
  return isBlockchainAudit(event) ? event : undefined;
}
