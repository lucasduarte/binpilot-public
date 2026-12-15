import { join } from "node:path";
import BN from "bn.js";
import Decimal from "decimal.js";
import { dataDirectory } from "./engine-control";
import { createRotatingLog, type RotatingLog } from "./engine-log";
import { isSignatureText, redactSecrets } from "./http-errors";
import { logContext } from "./log-context";

/** Field names whose value never reaches a trail, whatever it holds:
 * credentials, signed bytes, and what identifies the owner's chat. */
export const SECRET_KEY =
  /api[-_ ]?key|password|passphrase|senha|secret|private[-_ ]?key|authorization|cookie|mnemonic|keypair|grant|session|chat[-_ ]?id|^callback|^(?:raw|signed)?transactions?$|^signed|^pin$|(?:bot|access|auth|refresh|api|bearer|csrf|control|telegram)[-_ ]?token/i;
/** `token` alone names a credential or a coin ("token: BONK", a mint): the
 * value decides. */
const TOKEN_KEY = /^token$/i;
const tokenSecret = (value: unknown) =>
  typeof value === "string" &&
  value.length >= 16 &&
  !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const SIGNATURE_KEY = /^(?:previous)?signatures?$|^txid$/i;
/** 64 byte-sized integers: a secret key as web3.js prints and stores it. */
const keyBytes = (value: unknown[]) =>
  value.length === 64 &&
  value.every(
    (item) =>
      typeof item === "number" &&
      Number.isInteger(item) &&
      item >= 0 &&
      item <= 255,
  );

/** JSON-safe copy with every string redacted and secret-named fields dropped.
 * Depth and size are bounded: a trail line is evidence, not a dump. */
export function redactFields(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "function" || typeof value === "symbol")
    return undefined;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  if (value instanceof Error) return errorText(value);
  if (typeof value !== "object" || depth >= 6) return undefined;
  // Binary data is never evidence worth a line (and may be key material).
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return `[${value.byteLength} bytes]`;
  // Addresses and big numbers print as their text, not their internals.
  const printable = value as { toBase58?: unknown; toString(): string };
  if (typeof printable.toBase58 === "function")
    return String((printable.toBase58 as () => unknown).call(value));
  if (BN.isBN(value) || Decimal.isDecimal(value)) return value.toString();
  if (value instanceof Map || value instanceof Set)
    return redactFields([...value].slice(0, 200), depth);
  if (Array.isArray(value))
    return keyBytes(value)
      ? "[omitido]"
      : value.slice(0, 200).map((item) => redactFields(item, depth + 1));
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (++count > 200) break;
    const item = (value as Record<string, unknown>)[key];
    out[key] =
      // A flag is never a secret ("localSessionAvailable": true).
      typeof item !== "boolean" &&
      (SECRET_KEY.test(key) || (TOKEN_KEY.test(key) && tokenSecret(item)))
        ? "[omitido]"
        : SIGNATURE_KEY.test(key)
          ? signatures(item, depth)
          : redactFields(item, depth + 1);
  }
  return out;
}
/** A signature field: the signature itself as it is, anything else redacted
 * like any other value. */
function signatures(value: unknown, depth: number): unknown {
  if (isSignatureText(value)) return value;
  if (Array.isArray(value))
    return value.slice(0, 200).map((item) => signatures(item, depth + 1));
  return redactFields(value, depth + 1);
}

/** `Name: message`, followed by its causes: Node reports a network failure as
 * "fetch failed" and keeps the reason in `cause`. */
