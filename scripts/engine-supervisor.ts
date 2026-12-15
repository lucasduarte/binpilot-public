import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, watch } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import {
  CONTROL_HEADER,
  dataDirectory,
  readEngineControl,
} from "../src/lib/engine-control";
import { createRotatingLog } from "../src/lib/engine-log";
import {
  logFailure,
  recordSystem,
  logSwallowed,
} from "../src/lib/diagnostic-log";
import { createSourceChangeFilter } from "../src/lib/source-change-filter";
import {
  launcherDecision,
  launcherStateFile,
  type LauncherMode,
} from "../src/lib/windows-task";
import {
  checkEngineEntry,
  createEngineReloader,
} from "../src/lib/engine-reload-check";
import type { EngineStatusView } from "../src/lib/engine-state";
import { checkUiHealth, uiHealthAction } from "../src/lib/ui-health-check";
import {
  removePrivateFile,
  writePrivateFileAtomic,
} from "../src/lib/secure-file";

// Hidden launcher run by scripts/windows/run-hidden.vbs (Windows task). Keeps
// one child alive: the engine (default) or the production panel (`ui`).
// Restart policy in src/lib/windows-task.ts (launcherDecision). The Task
// Scheduler's own restart-on-failure is a second layer for the launcher.
const mode: LauncherMode = process.argv[2] === "ui" ? "ui" : "engine";
// BINPILOT_AUTO_RELOAD=1 (.env.local): the panel runs `next dev` (hot
// reload, no build) and the engine restarts safely when its code changes.
const autoReload = process.env.BINPILOT_AUTO_RELOAD === "1";
// BINPILOT_UI_DEV=1 (.env.local): only the panel runs `next dev` (no build
// needed), WITHOUT the engine watching its sources: the engine keeps
// restarting only when the owner says so.
const uiDev = autoReload || process.env.BINPILOT_UI_DEV === "1";
const log = createRotatingLog(
  join(dataDirectory(), "logs"),
  `launcher-${mode}.log`,
  {
    maxBytes: 1024 * 1024,
    files: 3,
  },
);
const say = (message: string) => {
  log.write("info", `[launcher:${mode}] ${message}`);
  recordSystem("launcher", { mode, pid: process.pid, message });
};
recordSystem("process-start", {
  role: "launcher",
  mode,
  pid: process.pid,
  ppid: process.ppid,
  node: process.version,
  platform: process.platform,
  autoReload,
});
// Only the monitor: it sees an unhandled rejection too (origin
// "unhandledRejection") and the process still crashes as it always did; an
// `unhandledRejection` listener would turn the crash into "log and continue".
process.on("uncaughtExceptionMonitor", (error, origin) =>
  logFailure(
    origin === "unhandledRejection"
      ? "unhandled-rejection"
      : "uncaught-exception",
    `launcher:${mode}`,
    error,
    { origin },
  ),
);
process.on("exit", (code) =>
  recordSystem("process-stop", {
    role: "launcher",
    mode,
    pid: process.pid,
    exitCode: code,
  }),
);
let child: ChildProcess | undefined;
let stopping = false;
let failures = 0;
/** The panel was last restarted by the health check (see uiHealthAction). */
let restartedForHealth = false;
/** Auto-reload: new source hashes on every engine start (watchEngineSources). */
let engineStarted: (() => void) | undefined;

