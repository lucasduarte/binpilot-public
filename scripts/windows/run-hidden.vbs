' BinPilot - starts the background launcher without any console window.
' Used by the Windows Task Scheduler tasks "BinPilot Community Engine" / "BinPilot Community UI"
' (registered by: npm run engine:install). Arguments: <repo> <engine|ui> <node.exe>
' WshShell.Run(..., 0, True): window style 0 = hidden, and waits, so the task
' stays "Running" while the launcher runs and receives its exit code.
Option Explicit
Dim args, repo, mode, node, shell, command
Set args = WScript.Arguments
If args.Count <> 3 Then WScript.Quit 64
repo = args(0)
mode = args(1)
node = args(2)
If mode <> "engine" And mode <> "ui" Then WScript.Quit 64
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = repo
' --env-file-if-exists: the launcher reads TERMINAL_DATA_DIR (logs, control
' file) from .env.local exactly like the engine it starts.
command = Chr(34) & node & Chr(34) & " --env-file-if-exists=.env.local --import tsx scripts\engine-supervisor.ts " & mode
WScript.Quit shell.Run(command, 0, True)
