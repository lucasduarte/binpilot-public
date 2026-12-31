/**
 * Several visible tabs of the panel must cost the server what ONE tab costs.
 *
 * Two small tools, both framework-free (the browser pieces are injected, so
 * the tests run on fakes) and both built on the Web Locks API plus a
 * BroadcastChannel (same origin only):
 *
 * - `poller`: periodic heavy read with ONE leader per topic. Only the visible
 *   tab that holds the topic's lock fetches; every result (data or failure) is
 *   broadcast and the other tabs render from it. A hidden tab never leads
 *   (it releases the lock, the next visible tab takes over); a follower that
 *   hears nothing for `silenceMs` fetches by itself until it hears the leader
 *   again; `refresh()` forces a fetch from any tab and shares it.
 * - `sharedRead`: a read whose key set changes with the screen (market caps,
 *   history). One tab at a time fetches it under a lock; the others reuse the
 *   result while it is younger than `maxAgeMs`.
 *
 * Without Web Locks or BroadcastChannel (old browser, tests, SSR, private
 * mode) or when the lock request fails, nothing is shared: each tab polls
 * and reads on its own, exactly as before. Nothing here throws into the page.
 *
 * A tab opened hidden does not read anything until it is shown (it only
 * listens, so it paints from what the visible tabs share); in the fallback
 * mode without Web Locks it still reads once at mount, as before.
 *
 * What goes on the channel is only what the caller hands over (the parsed JSON
 * the UI already holds). A tab never forwards what it received; the one
 * exception is the answer a leader gives to a new tab's `hello` (its own
 * latest results, marked `snap`), which is not forwarded again either.
 */

import { fitsTopic, isShareableTopic } from "./share-topics";

export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: "exclusive"; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown> | unknown,
  ): Promise<unknown>;
}
export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  close(): void;
}
export interface TabEnv {
  /** Undefined when the browser has no Web Locks API. */
  locks?: LockManagerLike;
  /** Undefined (or throwing) when there is no BroadcastChannel. */
  openChannel?: () => ChannelLike | undefined;
  hidden: () => boolean;
  onVisibility: (listener: () => void) => () => void;
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  tabId: string;
}

export const TAB_CHANNEL = "binpilot-community:tab-sync";
const PROTOCOL = 1;
/** No result heard for this long: a follower fetches by itself. */
export const SILENCE_MS = 45_000;
/** A result this young is fresh enough not to be read again at once. */
export const FRESH_MS = 5_000;
/** The lock holder of a shared read keeps it a moment after broadcasting, so
 * the next tab in line sees the result before it decides to read. */
const HANDOFF_MS = 40;
const MAX_TOPICS = 32;

/** Results stamped further ahead than this are refused; smaller skews are
 * clamped to now, so no message can hold the topic hostage. */
const MAX_SKEW_MS = 60_000;
const MAX_SEQ = 2 ** 31;
export const TIMEOUT_MESSAGE =
  "A consulta demorou demais e foi cancelada. Nova tentativa em instantes.";
export const POLL_TIMEOUT_MS = 60_000;
export const READ_TIMEOUT_MS = 120_000;
export { isShareableTopic };

export type Stored<T> = {
  topic: string;
  from: string;
  seq: number;
  at: number;
} & ({ ok: true; data: T } | { ok: false; error: string });
/** What `onResult` receives: `local` was fetched by this tab. */
export type TopicResult<T> = Stored<T> & { source: "local" | "remote" };

type Wire =
  | ({ v: number; kind: "result"; snap?: boolean } & Stored<unknown>)
  | { v: number; kind: "hello"; topic: string; from: string };

function parseWire(data: unknown): Wire | undefined {
  if (!data || typeof data !== "object") return undefined;
  const m = data as Record<string, unknown>;
  if (
    m.v !== PROTOCOL ||
    typeof m.topic !== "string" ||
    !isShareableTopic(m.topic)
  )
    return undefined;
  if (typeof m.from !== "string") return undefined;
  if (m.kind === "hello") return m as unknown as Wire;
  if (
    m.kind !== "result" ||
    typeof m.seq !== "number" ||
    !Number.isFinite(m.seq) ||
    typeof m.at !== "number" ||
    !Number.isFinite(m.at)
  )
    return undefined;
  if (m.ok === true && "data" in m) return m as unknown as Wire;
  if (m.ok === false && typeof m.error === "string")
    return m as unknown as Wire;
  return undefined;
}

