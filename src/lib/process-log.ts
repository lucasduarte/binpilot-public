import { logFailure, recordSystem } from "./diagnostic-log";
import { gitShortSha } from "./local-version";

/** What every long-lived process says about itself in `system.log` and
 * `errors.log`: when it started (pid, version, commit, who launched it),
 * every unhandled rejection and uncaught exception with where it happened,
 * and when it stopped (exit code, signal, uptime). The listeners only LOG:
 * what the process does about the failure stays with the code that owns it
 * (the engine exits, Next.js keeps serving). Nothing here throws. */
type Role = "engine" | "panel" | "launcher" | "script";

const state = globalThis as unknown as {
  binpilotProcessLog?: { role: Role; startedAt: number; signal?: string };
};
/** Emitters already logging (the process, once; tests bring their own). */
const installed = new WeakSet<object>();

function facts(role: Role, extra: Record<string, unknown>) {
  let commit: string | undefined;
  try {
    commit = gitShortSha();
  } catch {
    /* a copy without .git */
  }
  return {
    role,
    pid: process.pid,
    ppid: process.ppid,
    node: process.version,
    platform: process.platform,
    script: process.argv[1]?.split(/[\\/]/).slice(-2).join("/"),
    commit,
    ...extra,
  };
}

/** A stalled event loop makes every timer and request in the process late (a
 * 25 s RPC "timeout" can be the process, not the provider). Every 500 ms a
 * timer checks how late it fired; a lag over the threshold is one
 * `event-loop-lag` line in `system.log` (at most one every 30 s, with the
 * lag, the heap and what the process was doing as far as Node knows). */
export const EVENT_LOOP_LAG_MS = 1500;
export function watchEventLoop(
  role: Role,
  options: { everyMs?: number; lagMs?: number; quietMs?: number } = {},
) {
  const every = options.everyMs ?? 500;
  const threshold = options.lagMs ?? EVENT_LOOP_LAG_MS;
  const quiet = options.quietMs ?? 30_000;
  let expected = Date.now() + every;
  let lastLine = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    expected = now + every;
    if (lag < threshold || now - lastLine < quiet) return;
    lastLine = now;
    try {
      recordSystem("event-loop-lag", {
        role,
        pid: process.pid,
        lagMs: lag,
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
      });
    } catch {
      /* logging never breaks the process */
    }
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

/** Say the process started and keep saying what ends it. Idempotent per
 * process (a hot reload does not stack listeners). */
export function installProcessLogging(
  role: Role,
  extra: Record<string, unknown> = {},
  /** Tests only: where the listeners go. */
  target: Pick<NodeJS.Process, "on"> = process,
) {
  try {
    if (target === process ? state.binpilotProcessLog : installed.has(target))
      return;
    installed.add(target);
    const startedAt = Date.now();
    if (target === process) state.binpilotProcessLog = { role, startedAt };
    recordSystem("process-start", facts(role, extra));
    if (target === process) watchEventLoop(role);
    // Node reports an unhandled rejection to this monitor (origin
    // "unhandledRejection") and then still crashes the process, which is the
    // default these processes keep: nothing here adds an `unhandledRejection`
    // listener, because a listener turns the crash into "log and continue".
    target.on("uncaughtExceptionMonitor", (error, origin) =>
      logFailure(
        origin === "unhandledRejection"
          ? "unhandled-rejection"
          : "uncaught-exception",
        role,
        error,
        { pid: process.pid, origin },
      ),
    );
    // The engine is the exception: it already has its own handler that logs
    // and continues (scripts/engine.ts), so Node never raises those as
    // exceptions there; this listener only records them and changes nothing.
    if (role === "engine")
      target.on("unhandledRejection", (reason) =>
        logFailure("unhandled-rejection", role, reason, {
          pid: process.pid,
          origin: "unhandledRejection",
        }),
      );
    target.on("warning", (warning) => {
      // Deprecations and the like are noise; the rest (memory, listeners
      // leaks) is a hint of a problem that has not failed yet.
      if (warning.name === "DeprecationWarning") return;
      if (warning.name === "ExperimentalWarning") return;
      logFailure("process-warning", role, warning, { pid: process.pid });
    });
    target.on("exit", (code) =>
      recordSystem("process-stop", {
        role,
        pid: process.pid,
        exitCode: code,
        signal: state.binpilotProcessLog?.signal,
        uptimeS: Math.round((Date.now() - startedAt) / 1000),
      }),
    );
  } catch {
    /* logging never keeps a process from starting */
  }
}

/** A stop request (signal, control endpoint, lease loss, reload): the reason
 * the exit line that follows will not carry. */
export function noteProcessStopping(reason: string, fields = {}) {
  try {
    if (state.binpilotProcessLog) state.binpilotProcessLog.signal = reason;
    recordSystem("process-stopping", { pid: process.pid, reason, ...fields });
  } catch {
    /* diagnostics never break a shutdown */
  }
}
