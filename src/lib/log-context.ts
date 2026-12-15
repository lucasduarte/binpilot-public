import { AsyncLocalStorage } from "node:async_hooks";

/** What the code running right now is working on. Diagnostic trails and the
 * engine log add these identifiers to every line written inside the scope, so
 * a trigger, its operation, the child swaps, the quotes and the notices can be
 * joined by id instead of by searching for a position address.
 *
 * Only public identifiers belong here (record ids and addresses). */
export type LogContext = {
  operation?: string;
  /** Zap Out parent of a conversion swap. */
  parent?: string;
  /** TP/SL or range-follow rule id. */
  rule?: string;
  position?: string;
  pool?: string;
};

const state = globalThis as unknown as {
  binpilotLogContext?: AsyncLocalStorage<LogContext>;
};
const storage = (state.binpilotLogContext ??=
  new AsyncLocalStorage<LogContext>());

const KEYS = ["operation", "parent", "rule", "position", "pool"] as const;
function clean(context: LogContext): LogContext {
  const out: LogContext = {};
  for (const key of KEYS) {
    const value = context[key];
    if (typeof value === "string" && value) out[key] = value.slice(0, 200);
  }
  return out;
}

/** Run `work` under `context`. The scope REPLACES the current one instead of
 * extending it: a monitor armed while an operation was executing inherits that
 * operation's scope in its timers, and must not sign later lines with it. */
export function withLogContext<T>(context: LogContext, work: () => T): T {
  let scope: LogContext;
  try {
    scope = clean(context);
  } catch {
    return work();
  }
  return storage.run(scope, work);
}
/** Like `withLogContext`, keeping the identifiers `context` does not set. */
export function extendLogContext<T>(context: LogContext, work: () => T): T {
  return withLogContext({ ...storage.getStore(), ...clean(context) }, work);
}
export function logContext(): LogContext {
  try {
    return storage.getStore() ?? {};
  } catch {
    return {};
  }
}

/** A conversion swap's id carries its parent: `<parent>:zap:<mint>:<n>`
 * (zap-out.ts). */
export function operationScope(id: string): LogContext {
  // Never throws: it runs before the function it scopes validates its input.
  if (typeof id !== "string") return {};
  const cut = id.indexOf(":zap:");
  return cut > 0
    ? { operation: id, parent: id.slice(0, cut) }
    : { operation: id };
}
/** ` {op=… rule=…}` for a plain text line; empty outside any scope, and an id
 * the text already shows is not repeated. */
export function logContextTag(text = "") {
  const context = logContext();
  const parts: string[] = [];
  for (const [key, label] of [
    ["operation", "op"],
    ["parent", "parent"],
    ["rule", "rule"],
    ["position", "pos"],
  ] as const) {
    const value = context[key];
    if (value && !text.includes(value)) parts.push(`${label}=${value}`);
  }
  return parts.length ? ` {${parts.join(" ")}}` : "";
}
