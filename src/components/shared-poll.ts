"use client";
import { useRef, useSyncExternalStore } from "react";
import { pollRules, type RulesRead } from "@/lib/rules-read";

export type PollState<T> = {
  data?: T;
  error?: string;
  /** When `data` was read (ms). */
  at?: number;
  /** Last attempt, failed or not: what "now" is for staleness checks. */
  checkedAt?: number;
  loading: boolean;
};

/** Timers and page visibility, injected so tests run on fakes. */
export type PollEnv = {
  hidden: () => boolean;
  onVisible: (listener: () => void) => () => void;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  now: () => number;
};

export const browserPollEnv = (): PollEnv => ({
  hidden: () => typeof document !== "undefined" && document.hidden,
  onVisible: (listener) => {
    const handle = () => {
      if (!document.hidden) listener();
    };
    document.addEventListener("visibilitychange", handle);
    return () => document.removeEventListener("visibilitychange", handle);
  },
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (timer) =>
    globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
});

export type Poll<T> = ReturnType<typeof createPoll<T>>;

/** One request loop shared by every subscriber of the same data: it runs
 * while someone subscribes and the tab is visible (a hidden tab stops it;
 * becoming visible refreshes at once). Each request has a generation: a
 * response older than the latest request, a reset or a local change is
 * dropped, and nothing is applied while a mutation is in flight, so an old
 * read never undoes a toggle. */
export function createPoll<T>(
  load: (signal: AbortSignal) => Promise<T>,
  intervalMs: number,
  env: PollEnv = browserPollEnv(),
) {
  const initial: PollState<T> = { loading: false };
  let state = initial;
  const listeners = new Set<() => void>();
  let generation = 0;
  let mutations = 0;
  let key: string | undefined;
  let timer: unknown;
  let controller: AbortController | undefined;
  let stopVisible: (() => void) | undefined;
  const emit = (next: PollState<T>) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const stopTimer = () => {
    if (timer !== undefined) env.clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    stopTimer();
    if (listeners.size) timer = env.setTimeout(() => void tick(), intervalMs);
  };
  async function tick() {
    timer = undefined;
    // Hidden: no timer is left; the visibility listener restarts the loop.
    if (!listeners.size || env.hidden()) return;
    if (mutations) return schedule();
    const version = ++generation;
    controller?.abort();
    const abort = new AbortController();
    controller = abort;
    if (!state.loading) emit({ ...state, loading: true });
    try {
      const data = await load(abort.signal);
      if (version !== generation || mutations) return;
      const now = env.now();
      emit({ data, at: now, checkedAt: now, loading: false });
    } catch (error) {
      if (version !== generation || abort.signal.aborted) return;
      emit({
        ...state,
        loading: false,
        checkedAt: env.now(),
        error: error instanceof Error ? error.message : "Falha na consulta.",
      });
    } finally {
      if (version === generation) schedule();
    }
  }
  /** Drops what is in flight (older than this point). */
  const invalidate = () => {
    generation++;
    controller?.abort();
    controller = undefined;
  };
  /** Settles when this read ended (its result is in `getState`). */
  const refresh = (): Promise<void> => {
    stopTimer();
    return tick();
  };
  return {
    getState: () => state,
    getInitialState: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stopVisible = env.onVisible(refresh);
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        stopTimer();
        invalidate();
        stopVisible?.();
        stopVisible = undefined;
        if (state.loading) state = { ...state, loading: false };
      };
    },
    refresh,
    /** Another session/wallet: clear the data and read again. */
    setKey(next: string) {
      if (key === next) return;
      const changed = key !== undefined;
      key = next;
      if (!changed) return;
      invalidate();
      emit(initial);
      if (listeners.size) refresh();
    },
    /** Local change (the result of a command) applied at once; a read that
     * started before it can no longer overwrite it. */
    update(change: (data: T | undefined) => T | undefined) {
      invalidate();
      emit({ ...state, data: change(state.data), loading: false });
      if (listeners.size && !mutations) schedule();
    },
    /** Runs a command with polling held: responses arriving meanwhile are
     * dropped; a fresh read starts when the last command ends. */
    async mutate<R>(command: () => Promise<R>): Promise<R> {
      mutations++;
      invalidate();
      try {
        return await command();
      } finally {
        mutations--;
        if (!mutations) refresh();
      }
    },
  };
}

export function usePoll<T>(poll: Poll<T>): PollState<T> {
  return useSyncExternalStore(
    poll.subscribe,
    poll.getState,
    poll.getInitialState,
  );
}

/** How the reads of a poll go (rules-read.ts): the caller re-renders when
 * that changes, not on every read. */
export function usePollRules<T>(poll: Poll<T>): RulesRead {
  const cache = useRef<RulesRead>({ kind: "reading" });
  const read = (state: PollState<T>) => {
    const next = pollRules(state);
    if (JSON.stringify(next) !== JSON.stringify(cache.current))
      cache.current = next;
    return cache.current;
  };
  return useSyncExternalStore(
    poll.subscribe,
    () => read(poll.getState()),
    () => read(poll.getInitialState()),
  );
}

/** Subscribes to a derived part of the data: the caller re-renders only
 * when it changes (by `key`, e.g. its JSON), not on every read. */
export function usePollSelect<T, S>(
  poll: Poll<T>,
  select: (data: T | undefined) => S,
  key: (value: S) => string = (value) => JSON.stringify(value),
): S {
  const cache = useRef<{ data?: T; value: S; key: string } | null>(null);
  const read = (data: T | undefined) => {
    const last = cache.current;
    if (last && last.data === data) return last.value;
    const value = select(data);
    const id = key(value);
    if (last && last.key === id) {
      cache.current = { ...last, data };
      return last.value;
    }
    cache.current = { data, value, key: id };
    return value;
  };
  return useSyncExternalStore(
    poll.subscribe,
    () => read(poll.getState().data),
    () => read(undefined),
  );
}