export function errorText(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return redactSecrets(String(error));
  const cause =
    error.cause !== undefined && depth < 3
      ? ` <- ${errorText(error.cause, depth + 1)}`
      : "";
  return `${redactSecrets(`${error.name}: ${error.message}`)}${cause}`;
}
/** A line is evidence, not a dump. */
export const TRAIL_LINE_LIMIT = 32_000;
/** What a line is about: never cut, whatever its size. */
const IDENTITY = new Set([
  "at",
  "event",
  "mark",
  "operation",
  "parent",
  "rule",
  "position",
  "pool",
  "wallet",
  "action",
  "step",
  "signature",
  "stage",
  "slot",
  "eventAt",
  "status",
  "from",
  "to",
  "scope",
  "reason",
  "kind",
]);
/** The parameters an operation ran under: cut last, and field by field. */
const KEPT_LAST = new Set(["parameters", "input", "config", "limits"]);
const size = (value: unknown) => JSON.stringify(value)?.length ?? 0;
const cut = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { truncated: true, length: text.length, head: text.slice(0, 300) };
};
/** Cut the bulkiest fields of `fields` (in place) until it fits `budget`
 * characters; returns the names that were cut. */
function trim(fields: Record<string, unknown>, budget: number, path = "") {
  const dropped: string[] = [];
  const order = (keys: string[]) =>
    keys.sort((a, b) => size(fields[b]) - size(fields[a]));
  const names = Object.keys(fields).filter((key) => path || !IDENTITY.has(key));
  for (const key of order(names.filter((key) => !KEPT_LAST.has(key)))) {
    if (size(fields) <= budget) return dropped;
    if (size(fields[key]) <= 400) break;
    fields[key] = cut(fields[key]);
    dropped.push(path + key);
  }
  for (const key of order(names.filter((key) => KEPT_LAST.has(key)))) {
    if (size(fields) <= budget) return dropped;
    const value = fields[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const inner = { ...(value as Record<string, unknown>) };
      fields[key] = inner;
      dropped.push(
        ...trim(
          inner,
          Math.max(400, budget - (size(fields) - size(inner))),
          `${path}${key}.`,
        ),
      );
    }
    if (size(fields) > budget && size(fields[key]) > 400) {
      fields[key] = cut(fields[key]);
      dropped.push(path + key);
    }
  }
  return dropped;
}
/** An oversized line, cut to fit: identity and milestone stay whole, the
 * parameters lose only their bulkiest fields, and each field that was cut
 * keeps its size and its beginning. */
export function shortened(
  line: Record<string, unknown>,
  length: number,
  limit = TRAIL_LINE_LIMIT,
) {
  const out: Record<string, unknown> = { ...line };
  const dropped = trim(out, limit - 600);
  const result = { ...out, truncated: true, length, cut: dropped.slice(0, 50) };
  if (size(result) <= limit) return result;
  // Identity fields alone are over the limit (never seen): keep their start.
  const least: Record<string, unknown> = { truncated: true, length };
  for (const key of Object.keys(line))
    if (IDENTITY.has(key)) least[key] = String(line[key]).slice(0, 200);
  return least;
}

export type Trail = {
  file: string;
  record(event: string, fields?: Record<string, unknown>): void;
};
export function createTrail(
  directory: string,
  name: string,
  options: {
    maxBytes?: number;
    files?: number;
    maxAgeMs?: number;
    now?: () => Date;
  } = {},
): Trail {
  const now = options.now ?? (() => new Date());
  const log: RotatingLog = createRotatingLog(directory, name, {
    ...options,
    now,
    raw: true,
  });
  return {
    file: log.file,
    record(event, fields = {}) {
      try {
        const at = now().toISOString();
        // The scope first: what the caller states about a line wins over what
        // the surrounding code is working on. Undefined fields do not erase
        // it (JSON drops them only after the spread).
        const stated = redactFields(fields) as Record<string, unknown>;
        for (const key in stated)
          if (stated[key] === undefined) delete stated[key];
        // `at` and `event` last: a field of the same name never replaces them.
        const whole = { ...logContext(), ...stated, at, event };
        let line = JSON.stringify(whole);
        if (line.length > TRAIL_LINE_LIMIT)
          line = JSON.stringify(shortened(whole, line.length));
        log.write("info", line);
      } catch {
        /* diagnostics never break an exit, a sale or a monitor */
      }
    },
  };
}

