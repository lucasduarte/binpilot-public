import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { powershellArgs, windowsPowerShellPath } from "../src/lib/keystore";
import {
  CONTROL_HEADER,
  dataDirectory,
  isProcessAlive,
  readEngineControl,
  type EngineControl,
} from "../src/lib/engine-control";
import { removePrivateFile } from "../src/lib/secure-file";
import { readEngineHeartbeat } from "../src/lib/engine-lock";
import { closeStore } from "../src/lib/store";
import { installProcessLogging } from "../src/lib/process-log";
import {
  buildRegisterTaskScript,
  buildRemoveStartupShortcutScript,
  buildStartLauncherScript,
  buildStartTaskScript,
  buildStartupShortcutScript,
  buildStartupShortcutStatusScript,
  buildStatusScript,
  buildUnregisterTaskScript,
  ENGINE_TASK,
  isAccessDeniedError,
  launcherPaths,
  launcherStateFile,
  UI_TASK,
} from "../src/lib/windows-task";
import {
  assertNotRoot,
  buildSystemdUnit,
  buildWslRegisterTaskScript,
  buildWslRemoveLauncherScript,
  buildWslStartLauncherScript,
  buildWslStartupShortcutScript,
  buildWslLauncherStatusScript,
  chooseAutostart,
  comparePaths,
  describeLauncherFailure,
  launcherScript,
  parseEnginePaths,
  PERMANENT_EXIT_CODES,
  systemdUnitName,
  wslLauncherFailure,
  wslTaskName,
  type AutostartKind,
  type EnginePaths,
  type WslTarget,
} from "../src/lib/linux-autostart";
import {
  linuxKeystoreDirectory,
  physicalPath,
} from "../src/lib/keystore-linux";

// npm run engine:install [-- --with-ui] | engine:uninstall | engine:status | engine:stop
// Windows: Task Scheduler. Linux: systemd --user. WSL2: a Windows logon task
// that starts WSL (override with `-- --mode=systemd|wsl-task`).
const [command = "status", ...flags] = process.argv.slice(2);
// Installing, removing and stopping the engine are recorded (who and when).
if (command !== "status") installProcessLogging("script", { command });
const withUi =
  flags.includes("--with-ui") || process.env.npm_config_with_ui === "true";
const repoDir = resolve(process.cwd());
/** Linux: the project as the launcher sees it (`pwd -P`). */
const linuxRepoDir = () => physicalPath(repoDir);
const windows = process.platform === "win32";
const linux = process.platform === "linux";
/** WSL: Windows PowerShell through the interop mount (the Windows folder is
 * /mnt/c/Windows unless BINPILOT_WINDOWS_ROOT says otherwise). */
const wslWindowsRoot = () =>
  process.env.BINPILOT_WINDOWS_ROOT || "/mnt/c/Windows";
const wslPowerShellPath = () =>
  join(
    wslWindowsRoot(),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

function powershell(script: string) {
  const result = spawnSync(
    windows ? windowsPowerShellPath() : wslPowerShellPath(),
    powershellArgs(script),
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      // WSL: a Windows program started from a Linux folder complains about
      // the UNC working directory.
      ...(windows ? {} : { cwd: wslWindowsRoot() }),
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      (result.stderr || result.stdout || `PowerShell saiu com ${result.status}`)
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 3)
        .join(" "),
    );
  return result.stdout.trim();
}
function requireWindows() {
  if (windows) return;
  console.error(
    "As tarefas do Agendador do Windows só podem ser instaladas no Windows. Neste sistema, rode `npm run engine` em um terminal ou serviço próprio.",
  );
  process.exit(1);
}
function control(path: string, method = "POST", engine?: EngineControl | null) {
  const target = engine ?? readEngineControl();
  if (!target)
    return Promise.resolve<{ status: number; body: unknown } | null>(null);
  return new Promise<{ status: number; body: unknown } | null>((done) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: target.port,
        method,
        path,
        timeout: 5000,
        headers: {
          host: `127.0.0.1:${target.port}`,
          [CONTROL_HEADER]: target.token,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            done({ status: res.statusCode || 0, body: JSON.parse(text) });
          } catch {
            done({ status: res.statusCode || 0, body: text });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
    req.end();
  });
}

// ---- Linux and WSL2 (src/lib/linux-autostart.ts) ----
const isWsl = () =>
  !!process.env.WSL_DISTRO_NAME ||
  existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") ||
  (() => {
    try {
      return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
    } catch {
      return false;
    }
  })();
