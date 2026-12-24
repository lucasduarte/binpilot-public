import { countOf } from "./plural";
import { join, win32 } from "node:path";

/** Windows Task Scheduler integration (scripts/engine-task.ts) and the
 * restart policy of the hidden launcher (scripts/engine-supervisor.ts).
 *
 * Everything here is pure (string builders and decisions) so it is unit
 * tested on any OS. Scripts are run with `powershell.exe -EncodedCommand`, so
 * no quoting of the script itself happens on a command line; values embedded
 * in the scripts are PowerShell single-quoted literals. No secret is ever part
 * of these scripts. */
export const ENGINE_TASK = "BinPilot Community Engine";
export const UI_TASK = "BinPilot Community UI";
export const TASK_PATH = "\\BinPilotCommunity\\";
export type LauncherMode = "engine" | "ui";

/** PowerShell single-quoted literal. PowerShell also treats the typographic
 * quotes U+2018–U+201B as single quotes, so every one of them is doubled. */
export function psQuote(value: string) {
  if (/[\0\r\n]/.test(value))
    throw new Error("Valor inválido para o script do PowerShell.");
  return `'${value.replace(/['‘’‚‛]/g, (q) => q + q)}'`;
}
/** Windows command-line argument in double quotes. Windows paths cannot
 * contain `"`, so such a value is refused instead of escaped. */