const DAY_MS = 24 * 60 * 60_000;
const runtime = globalThis as unknown as {
  binpilotTrails?: Map<string, Trail>;
};
function shared(
  name: string,
  options: { maxBytes: number; files: number; maxAgeMs: number },
) {
  const directory = join(dataDirectory(), "logs");
  const key = join(directory, name);
  const trails = (runtime.binpilotTrails ||= new Map());
  let trail = trails.get(key);
  if (!trail) trails.set(key, (trail = createTrail(directory, name, options)));
  return trail;
}

/** One line per monitor evaluation (TP/SL and range follow): 14 days or
 * 500 MB (50 files of 10 MB), whichever comes first. A dozen positions write
 * about 35 MB a day: 200 MB kept only six days. */
export const monitorTrail = () =>
  shared("monitor.log", {
    maxBytes: 10 * 1024 * 1024,
    files: 49,
    maxAgeMs: 14 * DAY_MS,
  });

/** One line per quote received from Jupiter and the verdict on it (accepted,
 * or refused with the limit that barred it): 30 days, 10 files of 5 MB. */
export const quoteHistory = () =>
  shared("quotes.log", {
    maxBytes: 5 * 1024 * 1024,
    files: 9,
    maxAgeMs: 30 * DAY_MS,
  });

/** Milestones of every operation and rule, one line each, in the order they
 * happened: the single timeline of an operation, plus what explains it
 * (parameters in force, planned against landed range, refused simulations
 * with the program's log). 30 days, 10 files of 5 MB. */
export const operationTrail = () =>
  shared("operations.log", {
    maxBytes: 5 * 1024 * 1024,
    files: 9,
    maxAgeMs: 30 * DAY_MS,
  });

/** What the bot and the notifier showed: text, buttons offered and why a
 * conditional button was left out. Never the bot token, a chat id or what the
 * owner typed. 30 days, 10 files of 5 MB. */
export const telegramTrail = () =>
  shared("telegram.log", {
    maxBytes: 5 * 1024 * 1024,
    files: 9,
    maxAgeMs: 30 * DAY_MS,
  });

/** Original error behind an application-safe message. The interface keeps
 * showing only the safe text; the cause goes to the engine log (console is
 * mirrored there, redacted) tagged with where it happened. */
