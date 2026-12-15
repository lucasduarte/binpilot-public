import { errorText, recordNetwork } from "./diagnostic-log";

/** A read slower than this is worth a line in `network.log`. */
export const HTTP_SLOW_MS = 3000;
/** One line per failed attempt (and per slow success): host and path without
 * the query, so a key in it never reaches the file. Never throws. */
function noteRead(
  url: string,
  attempt: number,
  startedAt: number,
  status?: number,
  error?: unknown,
) {
  try {
    const ms = Date.now() - startedAt;
    const failed = error !== undefined || (status ?? 200) >= 400;
    if (!failed && ms < HTTP_SLOW_MS) return;
    const parsed = new URL(url);
    const path = parsed.pathname.slice(0, 120);
    recordNetwork(
      failed ? "http-failed" : "http-slow",
      `${parsed.host}${path}`,
      {
        host: parsed.host,
        path,
        attempt: attempt + 1,
        status,
        ms,
        ...(error !== undefined ? { error: errorText(error) } : {}),
      },
    );
  } catch {
    /* diagnostics never break a read */
  }
}

// Retries are restricted to read-only HTTP requests. Transaction submission
// must reconcile its original signature rather than issue a fresh request.
export class JsonReadError extends Error {
  constructor(public readonly status: number) {
    super(`Consulta de dados indisponível (${status}).`);
  }
}

interface ReadOptions {
  timeoutMs?: number;
  fetcher?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  random?: () => number;
}

export function retryAfterMs(value: string | null, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

export async function readJson<T>(
  url: string,
  options: ReadOptions = {},
): Promise<T> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const deadline = now() + (options.timeoutMs ?? 15000);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    let retryAfter = 0;
    const startedAt = Date.now();
    try {
      const response = await fetcher(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(5000, remaining))),
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (response.ok) {
        noteRead(url, attempt, startedAt, response.status);
        return (await response.json()) as T;
      }
      noteRead(url, attempt, startedAt, response.status);
      const error = new JsonReadError(response.status);
      if (response.status !== 429 && response.status < 500) throw error;
      retryAfter = retryAfterMs(response.headers.get("retry-after"), now());
      await response.body?.cancel();
      lastError = error;
    } catch (error) {
      // Bad requests and invalid JSON are not repaired by hammering the API.
      if (error instanceof JsonReadError || error instanceof SyntaxError) {
        if (error instanceof SyntaxError)
          noteRead(url, attempt, startedAt, undefined, error);
        throw error;
      }
      noteRead(url, attempt, startedAt, undefined, error);
      lastError = error;
    }
    if (attempt === 2) break;
    const delay = Math.max(
      retryAfter,
      200 * 2 ** attempt + Math.floor(random() * 100),
    );
    if (delay >= deadline - now()) break;
    await wait(delay);
  }
  throw lastError ?? new Error("Tempo limite da consulta de dados.");
}

// A pending read is shared; only successful responses get a TTL. Callers get
// separate snapshots so mutating pool metadata cannot contaminate the cache.
export class JsonReadCache {
  private readonly entries = new Map<
    string,
    { until: number; value: Promise<unknown>; snapshot?: unknown }
  >();
  private readonly refreshQueue = new Map<string, number>();
  private readonly retryAt = new Map<string, number>();
  private activeRefreshes = 0;
  constructor(
    private readonly read: <T>(url: string) => Promise<T> = readJson,
    private readonly now = Date.now,
    private readonly capacity = 100,
    private readonly refreshConcurrency = 4,
  ) {}

  // Optional UI metadata may never hold up transaction preparation. Only use
  // settled, unexpired snapshots; expired prices are not served as fresh data.
  peek<T>(url: string): T | undefined {
    const entry = this.entries.get(url);
    return entry && entry.until > this.now() && entry.snapshot !== undefined
      ? (structuredClone(entry.snapshot) as T)
      : undefined;
  }

  remainingTtl(url: string) {
    const entry = this.entries.get(url);
    return entry?.snapshot !== undefined
      ? Math.max(0, entry.until - this.now())
      : 0;
  }

  prime<T>(url: string, value: T, ttlMs = 20000) {
    const snapshot = structuredClone(value);
    this.entries.set(url, {
      until: this.now() + ttlMs,
      value: Promise.resolve(snapshot),
      snapshot,
    });
    if (this.entries.size > this.capacity)
      this.entries.delete(this.entries.keys().next().value!);
  }

  getCached<T>(url: string, ttlMs = 20000): T | undefined {
    const snapshot = this.peek<T>(url);
    if (
      snapshot !== undefined ||
      this.entries.get(url)?.until === Infinity ||
      (this.retryAt.get(url) ?? 0) > this.now()
    )
      return snapshot;
    if (this.refreshQueue.size < this.capacity)
      this.refreshQueue.set(url, ttlMs);
    this.refresh();
    return undefined;
  }

  private refresh() {
    while (
      this.activeRefreshes < this.refreshConcurrency &&
      this.refreshQueue.size
    ) {
      const [url, ttlMs] = this.refreshQueue.entries().next().value!;
      this.refreshQueue.delete(url);
      this.activeRefreshes++;
      void this.get(url, ttlMs)
        .then(
          () => this.retryAt.delete(url),
          () => {
            // An unavailable optional indexer should not be retried by every
            // portfolio poll. The queue, reads and failure cache are bounded.
            this.retryAt.set(url, this.now() + ttlMs);
            if (this.retryAt.size > this.capacity)
              this.retryAt.delete(this.retryAt.keys().next().value!);
          },
        )
        .finally(() => {
          this.activeRefreshes--;
          this.refresh();
        });
    }
  }

  async get<T>(url: string, ttlMs = 20000): Promise<T> {
    let entry = this.entries.get(url);
    if (!entry || entry.until <= this.now()) {
      const fresh: {
        until: number;
        value: Promise<unknown>;
        snapshot?: unknown;
      } = {
        until: Infinity,
        value: this.read<T>(url) as Promise<unknown>,
      };
      entry = fresh;
      this.entries.set(url, fresh);
      if (this.entries.size > this.capacity)
        this.entries.delete(this.entries.keys().next().value!);
      void fresh.value.then(
        (value) => {
          fresh.snapshot = value;
          fresh.until = this.now() + ttlMs;
        },
        () => {
          if (this.entries.get(url) === fresh) this.entries.delete(url);
        },
      );
    }
    return structuredClone(await entry.value) as T;
  }

  /** A read of its own: never the cached snapshot nor a read already in
   * flight, for a confirmation that must be a new reading. It leaves the
   * cache as it was. */
  async fresh<T>(url: string): Promise<T> {
    return structuredClone(await this.read<T>(url)) as T;
  }
}