/** systemd is PID 1 (sd_booted): only then do user services exist. */
const systemdBooted = () => existsSync("/run/systemd/system");
const systemdUnitDirectory = () =>
  join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "systemd",
    "user",
  );
const linuxModes = () => [
  "engine" as const,
  ...(withUi ? ["ui" as const] : []),
];
function linuxAutostart(): AutostartKind {
  const forced = flags
    .find((flag) => flag.startsWith("--mode="))
    ?.slice("--mode=".length);
  const kind = chooseAutostart({
    wsl: isWsl(),
    systemd: systemdBooted(),
    forced,
  });
  if (typeof kind === "string") return kind;
  console.error(kind.unavailable);
  process.exit(1);
}
function run(command: string, args: string[], optional = false) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || "")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 2)
      .join(" ");
    if (!optional)
      throw new Error(`${command} ${args.join(" ")} falhou: ${detail}`);
    return { ok: false, detail };
  }
  return { ok: true, detail: result.stdout.trim() };
}
function wslTarget(mode: "engine" | "ui"): WslTarget {
  return {
    repoDir: linuxRepoDir(),
    nodePath: process.execPath,
    mode,
    distro: process.env.WSL_DISTRO_NAME || "",
    user: userInfo().username,
  };
}
function requireWslInterop() {
  if (existsSync(wslPowerShellPath())) return;
  throw new Error(
    `Windows PowerShell não encontrado em ${wslPowerShellPath()}. Se a unidade C: está montada em outro lugar, informe a pasta do Windows em BINPILOT_WINDOWS_ROOT e rode de novo.`,
  );
}
/** Where THIS process finds the auto-unlock key and the vault. */
async function enginePathsHere(): Promise<EnginePaths> {
  const { keystoreScope } = await import("../src/lib/auto-unlock");
  return {
    keyDirectory: physicalPath(linuxKeystoreDirectory()),
    vault: keystoreScope(),
    data: physicalPath(dataDirectory()),
  };
}
/** `engine-task.ts paths`: run by the launcher in the task's environment. */
async function printPaths() {
  console.log(JSON.stringify(await enginePathsHere()));
}
/** The same, as an engine started at boot will see it: the launcher run in
 * the task's own environment (wsl.exe from Windows, or a transient systemd
 * user service). Install refuses when it differs from this shell's. */