export function logDiscardedError(
  scope: string,
  error: unknown,
  context: Record<string, string | number | undefined> = {},
) {
  try {
    const tags = Object.entries(context)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${value}`)
      .join(" ");
    // Stack frames only: a multi-line message repeats itself in `stack`.
    const frames =
      error instanceof Error && error.stack
        ? error.stack
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("at "))
            .slice(0, 3)
            .join(" | ")
        : "";
    console.warn(
      `[${scope}] erro original${tags ? ` (${tags})` : ""}: ${errorText(error)}${frames ? ` @ ${redactSecrets(frames)}` : ""}`,
    );
  } catch {
    /* diagnostics never break the caller */
  }
}

/** Every error that was caught and handled instead of propagated (see
 * `logSwallowed`), plus what ended a process or a cycle: one line each, in
 * the order they happened. 30 days, 10 files of 5 MB. */
export const errorTrail = () =>
  shared("errors.log", {
    maxBytes: 5 * 1024 * 1024,
    files: 9,
    maxAgeMs: 30 * DAY_MS,
  });

/** Every failed or slow RPC call and read of an indexer API: which method or
 * path, which host (never a key), the status or error and how long. 14 days
 * or 100 MB (10 files of 10 MB). */
export const networkTrail = () =>
  shared("network.log", {
    maxBytes: 10 * 1024 * 1024,
    files: 9,
    maxAgeMs: 14 * DAY_MS,
  });

/** Lines per minute `network.log` accepts; the same failure (event, method
 * or path and host) inside a minute is counted on the next line instead. */
export const NETWORK_MAX_PER_MINUTE = 120;
const networkLimiter = () => {
  const state = runtime as unknown as {
    binpilotNetworkLimiter?: ReturnType<typeof createLineLimiter>;
  };
  return (state.binpilotNetworkLimiter ??= createLineLimiter({
    windowMs: 60_000,
    perMinute: NETWORK_MAX_PER_MINUTE,
    summary: (held) =>
      networkTrail().record("network-held-back", {
        held,
        perMinuteLimit: NETWORK_MAX_PER_MINUTE,
      }),
  }));
};
/** A failed or slow call in `network.log`, limited: a node that is down
 * fails every call, and each line is a synchronous append on the path of the
 * call. `key` says what counts as the same failure (method or path, host).
 * Never throws. */
export function recordNetwork(
  event: string,
  key: string,
  fields: Record<string, unknown>,
) {
  try {
    const admit = networkLimiter()(`${event}|${key}`);
    if (!admit.write) return;
    networkTrail().record(event, {
      ...fields,
      ...(admit.repeats ? { repeatsSinceLast: admit.repeats } : {}),
    });
  } catch {
    /* diagnostics never break a call */
  }
}

/** Process lifecycle (start, stop, signal, restart request) and owner
 * actions that change what the bot does (settings, keep list, vault lock,
 * pause of all automations). Few lines a day: 90 days, 10 files of 2 MB. */
export const systemTrail = () =>
  shared("system.log", {
    maxBytes: 2 * 1024 * 1024,
    files: 9,
    maxAgeMs: 90 * DAY_MS,
  });

/** The audit inputs that are not operations (automation rules, vault, api,
 * client and system events: who, what, before to after): about a hundred a
 * day. Its own file and budget, so a burst of them cannot push lifecycle
 * history out of `system.log`. 30 days, 10 files of 5 MB. */
export const auditTrail = () =>
  shared("audit.log", {
    maxBytes: 5 * 1024 * 1024,
    files: 9,
    maxAgeMs: 30 * DAY_MS,
  });

/** One line in `audit.log`. Never throws. */
export function recordAuditLine(
  event: string,
  fields: Record<string, unknown>,
) {
  try {
    auditTrail().record(event, fields);
  } catch {
    /* diagnostics never break the caller */
  }
}

/** One line in `system.log`. Never throws. */
export function recordSystem(event: string, fields: Record<string, unknown>) {
  try {
    systemTrail().record(event, fields);
  } catch {
    /* diagnostics never break the caller */
  }
}

/** The same failure again, inside this window, is counted instead of written. */
export const SWALLOWED_REPEAT_WINDOW_MS = 60_000;
export const SWALLOWED_MAX_PER_MINUTE = 120;
const MESSAGE_KEY_LENGTH = 120;
/** What makes two failures "the same": the context and the message without
 * its numbers and long ids (slots, amounts, signatures, addresses). */
function failureKey(context: string, message: string) {
  return `${context}|${message
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, "…")
    .replace(/\d+/g, "#")
    .slice(0, MESSAGE_KEY_LENGTH)}`;
}
/** `Error` → name, message (with causes), code and the first stack frames:
 * redacted, bounded. Never throws. */
function errorFields(error: unknown) {
  try {
    const frames =
      error instanceof Error && error.stack
        ? error.stack
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("at "))
            .slice(0, 3)
            .map((line) => redactSecrets(line).slice(0, 200))
        : undefined;
    const code = (error as { code?: unknown } | null)?.code;
    return {
      name: error instanceof Error ? error.name : typeof error,
      error: errorText(error).slice(0, 2000),
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
      ...(frames?.length ? { frames } : {}),
    };
  } catch {
    return { error: "erro ilegível" };
  }
}

/** Decides which lines of a failing loop are written: the same key inside
 * `windowMs` is counted, not written (the next line written for it says how
 * many were held back), and at most `perMinute` lines in all; what exceeds
 * it is counted and reported once by `summary`. `bypass` always writes (and
 * does not count against the limits). Pure but for the clock. */
export function createLineLimiter(options: {
  windowMs: number;
  perMinute: number;
  summary: (held: number) => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const seen = new Map<string, { at: number; held: number }>();
  let minute = { at: 0, written: 0, held: 0 };
  return function admit(key: string, bypass = false) {
    const at = now();
    if (bypass) return { write: true, repeats: 0 };
    const before = seen.get(key);
    if (before && at >= before.at && at - before.at < options.windowMs) {
      before.held++;
      return { write: false, repeats: 0 };
    }
    if (at - minute.at >= 60_000 || at < minute.at) {
      if (minute.held) options.summary(minute.held);
      minute = { at, written: 0, held: 0 };
    }
    if (minute.written >= options.perMinute) {
      minute.held++;
      return { write: false, repeats: 0 };
    }
    minute.written++;
    seen.delete(key);
    seen.set(key, { at, held: 0 });
    while (seen.size > 500) seen.delete(seen.keys().next().value!);
    return { write: true, repeats: before?.held ?? 0 };
  };
}

/** What ends a process: always written, never held back by a limit. */
const NEVER_HELD = new Set(["uncaught-exception", "unhandled-rejection"]);
/** Lines per minute for the other failures that interrupt something larger
 * (a cycle, the bot's polling): their own budget, so a flood of swallowed
 * errors cannot use it up. */
export const FAILURE_MAX_PER_MINUTE = 60;

export type ErrorLogger = ReturnType<typeof createErrorLogger>;
/** The error recorder, with its clock and destination injectable (tests).
 * `swallowed` lines share one budget; every other event (a failing cycle,
 * the bot's polling) has a reserved one; a crash (uncaught exception,
 * unhandled rejection) is always written. */
export function createErrorLogger(
  record: (event: string, fields: Record<string, unknown>) => void,
  now: () => number = Date.now,
) {
  const swallowed = createLineLimiter({
    windowMs: SWALLOWED_REPEAT_WINDOW_MS,
    perMinute: SWALLOWED_MAX_PER_MINUTE,
    now,
    summary: (held) =>
      record("errors-held-back", {
        context: "error-log",
        held,
        perMinuteLimit: SWALLOWED_MAX_PER_MINUTE,
      }),
  });
  const failures = createLineLimiter({
    windowMs: SWALLOWED_REPEAT_WINDOW_MS,
    perMinute: FAILURE_MAX_PER_MINUTE,
    now,
    summary: (held) =>
      record("errors-held-back", {
        context: "failure-log",
        held,
        perMinuteLimit: FAILURE_MAX_PER_MINUTE,
      }),
  });
  return function recordError(
    event: string,
    context: string,
    error: unknown,
    fields: Record<string, unknown> = {},
  ) {
    try {
      const detail = errorFields(error);
      const key = failureKey(`${event}|${context}`, String(detail.error));
      const admit = (event === "swallowed" ? swallowed : failures)(
        key,
        NEVER_HELD.has(event),
      );
      if (!admit.write) return;
      record(event, {
        ...fields,
        context,
        ...detail,
        ...(admit.repeats ? { repeatsSinceLast: admit.repeats } : {}),
      });
    } catch {
      /* logging an error never raises one */
    }
  };
}
const errorLogger = () => {
  const state = runtime as unknown as { binpilotErrorLogger?: ErrorLogger };
  return (state.binpilotErrorLogger ??= createErrorLogger((event, fields) =>
    errorTrail().record(event, fields),
  ));
};

/** An error the code caught and did not pass on (or turned into a fallback
 * value): one line in `errors.log` with where it happened (`context`, as
 * `module:operation`), what failed and the first stack frames, redacted.
 * The same failure repeating inside a minute is counted on the next line, not
 * written, so a hot loop costs a map lookup. Never throws, never waits and
 * never reads the network: safe inside a sale or a monitor. Not for what is
 * expected control flow ("the file does not exist yet"). */
export function logSwallowed(
  context: string,
  error: unknown,
  fields: Record<string, unknown> = {},
) {
  errorLogger()("swallowed", context, error, fields);
}
/** A failure that ended or interrupted something larger than one call
 * (unhandled rejection, uncaught exception, an engine cycle): the same line
 * format as `logSwallowed`, under its own event name and with a budget of
 * its own (a crash is never held back). */
export function logFailure(
  event: string,
  context: string,
  error: unknown,
  fields: Record<string, unknown> = {},
) {
  errorLogger()(event, context, error, fields);
}
