import { posix } from "node:path";
import { psQuote, TASK_PATH, type LauncherMode } from "./windows-task";

/** Start at boot on Linux and on WSL2 (scripts/engine-task.ts).
 *
 * Two ways, both running scripts/linux/binpilot-launcher.sh as the owner
 * (never root), which keeps the same launcher as the Windows task
 * (scripts/engine-supervisor.ts: restart with backoff, logs in data/logs):
 * - Linux with systemd as PID 1: a `systemd --user` unit, with lingering so
 *   it starts at boot without a login;
 * - WSL2: nothing inside Linux starts by itself when Windows boots (the WSL
 *   machine only exists while something on Windows uses it), with or without
 *   systemd. A Windows logon task runs `wsl.exe -d <distro> -u <user> -e
 *   /bin/sh <launcher>` hidden and stays attached, which also keeps WSL up.
 *
 * Everything here is pure (text builders and decisions) so it is unit tested
 * on any OS. No secret is ever part of a unit, a script or a command line:
 * the engine opens the vault by itself (auto-unlock.ts). */
export const WSL_ENGINE_TASK = "BinPilot Community Engine (WSL)";
export const WSL_UI_TASK = "BinPilot Community UI (WSL)";
export const WSL_VBS_NAME = "run-wsl-hidden.vbs";
export const systemdUnitName = (mode: LauncherMode) =>
  `binpilot-community-${mode}.service`;
export const wslTaskName = (mode: LauncherMode) =>
  mode === "engine" ? WSL_ENGINE_TASK : WSL_UI_TASK;
export const launcherScript = (repoDir: string) =>
  posix.join(repoDir, "scripts", "linux", "binpilot-launcher.sh");

export type AutostartKind = "systemd" | "wsl-task";

/** Exit codes of the launcher (or of `/bin/sh` that could not run it) that
 * no retry can fix: the systemd unit stops restarting, and the Windows
 * wrapper (run-wsl-hidden.vbs) stops the Task Scheduler's retries, records
 * the code and shows a message. */
export const PERMANENT_EXIT_CODES = [2, 64, 69, 77, 126, 127] as const;
/** What `engine:status` says about a start that failed, by exit code. */
export function wslLauncherFailure(code: number) {
  const permanent = (PERMANENT_EXIT_CODES as readonly number[]).includes(code);
  const reason =
    code === 64
      ? "argumentos inválidos para o lançador"
      : code === 69
        ? "o Node não foi encontrado no caminho gravado na instalação"
        : code === 77
          ? "o lançador recusou rodar como root"
          : code === 2 || code === 126 || code === 127
            ? "o lançador do BinPilot não foi encontrado no Linux (o projeto foi movido?)"
            : `o WSL ou o lançador terminou com o código ${code}`;
  return {
    permanent,
    reason,
    next: permanent
      ? "não tenta de novo: corrija e rode npm run engine:install"
      : "o Agendador tenta de novo a cada minuto",
  };
}
/** "a tarefa falhou ao iniciar: <motivo>, há N min (…)". */
export function describeLauncherFailure(code: number, minutes: number) {
  const failure = wslLauncherFailure(code);
  return `a tarefa falhou ao iniciar: ${failure.reason}, há ${minutes} min (${failure.next}).`;
}

/** Where an engine looks for the key and the vault (keystoreScope and the
 * Linux keystore's folder, symbolic links resolved). */
export type EnginePaths = { keyDirectory: string; vault: string; data: string };
/** An engine started by hand and one started by the task must find the same
 * key folder and vault, or the task's engine starts locked. Differences in
 * plain words; empty when they agree. */
export function comparePaths(here: EnginePaths, task: EnginePaths) {
  const names: Record<keyof EnginePaths, string> = {
    keyDirectory: "pasta da chave da abertura automática",
    vault: "cofre",
    data: "pasta de dados",
  };
  return (Object.keys(names) as (keyof EnginePaths)[])
    .filter((name) => here[name] !== task[name])
    .map(
      (name) =>
        `${names[name]}: aqui ${here[name]}, na inicialização automática ${task[name]}`,
    );
}
export function parseEnginePaths(output: string): EnginePaths | undefined {
  const line = output
    .split(/\r?\n/)
    .reverse()
    .find((text) => text.trim().startsWith("{"));
  try {
    const value = JSON.parse(line ?? "") as Partial<EnginePaths>;
    return typeof value.keyDirectory === "string" &&
      typeof value.vault === "string" &&
      typeof value.data === "string"
      ? {
          keyDirectory: value.keyDirectory,
          vault: value.vault,
          data: value.data,
        }
      : undefined;
  } catch {
    return undefined;
  }
}
/** WSL always uses the Windows task (see above); elsewhere systemd --user
 * when systemd is PID 1. `forced` is the owner's `--mode=`. */