async function checkTaskPaths(kind: AutostartKind, script: string) {
  if (flags.includes("--skip-path-check")) {
    console.warn(
      "Verificação de caminhos pulada (--skip-path-check): se o engine iniciado sozinho não achar a chave, ele inicia travado e avisa.",
    );
    return;
  }
  const here = await enginePathsHere();
  const probe =
    kind === "systemd"
      ? run(
          "systemd-run",
          [
            "--user",
            "--wait",
            "--pipe",
            "--quiet",
            "--collect",
            "/bin/sh",
            script,
            "paths",
            process.execPath,
          ],
          true,
        )
      : run(
          join(wslWindowsRoot(), "System32", "wsl.exe"),
          [
            "-d",
            wslTarget("engine").distro,
            "-u",
            userInfo().username,
            "-e",
            "/bin/sh",
            script,
            "paths",
            process.execPath,
          ],
          true,
        );
  const task = probe.ok ? parseEnginePaths(probe.detail) : undefined;
  console.log(
    `Este terminal usa: chave em ${here.keyDirectory} · cofre ${here.vault} · dados ${here.data}`,
  );
  if (!task)
    throw new Error(
      `Não foi possível conferir os caminhos que a inicialização automática vai usar (${probe.detail || "sem resposta"}). Nada foi instalado. Para instalar mesmo assim: npm run engine:install -- --skip-path-check`,
    );
  console.log(
    `A inicialização automática vai usar: chave em ${task.keyDirectory} · cofre ${task.vault} · dados ${task.data}`,
  );
  const differences = comparePaths(here, task);
  if (differences.length)
    throw new Error(
      [
        "Nada foi instalado: o engine iniciado sozinho não acharia a mesma chave ou o mesmo cofre que o engine deste terminal.",
        ...differences.map((difference) => `- ${difference}`),
        "Defina TERMINAL_VAULT_PATH, TERMINAL_DATA_DIR ou BINPILOT_STATE_DIR no .env.local do projeto (vale para os dois), em vez de no seu shell, e rode de novo.",
      ].join("\n"),
    );
}
async function linuxInstall() {
  const user = userInfo();
  assertNotRoot(user.uid, user.username);
  const repoDir = linuxRepoDir();
  const script = launcherScript(repoDir);
  if (!existsSync(script)) throw new Error(`Lançador ausente: ${script}`);
  if (
    withUi &&
    process.env.BINPILOT_AUTO_RELOAD !== "1" &&
    process.env.BINPILOT_UI_DEV !== "1" &&
    !existsSync(resolve(repoDir, ".next", "BUILD_ID"))
  )
    throw new Error(
      "Rode `npm run build` antes de instalar a inicialização do painel (--with-ui).",
    );
  const kind = linuxAutostart();
  await checkTaskPaths(kind, script);
  if (kind === "systemd") {
    const directory = systemdUnitDirectory();
    mkdirSync(directory, { recursive: true });
    for (const mode of linuxModes()) {
      const unit = systemdUnitName(mode);
      const file = join(directory, unit);
      // Written whole and renamed: systemd never reads half a unit.
      writeFileSync(
        `${file}.tmp`,
        buildSystemdUnit({ repoDir, nodePath: process.execPath, mode }),
        { mode: 0o644 },
      );
      renameSync(`${file}.tmp`, file);
      console.log(`Serviço gravado em ${file}`);
    }
    run("systemctl", ["--user", "daemon-reload"]);
    for (const mode of linuxModes())
      run("systemctl", ["--user", "enable", "--now", systemdUnitName(mode)]);
    // Without lingering the user services start only at the first login.
    const linger = run("loginctl", ["enable-linger", user.username], true);
    console.log(
      linger.ok
        ? "Serviço(s) ativado(s) para o seu usuário: iniciam com o sistema (lingering ligado), sem login, e são reiniciados em caso de falha."
        : `Serviço(s) ativado(s), mas não foi possível ligar o lingering (${linger.detail}): sem ele o engine só inicia quando você fizer login. Rode: loginctl enable-linger ${user.username}`,
    );
  } else {
    requireWslInterop();
    const vbs = readFileSync(
      resolve(repoDir, "scripts", "windows", "run-wsl-hidden.vbs"),
      "utf8",
    );
    let fallback = false;
    for (const mode of linuxModes()) {
      const target = wslTarget(mode);
      const name = wslTaskName(mode);
      let registered = false;
      try {
        console.log(powershell(buildWslRegisterTaskScript(target, vbs)));
        registered = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `O Agendador recusou a tarefa "${name}"${isAccessDeniedError(message) ? " (acesso negado: este Windows exige administrador para tarefas de logon)" : ""}: ${message}`,
        );
        console.warn(
          "Usando a alternativa sem administrador: atalho na pasta Inicializar (shell:startup) do seu usuário do Windows.",
        );
      }
      if (registered) {
        powershell(buildRemoveStartupShortcutScript(name));
        powershell(buildStartTaskScript(name));
        continue;
      }
      fallback = true;
      console.log(powershell(buildWslStartupShortcutScript(target, vbs)));
      powershell(buildWslStartLauncherScript(target, vbs));
    }
    console.log(
      fallback
        ? "Inicialização registrada para o seu usuário do Windows (atalho em shell:startup): ao entrar no Windows, o WSL é iniciado oculto com o engine. O lançador reinicia o engine em caso de falha."
        : "Tarefa(s) registrada(s) para o seu usuário do Windows: ao fazer logon, o WSL é iniciado oculto com o engine, reiniciado em caso de falha.",
    );
  }
  console.log(
    `Logs em ${join(dataDirectory(), "logs")} (engine.log e launcher-engine.log).`,
  );
  if (kind === "wsl-task")
    console.log(
      "Se a tarefa não conseguir iniciar o engine, o motivo aparece em npm run engine:status e em %LOCALAPPDATA%\\BinPilotCommunity\\launcher-wsl.log (Windows).",
    );
  else
    console.log(
      "Se o serviço não conseguir iniciar o engine, o motivo aparece em npm run engine:status e em journalctl --user -u binpilot-community-engine.",
    );
  console.log(
    "Um engine aberto à mão continua valendo até ser fechado; o instalado assume em até um minuto depois disso.",
  );
  console.log(
    "Para o cofre abrir sozinho após reiniciar: Serviços → Cofre → Abrir sozinho ao iniciar o engine.",
  );
  console.log("Confira com: npm run engine:status");
}
async function linuxUninstall() {
  await stopEngine();
  const modes = ["engine", "ui"] as const;
  if (systemdBooted()) {
    for (const mode of modes) {
      const unit = systemdUnitName(mode);
      const file = join(systemdUnitDirectory(), unit);
      if (!existsSync(file)) continue;
      run("systemctl", ["--user", "disable", "--now", unit], true);
      rmSync(file, { force: true });
      console.log(`Serviço removido: ${file}`);
    }
    run("systemctl", ["--user", "daemon-reload"], true);
  }
  if (isWsl() && existsSync(wslPowerShellPath())) {
    for (const mode of modes) {
      console.log(powershell(buildUnregisterTaskScript(wslTaskName(mode))));
      console.log(
        powershell(buildRemoveStartupShortcutScript(wslTaskName(mode))),
      );
    }
    console.log(powershell(buildWslRemoveLauncherScript()));
  }
  stopUiLauncher();
  console.log(
    "Inicialização automática removida. O cofre, o banco e as configurações foram preservados. A abertura automática do cofre continua salva até você desativá-la em Serviços → Cofre. O lingering do seu usuário (loginctl) não foi alterado.",
  );
}
function linuxStatus() {
  if (systemdBooted())
    for (const mode of ["engine", "ui"] as const) {
      const unit = systemdUnitName(mode);
      if (!existsSync(join(systemdUnitDirectory(), unit))) {
        console.log(`Serviço "${unit}": não instalado`);
        continue;
      }
      const active = run("systemctl", ["--user", "is-active", unit], true);
      const enabled = run("systemctl", ["--user", "is-enabled", unit], true);
      console.log(
        `Serviço "${unit}": ${active.ok ? active.detail : "parado"} · ${enabled.ok ? enabled.detail : "desativado"}`,
      );
      const shown = run(
        "systemctl",
        ["--user", "show", unit, "-p", "ExecMainStatus", "-p", "ActiveState"],
        true,
      );
      const code = Number(/ExecMainStatus=(\d+)/.exec(shown.detail)?.[1]);
      if (
        !active.ok &&
        (PERMANENT_EXIT_CODES as readonly number[]).includes(code)
      )
        console.log(
          `  O serviço falhou ao iniciar: ${wslLauncherFailure(code).reason} (não tenta de novo: corrija e rode npm run engine:install). Detalhes: journalctl --user -u ${unit}`,
        );
    }
  else console.log("systemd: não é o processo inicial deste sistema.");
  if (!isWsl()) return;
  if (!existsSync(wslPowerShellPath())) {
    console.log(
      "Agendador do Windows: PowerShell não encontrado a partir do WSL.",
    );
    return;
  }
  try {
    const failures = JSON.parse(
      powershell(buildWslLauncherStatusScript()) || "[]",
    ) as { mode: string; code: string; minutes: number }[];
    for (const failure of failures) {
      const code = Number(failure.code);
      if (Number.isInteger(code))
        console.log(
          `Tarefa "${wslTaskName(failure.mode === "ui" ? "ui" : "engine")}": ${describeLauncherFailure(code, failure.minutes)}`,
        );
    }
  } catch {
    /* informational only */
  }
  const names = [wslTaskName("engine"), wslTaskName("ui")];
  try {
    const tasks = JSON.parse(powershell(buildStatusScript(names)) || "[]") as {
      name: string;
      installed: boolean;
      state?: string;
      lastRunTime?: string;
      lastTaskResult?: number;
    }[];
    for (const task of tasks)
      console.log(
        task.installed
          ? `Tarefa "${task.name}": ${task.state} · última execução ${task.lastRunTime || "—"} · resultado ${task.lastTaskResult}`
          : `Tarefa "${task.name}": não instalada`,
      );
    const shortcuts = JSON.parse(
      powershell(buildStartupShortcutStatusScript(names)) || "[]",
    ) as { name: string; installed: boolean; path: string }[];
    for (const shortcut of shortcuts)
      if (shortcut.installed)
        console.log(
          `Atalho de inicialização "${shortcut.name}": instalado (${shortcut.path})`,
        );
  } catch (error) {
    console.log(
      `Agendador do Windows: não foi possível consultar (${error instanceof Error ? error.message : error}).`,
    );
  }
}

