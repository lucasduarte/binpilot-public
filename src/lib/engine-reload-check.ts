import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineReloadDecision } from "./windows-task";
import { logSwallowed } from "./diagnostic-log";

// Launcher only (auto-reload): before restarting a running engine on a code
// change, import its whole module graph in a separate process. A partial
// edit with a syntax or import error then never takes the engine down: the
// old one keeps TP/SL and follow running until the code imports again.

export type EntryCheckResult =
  | { ok: true }
  | { ok: false; location?: string; message: string };

export const ENTRY_CHECK_TIMEOUT_MS = 30_000;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A project file (under `cwd`, outside node_modules) as "src/lib/x.ts". */
function projectPath(file: string, cwd: string) {
  let path = file;
  if (path.startsWith("file:"))
    try {
      path = fileURLToPath(path);
    } catch {
      return undefined;
    }
  path = relative(cwd, path);
  if (
    !path ||
    path.startsWith("..") ||
    isAbsolute(path) ||
    /(^|[\\/])node_modules[\\/]/.test(path) ||
    !SOURCE.test(path)
  )
    return undefined;
  return path.split("\\").join("/");
}

/** "src/lib/x.ts:12" of the first project file named in a failure (a tsx
 * transform error, a throw at import), or the file whose import does not
 * resolve; undefined when the output names none. */
export function entryCheckLocation(text: string, cwd = process.cwd()) {
  // Anchored on the project root: paths may contain spaces.
  const roots = [cwd, cwd.split("\\").join("/"), pathToFileURL(cwd).href];
  const pattern = new RegExp(
    `(${roots.map(escapeRegex).join("|")})[\\\\/]([^\\r\\n:'"()<>]+?\\.(?:[cm]?[jt]sx?)):(\\d+)`,
    "gi",
  );
  for (const match of text.matchAll(pattern)) {
    const path = projectPath(
      match[1].startsWith("file:")
        ? `${match[1]}/${match[2]}`
        : join(match[1], match[2]),
      cwd,
    );
    if (path) return `${path}:${match[3]}`;
  }
  const missing =
    /Cannot find module '([^']+)'[\s\S]*?Require stack:\s*-\s*([^\r\n]+)/.exec(
      text,
    );
  if (missing) {
    const from = projectPath(missing[2].trim(), cwd);
    if (from) return `${from}: '${missing[1]}' não encontrado`;
  }
  return undefined;
}

export type EntryCheckDependencies = {
  run: (
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => Promise<{ code: number | null; output: string; timedOut: boolean }>;
  cwd: string;
};

/** Runs scripts/engine-entry-check.ts in a child Node process. */
export function entryCheckRunner(
  options: { cwd?: string; loader?: string; script?: string } = {},
): EntryCheckDependencies["run"] {
  const cwd = options.cwd ?? process.cwd();
  return (env, timeoutMs) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          options.loader ?? "tsx",
          options.script ?? "scripts/engine-entry-check.ts",
        ],
        { cwd, env, windowsHide: true, stdio: "pipe" },
      );
      let output = "";
      const collect = (chunk: unknown) => {
        if (output.length < 64 * 1024) output += String(chunk);
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      let finished = false,
        grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: {
        code: number | null;
        output: string;
        timedOut: boolean;
      }) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        resolve(result);
      };
      // Never waits past the bound: a check that hangs (or a helper process
      // holding its output open) still answers, and is killed.
      const timer = setTimeout(() => {
        child.kill();
        finish({ code: null, output, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      child.once("error", (error) =>
        finish({ code: null, output: error.message, timedOut: false }),
      );
      // "close": after the output streams ended (the error text is complete);
      // shortly after "exit" at the latest.
      child.once("exit", (code) => {
        grace = setTimeout(
          () => finish({ code, output, timedOut: false }),
          2000,
        );
        grace.unref?.();
      });
      child.once("close", (code) => finish({ code, output, timedOut: false }));
    });
}
const defaults: EntryCheckDependencies = {
  cwd: process.cwd(),
  run: entryCheckRunner(),
};

export type EngineReloaderDependencies = {
  /** The running engine's status (control endpoint). */
  status: () => Promise<Parameters<typeof engineReloadDecision>[0]>;
  check: () => Promise<EntryCheckResult>;
  restart: () => Promise<unknown>;
  /** Tell the running engine (Telegram/system notice). */
  notice: (location: string) => Promise<unknown>;
  say: (message: string) => void;
};

/** Auto-reload of the engine on a code change: the new code must import
 * cleanly (checkEngineEntry) and engineReloadDecision must allow it before
 * the graceful restart. Broken code never restarts: it is reported once and
 * checked again on the next change. A change during the check checks again. */
export function createEngineReloader(d: EngineReloaderDependencies) {
  let pending = false,
    checking = false,
    version = 0,
    checked = -1,
    lastReason = "",
    lastFailure = "";
  return {
    changed() {
      pending = true;
      version++;
    },
    engineStarted() {
      pending = false;
      lastReason = "";
      // An attempt in flight was for the engine that stopped: it gives up
      // at its next step, and the next change is checked again.
      version++;
    },
    pending: () => pending,
    async tryReload() {
      if (!pending || checking) return;
      checking = true;
      try {
        const current = version;
        if (checked !== current) {
          const result = await d.check();
          if (version !== current) return;
          if (!result.ok) {
            pending = false;
            const where = result.location ?? result.message;
            d.say(`Recarga adiada: código com erro (${where}).`);
            if (where !== lastFailure) {
              lastFailure = where;
              await d
                .notice(where)
                .catch(
                  (error) => (
                    logSwallowed("engine-reload-check:tryReload", error),
                    undefined
                  ),
                );
            }
            return;
          }
          checked = current;
          lastFailure = "";
        }
        const decision = engineReloadDecision(await d.status());
        // Changed while asking: that code is checked first.
        if (version !== checked) return;
        if (decision.action === "wait") {
          if (decision.reason !== lastReason)
            d.say(
              `código do engine mudou; reinício adiado: ${decision.reason}.`,
            );
          lastReason = decision.reason;
          return;
        }
        pending = false;
        lastReason = "";
        d.say("código do engine mudou; reiniciando com segurança.");
        await d.restart();
      } catch (error) {
        d.say(`recarga automática: ${(error as Error).message}`);
      } finally {
        checking = false;
      }
    },
  };
}

/** Import-only check of the engine graph in a child process (bounded). Its
 * data directory is a fresh temporary one and no database URL reaches it:
 * nothing it could touch at import belongs to the running engine. */
export async function checkEngineEntry(
  d: EntryCheckDependencies = defaults,
  timeoutMs = ENTRY_CHECK_TIMEOUT_MS,
): Promise<EntryCheckResult> {
  const directory = mkdtempSync(join(tmpdir(), "binpilot-entry-check-"));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERMINAL_DATA_DIR: directory,
      TERMINAL_VAULT_PATH: join(directory, "wallet-vault.json"),
      BINPILOT_ENTRY_CHECK: "1",
    };
    delete env.DATABASE_URL;
    const result = await d.run(env, timeoutMs);
    if (result.code === 0 && !result.timedOut) return { ok: true };
    const message = result.timedOut
      ? `importação não terminou em ${Math.round(timeoutMs / 1000)} s`
      : (
          result.output
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => /error|erro/i.test(line)) ??
          `saída ${result.code ?? "?"}`
        ).slice(0, 300);
    return {
      ok: false,
      location: entryCheckLocation(result.output, d.cwd),
      message,
    };
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      /* temporary directory: best effort */
    }
  }
}