export function cmdQuote(value: string) {
  if (/["\0\r\n]/.test(value))
    throw new Error(`Caminho inválido para a tarefa: ${value}`);
  // A trailing backslash could escape the closing quote: drop it (a
  // directory path means the same without it).
  const trimmed = value.replace(/\\+$/, "");
  if (!trimmed) throw new Error(`Caminho inválido para a tarefa: ${value}`);
  return `"${trimmed}"`;
}
export function launcherPaths(repoDir: string) {
  const vbs = win32.join(repoDir, "scripts", "windows", "run-hidden.vbs");
  return { vbs };
}
/** wscript.exe arguments: //B (batch, no dialogs), //Nologo, the launcher,
 * the repository, the mode and node.exe. */
export function wscriptArguments(
  repoDir: string,
  mode: LauncherMode,
  nodePath: string,
) {
  const { vbs } = launcherPaths(repoDir);
  return [
    "//B",
    "//Nologo",
    cmdQuote(vbs),
    cmdQuote(repoDir),
    mode,
    cmdQuote(nodePath),
  ].join(" ");
}

export function buildRegisterTaskScript(options: {
  taskName: string;
  description: string;
  repoDir: string;
  nodePath: string;
  mode: LauncherMode;
}) {
  const argument = wscriptArguments(
    options.repoDir,
    options.mode,
    options.nodePath,
  );
  return [
    "$ErrorActionPreference = 'Stop'",
    // Works for local, domain and Microsoft Entra ID (AzureAD\\…) accounts.
    "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\wscript.exe') " +
      `-Argument ${psQuote(argument)} -WorkingDirectory ${psQuote(options.repoDir)}`,
    // At logon of THIS user only: no administrator rights required.
    "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user",
    "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries " +
      "-StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) " +
      "-ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
    `$existing = Get-ScheduledTask -TaskName ${psQuote(options.taskName)} -TaskPath ${psQuote(TASK_PATH)} -ErrorAction SilentlyContinue`,
    "if ($existing -and $existing.Principal.LogonType -eq 'Password') {",
    `  if (@($existing.Actions)[0].Arguments -ne ${psQuote(argument)}) { throw ${psQuote(`A tarefa "${options.taskName}" sobe junto com o Windows e aponta para outra pasta. Desative a tarefa existente antes de instalar novamente.`)} }`,
    `  Write-Output ('KEPT ' + ${psQuote(options.taskName)} + ' (sobe junto com o Windows)')`,
    "} else {",
    `  Register-ScheduledTask -TaskName ${psQuote(options.taskName)} -TaskPath ${psQuote(TASK_PATH)} ` +
      `-Description ${psQuote(options.description)} -Action $action -Trigger $trigger ` +
      "-Principal $principal -Settings $settings -Force | Out-Null",
    `  Write-Output ('OK ' + ${psQuote(options.taskName)})`,
    "}",
  ].join("\n");
}
export function buildStartTaskScript(taskName: string) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `Start-ScheduledTask -TaskName ${psQuote(taskName)} -TaskPath ${psQuote(TASK_PATH)}`,
  ].join("\n");
}
export function buildUnregisterTaskScript(taskName: string) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask -TaskName ${psQuote(taskName)} -TaskPath ${psQuote(TASK_PATH)} -ErrorAction SilentlyContinue`,
    "if ($task) {",
    "  Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue",
    "  Unregister-ScheduledTask -InputObject $task -Confirm:$false",
    `  Write-Output ('REMOVED ' + ${psQuote(taskName)})`,
    "} else {",
    `  Write-Output ('ABSENT ' + ${psQuote(taskName)})`,
    "}",
  ].join("\n");
}
export function buildStatusScript(taskNames: string[]) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$result = @()",
    `foreach ($name in @(${taskNames.map(psQuote).join(", ")})) {`,
    `  $task = Get-ScheduledTask -TaskName $name -TaskPath ${psQuote(TASK_PATH)} -ErrorAction SilentlyContinue`,
    "  if ($task) {",
    "    $info = $task | Get-ScheduledTaskInfo",
    "    $result += [pscustomobject]@{ name = $name; installed = $true; state = [string]$task.State; " +
      "lastRunTime = [string]$info.LastRunTime; lastTaskResult = $info.LastTaskResult; nextRunTime = [string]$info.NextRunTime }",
    "  } else {",
    "    $result += [pscustomobject]@{ name = $name; installed = $false }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @($result) -Compress",
  ].join("\n");
}

/** Launcher restart policy. Engine exit codes: 0 clean stop (launcher ends),
 * 75 restart requested (immediately), 2 another engine holds the lease
 * (retry in a minute), anything else is a crash (exponential backoff). */
export function launcherDecision(
  mode: LauncherMode,
  exitCode: number | null,
  ranMs: number,
  consecutiveFailures: number,
): { action: "stop" | "restart"; delayMs: number; failures: number } {
  if (exitCode === 0 && mode === "engine")
    return { action: "stop", delayMs: 0, failures: 0 };
  if (exitCode === 75) return { action: "restart", delayMs: 500, failures: 0 };
  if (exitCode === 2 && mode === "engine")
    return { action: "restart", delayMs: 60_000, failures: 0 };
  // A run longer than 5 minutes resets the backoff.
  const failures = ranMs > 5 * 60_000 ? 1 : consecutiveFailures + 1;
  return {
    action: "restart",
    delayMs: Math.min(60_000, 2000 * 2 ** (failures - 1)),
    failures,
  };
}
export const launcherStateFile = (dataDir: string, mode: LauncherMode) =>
  join(dataDir, `launcher-${mode}.json`);

/** Fallback when the Task Scheduler refuses the logon task (on some systems
 * an AtLogOn trigger, or the \BinPilotCommunity\ folder, needs administrator rights
 * even for the current user): a shortcut in the user's Startup folder
 * (shell:startup) that runs the same hidden launcher at logon. It has no
 * Task Scheduler restart layer; the launcher itself still restarts the
 * engine after failures. */
export const startupShortcutName = (taskName: string) => `${taskName}.lnk`;
export function isAccessDeniedError(message: string) {
  return /access is denied|acesso negado|acceso denegado|0x80070005|E_ACCESSDENIED|PermissionDenied|UnauthorizedAccess/i.test(
    message,
  );
}
export function buildStartupShortcutScript(options: {
  taskName: string;
  description: string;
  repoDir: string;
  nodePath: string;
  mode: LauncherMode;
}) {
  const argument = wscriptArguments(
    options.repoDir,
    options.mode,
    options.nodePath,
  );
  return [
    "$ErrorActionPreference = 'Stop'",
    "$dir = [Environment]::GetFolderPath('Startup')",
    "if (-not $dir) { throw 'Pasta Inicializar (shell:startup) não encontrada.' }",
    `$path = Join-Path $dir ${psQuote(startupShortcutName(options.taskName))}`,
    "$shell = New-Object -ComObject WScript.Shell",
    "$link = $shell.CreateShortcut($path)",
    "$link.TargetPath = (Join-Path $env:SystemRoot 'System32\\wscript.exe')",
    `$link.Arguments = ${psQuote(argument)}`,
    `$link.WorkingDirectory = ${psQuote(options.repoDir)}`,
    // 7 = minimized; wscript //B shows no window anyway.
    "$link.WindowStyle = 7",
    `$link.Description = ${psQuote(options.description)}`,
    "$link.Save()",
    "Write-Output ('SHORTCUT ' + $path)",
  ].join("\n");
}
/** Start the hidden launcher now (same command as the shortcut/task). */
export function buildStartLauncherScript(options: {
  repoDir: string;
  nodePath: string;
  mode: LauncherMode;
}) {
  const argument = wscriptArguments(
    options.repoDir,
    options.mode,
    options.nodePath,
  );
  return [
    "$ErrorActionPreference = 'Stop'",
    "Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\wscript.exe') " +
      `-ArgumentList ${psQuote(argument)} -WorkingDirectory ${psQuote(options.repoDir)}`,
  ].join("\n");
}
export function buildRemoveStartupShortcutScript(taskName: string) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$path = Join-Path ([Environment]::GetFolderPath('Startup')) ${psQuote(startupShortcutName(taskName))}`,
    "if (Test-Path -LiteralPath $path) {",
    "  Remove-Item -LiteralPath $path -Force",
    "  Write-Output ('REMOVED ' + $path)",
    "} else {",
    "  Write-Output ('ABSENT ' + $path)",
    "}",
  ].join("\n");
}
export function buildStartupShortcutStatusScript(taskNames: string[]) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$dir = [Environment]::GetFolderPath('Startup')",
    "$result = @()",
    `foreach ($name in @(${taskNames.map(psQuote).join(", ")})) {`,
    "  $path = Join-Path $dir ($name + '.lnk')",
    "  $result += [pscustomobject]@{ name = $name; installed = [bool](Test-Path -LiteralPath $path); path = $path }",
    "}",
    "ConvertTo-Json -InputObject @($result) -Compress",
  ].join("\n");
}

