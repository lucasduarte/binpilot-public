import { PublicKey, type Connection } from "@solana/web3.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { withLogContext } from "./log-context";
import { logSwallowed } from "./diagnostic-log";

// Share only reads already in progress. A settled SDK client is never cached:
// every later observation must fetch a new pool snapshot.
export class FollowReadGroup<T> {
  private pending = new Map<string, Promise<T>>();

  read(key: string, load: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const reading = Promise.resolve().then(load);
    this.pending.set(key, reading);
    void reading.then(
      () => this.pending.delete(key),
      () => this.pending.delete(key),
    );
    return reading;
  }
}

type Waiter<T> = {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  items: Set<string>;
  rank: number;
  /** Runs a function in the caller's async context (RPC priority). */
  within: <R>(run: () => R) => R;
};
type Batch<T> = {
  items: Set<string>;
  waiters: Waiter<T>[];
  timer?: ReturnType<typeof setTimeout>;
  waiting?: boolean;
  dispatching?: boolean;
};
/** Reads of one key (wallet) requested close together share one load of the
 * union of their items. A request waits at most `windowMs` for others (the
 * followers' periodic reads); an immediate one (TP/SL, a websocket wake, a
 * user action) dispatches in the same event-loop turn, still taking along
 * every request already queued. A load in flight is never joined, so each
 * caller's snapshot is read after its request. The load runs in the async
 * context of its most urgent caller (`rank`, lower first), so a shared read
 * never loses the RPC priority of a protection monitor. A failed shared load
 * never fails a caller over another caller's items: each one that asked for
 * less than the whole batch reads its own items again, alone. The result is
 * shared: callers must not mutate it. */