async function install() {
  if (linux) return linuxInstall();
  requireWindows();
  const { vbs } = launcherPaths(repoDir);
  if (!existsSync(vbs)) throw new Error(`Lançador ausente: ${vbs}`);
  if (
    withUi &&
    process.env.BINPILOT_AUTO_RELOAD !== "1" &&
    process.env.BINPILOT_UI_DEV !== "1" &&
    !existsSync(resolve(repoDir, ".next", "BUILD_ID"))
  )
    throw new Error(
      "Rode `npm run build` antes de instalar a tarefa do painel (--with-ui).",
    );
  const tasks = [
    {
      taskName: ENGINE_TASK,
      mode: "engine" as const,
      description:
        "BinPilot: engine em segundo plano (cofre, automações e API local em 127.0.0.1).",
    },
    ...(withUi
      ? [
          {
            taskName: UI_TASK,
            mode: "ui" as const,
            description:
              "BinPilot: painel (Next.js em produção) em http://127.0.0.1:3000.",
          },
        ]
      : []),
  ];
  let fallback = false;
  for (const task of tasks) {
    const options = { ...task, repoDir, nodePath: process.execPath };
    let registered = false;
    try {
      console.log(powershell(buildRegisterTaskScript(options)));
      registered = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `O Agendador recusou a tarefa "${task.taskName}"${isAccessDeniedError(message) ? " (acesso negado: este Windows exige administrador para tarefas de logon)" : ""}: ${message}`,
      );
      console.warn(
        "Usando a alternativa sem administrador: atalho na pasta Inicializar (shell:startup) do seu usuário.",
      );
    }
    if (registered) {
      // A leftover shortcut from an earlier fallback would start a second
      // launcher at logon.
      powershell(buildRemoveStartupShortcutScript(task.taskName));
      powershell(buildStartTaskScript(task.taskName));
      continue;
    }
    fallback = true;
    console.log(powershell(buildStartupShortcutScript(options)));
    powershell(buildStartLauncherScript(options));
  }
  console.log(
    fallback
      ? `Inicialização registrada para o usuário atual (atalho em shell:startup), oculta; o lançador reinicia o engine em caso de falha. Logs em ${resolve(repoDir, "data", "logs")}.`
      : `Tarefa(s) registrada(s) para o usuário atual, ao fazer logon, ocultas e reiniciadas em caso de falha. Logs em ${resolve(repoDir, "data", "logs")}.`,
  );
  console.log("Confira com: npm run engine:status");
}
async function stopEngine() {
  const result = await control("/engine/control/stop");
  if (!result) {
    console.log(
      "Engine não está em execução (ou o arquivo de controle não existe).",
    );
    return false;
  }
  console.log(
    result.status === 200
      ? "Engine encerrando após o ciclo atual."
      : `Engine respondeu ${result.status}.`,
  );
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!readEngineControl()) return true;
  }
  return true;
}
/** Stopping a scheduled task (or removing a Startup shortcut) does not end
 * the node processes the hidden launcher started: end the panel launcher and
 * its child from the launcher state file (the engine was stopped gracefully
 * above and its launcher exits by itself). */