function command(): [string, string[], NodeJS.ProcessEnv] {
  if (mode === "engine")
    return [
      process.execPath,
      [
        "--env-file-if-exists=.env.local",
        "--import",
        "tsx",
        "scripts/engine.ts",
      ],
      { ...process.env, BINPILOT_ENGINE_LAUNCHER: "task" },
    ];
  if (uiDev) {
    // `next dev` refuses a production NODE_ENV.
    return [
      process.execPath,
      ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1"],
      { ...process.env, NODE_ENV: "development" },
    ];
  }
  return [
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1"],
    { ...process.env, NODE_ENV: "production" },
  ];
}
function saveState() {
  try {
    writePrivateFileAtomic(
      launcherStateFile(dataDirectory(), mode),
      JSON.stringify({ pid: process.pid, childPid: child?.pid ?? null, mode }),
      "launcher state",
    );
  } catch (error) {
    logSwallowed("engine-supervisor:saveState", error);
    /* informational only */
  }
}
function run() {
  const [file, args, env] = command();
  const started = Date.now();
  child = spawn(file, args, {
    cwd: process.cwd(),
    env,
    windowsHide: true,
    stdio: mode === "ui" ? ["ignore", "pipe", "pipe"] : "ignore",
  });
  engineStarted?.();
  if (mode === "ui") {
    const ui = createRotatingLog(join(dataDirectory(), "logs"), "ui.log");
    child.stdout?.on("data", (d) => ui.write("info", String(d).trimEnd()));
    child.stderr?.on("data", (d) => ui.write("error", String(d).trimEnd()));
  }
  saveState();
  say(`iniciado (PID ${child.pid}).`);
  if (mode === "ui") void watchUiHealth(child);
  recordSystem("launcher-child-start", {
    mode,
    childPid: child.pid,
    attempt: failures,
  });
  child.once("error", (error) => say(`falha ao iniciar: ${error.message}`));
  child.once("exit", (code, signal) => {
    child = undefined;
    saveState();
    const ranMs = Date.now() - started;
    recordSystem("launcher-child-exit", {
      mode,
      code,
      signal,
      ranMs,
      stopping,
    });
    if (stopping) return finish(0);
    const decision = launcherDecision(mode, code, ranMs, failures);
    failures = decision.failures;
    say(
      `processo terminou (código ${code ?? signal}); ${decision.action === "stop" ? "encerrando o lançador" : `reiniciando em ${Math.round(decision.delayMs / 1000)} s`}.`,
    );
    if (decision.action === "stop") return finish(0);
    const timer = setTimeout(run, decision.delayMs);
    timer.unref?.();
    // Keep the event loop alive while waiting.
    keepAlive = setTimeout(() => undefined, decision.delayMs + 1000);
  });
}
/** GET on the panel: its status, or null when nothing answered. A cold
 * `next dev` compiles a page on its first visit, hence the long timeout. */
function probeUi(path: string) {
  const port = Number(process.env.PORT) || 3000;
  return new Promise<number | null>((resolve) => {
    const req = request(
      { host: "127.0.0.1", port, method: "GET", path, timeout: 180_000 },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? null));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    req.end();
  });
}
/** After each panel start: when it answers only `/` (every other page and
 * the API a 404, seen after a reboot), restart it once (ui-health-check). */
