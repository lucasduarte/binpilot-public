#!/bin/sh
# BinPilot - starts the background launcher on Linux (systemd --user unit) or
# on WSL2 (Windows logon task -> wsl.exe). Installed by: npm run engine:install
# Arguments: <engine|ui|paths> <absolute path of node>
# `paths` (run by engine:install in the task's own environment) only prints
# the key folder, vault and data folder that an engine started this way uses.
# Stays in the foreground (exec): systemd, or the wsl.exe that started it,
# follows the launcher and receives its exit code. Never runs as root. No
# secret is read or passed here: the engine opens the vault by itself. Nothing
# is exported either: the engine finds the same key folder and vault as one
# started by hand (engine:install checks that).
set -eu
mode="${1:-}"
node="${2:-}"
case "$mode" in
  engine | ui | paths) ;;
  *)
    echo "Uso: binpilot-launcher.sh <engine|ui|paths> <caminho do node>" >&2
    exit 64
    ;;
esac
if [ "$(id -u)" = "0" ]; then
  echo "O BinPilot nunca roda como root: use o seu usuário." >&2
  exit 77
fi
case "$node" in
  /*) ;;
  *)
    echo "Informe o caminho absoluto do node." >&2
    exit 64
    ;;
esac
if [ ! -x "$node" ]; then
  echo "Node não encontrado em $node: rode npm run engine:install de novo." >&2
  exit 69
fi
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
cd "$repo"
# Logs, the control file and the database are created for this user only.
umask 077
# --env-file-if-exists: the launcher reads TERMINAL_DATA_DIR (logs, control
# file) from .env.local exactly like the engine it starts.
if [ "$mode" = "paths" ]; then
  exec "$node" --env-file-if-exists=.env.local --import tsx scripts/engine-task.ts paths
fi
exec "$node" --env-file-if-exists=.env.local --import tsx scripts/engine-supervisor.ts "$mode"