function stopUiLauncher() {
  const file = launcherStateFile(dataDirectory(), "ui");
  let state: { pid?: unknown; childPid?: unknown } = {};
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  for (const pid of [state.pid, state.childPid])
    if (typeof pid === "number" && isProcessAlive(pid))
      try {
        process.kill(pid);
        console.log(`Painel (PID ${pid}) encerrado.`);
      } catch {
        /* already gone */
      }
  removePrivateFile(file);
}
async function uninstall() {
  if (linux) return linuxUninstall();
  requireWindows();
  await stopEngine();
  for (const name of [ENGINE_TASK, UI_TASK]) {
    console.log(powershell(buildUnregisterTaskScript(name)));
    console.log(powershell(buildRemoveStartupShortcutScript(name)));
  }
  stopUiLauncher();
  console.log(
    "Tarefas removidas. O cofre, o banco e as configurações em data/ foram preservados. A abertura automática continua salva até você desativá-la em Configurações → Cofre.",
  );
}
async function status() {
  if (windows) {
    try {
      const tasks = JSON.parse(
        powershell(buildStatusScript([ENGINE_TASK, UI_TASK])) || "[]",
      ) as {
        name: string;
        installed: boolean;
        state?: string;
        lastRunTime?: string;
        lastTaskResult?: number;
      }[];
      for (const task of tasks)
        console.log(
          task.installed
            ? `Tarefa "${task.name}": ${task.state} · última execução ${task.lastRunTime || "—"} · resultado ${task.lastTaskResult}`
            : `Tarefa "${task.name}": não instalada`,
        );
    } catch (error) {
      console.log(
        `Agendador: não foi possível consultar (${error instanceof Error ? error.message : error}).`,
      );
    }
    try {
      const shortcuts = JSON.parse(
        powershell(buildStartupShortcutStatusScript([ENGINE_TASK, UI_TASK])) ||
          "[]",
      ) as { name: string; installed: boolean; path: string }[];
      for (const shortcut of shortcuts)
        if (shortcut.installed)
          console.log(
            `Atalho de inicialização "${shortcut.name}": instalado (${shortcut.path})`,
          );
    } catch {
      /* informational only */
    }
  } else if (linux) {
    linuxStatus();
    await linuxAutoUnlockStatus();
  } else console.log("Agendador do Windows: indisponível neste sistema.");
  const live = await control("/engine/control/status", "GET");
  if (live && live.status === 200) {
    const s = live.body as {
      pid: number;
      version: string;
      uptimeSeconds: number;
      launchedBy: string;
      port: number;
      vault: { state: string; source: string | null; wallet: string | null };
      heartbeat: { lastBeatAt: string | null };
    };
    console.log(
      `Engine: ONLINE · PID ${s.pid} · v${s.version} · porta ${s.port} · ${s.launchedBy} · ativo há ${Math.round(s.uptimeSeconds / 60)} min`,
    );
    console.log(
      `Cofre: ${s.vault.state}${s.vault.source ? ` (${s.vault.source === "auto" ? "aberto automaticamente" : "senha"})` : ""}${s.vault.wallet ? ` · ${s.vault.wallet}` : ""}`,
    );
    console.log(`Último heartbeat: ${s.heartbeat.lastBeatAt}`);
  } else console.log("Engine: OFFLINE (sem resposta em 127.0.0.1).");
  try {
    const beat = await readEngineHeartbeat();
    if (beat)
      console.log(
        `Registro no banco: PID ${beat.pid} · desde ${beat.startedAt} · último sinal ${new Date(beat.lastBeatAt).toISOString()} (${Math.round((Date.now() - beat.lastBeatAt) / 1000)} s)${beat.released ? ` · encerrado em ${beat.stoppedAt}` : ""}`,
      );
    else console.log("Registro no banco: nenhum engine registrado ainda.");
  } finally {
    await closeStore().catch(() => undefined);
  }
}