export function chooseAutostart(system: {
  wsl: boolean;
  systemd: boolean;
  forced?: string;
}): AutostartKind | { unavailable: string } {
  if (system.forced === "systemd" || system.forced === "wsl-task") {
    if (system.forced === "systemd" && !system.systemd)
      return {
        unavailable:
          "O systemd não é o processo inicial (PID 1) deste sistema: não há como registrar um serviço de usuário.",
      };
    if (system.forced === "wsl-task" && !system.wsl)
      return { unavailable: "Este sistema não é o WSL." };
    return system.forced;
  }
  if (system.forced)
    return { unavailable: "Use --mode=systemd ou --mode=wsl-task." };
  if (system.wsl) return "wsl-task";
  if (system.systemd) return "systemd";
  return {
    unavailable:
      "Este Linux não usa systemd como processo inicial: inicie `scripts/linux/binpilot-launcher.sh engine <node>` com o seu usuário pelo gerenciador de serviços do sistema.",
  };
}

/** Paths and names go into a unit file and a Windows command line. Instead
 * of escaping for systemd, wsl.exe, VBScript and PowerShell at once, anything
 * outside a plain character set (spaces included) is refused. */
export function assertPlainPath(value: string, what: string) {
  if (!/^\/[A-Za-z0-9._@+/-]+$/.test(value) || value.includes("//"))
    throw new Error(
      `${what} (${value}) tem espaço ou caractere especial. Mova para um caminho só com letras, números, ponto, hífen e sublinhado.`,
    );
  return value;
}
export function assertPlainName(value: string, what: string) {
  if (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(value))
    throw new Error(`${what} inválido para a inicialização automática.`);
  return value;
}
export function assertNotRoot(uid: number, user: string) {
  if (uid === 0 || user === "root")
    throw new Error(
      "O BinPilot nunca roda como root: instale com o seu usuário, sem sudo.",
    );
}

export type AutostartTarget = {
  repoDir: string;
  nodePath: string;
  mode: LauncherMode;
};
const description = (mode: LauncherMode) =>
  mode === "engine"
    ? "BinPilot: engine em segundo plano (cofre, automações e API local em 127.0.0.1)."
    : "BinPilot: painel (Next.js em produção) em http://127.0.0.1:3000.";