export interface PollerOptions<T> {
  /** Names the data AND whose it is (kind + wallet): tabs with the same
   * topic share it. Never a secret-bearing endpoint (see isShareableTopic). */
  topic: string;
  intervalMs: number;
  /** The heavy read. Runs only in the leader (or on `refresh()`); the signal
   * is aborted when it takes longer than `timeoutMs`. */
  fetch: (signal: AbortSignal) => Promise<T>;
  onResult: (result: TopicResult<T>) => void;
  silenceMs?: number;
  freshMs?: number;
  /** A read still running after this long fails with TIMEOUT_MESSAGE. */
  timeoutMs?: number;
}
export type RefreshOutcome = { ok: true } | { ok: false; error: string };
export interface TabPoller {
  /** Forces a fetch from this tab (any role) and shares the result. Never
   * rejects; the data arrives through `onResult`, how it ended is returned.
   * A read already running is joined; with `after`, one that starts only now
   * is waited for (something changed: the running one may have started
   * before it). */
  refresh: (options?: { after?: boolean }) => Promise<RefreshOutcome>;
  stop: () => void;
  /** For tests and diagnostics. */
  role: () => "leader" | "acting" | "follower" | "solo";
}
export interface SharedReadOptions<T = unknown> {
  maxAgeMs: number;
  /** Reads even when a fresh result exists (a user action). */
  force?: boolean;
  signal?: AbortSignal;
  /** False for a result that must not be reused (partial, failed pools). */
  cacheable?: (data: T) => boolean;
  timeoutMs?: number;
}

type TopicState = {
  seq: number;
  last?: Stored<unknown>;
  lastOk?: Stored<unknown>;
  subs: Set<Receiver>;
};
interface Receiver {
  receive: (stored: Stored<unknown>, source: "local" | "remote") => void;
  leading: () => boolean;
}

export type TabCoordinator = ReturnType<typeof createTabCoordinator>;