/** Linux: would the saved auto-unlock open the vault at the next start
 * (checked without opening it), and where it looks. */
async function linuxAutoUnlockStatus() {
  try {
    const { autoUnlockStatus } = await import("../src/lib/auto-unlock");
    const paths = await enginePathsHere();
    const auto = autoUnlockStatus();
    console.log(
      auto.enabled
        ? "Abertura automática: ligada e em ordem."
        : auto.broken
          ? `Abertura automática: está ligada mas não vai funcionar: ${auto.broken.reason} Ligue de novo em Serviços → Cofre.`
          : auto.invalid
            ? "Abertura automática: o arquivo salvo não corresponde a este cofre. Ligue de novo em Serviços → Cofre."
            : auto.off === "emergency"
              ? "Abertura automática: desligada pelo bloqueio de emergência (ligue em Serviços → Cofre)."
              : "Abertura automática: desligada (ligue em Serviços → Cofre).",
    );
    for (const warning of auto.warnings)
      console.log(`  Atenção: ${warning.message}`);
    console.log(
      `  Chave em ${paths.keyDirectory} · cofre ${paths.vault} · dados ${paths.data}`,
    );
  } catch (error) {
    console.log(
      `Abertura automática: não foi possível conferir (${error instanceof Error ? error.message : error}).`,
    );
  }
}

const commands: Record<string, () => Promise<unknown>> = {
  install,
  uninstall,
  status,
  stop: stopEngine,
  paths: printPaths,
};
const chosen = commands[command];
if (!chosen) {
  console.error(
    "Uso: engine-task.ts install [--with-ui] | uninstall | status | stop",
  );
  process.exit(64);
}
void chosen().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