/** ~/.config/systemd/user/binpilot-community-<mode>.service */
export function buildSystemdUnit(target: AutostartTarget) {
  const repo = assertPlainPath(target.repoDir, "A pasta do projeto");
  const node = assertPlainPath(target.nodePath, "O caminho do Node");
  const script = launcherScript(repo);
  return [
    "# Gerado por `npm run engine:install`. Remova com `npm run engine:uninstall`.",
    "[Unit]",
    `Description=${description(target.mode)}`,
    // The launcher already waits between restarts; never give up.
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${repo}`,
    `ExecStart=/bin/sh ${script} ${target.mode} ${node}`,
    // The launcher restarts the engine itself (2 s up to 1 min). This layer
    // restarts the launcher; a clean stop (exit 0) stays stopped.
    "Restart=on-failure",
    "RestartSec=15",
    // Wrong arguments, node missing, root, launcher missing (sh: 2 or 127,
    // 126 not executable): retrying cannot fix those (wslLauncherFailure).
    `RestartPreventExitStatus=${PERMANENT_EXIT_CODES.join(" ")}`,
    // SIGTERM to the launcher only: it asks the engine to finish the current
    // cycle. What is left after the timeout is killed.
    "KillMode=mixed",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=45",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export type WslTarget = AutostartTarget & { distro: string; user: string };
/** Arguments of run-wsl-hidden.vbs after its own path. */
export function wslLauncherArguments(target: WslTarget) {
  return [
    assertPlainName(target.distro, "Nome da distribuição do WSL"),
    assertPlainName(target.user, "Nome do usuário do Linux"),
    launcherScript(assertPlainPath(target.repoDir, "A pasta do projeto")),
    target.mode,
    assertPlainPath(target.nodePath, "O caminho do Node"),
  ].join(" ");
}
/** PowerShell lines that copy the hidden launcher to
 * %LOCALAPPDATA%\BinPilotCommunity (a script on the Linux disk is not a dependable
 * target for wscript.exe at logon) and build the wscript.exe arguments. */
function wslPrelude(target: WslTarget, vbsSource: string) {
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(vbsSource))
    throw new Error("O lançador do WSL precisa ser texto ASCII.");
  return [
    "$ErrorActionPreference = 'Stop'",
    "$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BinPilotCommunity'",
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    `$vbs = Join-Path $dir ${psQuote(WSL_VBS_NAME)}`,
    "if ($vbs.Contains('\"')) { throw 'Caminho inválido para o lançador.' }",
    `[IO.File]::WriteAllBytes($vbs, [Convert]::FromBase64String(${psQuote(Buffer.from(vbsSource, "ascii").toString("base64"))}))`,
    `$argument = '//B //Nologo "' + $vbs + '" ' + ${psQuote(wslLauncherArguments(target))}`,
    "$wscript = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
  ];
}
/** Logon task of the current Windows user: hidden, no time limit, restarted
 * by the Task Scheduler when the launcher (or WSL itself) goes down. */
export function buildWslRegisterTaskScript(
  target: WslTarget,
  vbsSource: string,
) {
  const name = wslTaskName(target.mode);
  return [
    ...wslPrelude(target, vbsSource),
    "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "$action = New-ScheduledTaskAction -Execute $wscript -Argument $argument",
    // At logon of THIS user only: no administrator rights required.
    "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user",
    "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries " +
      "-StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) " +
      "-ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
    `Register-ScheduledTask -TaskName ${psQuote(name)} -TaskPath ${psQuote(TASK_PATH)} ` +
      `-Description ${psQuote(description(target.mode))} -Action $action -Trigger $trigger ` +
      "-Principal $principal -Settings $settings -Force | Out-Null",
    `Write-Output ('OK ' + ${psQuote(name)})`,
  ].join("\n");
}
/** Fallback when the Task Scheduler refuses the logon task: a shortcut in
 * the user's Startup folder (no Task Scheduler restart layer). */
export function buildWslStartupShortcutScript(
  target: WslTarget,
  vbsSource: string,
) {
  return [
    ...wslPrelude(target, vbsSource),
    "$startup = [Environment]::GetFolderPath('Startup')",
    "if (-not $startup) { throw 'Pasta Inicializar (shell:startup) não encontrada.' }",
    `$path = Join-Path $startup ${psQuote(`${wslTaskName(target.mode)}.lnk`)}`,
    "$shell = New-Object -ComObject WScript.Shell",
    "$link = $shell.CreateShortcut($path)",
    "$link.TargetPath = $wscript",
    "$link.Arguments = $argument",
    "$link.WindowStyle = 7",
    `$link.Description = ${psQuote(description(target.mode))}`,
    "$link.Save()",
    "Write-Output ('SHORTCUT ' + $path)",
  ].join("\n");
}
/** Start the hidden launcher now (same command as the shortcut). */
export function buildWslStartLauncherScript(
  target: WslTarget,
  vbsSource: string,
) {
  return [
    ...wslPrelude(target, vbsSource),
    "Start-Process -FilePath $wscript -ArgumentList $argument",
  ].join("\n");
}
/** The wrapper's record of the last start that failed, per mode: its exit
 * code and how long ago (JSON for engine:status). */
export function buildWslLauncherStatusScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BinPilotCommunity'",
    "$result = @()",
    "foreach ($mode in @('engine', 'ui')) {",
    "  $file = Join-Path $dir ('launcher-wsl-' + $mode + '.status')",
    "  if (Test-Path -LiteralPath $file) {",
    "    $code = (Get-Content -LiteralPath $file -Raw).Trim()",
    "    $minutes = [int]((Get-Date) - (Get-Item -LiteralPath $file).LastWriteTime).TotalMinutes",
    "    $result += [pscustomobject]@{ mode = $mode; code = $code; minutes = $minutes }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @($result) -Compress",
  ].join("\n");
}
export function buildWslRemoveLauncherScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$vbs = Join-Path (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BinPilotCommunity') ${psQuote(WSL_VBS_NAME)}`,
    "if (Test-Path -LiteralPath $vbs) {",
    "  Remove-Item -LiteralPath $vbs -Force",
    "  Write-Output ('REMOVED ' + $vbs)",
    "} else {",
    "  Write-Output ('ABSENT ' + $vbs)",
    "}",
  ].join("\n");
}