export class CoalescedReader<T> {
  private batches = new Map<string, Batch<T>>();
  private readonly windowMs: number;
  private readonly setTimer: (run: () => void, delay: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly defer: (run: () => void) => void;
  private readonly rank: () => number;

  constructor(
    private readonly load: (key: string, items: string[]) => Promise<T>,
    options: {
      windowMs?: number;
      setTimer?: (run: () => void, delay: number) => Timer;
      clearTimer?: (timer: Timer) => void;
      /** Runs after the timers due now (default setImmediate). */
      defer?: (run: () => void) => void;
      /** Urgency of the calling context (lower first). */
      rank?: () => number;
    } = {},
  ) {
    this.windowMs = options.windowMs ?? 100;
    this.setTimer =
      options.setTimer || ((run, delay) => setTimeout(run, delay));
    this.clearTimer = options.clearTimer || clearTimeout;
    this.defer = options.defer || ((run) => void setImmediate(run));
    this.rank = options.rank || (() => 0);
  }

  read(key: string, items: string[], immediate = false): Promise<T> {
    let batch = this.batches.get(key);
    if (!batch) {
      batch = { items: new Set(), waiters: [] };
      this.batches.set(key, batch);
    }
    const queued = batch;
    for (const item of items) queued.items.add(item);
    const within = AsyncLocalStorage.snapshot();
    const rank = this.rank();
    const result = new Promise<T>((resolve, reject) =>
      queued.waiters.push({
        resolve,
        reject,
        items: new Set(items),
        rank,
        within,
      }),
    );
    if (immediate) {
      if (!queued.dispatching) {
        queued.dispatching = true;
        if (queued.waiting) this.clearTimer(queued.timer!);
        // Timers due at this same instant (other monitors) still join.
        this.defer(() => this.dispatch(key, queued));
      }
    } else if (!queued.waiting && !queued.dispatching) {
      queued.waiting = true;
      queued.timer = this.setTimer(
        () => this.dispatch(key, queued),
        this.windowMs,
      );
      queued.timer.unref?.();
    }
    return result;
  }

  private dispatch(key: string, batch: Batch<T>) {
    if (this.batches.get(key) !== batch) return;
    this.batches.delete(key);
    if (batch.waiting) this.clearTimer(batch.timer!);
    this.run(key, batch.items, batch.waiters).then(
      (value) => batch.waiters.forEach((waiter) => waiter.resolve(value)),
      (error) => {
        // A failure may come from another caller's items (a position that no
        // longer decodes): those who asked for less read their own alone.
        const alone = new Map<string, Waiter<T>[]>();
        for (const waiter of batch.waiters) {
          if (waiter.items.size >= batch.items.size) {
            waiter.reject(error);
            continue;
          }
          const items = JSON.stringify([...waiter.items].sort());
          alone.set(items, [...(alone.get(items) || []), waiter]);
        }
        for (const waiters of alone.values())
          this.run(key, waiters[0].items, waiters).then(
            (value) => waiters.forEach((waiter) => waiter.resolve(value)),
            (retry) => waiters.forEach((waiter) => waiter.reject(retry)),
          );
      },
    );
  }

  /** One load, in the async context of its most urgent caller. */
  private run(key: string, items: Set<string>, waiters: Waiter<T>[]) {
    const urgent = waiters.reduce((best, waiter) =>
      waiter.rank < best.rank ? waiter : best,
    );
    return urgent.within(() =>
      Promise.resolve().then(() => this.load(key, [...items])),
    );
  }
}

type AccountConnection = Pick<
  Connection,
  "onAccountChange" | "removeAccountChangeListener"
>;
type AccountNotification = { data?: Uint8Array } | null | undefined;
type AccountWatch = {
  listener: number;
  wakes: Set<(info: AccountNotification) => void>;
  /** Where the listener lives now: move() carries a watch to another
   * Connection, and its handles release it there. */
  connection: AccountConnection;
  map: Map<string, AccountWatch>;
  removed?: boolean;
};
/** Decides from a websocket notification whether it may change a decision.
 * It can only suppress wake-ups; the periodic HTTP fallback always remains. */
export type AccountWakeFilter = (
  address: string,
  data: Uint8Array | undefined,
) => boolean;

export const LB_PAIR_ACTIVE_ID_OFFSET = 76;
const LB_PAIR_DISCRIMINATOR = Buffer.from([33, 11, 49, 98, 181, 101, 177, 13]);
export function lbPairActiveId(data: Uint8Array | undefined) {
  if (
    !data ||
    data.length < LB_PAIR_ACTIVE_ID_OFFSET + 4 ||
    !LB_PAIR_DISCRIMINATOR.equals(Buffer.from(data.subarray(0, 8)))
  )
    return undefined;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readInt32LE(
    LB_PAIR_ACTIVE_ID_OFFSET,
  );
}

/** Wake on a pair notification only when its active bin changed (and, when
 * given, only for bins accepted by `relevant`). Undecodable data fails open.
 * Notifications for any other watched account (e.g. positions) always wake. */
export function activeIdWakeFilter(
  pool: string,
  relevant?: (activeId: number) => boolean,
): AccountWakeFilter {
  let last: number | undefined;
  return (address, data) => {
    if (address !== pool) return true;
    const activeId = lbPairActiveId(data);
    if (activeId === undefined) return true;
    const changed = activeId !== last;
    last = activeId;
    return changed && (!relevant || relevant(activeId));
  };
}

// Notifications are hints only; callers always read HTTP account state again.
// Several positions in one pool share its websocket subscription, and TP/SL
// and range-follow share one observer so an account is subscribed only once.
export class FollowAccountObserver {
  private connections = new WeakMap<
    AccountConnection,
    Map<string, AccountWatch>
  >();

