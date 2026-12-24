import { captureRpcMeasurement, recordRpcMethod } from "./rpc-measurement";
import {
  DEFAULT_RPC_MAX_CONCURRENCY,
  DEFAULT_RPC_MIN_INTERVAL_MS,
  rpcMaxConcurrency,
  rpcMinIntervalMs,
} from "./runtime-config";
import type { RpcMeasurement } from "./types";
import { AsyncLocalStorage } from "node:async_hooks";
import { errorText, recordNetwork } from "./diagnostic-log";
import { redactSecrets } from "./http-errors";
import { noteRpcCreditUse, noteRpcRefusal } from "./rpc-credits";
import { rpcBodyMethods } from "./rpc-credits-model";

/** Process-wide pressure control for one RPC endpoint. No response cache and no
 * implicit retry: signed sends retain their exact bytes and recovery ownership. */
export class RpcRateLimitError extends Error {
  constructor(
    public readonly retryAfterMs: number,
    /** The provider's answer (first 512 characters): "max usage reached"
     * means the plan's credits are gone (rpc-credits.ts). */
    public readonly providerText = "",
  ) {
    super(
      `RPC limitou as consultas (429). A fila aguarda ${Math.ceil(retryAfterMs / 1000)}s antes de novas chamadas. Tente novamente após essa pausa.`,
    );
  }
}

// Lower lanes dispatch first. Sends bypass spacing and the read concurrency
// limit; aged reads are promoted, but never ahead of confirmations or sends.
const SEND_LANE = 0,
  CONFIRMATION_LANE = 1,
  EXECUTION_LANE = 2,
  MONITOR_LANE = 3,
  BACKGROUND_LANE = 4;
const AGE_PROMOTION_MS = 5000;
const RECOVERY_SUCCESSES = 10;
const MAX_INTERVAL_MS = 1000;

type Pending = {
  method: string;
  lane: number;
  measurement?: RpcMeasurement;
  queuedAt: number;
  run: () => Promise<Response>;
  resolve: (value: Response) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal;
  abort: () => void;
};

export type RpcSchedulerOptions = {
  intervalMs: number;
  concurrency: number;
  maxQueue: number;
  /** Monotonic clock for spacing/cooldowns. Wall-clock steps (NTP, mocked
   * Date.now) must never stall or flood the queue. */
  now?: () => number;
};

export function rpcRetryDelay(value: string | null, now = Date.now()) {
  if (!value) return 2000;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(1000, delay) : 2000;
}

const confirmation = new Set([
  "simulateTransaction",
  "getSignatureStatuses",
  "getLatestBlockhash",
  "getBlockHeight",
  // The finalized height and slot of the expiry proof (transaction-rpc).
  "getEpochInfo",
]);

// JSON-RPC providers frequently answer HTTP 200 with a rate-limit error body.
// Only small bodies can be errors; large account payloads are never parsed here.
export function rpcBodyPressure(text: string): "rate-limit" | "busy" | null {
  if (text.length > 4096 || !text.includes('"error"')) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  let result: "rate-limit" | "busy" | null = null;
  for (const entry of Array.isArray(body) ? body : [body]) {
    const error = (entry as { error?: { code?: unknown; message?: unknown } })
      ?.error;
    if (!error || typeof error !== "object") continue;
    const message = typeof error.message === "string" ? error.message : "";
    if (
      Number(error.code) === -32429 ||
      /rate.?limit|too many requests/i.test(message)
    )
      return "rate-limit";
    if (Number(error.code) === -32005) result = "busy";
  }
  return result;
}

