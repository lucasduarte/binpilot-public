' BinPilot - starts the background launcher inside WSL without any console
' window. Used by the Windows logon tasks "BinPilot Community Engine (WSL)" /
' "BinPilot Community UI (WSL)" (registered from inside WSL by: npm run engine:install,
' which copies this file to %LOCALAPPDATA%\BinPilotCommunity).
' Arguments: <distro> <linux user> <launcher script> <engine|ui> <node>
' wsl.exe -e runs the launcher directly (no shell parses the arguments) and
' stays attached, which keeps the WSL distribution running. WshShell.Run(...,
' 0, True): window style 0 = hidden, and waits, so the task stays "Running"
' while the launcher runs and receives its exit code. No secret is passed.
' A start that fails leaves its exit code in launcher-wsl-<mode>.status and a
' line in launcher-wsl.log (both beside this file; npm run engine:status reads
' them). Codes no retry can fix (2, 64, 69, 77, 126, 127: see
' PERMANENT_EXIT_CODES in src/lib/linux-autostart.ts) end with exit 0, so the
' Task Scheduler stops retrying, and show a message.
Option Explicit
Dim args, i, distro, user, script, mode, node, shell, wsl, command
Dim fso, folder, statusFile, code, permanent
Set args = WScript.Arguments
If args.Count <> 5 Then WScript.Quit 64
For i = 0 To 4
  If InStr(args(i), Chr(34)) > 0 Or InStr(args(i), " ") > 0 Then WScript.Quit 64
Next
distro = args(0)
user = args(1)
script = args(2)
mode = args(3)
node = args(4)
If mode <> "engine" And mode <> "ui" Then WScript.Quit 64
If LCase(user) = "root" Then WScript.Quit 77
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
statusFile = folder & "\launcher-wsl-" & mode & ".status"
On Error Resume Next
If fso.FileExists(statusFile) Then fso.DeleteFile statusFile, True
On Error GoTo 0
wsl = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\wsl.exe"
command = Chr(34) & wsl & Chr(34) & " -d " & distro & " -u " & user & " -e /bin/sh " & script & " " & mode & " " & node
code = shell.Run(command, 0, True)
If code = 0 Then WScript.Quit 0
permanent = (code = 2 Or code = 64 Or code = 69 Or code = 77 Or code = 126 Or code = 127)
On Error Resume Next
Dim file
Set file = fso.CreateTextFile(statusFile, True)
file.WriteLine CStr(code)
file.Close
Set file = fso.OpenTextFile(folder & "\launcher-wsl.log", 8, True)
If permanent Then
  file.WriteLine Now & " " & mode & ": codigo " & code & " - nao tenta de novo; rode npm run engine:status no WSL para ver o motivo."
Else
  file.WriteLine Now & " " & mode & ": codigo " & code & " - o Agendador tenta de novo em 1 minuto."
End If
file.Close
On Error GoTo 0
If permanent Then
  shell.Popup "O engine do BinPilot nao iniciou (codigo " & code & ") e nao vai tentar de novo. Abra o WSL e rode: npm run engine:status", 0, "BinPilot", 48
  WScript.Quit 0
End If
WScript.Quit code
