import { createLineLimiter, logFailure, recordSystem } from "./diagnostic-log";

/** What the owner did through the panel, one line in `system.log` per
 * request that changes something (and per failing read): the route, the
 * command, the values of the non-sensitive fields, the status and how long it
 * took. The body is summarized by an allow-list, never copied: a settings
 * save can carry an API key, a vault request a password or a seed phrase.
 * Nothing here can throw into a request. */

/** Routes whose body is never looked at, only counted. */
const SENSITIVE_ROUTES = new Set([
  "vault",
  "session",
  "challenge",
  "logout",
  "settings",
  "rpc-nodes",
  "sentiments",
]);
/** String fields whose value is safe to keep (identifiers and choices). */
const KEPT_STRINGS =
  /^(?:command|action|mode|strategy|pool|position|mint|operation|rule|kind|type|state|reason|network|preset|anchor|side|scope|id|wallet|source)$/i;
const SECRETISH =
  /key|token|secret|password|passphrase|senha|seed|mnemonic|url|webhook|phone|authorization|cookie|signature|transaction/i;

/** `{ command: "pause", pool: "…", minBin: 3, enabled: true }` → the same
 * with only safe values; nested objects one level, arrays by length. */
export function summarizeBody(
  route: string,
  body: unknown,
  depth = 0,
): unknown {
  if (SENSITIVE_ROUTES.has(route))
    return body && typeof body === "object"
      ? { fields: Object.keys(body as object).slice(0, 40) }
      : undefined;
  if (body === null || typeof body !== "object") return undefined;
  if (Array.isArray(body)) return { items: body.length };
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(body)) {
    if (++count > 40) break;
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number")
      out[key] = Number.isFinite(value) ? value : null;
    else if (typeof value === "string")
      out[key] =
        KEPT_STRINGS.test(key) && !SECRETISH.test(key) && value.length <= 64
          ? value
          : `[${value.length} chars]`;
    else if (Array.isArray(value)) out[key] = { items: value.length };
    else if (value && typeof value === "object" && depth < 1)
      out[key] = SECRETISH.test(key)
        ? { fields: Object.keys(value).slice(0, 20) }
        : summarizeBody(route, value, depth + 1);
  }
  return out;
}

/** Route without the identifiers in it (`operation/<id>/cancel` →
 * `operation/:id/cancel`), so requests group by what they do. */
export function routeShape(path: string[]) {
  return path
    .map((part, index) =>
      index > 0 && /^[A-Za-z0-9:_-]{16,}$/.test(part) ? ":id" : part,
    )
    .join("/");
}

const MAX_BODY_BYTES = 64 * 1024;
/** The summary of a request's JSON body, read from a clone so the handler
 * still gets the original. Undefined when there is none or it is large. */
export async function requestSummary(request: Request, path: string[]) {
  try {
    if (request.method === "GET" || request.method === "HEAD") return undefined;
    const length = Number(request.headers.get("content-length") ?? "0");
    if (!(length > 0) || length > MAX_BODY_BYTES) return undefined;
    return summarizeBody(path[0] ?? "", await request.clone().json());
  } catch {
    return undefined;
  }
}

/** A failing read (a 401 while the vault is locked, polled every few
 * seconds) is counted, not written each time: once a minute per route and
 * status, 60 lines a minute in all. What the owner CHANGES is never limited. */
const failingReads = createLineLimiter({
  windowMs: 60_000,
  perMinute: 60,
  summary: (held) => recordSystem("panel-requests-held-back", { held }),
});

const readsOnly = (route: string, body: unknown) =>
  route === "split-ladder" &&
  (body as { action?: unknown } | undefined)?.action === "list";

export function notePanelRequest(fields: {
  method: string;
  path: string[];
  status?: number;
  ms: number;
  requestId?: string;
  body?: unknown;
  /** Why a 4xx was refused (the panel's own message). */
  reason?: string;
  error?: unknown;
}) {
  try {
    const route = routeShape(fields.path);
    const write =
      fields.method !== "GET" &&
      fields.method !== "HEAD" &&
      !readsOnly(route, fields.body);
    const failed = (fields.status ?? 500) >= 400;
    // A read that worked is traffic, not an event.
    if (!write && !failed) return;
    const admit = write
      ? { write: true, repeats: 0 }
      : failingReads(`${fields.method}|${route}|${fields.status}`);
    if (!admit.write) return;
    recordSystem("panel-request", {
      ...(admit.repeats ? { repeatsSinceLast: admit.repeats } : {}),
      actor: "manual_panel",
      method: fields.method,
      route,
      status: fields.status,
      ms: fields.ms,
      requestId: fields.requestId,
      body: fields.body,
      ...(fields.reason ? { reason: fields.reason } : {}),
    });
    if (fields.error !== undefined)
      logFailure("panel-request-threw", `panel:${route}`, fields.error, {
        method: fields.method,
        requestId: fields.requestId,
      });
  } catch {
    /* a lost line never changes a response */
  }
}