export function isEngineSource(relativePath: string) {
  const path = relativePath.split("\\").join("/");
  if (!/\.(ts|tsx|json)$/.test(path) || path.includes("node_modules/"))
    return false;
  return (
    (path.startsWith("src/lib/") && !path.endsWith(".test.ts")) ||
    path === "scripts/engine.ts"
  );
}
export type ReloadDecision =
  | { action: "restart" }
  | { action: "wait"; reason: string };
/** When a changed engine may restart. Never while operations are being
 * sent/confirmed, and never if it would silently lock an open vault (no
 * auto-unlock): automations would stop until the next password unlock. */
export function engineReloadDecision(status: {
  activeOperations?: number;
  vault: { state: string };
  autoUnlock: { enabled: boolean };
}): ReloadDecision {
  if ((status.activeOperations ?? 0) > 0)
    return {
      action: "wait",
      reason: `${countOf(status.activeOperations ?? 0, "operação", "operações")} em andamento`,
    };
  if (status.vault.state === "opening")
    return { action: "wait", reason: "cofre abrindo" };
  if (status.vault.state === "unlocked" && !status.autoUnlock.enabled)
    return {
      action: "wait",
      reason:
        "cofre aberto sem abertura automática; reiniciar travaria o cofre",
    };
  return { action: "restart" };
}