  watch(
    connection: AccountConnection,
    addresses: string[],
    wake: () => void,
    filter?: AccountWakeFilter,
  ) {
    let watches = this.connections.get(connection);
    if (!watches) {
      watches = new Map();
      this.connections.set(connection, watches);
    }
    const watched = watches;
    const releases: (() => void)[] = [];
    for (const address of new Set(addresses)) {
      let watch = watched.get(address);
      if (!watch) {
        const wakes = new Set<(info: AccountNotification) => void>();
        try {
          const listener = subscribe(connection, address, wakes);
          watch = { listener, wakes, connection, map: watched };
          watched.set(address, watch);
        } catch (error) {
          logSwallowed("range-follow-monitor:watch", error);
          // A provider without subscriptions still has the periodic HTTP read.
          continue;
        }
      }
      const selected = watch;
      // Each subscription handle gets its own callback even when wake matches.
      const notify = (info: AccountNotification) => {
        let relevant = true;
        try {
          relevant = !filter || filter(address, info?.data ?? undefined);
        } catch {
          relevant = true;
        }
        if (relevant) wake();
      };
      selected.wakes.add(notify);
      releases.push(() => {
        selected.wakes.delete(notify);
        if (selected.wakes.size || selected.removed) return;
        selected.removed = true;
        if (selected.map.get(address) === selected)
          selected.map.delete(address);
        void selected.connection
          .removeAccountChangeListener(selected.listener)
          .catch(() => {});
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of releases) release();
    };
  }

  /** The RPC changed (meteora.ts rpc()): every account watched on `from` is
   * watched on `to` instead, with the same callbacks (their handles stay
   * valid and release it there), and `from` keeps no subscription, so its
   * socket can be closed. Never throws. */
  move(from: AccountConnection, to: AccountConnection) {
    if (from === to) return;
    const old = this.connections.get(from);
    if (!old) return;
    this.connections.delete(from);
    let next = this.connections.get(to);
    if (!next) {
      next = new Map();
      this.connections.set(to, next);
    }
    for (const [address, watch] of old) {
      if (watch.removed) continue;
      void from.removeAccountChangeListener(watch.listener).catch(() => {});
      let listener: number | undefined;
      try {
        listener = subscribe(to, address, watch.wakes);
      } catch (error) {
        logSwallowed("range-follow-monitor:move", error);
      }
      if (listener === undefined) {
        // Not watched any more: the periodic HTTP read still runs.
        watch.removed = true;
        continue;
      }
      watch.listener = listener;
      watch.connection = to;
      // A watch already on `to` for that address keeps its place; this one
      // lives beside it, released by its own handles.
      watch.map = next.has(address) ? new Map([[address, watch]]) : next;
      if (watch.map === next) next.set(address, watch);
    }
  }
}

function subscribe(
  connection: AccountConnection,
  address: string,
  wakes: Set<(info: AccountNotification) => void>,
) {
  return connection.onAccountChange(
    new PublicKey(address),
    (info?: AccountNotification) => {
      for (const notify of wakes) notify(info);
    },
    "confirmed",
  );
}

type Timer = ReturnType<typeof setTimeout>;
type SchedulerOptions = {
  initialMs?: number;
  fallbackMs?: number;
  minimumMs?: number;
  debounceMs?: number;
  /** Adaptive fallback chosen after each read; clamped to safe bounds. */
  nextFallback?: () => number;
  /** A read that is due at its own time, as a delay from now: a
   * notification queued meanwhile does not put it off. */
  dueIn?: () => number | undefined;
  now?: () => number;
  setTimer?: (run: () => void, delay: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

// One outstanding timer and one read per follower. Bursts are coalesced, and a
// notification arriving during a read schedules another fresh observation.
export class FollowMonitorScheduler {
  timer!: Timer;
  private nextAt = Infinity;
  private lastStarted = -Infinity;
  private running = false;
  private queued = false;
  private stopped = false;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, delay: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly fallbackMs: number;
  private readonly minimumMs: number;
  private readonly debounceMs: number;
  private readonly nextFallback?: () => number;
  private readonly dueIn?: () => number | undefined;

  constructor(
    private readonly read: () => Promise<void>,
    options: SchedulerOptions = {},
  ) {
    this.now = options.now || Date.now;
    this.setTimer =
      options.setTimer || ((run, delay) => setTimeout(run, delay));
    this.clearTimer = options.clearTimer || clearTimeout;
    this.fallbackMs = options.fallbackMs ?? 10000;
    this.minimumMs = options.minimumMs ?? 2000;
    this.debounceMs = options.debounceMs ?? 200;
    this.nextFallback = options.nextFallback;
    this.dueIn = options.dueIn;
    this.schedule(options.initialMs ?? 1000);
  }

  wake() {
    if (this.stopped) return;
    this.queued = true;
    if (this.running) return;
    const delay = this.wakeDelay();
    if (this.nextAt <= this.now() + delay) return;
    this.schedule(delay);
  }

  stop() {
    this.stopped = true;
    this.queued = false;
    this.clearTimer(this.timer);
  }

  private wakeDelay() {
    return Math.max(
      this.debounceMs,
      this.lastStarted + this.minimumMs - this.now(),
    );
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    if (this.timer) this.clearTimer(this.timer);
    this.nextAt = this.now() + delay;
    this.timer = this.setTimer(() => void this.run(), delay);
    this.timer.unref?.();
  }

  private async run() {
    if (this.stopped || this.running) return;
    this.running = true;
    this.queued = false;
    this.nextAt = Infinity;
    this.lastStarted = this.now();
    try {
      // A clean log scope: this timer may have been armed while an operation
      // was executing, and a reading is not part of that operation.
      await withLogContext({}, () => this.read());
    } catch (error) {
      logSwallowed("range-follow-monitor:run", error);
      // The follower owns its error count; keep a fallback even on an exception.
    } finally {
      this.running = false;
      this.schedule(this.queued ? this.queuedDelay() : this.fallbackDelay());
    }
  }

  private queuedDelay() {
    const delay = this.wakeDelay();
    let due: number | undefined;
    try {
      due = this.dueIn?.();
    } catch {
      /* Keep the delay of the notification. */
    }
    return typeof due === "number" && Number.isFinite(due)
      ? Math.min(delay, Math.max(this.debounceMs, Math.round(due)))
      : delay;
  }

  private fallbackDelay() {
    let delay = this.fallbackMs;
    try {
      const chosen = this.nextFallback?.();
      if (typeof chosen === "number" && Number.isFinite(chosen)) delay = chosen;
    } catch {
      /* Keep the configured fallback when the adaptive policy fails. */
    }
    return Math.min(
      MAX_FALLBACK_MS,
      Math.max(this.debounceMs, Math.round(delay)),
    );
  }
}

/** No adaptive policy may leave a monitor without an HTTP read for longer. */
export const MAX_FALLBACK_MS = 60_000;

/** Delay to the next multiple of `intervalMs` on the wall clock, so monitors of
 * one wallet using the same interval observe together and share one read. */
export function alignedDelay(intervalMs: number, now: number, minimumMs = 0) {
  const interval = Math.max(1, Math.round(intervalMs));
  let delay = interval - (((now % interval) + interval) % interval);
  while (delay < minimumMs) delay += interval;
  return delay;
}

/** Next range-follow fallback read. Distance-based intervals (multiples of
 * 5 s, like the TP/SL ones) land on the same wall-clock grid as TP/SL
 * (exitPollDelay), so the wallet's monitors read together: never later than
 * the interval, except a grid point under 250 ms away (the next one is
 * taken). A delay aimed at a deadline (cooldown, dwell, expiry) is kept as
 * is: aligning it would read before the deadline. */
export function followPollDelay(fallbackMs: number, now: number) {
  if (!Number.isFinite(fallbackMs) || fallbackMs % 5000 !== 0)
    return fallbackMs;
  return alignedDelay(fallbackMs, now, 250);
}

/** True when every promise settled within `timeoutMs` (engine stop waits). */
export async function settleWithin(
  running: Promise<unknown>[],
  timeoutMs: number,
) {
  if (!running.length) return true;
  let timer: Timer | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(running).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One observer per process: TP/SL and range-follow watching the same pool or
 * position share a single websocket subscription (each keeps its own filter). */
export function sharedAccountObserver() {
  const runtime = globalThis as unknown as {
    binpilotFollowAccountObserver?: FollowAccountObserver;
  };
  return (runtime.binpilotFollowAccountObserver ||=
    new FollowAccountObserver());
}