/** The middle value (the mean of the two middle ones), or undefined. */
function median(values: number[]) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export class RpcScheduler {
  private queue: Pending[] = [];
  private active = 0;
  private limited = 0;
  private lowActive = 0;
  private backgroundActive = 0;
  private blockedUntil = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private base: number;
  private interval: number;
  private tokens: number;
  private refilledAt: number;
  private successes = 0;
  private rateLimits = 0;
  private requests = 0;
  private startedAt = new Date().toISOString();
  private queueMs = 0;
  private requestMs = 0;
  private lastRateLimitAt?: string;
  /** Requests of the last 5 minutes: when, whether rate limited, how long
   * each took once answered (`ms`) and whether it failed. */
  private recent: {
    at: number;
    rateLimited: boolean;
    ms?: number;
    failed?: boolean;
  }[] = [];
  private readonly clock: () => number;

  constructor(
    private readonly options: RpcSchedulerOptions = {
      intervalMs: DEFAULT_RPC_MIN_INTERVAL_MS,
      concurrency: DEFAULT_RPC_MAX_CONCURRENCY,
      maxQueue: 64,
    },
  ) {
    this.clock = options.now ?? (() => performance.now());
    this.base = Math.max(0, options.intervalMs);
    this.interval = this.base;
    this.tokens = this.burst();
    this.refilledAt = this.clock();
  }

  /** Applies a new configured minimum without discarding an active backoff. */
  setBaseInterval(intervalMs: number) {
    if (!Number.isFinite(intervalMs) || intervalMs < 0) return;
    const backoff = this.interval - this.base;
    this.base = Math.min(MAX_INTERVAL_MS, Math.floor(intervalMs));
    this.interval = Math.min(MAX_INTERVAL_MS, this.base + Math.max(0, backoff));
  }

  status() {
    this.recent = this.recent.filter((item) => item.at > Date.now() - 300000);
    return {
      startedAt: this.startedAt,
      queueMs: this.queueMs,
      requestMs: this.requestMs,
      lastRateLimitAt: this.lastRateLimitAt,
      recentRequests: this.recent.length,
      recentRateLimits: this.recent.filter((item) => item.rateLimited).length,
      // The RPC's latency as the bot lives it (the top bar): the median of
      // its real requests answered in the last 5 minutes, no ping of its
      // own (no credit spent). Undefined without one.
      recentLatencyMs: median(
        this.recent.flatMap((item) =>
          item.ms !== undefined && !item.rateLimited && !item.failed
            ? [item.ms]
            : [],
        ),
      ),
      recentFailures: this.recent.filter((item) => item.failed).length,
      active: this.active,
      queued: this.queue.length,
      requests: this.requests,
      rateLimits: this.rateLimits,
      intervalMs: this.interval,
      cooldownMs: Math.max(0, Math.ceil(this.blockedUntil - this.clock())),
    };
  }

  run(
    method: string,
    run: () => Promise<Response>,
    signal: AbortSignal,
  ): Promise<Response> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const lane = laneFor(method);
    if (lane !== SEND_LANE && this.queue.length >= this.options.maxQueue)
      return Promise.reject(
        new Error(
          "RPC ocupado. Aguarde a fila de consultas antes de tentar novamente.",
        ),
      );
    return new Promise((resolve, reject) => {
      const pending: Pending = {
        method,
        lane,
        measurement: captureRpcMeasurement(),
        queuedAt: this.clock(),
        run,
        resolve,
        reject,
        signal,
        abort: () => {
          const index = this.queue.indexOf(pending);
          if (index < 0) return;
          this.queue.splice(index, 1);
          reject(signal.reason);
          this.pump();
        },
      };
      signal.addEventListener("abort", pending.abort, { once: true });
      this.queue.push(pending);
      this.pump();
    });
  }

  /** Rejects every queued request without sending it. */
  discardQueued(reason: unknown) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const queued = this.queue;
    this.queue = [];
    for (const item of queued) {
      item.signal.removeEventListener("abort", item.abort);
      item.reject(reason);
    }
  }

  private burst() {
    // Bursts are a healthy-endpoint privilege; backoff sends one at a time.
    return this.interval > this.base
      ? 1
      : Math.max(1, this.options.concurrency);
  }

  private refill(now: number) {
    const capacity = this.burst();
    this.tokens =
      this.interval <= 0
        ? capacity
        : Math.min(
            capacity,
            this.tokens + Math.max(0, now - this.refilledAt) / this.interval,
          );
    this.refilledAt = now;
  }

  private arm(delay: number) {
    this.timer = setTimeout(
      () => this.pump(),
      Math.max(1, Math.min(Math.ceil(delay), 30000)),
    );
  }

  /** Applies a new configured read concurrency (1-16) to later dispatches. */
  setConcurrency(concurrency: number) {
    if (!Number.isSafeInteger(concurrency)) return;
    this.options.concurrency = Math.max(1, Math.min(16, concurrency));
  }

  // Monitor and background reads may use every read slot but one:
  // confirmations and execution reads always find a free slot instead of
  // waiting behind slow reads. Background reads (getProgramAccounts, history,
  // receipts) leave one more to the protection monitors (TP/SL, follow), so
  // two slow discoveries never hold a TP/SL read. Aging never lifts this.
  private lowSlots() {
    return this.options.concurrency > 1
      ? this.options.concurrency - 1
      : this.options.concurrency;
  }

  private backgroundSlots() {
    return Math.max(1, this.lowSlots() - 1);
  }

  private select(now: number, allowLow: boolean, allowBackground: boolean) {
    let best = -1,
      bestLane = Infinity;
    this.queue.forEach((item, index) => {
      if (!allowLow && item.lane > EXECUTION_LANE) return;
      if (!allowBackground && item.lane === BACKGROUND_LANE) return;
      const lane =
        item.lane <= EXECUTION_LANE
          ? item.lane
          : Math.max(
              EXECUTION_LANE,
              item.lane - Math.floor((now - item.queuedAt) / AGE_PROMOTION_MS),
            );
      if (lane < bestLane) {
        best = index;
        bestLane = lane;
      }
    });
    return best;
  }

  private pump() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (;;) {
      if (!this.queue.length) return;
      const now = this.clock();
      if (this.blockedUntil > now) return this.arm(this.blockedUntil - now);
      // Signed sends are latency critical and already deduplicated by their
      // owners: only a 429 cooldown may hold them back.
      const sends = this.queue.filter((item) => item.lane === SEND_LANE);
      if (sends.length) {
        this.queue = this.queue.filter((item) => item.lane !== SEND_LANE);
        for (const item of sends) this.dispatch(item, now, false);
        continue;
      }
      if (this.limited >= this.options.concurrency) return;
      const index = this.select(
        now,
        this.lowActive < this.lowSlots(),
        this.backgroundActive < this.backgroundSlots(),
      );
      // Only low-lane reads are queued and their share is in use.
      if (index < 0) return;
      this.refill(now);
      if (this.tokens < 1) return this.arm((1 - this.tokens) * this.interval);
      const [item] = this.queue.splice(index, 1);
      if (this.dispatch(item, now, true)) this.tokens -= 1;
    }
  }

  private dispatch(item: Pending, now: number, limited: boolean) {
    item.signal.removeEventListener("abort", item.abort);
    if (item.signal.aborted) {
      item.reject(item.signal.reason);
      return false;
    }
    const queuedFor = Math.max(0, Math.round(now - item.queuedAt));
    this.queueMs += queuedFor;
    if (item.measurement) {
      item.measurement.requests++;
      item.measurement.queueMs += queuedFor;
    }
    const wallNow = Date.now();
    const sample: (typeof this.recent)[number] = {
      at: wallNow,
      rateLimited: false,
    };
    this.recent.push(sample);
    this.recent = this.recent
      .filter((entry) => entry.at > wallNow - 300000)
      .slice(-4096);
    this.active++;
    if (limited) this.limited++;
    const low = limited && item.lane > EXECUTION_LANE;
    if (low) this.lowActive++;
    const background = limited && item.lane === BACKGROUND_LANE;
    if (background) this.backgroundActive++;
    this.requests++;
    const rateLimited = (retryAfter: string | null, text = "") => {
      this.rateLimits++;
      sample.rateLimited = true;
      this.lastRateLimitAt = new Date().toISOString();
      if (item.measurement) item.measurement.rateLimits++;
      this.successes = 0;
      this.interval = Math.min(
        MAX_INTERVAL_MS,
        Math.max(this.base, this.interval * 2, 1),
      );
      this.tokens = Math.min(this.tokens, 0);
      this.blockedUntil = Math.max(
        this.blockedUntil,
        this.clock() + rpcRetryDelay(retryAfter),
      );
      return new RpcRateLimitError(
        Math.max(0, Math.ceil(this.blockedUntil - this.clock())),
        text.slice(0, 512),
      );
    };
    void (async () => {
      try {
        const response = await item.run();
        if (response.status === 429) {
          // The backoff starts now; the body (read briefly) only says
          // whether the credits are gone ("max usage reached").
          const error = rateLimited(response.headers.get("retry-after"));
          let text = "";
          try {
            text = await Promise.race([
              response.text(),
              new Promise<string>((resolve) =>
                setTimeout(() => resolve(""), 1000).unref?.(),
              ),
            ]);
          } catch {
            /* the refusal stands without its text */
          }
          void response.body?.cancel().catch(() => {});
          throw new RpcRateLimitError(error.retryAfterMs, text.slice(0, 512));
        }
        if (!response.ok) sample.failed = true;
        if (response.status >= 500) {
          this.slowDown();
          item.resolve(response);
          return;
        }
        let delivered = response;
        if (response.ok) {
          // Inspect the body once; the caller receives an identical response.
          const text = await response.text();
          const pressure = rpcBodyPressure(text);
          if (pressure === "rate-limit")
            throw rateLimited(response.headers.get("retry-after"), text);
          if (pressure === "busy") {
            sample.failed = true;
            this.slowDown();
          } else this.recover();
          delivered = new Response(text, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
        item.resolve(delivered);
      } catch (error) {
        // Timeouts and transport failures are pressure, never success. A
        // caller's own cancellation says nothing about the endpoint.
        if (
          !(error instanceof RpcRateLimitError) &&
          (error as { name?: string })?.name !== "AbortError"
        ) {
          this.slowDown();
          sample.failed = true;
        }
        item.reject(error);
      } finally {
        const elapsed = Math.max(0, Math.round(this.clock() - now));
        sample.ms = elapsed;
        this.requestMs += elapsed;
        if (item.measurement) {
          item.measurement.requestMs += elapsed;
          recordRpcMethod(
            item.measurement,
            item.method,
            queuedFor,
            elapsed,
            !!sample.rateLimited,
          );
        }
        this.active--;
        if (limited) this.limited--;
        if (low) this.lowActive--;
        if (background) this.backgroundActive--;
        this.pump();
      }
    })();
    return true;
  }

  private slowDown() {
    this.successes = 0;
    this.interval = Math.min(
      MAX_INTERVAL_MS,
      Math.max(this.base, Math.ceil(this.interval * 1.5), 1),
    );
  }

  private recover() {
    if (this.interval <= this.base || ++this.successes < RECOVERY_SUCCESSES)
      return;
    // Halve the remaining backoff instead of creeping back by 20%.
    this.successes = 0;
    const excess = Math.floor((this.interval - this.base) / 2);
    this.interval = excess < 5 ? this.base : this.base + excess;
  }
}

const runtime = globalThis as unknown as {
  binpilotRpcSchedulers?: Map<string, RpcScheduler>;
  binpilotRpcExecutionContext?: AsyncLocalStorage<RpcPriorityScope>;
};
type RpcPriorityScope = {
  active: boolean;
  lane: "execution" | "monitor" | "background";
};
function executionContext() {
  return (runtime.binpilotRpcExecutionContext ||=
    new AsyncLocalStorage<RpcPriorityScope>());
}
function laneFor(method: string) {
  if (method === "sendTransaction") return SEND_LANE;
  const scope = executionContext().getStore();
  // History work yields to everything, its signature statuses included.
  if (scope?.active === true && scope.lane === "background")
    return BACKGROUND_LANE;
  if (confirmation.has(method)) return CONFIRMATION_LANE;
  if (scope?.active !== true) return BACKGROUND_LANE;
  return scope.lane === "monitor" ? MONITOR_LANE : EXECUTION_LANE;
}
/** Lane of an account read issued here (lower = more urgent): a read shared
 * by several callers runs with the most urgent one's priority. */
export function currentRpcReadLane() {
  return laneFor("getMultipleAccountsInfo");
}
async function withRpcPriority<T>(
  lane: RpcPriorityScope["lane"],
  run: () => Promise<T>,
): Promise<T> {
  const scope: RpcPriorityScope = { active: true, lane };
  return executionContext().run(scope, async () => {
    try {
      return await run();
    } finally {
      scope.active = false;
    }
  });
}
export function withRpcExecutionPriority<T>(run: () => Promise<T>) {
  return withRpcPriority("execution", run);
}
/** Protection monitors (TP/SL, range follow) outrank dashboard reads. */
export function withRpcMonitorPriority<T>(run: () => Promise<T>) {
  return withRpcPriority("monitor", run);
}
/** History reads of an engine service (the loss breaker's closed positions):
 * the background lane of the history views, even when started from a
 * monitor or an execution, and even for the confirmation methods. */
export function withRpcBackgroundPriority<T>(run: () => Promise<T>) {
  return withRpcPriority("background", run);
}

const NETWORK_TIMEOUT_MS = 25000;
const MAX_QUEUE_WAIT_MS = 30000;
let configured = {
  at: -Infinity,
  interval: DEFAULT_RPC_MIN_INTERVAL_MS,
  concurrency: DEFAULT_RPC_MAX_CONCURRENCY,
};
function configuredLimits() {
  const now = performance.now();
  if (now - configured.at < 5000) return configured;
  let interval = DEFAULT_RPC_MIN_INTERVAL_MS,
    concurrency = DEFAULT_RPC_MAX_CONCURRENCY;
  try {
    interval = rpcMinIntervalMs();
    concurrency = rpcMaxConcurrency();
  } catch {
    /* Unreadable settings keep the conservative defaults. */
  }
  configured = { at: now, interval, concurrency };
  return configured;
}
/** A call slower than this (queue and network together) is worth a line. */
export const RPC_SLOW_MS = 2000;
/** Every RPC call that failed (HTTP 4xx/5xx, rate limit, timeout, transport)
 * and every slow one, one line each in `network.log`: which method, which node
 * (host only, never the key), how long and how it ended. Calls that went
 * well and fast are traffic, not events. Never throws. */
function noteRpcCall(
  endpoint: string,
  method: string,
  startedAt: number,
  status?: number,
  error?: unknown,
) {
  try {
    const ms = Math.round(performance.now() - startedAt);
    const failed = error !== undefined || (status ?? 200) >= 400;
    if (!failed && ms < RPC_SLOW_MS) return;
    const node = redactSecrets(endpoint);
    recordNetwork(failed ? "rpc-failed" : "rpc-slow", `${method}|${node}`, {
      method,
      node,
      status,
      ms,
      ...(error !== undefined
        ? {
            error: errorText(error),
            rateLimited: error instanceof RpcRateLimitError || undefined,
          }
        : {}),
    });
  } catch {
    /* diagnostics never break a call */
  }
}
export function scheduledRpcFetch(endpoint: string): typeof fetch {
  const schedulers = (runtime.binpilotRpcSchedulers ||= new Map());
  let scheduler = schedulers.get(endpoint);
  if (!scheduler) {
    const limits = configuredLimits();
    scheduler = new RpcScheduler({
      intervalMs: limits.interval,
      concurrency: limits.concurrency,
      maxQueue: 64,
    });
    schedulers.set(endpoint, scheduler);
  }
  const selected = scheduler;
  return async (url, init) => {
    // Unknown requests (and batches) still obey the same pressure limit; a
    // batch is counted as all of its methods (rpc-credits.ts).
    const methods = rpcBodyMethods(init?.body);
    const method =
      typeof init?.body === "string" && !init.body.trimStart().startsWith("[")
        ? methods[0]
        : "unknown";
    const limits = configuredLimits();
    selected.setBaseInterval(limits.interval);
    selected.setConcurrency(limits.concurrency);
    // Queue wait has its own bound; the network timeout starts at dispatch so
    // a long queue cannot consume the request's own time budget.
    const waited = AbortSignal.timeout(MAX_QUEUE_WAIT_MS);
    const queueSignal = init?.signal
      ? AbortSignal.any([init.signal, waited])
      : waited;
    const startedAt = performance.now();
    try {
      const response = await selected.run(
        method,
        () => {
          const timeout = AbortSignal.timeout(NETWORK_TIMEOUT_MS);
          const signal = init?.signal
            ? AbortSignal.any([init.signal, timeout])
            : timeout;
          return fetch(url, { ...init, signal });
        },
        queueSignal,
      );
      noteRpcCall(endpoint, method, startedAt, response.status);
      noteRpcCreditUse(endpoint, methods);
      return response;
    } catch (error) {
      noteRpcCall(endpoint, method, startedAt, undefined, error);
      if (error instanceof RpcRateLimitError)
        noteRpcRefusal(endpoint, error.providerText);
      throw error;
    }
  };
}

/** Tests only: a request still queued when a scenario restores its fake
 * transport would otherwise be sent later through whatever fetch is global
 * then (the next scenario's fake, or the real network). */
export function discardQueuedRpcRequests() {
  for (const scheduler of runtime.binpilotRpcSchedulers?.values() ?? [])
    scheduler.discardQueued(new Error("RPC queue discarded (test reset)."));
}

// Expose counters only: never endpoint URLs, headers, keys or request bodies.
export function rpcSchedulerStatus(endpoint: string) {
  return runtime.binpilotRpcSchedulers?.get(endpoint)?.status() ?? null;
}