export function createTabCoordinator(env: TabEnv) {
  const topics = new Map<string, TopicState>();
  let channel: ChannelLike | undefined;
  if (env.locks) {
    try {
      channel = env.openChannel?.();
    } catch {
      channel = undefined;
    }
  }
  const supported = !!env.locks && !!channel;
  const stateOf = (topic: string): TopicState => {
    let state = topics.get(topic);
    if (!state) {
      // Results of other tabs are kept for topics nobody here reads yet (a
      // tab opened later starts from them); the oldest unread go first.
      if (topics.size >= MAX_TOPICS)
        [...topics]
          .filter(([, old]) => !old.subs.size)
          .sort((x, y) => (x[1].last?.at ?? 0) - (y[1].last?.at ?? 0))
          .slice(0, topics.size - MAX_TOPICS + 1)
          .forEach(([key]) => topics.delete(key));
      topics.set(topic, (state = { seq: 0, subs: new Set() }));
    }
    return state;
  };
  const post = (wire: Wire) => {
    try {
      channel?.postMessage(wire);
    } catch {
      /* closed channel or data that cannot be cloned: stay local */
    }
  };
  /** Order of results: by time, `seq` only breaks a tie. `seq` restarts in
   * every page, so it cannot order results of different tabs or reloads. */
  const newer = (
    a: { at: number; seq: number },
    b: { at: number; seq: number } | undefined,
  ) => !b || a.at > b.at || (a.at === b.at && a.seq > b.seq);
  /** Runs `run` with a deadline: on expiry its signal aborts and the promise
   * rejects, so nothing (a poller's in-flight read, a lock) waits forever. */
  function timed<T>(
    run: (signal: AbortSignal) => Promise<T>,
    ms: number,
    outer?: AbortSignal,
  ): Promise<T> {
    const abort = new AbortController();
    const onOuter = () => abort.abort();
    outer?.addEventListener("abort", onOuter, { once: true });
    let timer: unknown;
    const deadline = new Promise<never>((_, reject) => {
      timer = env.setTimeout(() => {
        abort.abort();
        reject(new Error(TIMEOUT_MESSAGE));
      }, ms);
    });
    return Promise.race([(async () => run(abort.signal))(), deadline]).finally(
      () => {
        env.clearTimeout(timer);
        outer?.removeEventListener("abort", onOuter);
      },
    );
  }
  const store = (state: TopicState, stored: Stored<unknown>) => {
    state.seq = Math.max(state.seq, stored.seq);
    state.last = stored;
    if (stored.ok) state.lastOk = stored;
  };
  // Seen from the channel: either a result or a new tab asking for one.
  const onMessage = (event: { data: unknown }) => {
    const wire = parseWire(event.data);
    if (!wire || wire.from === env.tabId) return;
    if (wire.kind === "hello" && !topics.get(wire.topic)) return;
    const state = stateOf(wire.topic);
    if (wire.kind === "hello") {
      if (![...state.subs].some((sub) => sub.leading())) return;
      const answer = [state.lastOk, state.last !== state.lastOk && state.last];
      for (const stored of answer)
        if (stored)
          post({ v: PROTOCOL, kind: "result", snap: true, ...stored });
      return;
    }
    const now = env.now();
    if (
      !Number.isInteger(wire.seq) ||
      wire.seq < 0 ||
      wire.seq > MAX_SEQ ||
      wire.at <= 0 ||
      wire.at > now + MAX_SKEW_MS ||
      (wire.ok ? !fitsTopic(wire.topic, wire.data) : wire.error.length > 1000)
    )
      return;
    const { v: _v, kind: _kind, snap: _snap, ...rest } = wire;
    void [_v, _kind, _snap];
    const stored = { ...rest, at: Math.min(wire.at, now) } as Stored<unknown>;
    if (!newer(stored, state.last)) return;
    store(state, stored);
    for (const sub of [...state.subs]) sub.receive(stored, "remote");
  };
  if (channel) {
    try {
      channel.addEventListener("message", onMessage);
    } catch {
      channel = undefined;
    }
  }
  const sharing = () => supported && !!channel;

  function poller<T>(options: PollerOptions<T>): TabPoller {
    const { topic, intervalMs } = options;
    const freshMs = options.freshMs ?? FRESH_MS;
    const silenceMs =
      options.silenceMs ?? Math.max(SILENCE_MS, intervalMs + 15_000);
    const state = stateOf(topic);
    const lockName = `binpilot-community:poll:${topic}`;
    let plain = !sharing() || !isShareableTopic(topic);
    let stopped = false;
    let leader = false;
    let acting = false;
    let lockPending = false;
    let lockAbort: AbortController | undefined;
    let releaseLock: (() => void) | undefined;
    let pollTimer: unknown;
    let watchTimer: unknown;
    let inflight: Promise<RefreshOutcome> | undefined;
    let queued: Promise<RefreshOutcome> | undefined;
    let hiddenSince: number | undefined;
    let stopVisibility: (() => void) | undefined;

    const clearPoll = () => {
      if (pollTimer !== undefined) env.clearTimeout(pollTimer);
      pollTimer = undefined;
    };
    const clearWatch = () => {
      if (watchTimer !== undefined) env.clearTimeout(watchTimer);
      watchTimer = undefined;
    };
    const polling = () => plain || leader || acting;
    // An acting follower polls a little slower than the leader would, so a
    // leader that is alive again fetches first and the follower steps down.
    const pollEvery = () =>
      acting && !leader ? Math.round(intervalMs * 1.5) : intervalMs;
    const schedulePoll = (ms: number) => {
      clearPoll();
      if (stopped) return;
      pollTimer = env.setTimeout(() => {
        pollTimer = undefined;
        if (stopped || !polling()) return;
        if (env.hidden()) {
          // Plain mode keeps its clock while hidden (like a setInterval).
          hiddenSince ??= env.now();
          if (plain) schedulePoll(intervalMs);
          return;
        }
        void run();
      }, ms);
    };
    const armWatchdog = () => {
      clearWatch();
      if (stopped || plain || leader || acting || env.hidden()) return;
      watchTimer = env.setTimeout(() => {
        watchTimer = undefined;
        if (stopped || plain || leader || env.hidden()) return;
        // The leader went quiet (crashed, frozen, throttled): poll here until
        // a result from another tab is heard again.
        acting = true;
        void run();
      }, silenceMs);
    };
    const deliver = (stored: Stored<unknown>, origin: Receiver | undefined) => {
      for (const sub of [...state.subs])
        sub.receive(stored, sub === origin ? "local" : "remote");
    };
    const self: Receiver = {
      leading: () => leader || acting,
      receive(stored, source) {
        if (stopped) return;
        if (source === "remote" && acting) {
          acting = false;
          clearPoll();
        }
        try {
          options.onResult({ ...stored, source } as TopicResult<T>);
        } catch (error) {
          // One failing subscriber must not stop the others or the polling.
          console.error("tab-leader: onResult failed", error);
        }
        if (polling()) schedulePoll(pollEvery());
        else armWatchdog();
      },
    };
    state.subs.add(self);

    function run(): Promise<RefreshOutcome> {
      if (inflight) return inflight;
      const started = (async () => {
        let outcome: { ok: true; data: unknown } | { ok: false; error: string };
        try {
          outcome = {
            ok: true,
            data: await timed(
              options.fetch,
              options.timeoutMs ?? POLL_TIMEOUT_MS,
            ),
          };
        } catch (error) {
          outcome = {
            ok: false,
            error:
              error instanceof Error ? error.message : "Falha na consulta.",
          };
        }
        const stored = {
          topic,
          from: env.tabId,
          seq: state.seq + 1,
          at: env.now(),
          ...outcome,
        } as Stored<unknown>;
        // Data the UI could not read is shown here (as before) but neither
        // kept nor shared.
        const shareable = !stored.ok || fitsTopic(topic, stored.data);
        if (shareable) {
          store(state, stored);
          if (!plain) post({ v: PROTOCOL, kind: "result", ...stored });
          // A stopped poller still shares what it read, but is not told.
          deliver(stored, stopped ? undefined : self);
        } else if (!stopped) self.receive(stored, "local");
        return outcome.ok
          ? ({ ok: true } as const)
          : { ok: false as const, error: outcome.error };
      })().finally(() => {
        inflight = undefined;
      });
      inflight = started;
      return started;
    }
    /** A read that starts after this call; the calls made meanwhile share it. */
    const runAfter = () => {
      if (!inflight) return run();
      return (queued ??= inflight.then((ended) => {
        queued = undefined;
        return stopped ? ended : run();
      }));
    };

    const becomeLeader = () => {
      leader = true;
      acting = false;
      clearWatch();
      const last = state.last;
      const age = last ? env.now() - last.at : Infinity;
      if (age <= freshMs) schedulePoll(Math.max(0, intervalMs - age));
      else void run();
    };
    const leave = () => {
      leader = false;
      acting = false;
      clearPoll();
      lockAbort?.abort();
      releaseLock?.();
      releaseLock = undefined;
    };
    const degrade = () => {
      // The lock API failed at run time: behave as a lone tab from now on.
      if (stopped || plain) return;
      plain = true;
      leave();
      clearWatch();
      if (!env.hidden()) void run();
      schedulePoll(intervalMs);
    };
    const requestLock = () => {
      if (!env.locks || lockPending) return;
      lockPending = true;
      const abort = new AbortController();
      lockAbort = abort;
      let request: Promise<unknown>;
      try {
        request = Promise.resolve(
          env.locks.request(
            lockName,
            { signal: abort.signal },
            () =>
              new Promise<void>((resolve) => {
                if (stopped || abort.signal.aborted || env.hidden())
                  return resolve();
                releaseLock = resolve;
                becomeLeader();
              }),
          ),
        );
      } catch {
        lockPending = false;
        degrade();
        return;
      }
      request
        .catch((error) => {
          if (
            !abort.signal.aborted &&
            !(error as { name?: string })?.name?.includes("Abort")
          )
            degrade();
        })
        .finally(() => {
          lockPending = false;
          if (lockAbort === abort) lockAbort = undefined;
          if (!plain) {
            leader = false;
            releaseLock = undefined;
            if (!stopped) sync();
          }
        });
    };
    function sync() {
      if (stopped || plain) return;
      if (env.hidden()) {
        // Hidden tabs never poll and never keep (or wait for) leadership.
        leave();
        clearWatch();
        return;
      }
      if (!leader) {
        requestLock();
        armWatchdog();
      }
    }
    const hello = () => {
      if (!plain) post({ v: PROTOCOL, kind: "hello", topic, from: env.tabId });
    };

    stopVisibility = env.onVisibility(() => {
      if (stopped) return;
      if (plain) {
        if (env.hidden()) hiddenSince ??= env.now();
        else {
          const stale =
            hiddenSince !== undefined && env.now() - hiddenSince > freshMs;
          hiddenSince = undefined;
          if (stale) void run();
        }
        return;
      }
      sync();
      // Back in view without leading: ask the leader for its latest results.
      if (!env.hidden() && !leader) hello();
    });

    // First paint: what this tab already holds of the topic, if recent.
    const known = state.lastOk;
    if (known && env.now() - known.at <= 2 * intervalMs)
      queueMicrotask(() => self.receive(known, "remote"));
    if (plain) {
      void run();
    } else {
      hello();
      sync();
    }

    return {
      refresh: (options) => (options?.after ? runAfter() : run()),
      role: () =>
        plain ? "solo" : leader ? "leader" : acting ? "acting" : "follower",
      stop() {
        if (stopped) return;
        stopped = true;
        leave();
        clearWatch();
        stopVisibility?.();
        state.subs.delete(self);
      },
    };
  }

  function sharedRead<T>(
    topic: string,
    load: (signal?: AbortSignal) => Promise<T>,
    options: SharedReadOptions<T>,
  ): Promise<T> {
    const { maxAgeMs, force, signal } = options;
    if (!sharing() || !isShareableTopic(topic)) return load(signal);
    const state = stateOf(topic);
    const fresh = () => {
      const seen = state.lastOk;
      return !force && seen?.ok && env.now() - seen.at <= maxAgeMs
        ? seen
        : undefined;
    };
    const cached = fresh();
    if (cached?.ok) return Promise.resolve(cached.data as T);
    // One tab at a time reads; the lock queue also joins calls of this tab.
    return new Promise<T>((resolve, reject) => {
      const direct = () => load(signal).then(resolve, reject);
      let request: Promise<unknown>;
      try {
        request = Promise.resolve(
          env.locks!.request(
            `binpilot-community:read:${topic}`,
            { signal },
            async () => {
              // The tab ahead of us may have read it while we waited.
              const again = fresh();
              if (again?.ok) {
                resolve(again.data as T);
                return;
              }
              let data: T;
              try {
                data = await timed(
                  (inner) => load(inner),
                  options.timeoutMs ?? READ_TIMEOUT_MS,
                  signal,
                );
              } catch (error) {
                reject(error);
                return;
              }
              // Partial results and data the UI could not read are returned to
              // this caller only.
              if (
                (options.cacheable && !options.cacheable(data)) ||
                !fitsTopic(topic, data)
              ) {
                resolve(data);
                return;
              }
              const stored: Stored<unknown> = {
                topic,
                from: env.tabId,
                seq: state.seq + 1,
                at: env.now(),
                ok: true,
                data,
              };
              store(state, stored);
              post({ v: PROTOCOL, kind: "result", ...stored });
              resolve(data);
              await new Promise<void>((done) =>
                env.setTimeout(done, HANDOFF_MS),
              );
            },
          ),
        );
      } catch {
        void direct();
        return;
      }
      request.catch((error) => {
        if (
          signal?.aborted ||
          (error as { name?: string })?.name === "AbortError"
        )
          reject(error);
        else void direct();
      });
    });
  }

  return {
    /** Whether results are shared between tabs in this browser. */
    supported: () => sharing(),
    poller,
    sharedRead,
    tabId: env.tabId,
    close() {
      try {
        channel?.removeEventListener("message", onMessage);
        channel?.close();
      } catch {
        /* already closed */
      }
    },
  };
}

function randomId() {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

/** The real browser, or a plain no-sharing environment where it is missing
 * (SSR, old browsers). Never throws. */
export function browserTabEnv(): TabEnv {
  let locks: LockManagerLike | undefined;
  try {
    const manager = (globalThis as { navigator?: { locks?: LockManagerLike } })
      .navigator?.locks;
    if (manager && typeof manager.request === "function") locks = manager;
  } catch {
    locks = undefined;
  }
  return {
    locks,
    openChannel: () => {
      try {
        return typeof BroadcastChannel === "function"
          ? (new BroadcastChannel(TAB_CHANNEL) as unknown as ChannelLike)
          : undefined;
      } catch {
        return undefined;
      }
    },
    hidden: () => typeof document !== "undefined" && document.hidden,
    onVisibility: (listener) => {
      if (typeof document === "undefined") return () => undefined;
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (timer) =>
      globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
    tabId: randomId(),
  };
}

let shared: TabCoordinator | undefined;
/** The page's coordinator (created on first use, in the browser). */
export function tabCoordinator(): TabCoordinator {
  return (shared ??= createTabCoordinator(browserTabEnv()));
}