async function watchUiHealth(started: ChildProcess) {
  const current = () => !stopping && child === started;
  try {
    const health = await checkUiHealth({
      probe: probeUi,
      current,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    recordSystem("launcher-ui-health", {
      childPid: started.pid,
      health,
      restartedForHealth,
    });
    const action = uiHealthAction(health, restartedForHealth);
    restartedForHealth = action.restartedForHealth;
    if (health === "broken" && !action.restart)
      say(
        "painel ainda responde 404 fora da página inicial depois de um reinício automático; deixado como está.",
      );
    if (action.restart && current()) {
      say(
        "painel respondeu 404 fora da página inicial; reiniciando uma vez para corrigir.",
      );
      started.kill();
    }
  } catch (error) {
    logSwallowed("engine-supervisor:uiHealth", error);
  }
}
let keepAlive: ReturnType<typeof setTimeout> | undefined;
function finish(code: number) {
  if (keepAlive) clearTimeout(keepAlive);
  removePrivateFile(launcherStateFile(dataDirectory(), mode));
  say("lançador encerrado.");
  process.exit(code);
}
/** Graceful stop: ask the engine through its control endpoint (Windows has
 * no SIGINT for child processes), then force after 20 s. */
function stop(reason: string) {
  if (stopping) return;
  stopping = true;
  say(`parada solicitada (${reason}).`);
  const running = child;
  if (!running) return finish(0);
  const control = mode === "engine" ? readEngineControl() : null;
  if (control) {
    const req = request({
      host: "127.0.0.1",
      port: control.port,
      method: "POST",
      path: "/engine/control/stop",
      headers: {
        host: `127.0.0.1:${control.port}`,
        [CONTROL_HEADER]: control.token,
      },
    });
    req.on("error", () => running.kill());
    req.end();
  } else running.kill();
  setTimeout(() => {
    running.kill();
    finish(0);
  }, 20_000).unref?.();
}
for (const signal of [
  "SIGINT",
  "SIGTERM",
  "SIGBREAK",
  "SIGHUP",
] as NodeJS.Signals[])
  try {
    process.on(signal, () => stop(signal));
  } catch {
    /* signal not supported on this platform */
  }
/** Token-authenticated call to the running engine's control endpoint. */
function engineControl<T>(
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
) {
  return new Promise<T>((resolve, reject) => {
    const control = readEngineControl();
    if (!control) return reject(new Error("engine sem arquivo de controle"));
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const req = request(
      {
        host: "127.0.0.1",
        port: control.port,
        method,
        path,
        headers: {
          host: `127.0.0.1:${control.port}`,
          [CONTROL_HEADER]: control.token,
          ...(body
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              }
            : {}),
        },
        timeout: 5000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error(`resposta inválida (HTTP ${res.statusCode})`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

/** Auto-reload of the engine: debounce source changes, import the new code
 * in a child process (a partial edit never takes the engine down), then
 * restart through the graceful control endpoint only when
 * engineReloadDecision allows it (no operation in flight, vault not silently
 * locked). Re-checks every 30 s while a change is pending. */
function watchEngineSources() {
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const reloader = createEngineReloader({
    status: () =>
      engineControl<EngineStatusView>("GET", "/engine/control/status"),
    check: () => checkEngineEntry(),
    restart: () => engineControl("POST", "/engine/control/restart"),
    notice: (location) =>
      engineControl("POST", "/engine/control/reload-blocked", { location }),
    say,
  });
  const tryReload = () => {
    if (stopping || !child) return;
    void reloader.tryReload();
  };
  const directories = ["src/lib", "scripts"];
  const listing = () =>
    directories.flatMap((directory) =>
      readdirSync(join(process.cwd(), directory), { recursive: true }).map(
        (file) => `${directory}/${String(file)}`,
      ),
    );
  // A read refreshes the last-access time and fires fs.watch on Windows:
  // only a change of content reloads (see createSourceChangeFilter).
  const contentChanged = createSourceChangeFilter(process.cwd(), listing());
  // A nameless event: the change buffer overflowed and events were lost.
  // A listing that fails mid-update counts as a change: the code is checked
  // before any restart, and the new engine takes new hashes.
  const rescan = () => {
    try {
      return contentChanged.rescan(listing());
    } catch (error) {
      logSwallowed("engine-supervisor:rescan", error);
    }
    return true;
  };
  engineStarted = () => {
    try {
      contentChanged.reset(listing());
      // The new engine runs the code those hashes describe: a reload left
      // pending for the previous one is done. Kept when the listing fails
      // (stale hashes): one more restart beats running old code.
      reloader.engineStarted();
    } catch (error) {
      logSwallowed("engine-supervisor:reset", error);
    }
  };
  for (const directory of directories)
    watch(
      join(process.cwd(), directory),
      { recursive: true },
      (_event, file) => {
        const changed = file
          ? contentChanged(`${directory}/${file}`)
          : rescan();
        if (!changed) return;
        reloader.changed();
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(tryReload, 5000);
      },
    );
  setInterval(tryReload, 30_000);
  say("recarga automática ativa: observando o código do engine.");
}

run();
if (mode === "engine" && autoReload) watchEngineSources();
