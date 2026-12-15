import { parseLanguage, setLanguage } from "../src/lib/i18n";
import { join } from "node:path";
import { dataDirectory, type EngineLauncher } from "../src/lib/engine-control";
import { createRotatingLog, teeConsole } from "../src/lib/engine-log";
import { describeError } from "../src/lib/http-errors";
import { EngineLockedError } from "../src/lib/engine-lock";
import { startEngine, type EngineInstance } from "../src/lib/engine-runtime";
import {
  installProcessLogging,
  noteProcessStopping,
} from "../src/lib/process-log";
import { closeStore } from "../src/lib/store";
import { logSwallowed } from "../src/lib/diagnostic-log";

setLanguage(parseLanguage(process.env.BINPILOT_LANGUAGE));

// BinPilot engine: the only process that holds the vault key, runs the
// automations (TP/SL, range follow, recovery, signed batches, reconciliation,
// notifications, auto-trip) and serves the terminal API on 127.0.0.1 to the
// Next.js panel. Started by `npm run engine` or by the Windows task.
const launchedBy: EngineLauncher =
  process.env.BINPILOT_ENGINE_LAUNCHER === "task" ? "task" : "manual";
// 30 days or 100 MB (10 files of 10 MB), whichever comes first.
const log = createRotatingLog(join(dataDirectory(), "logs"), "engine.log", {
  maxBytes: 10 * 1024 * 1024,
  files: 9,
  maxAgeMs: 30 * 24 * 60 * 60_000,
});
// Hidden (task) runs have no console: everything goes to data/logs/engine.log.
teeConsole(log, { quiet: launchedBy === "task" });
installProcessLogging("engine", { launchedBy });

let engine: EngineInstance | undefined;
let stopping = false;
// Windows delivers Ctrl+C as SIGINT, Ctrl+Break as SIGBREAK and closing the
// console window as SIGHUP; SIGTERM never fires there. The first signal
// finishes the current cycle and exits cleanly; a second exits immediately
// (signed batches are persisted and resumed on the next start).
function onSignal(signal: string) {
  noteProcessStopping(signal, { repeated: stopping });
  if (stopping) {
    console.error(`[engine] ${signal} repetido: encerrando imediatamente.`);
    process.exit(130);
  }
  stopping = true;
  console.log(
    `[engine] ${signal}: encerrando após o ciclo atual. Repita para forçar.`,
  );
  void (engine ? engine.stop(signal) : Promise.resolve()).then(
    () => process.exit(0),
    () => process.exit(1),
  );
}
for (const signal of [
  "SIGINT",
  "SIGTERM",
  ...(process.platform === "win32" ? ["SIGBREAK", "SIGHUP"] : []),
] as NodeJS.Signals[])
  process.on(signal, () => onSignal(signal));
process.on("unhandledRejection", (reason) =>
  console.error("[engine] unhandledRejection:", describeError(reason)),
);
process.on("uncaughtException", (error, origin) => {
  // A real exception leaves the process in an unknown state: log, wipe the
  // key (exit drops memory) and exit non-zero so the launcher restarts it.
  console.error(`[engine] ${origin}:`, describeError(error));
  process.exit(1);
});
// Synchronous last resort: closeStore() checkpoints and closes SQLite before
// its first await, so the WAL is flushed even on process.exit(). startEngine
// registers its own exit handler that removes this instance's engine.json.
process.on(
  "exit",
  () =>
    void closeStore().catch((error) => {
      logSwallowed("engine:module", error);
    }),
);

async function main() {
  console.log(
    `[engine] Iniciando (${launchedBy}). Logs em ${log.file}. O painel (npm start) apenas controla este processo.`,
  );
  try {
    engine = await startEngine({ launchedBy });
  } catch (error) {
    if (error instanceof EngineLockedError) {
      console.error(`[engine] ${error.message} Nada foi iniciado.`);
      // Exit 2: under the task the launcher retries in a minute, so the task
      // takes over once a manually started engine is closed.
      process.exit(2);
    }
    throw error;
  }
}
void main().catch((error) => {
  console.error("[engine] Falha fatal ao iniciar:", describeError(error));
  process.exit(1);
});
