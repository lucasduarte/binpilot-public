import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// npm run logs [-- --all] [-- --errors] [-- --lines 40]
// Live view of what the terminal is doing: the engine/panel/launcher log
// files plus the audit events (operations, automations, vault, API) stored
// in the local SQLite database, opened read-only. Ctrl+C to stop.
const args = process.argv.slice(2);
const showAll = args.includes("--all");
const errorsOnly = args.includes("--errors");
const linesArg = args.indexOf("--lines");
const backlog =
  linesArg >= 0 ? Math.max(0, Number(args[linesArg + 1]) || 0) : 20;
const dataDir = process.env.TERMINAL_DATA_DIR || join(process.cwd(), "data");
const logDir = join(dataDir, "logs");

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, text: string) =>
  color ? `\x1b[${code}m${text}\x1b[0m` : text;
const SOURCES: Record<string, string> = {
  ENGINE: "36",
  UI: "35",
  LAUNCH: "90",
  OP: "33",
  AUTO: "32",
  API: "34",
  VAULT: "31",
  CLIENT: "35",
  SYS: "37",
};
const levelStyle = (level: string) =>
  /^(error|erro)/i.test(level)
    ? paint("31;1", "ERR ")
    : /^warn/i.test(level)
      ? paint("33", "WARN")
      : paint("90", "INFO");
const clock = (iso: string) => {
  const date = new Date(iso);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString("pt-BR", { hour12: false })
    : "--:--:--";
};
// Identical consecutive lines (e.g. "executing" on every step) collapse into
// the first one plus a repeat count.
let previous = "",
  repeats = 0;
function flushRepeats() {
  if (repeats) console.log(paint("90", `         ↳ repetido ${repeats}×`));
  repeats = 0;
}
function print(at: string, source: string, level: string, message: string) {
  const isError = /^(error|erro|warn)/i.test(level);
  if (errorsOnly && !isError) return;
  const key = `${source}|${level}|${message}`;
  if (key === previous) {
    repeats++;
    return;
  }
  flushRepeats();
  previous = key;
  console.log(
    `${paint("90", clock(at))} ${paint(SOURCES[source] ?? "37", source.padEnd(6))} ${levelStyle(level)} ${message}`,
  );
}

// --- Log files (size-rotated; a shrinking file means it was rotated) ------
const FILES: [string, string][] = [
  ["engine.log", "ENGINE"],
  ["ui.log", "UI"],
  ["launcher-engine.log", "LAUNCH"],
  ["launcher-ui.log", "LAUNCH"],
];
const offsets = new Map<string, number>();
const partial = new Map<string, string>();
const LINE = /^(\S+)\s+(INFO|WARN|ERROR)\s+(.*)$/;
function emitLine(source: string, line: string) {
  if (!line.trim()) return;
  // Node's own warning about the experimental SQLite module is noise.
  if (line.includes("ExperimentalWarning: SQLite")) return;
  const match = LINE.exec(line);
  if (match) print(match[1], source, match[2], match[3].replace(/ ⏎ /g, " | "));
  else print(new Date().toISOString(), source, "INFO", line);
}
function readFrom(file: string, start: number, end: number) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    readSync(fd, buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function pollFile(name: string, source: string, initial = false) {
  const file = join(logDir, name);
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  let offset = offsets.get(name);
  if (offset === undefined) {
    // First read: only the last `backlog` lines.
    const start = Math.max(0, size - 64 * 1024);
    const lines = readFrom(file, start, size).split(/\r?\n/);
    if (start > 0) lines.shift();
    if (initial)
      for (const line of lines.slice(-backlog - 1)) emitLine(source, line);
    offsets.set(name, size);
    return;
  }
  if (size < offset) offset = 0; // rotated
  if (size === offset) return;
  const text = (partial.get(name) ?? "") + readFrom(file, offset, size);
  offsets.set(name, size);
  const lines = text.split(/\r?\n/);
  partial.set(name, lines.pop() ?? "");
  for (const line of lines) emitLine(source, line);
}

// --- Audit events (read-only SQLite) ---------------------------------------
type Audit = {
  timestamp: string;
  category: string;
  level: string;
  message: string;
  operation?: string;
  position?: string;
  data?: Record<string, unknown>;
};
const CATEGORY: Record<string, string> = {
  operation: "OP",
  automation: "AUTO",
  api: "API",
  vault: "VAULT",
  client: "CLIENT",
  system: "SYS",
};
const short = (s: unknown) =>
  typeof s === "string" && s.length > 14
    ? `${s.slice(0, 4)}…${s.slice(-4)}`
    : s;
// Routine panel polling (successful GETs) is hidden unless --all.
const routine = (e: Audit) =>
  e.category === "api" &&
  e.level === "info" &&
  /^GET .* · HTTP 2\d\d$/.test(e.message);
function describe(e: Audit) {
  const data = e.data ?? {};
  const parts = [e.message];
  for (const key of ["action", "pool", "error", "reason", "signature"])
    if (data[key] !== undefined && !e.message.includes(String(data[key])))
      parts.push(
        `${key}=${key === "error" || key === "reason" ? data[key] : short(data[key])}`,
      );
  if (e.operation) parts.push(`op=${short(e.operation)}`);
  if (e.position) parts.push(`pos=${short(e.position)}`);
  return parts.join(" · ");
}
let db: DatabaseSync | undefined;
let lastId = "";
function openDb() {
  if (db) return db;
  const file = join(dataDir, "terminal.db");
  if (!existsSync(file)) return undefined;
  db = new DatabaseSync(file, { readOnly: true });
  return db;
}
function pollAudit(initial = false) {
  const database = openDb();
  if (!database) return;
  const rows = (
    initial
      ? database
          .prepare(
            "SELECT id, payload FROM records WHERE kind='audit-event' ORDER BY id DESC LIMIT ?",
          )
          .all(showAll ? backlog : backlog * 10)
          .reverse()
      : database
          .prepare(
            "SELECT id, payload FROM records WHERE kind='audit-event' AND id > ? ORDER BY id LIMIT 500",
          )
          .all(lastId)
  ) as { id: string; payload: string }[];
  const shown: Audit[] = [];
  for (const row of rows) {
    lastId = row.id > lastId ? row.id : lastId;
    try {
      const event = JSON.parse(row.payload) as Audit;
      if (showAll || !routine(event)) shown.push(event);
    } catch {
      /* skip a malformed record */
    }
  }
  for (const event of initial ? shown.slice(-backlog) : shown)
    print(
      event.timestamp,
      CATEGORY[event.category] ?? "SYS",
      event.level === "warning" ? "WARN" : event.level,
      describe(event),
    );
}

console.log(
  paint(
    "90",
    `BinPilot · logs de ${dataDir}${showAll ? " · tudo" : " · sem consultas de rotina (--all mostra)"}${errorsOnly ? " · só avisos/erros" : ""} · Ctrl+C para sair`,
  ),
);
for (const [name, source] of FILES) pollFile(name, source, true);
pollAudit(true);
setInterval(() => {
  // A repeat run ends when the next poll brings nothing new.
  if (repeats) (flushRepeats(), (previous = ""));
  for (const [name, source] of FILES)
    try {
      pollFile(name, source);
    } catch {
      /* file busy or rotating: next tick */
    }
  try {
    pollAudit();
  } catch {
    /* database busy: next tick */
  }
}, 700);
