import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";


/** Trails read by default, then the heavy ones (`--all`). */
export const DEFAULT_LOGS = [
  "telegram.log",
  "errors.log",
  "system.log",
  "audit.log",
  "operations.log",
  "network.log",
  "engine.log",
] as const;
export const HEAVY_LOGS = ["monitor.log", "jupiter.log", "quotes.log"] as const;
/** Plain text logs: `<iso> LEVEL message`. */
const TEXT_LOGS = new Set(["engine.log", "ui.log", "launcher-engine.log"]);

export type ReportOptions = {
  dir: string;
  since: number;
  until: number;
  position?: string;
  pool?: string;
  files?: readonly string[];
  /** Errors listed (most frequent first). */
  top?: number;
};

export function parseWhen(text: string, now: number) {
  const value = text.trim();
  const relative = /^(\d+(?:\.\d+)?)\s*([mhd])$/i.exec(value);
  if (relative) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[
      relative[2].toLowerCase() as "m" | "h" | "d"
    ];
    return now - Number(relative[1]) * unit;
  }
  const normalized = value.replace(" ", "T");
  const zoned = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(normalized.slice(10));
  const time = Date.parse(zoned ? normalized : `${normalized}Z`);
  if (!Number.isFinite(time))
    throw new Error(
      `Data inválida "${text}": use uma data ISO com fuso horário ou uma duração como 24h.`,
    );
  return time;
}

const TEXT_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s+(INFO|WARN|ERROR)\s+(.*)$/;
type Line = {
  at?: number;
  event?: string;
  fields: Record<string, unknown>;
  text?: string;
  level?: string;
};
function parseLine(file: string, raw: string): Line | undefined {
  if (!raw) return undefined;
  if (TEXT_LOGS.has(file) || raw[0] !== "{") {
    const match = TEXT_LINE.exec(raw);
    if (!match) return undefined;
    return {
      at: Date.parse(match[1]),
      level: match[2],
      text: match[3],
      fields: {},
    };
  }
  try {
    const fields = JSON.parse(raw) as Record<string, unknown>;
    const at = typeof fields.at === "string" ? Date.parse(fields.at) : NaN;
    return {
      at: Number.isFinite(at) ? at : undefined,
      event: typeof fields.event === "string" ? fields.event : undefined,
      fields,
    };
  } catch {
    return undefined;
  }
}

/** The file and its rotations, newest first. */
function rotations(dir: string, name: string) {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  if (existsSync(join(dir, name))) out.push(name);
  const numbered = readdirSync(dir)
    .filter((entry) => entry.startsWith(`${name}.`))
    .filter((entry) => /^\d+$/.test(entry.slice(name.length + 1)))
    .sort(
      (a, b) =>
        Number(a.slice(name.length + 1)) - Number(b.slice(name.length + 1)),
    );
  return [...out, ...numbered];
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");
const fieldText = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";
const count = <K extends string>(map: Record<K, number>, key: K, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};
/** The same failure with different numbers and ids is one message. */
export function normalizeMessage(message: string) {
  return message
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, "…")
    .replace(/0x[0-9a-f]+/gi, "0x#")
    .replace(/\d+(?:[.,]\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export type NoticeRow = {
  decided: number;
  sent: number;
  failed: number;
  muted: number;
  digest: number;
  queued: number;
  dropped: number;
  suppressed: Record<string, number>;
};
export type ErrorGroup = {
  source: string;
  event: string;
  context: string;
  message: string;
  count: number;
  first: number;
  last: number;
};
export type Report = {
  window: { since: string; until: string };
  filter: { position?: string; pool?: string };
  files: {
    name: string;
    path: string;
    bytes: number;
    lines: number;
    inWindow: number;
    first?: string;
    last?: string;
  }[];
  /** Per log name: all its files together, to see how far back it reaches. */
  retention: {
    name: string;
    files: number;
    bytes: number;
    oldest?: string;
    newest?: string;
  }[];
  events: Record<
    string,
    Record<string, { count: number; outcomes: Record<string, number> }>
  >;
  telegram: {
    outbound: Record<string, number>;
    inbound: Record<string, number>;
    notices: Record<string, NoticeRow>;
    rotatedOut: number;
  };
  errors: ErrorGroup[];
  processes: { at: string; event: string; detail: string }[];
};

export async function buildReport(options: ReportOptions): Promise<Report> {
  const names = options.files ?? DEFAULT_LOGS;
  const report: Report = {
    window: {
      since: new Date(options.since).toISOString(),
      until: new Date(options.until).toISOString(),
    },
    filter: { position: options.position, pool: options.pool },
    files: [],
    retention: [],
    events: {},
    telegram: { outbound: {}, inbound: {}, notices: {}, rotatedOut: 0 },
    errors: [],
    processes: [],
  };
  const groups = new Map<string, ErrorGroup>();
  const notice = (type: string) =>
    (report.telegram.notices[type] ??= {
      decided: 0,
      sent: 0,
      failed: 0,
      muted: 0,
      digest: 0,
      queued: 0,
      dropped: 0,
      suppressed: {},
    });
  const addError = (
    source: string,
    event: string,
    context: string,
    message: string,
    at: number,
    times = 1,
  ) => {
    const key = `${source}|${event}|${context}|${normalizeMessage(message)}`;
    const group = groups.get(key);
    if (group) {
      group.count += times;
      group.first = Math.min(group.first, at);
      group.last = Math.max(group.last, at);
    } else
      groups.set(key, {
        source,
        event,
        context,
        message: message.slice(0, 300),
        count: times,
        first: at,
        last: at,
      });
  };
  const wanted = [options.position, options.pool].filter(
    (value): value is string => !!value,
  );
  const matches = (raw: string) =>
    !wanted.length || wanted.some((id) => raw.includes(id));

  for (const name of names) {
    const retention = {
      name,
      files: 0,
      bytes: 0,
      oldest: undefined as number | undefined,
      newest: undefined as number | undefined,
    };
    for (const file of rotations(options.dir, name)) {
      const path = join(options.dir, file);
      const stat = statSync(path);
      retention.files++;
      retention.bytes += stat.size;
      const entry = {
        name: file,
        path,
        bytes: stat.size,
        lines: 0,
        inWindow: 0,
        first: undefined as number | undefined,
        last: undefined as number | undefined,
      };
      // A rotated file's mtime is its last line: nothing inside the window
      // can be in a file that stopped growing before it started.
      const skip = file !== name && stat.mtimeMs < options.since - 60_000;
      if (!skip) {
        const reader = createInterface({
          input: createReadStream(path, { encoding: "utf8" }),
          crlfDelay: Infinity,
        });
        for await (const raw of reader) {
          const line = parseLine(name, raw);
          if (!line) continue;
          entry.lines++;
          if (line.at !== undefined) {
            entry.first = Math.min(entry.first ?? line.at, line.at);
            entry.last = Math.max(entry.last ?? line.at, line.at);
          }
          if (line.at === undefined) continue;
          if (line.at < options.since || line.at > options.until) continue;
          if (!matches(raw)) continue;
          entry.inWindow++;
          tally(name, line);
        }
      } else {
        entry.first = undefined;
      }
      retention.oldest =
        entry.first !== undefined
          ? Math.min(retention.oldest ?? entry.first, entry.first)
          : retention.oldest;
      retention.newest =
        entry.last !== undefined
          ? Math.max(retention.newest ?? entry.last, entry.last)
          : retention.newest;
      report.files.push({
        name: file,
        path,
        bytes: entry.bytes,
        lines: entry.lines,
        inWindow: entry.inWindow,
        first: entry.first ? new Date(entry.first).toISOString() : undefined,
        last: entry.last ? new Date(entry.last).toISOString() : undefined,
      });
    }
    if (retention.files)
      report.retention.push({
        name,
        files: retention.files,
        bytes: retention.bytes,
        oldest: retention.oldest
          ? new Date(retention.oldest).toISOString()
          : undefined,
        newest: retention.newest
          ? new Date(retention.newest).toISOString()
          : undefined,
      });
  }

  function tally(file: string, line: Line) {
    const at = line.at!;
    const f = line.fields;
    if (line.text !== undefined) {
      // Plain text log: level lines are the errors.
      const bucket = ((report.events[file] ??= {})[line.level ?? "INFO"] ??= {
        count: 0,
        outcomes: {},
      });
      bucket.count++;
      if (line.level === "WARN" || line.level === "ERROR") {
        const tag = /^\[([^\]]+)\]/.exec(line.text)?.[1] ?? "log";
        addError(file, line.level, tag, line.text, at);
      }
      return;
    }
    const event = line.event ?? fieldText(f.type) ?? "(none)";
    const outcome =
      textOf(f.outcome) || textOf(f.mark) || textOf(f.status) || textOf(f.step);
    const bucket = ((report.events[file] ??= {})[event || "(none)"] ??= {
      count: 0,
      outcomes: {},
    });
    bucket.count++;
    if (outcome) count(bucket.outcomes, outcome);

    if (file === "telegram.log") {
      if (
        event === "message" ||
        event === "toast" ||
        event === "deleted" ||
        event === "api-call"
      )
        count(
          report.telegram.outbound,
          `${fieldText(f.method) || event} ${fieldText(f.outcome) || "recorded"}`,
        );
      else if (event === "inbound")
        count(
          report.telegram.inbound,
          `${fieldText(f.kind)} ${fieldText(f.outcome)}${f.reason ? ` (${fieldText(f.reason)})` : ""}`,
        );
      else if (event === "notice") {
        const row = notice(fieldText(f.type));
        row.decided++;
        const o = fieldText(f.outcome);
        if (o === "muted-on-telegram") row.muted++;
        else if (o === "digest") row.digest++;
        else if (o === "queued") row.queued++;
        else if (o === "dropped-rate-limit") row.dropped++;
      } else if (event === "notice-delivery") {
        const row = notice(fieldText(f.type));
        const o = fieldText(f.outcome);
        if (f.channel === "telegram" || f.channel === undefined) {
          if (o === "sent") row.sent++;
          else if (o === "failed") row.failed++;
        }
      } else if (event === "notice-suppressed" || event === "notice-dropped")
        count(
          notice(fieldText(f.type)).suppressed,
          fieldText(f.reason) || "unknown",
        );
    }
    if (event === "log-rotated-out") report.telegram.rotatedOut++;

    // Errors.
    const repeats =
      typeof f.repeatsSinceLast === "number" ? f.repeatsSinceLast : 0;
    if (file === "errors.log" && f.error !== undefined)
      addError(
        file,
        event,
        fieldText(f.context),
        fieldText(f.error),
        at,
        1 + repeats,
      );
    else if (
      (file === "network.log" && event.endsWith("failed")) ||
      (file === "telegram.log" && f.outcome === "failed" && f.error) ||
      (file === "telegram.log" &&
        event === "notice-delivery" &&
        f.outcome === "failed" &&
        f.error) ||
      (file === "operations.log" &&
        (event === "transaction-failed" || event === "build-failed") &&
        f.error)
    )
      addError(
        file,
        event,
        fieldText(f.method) ||
          fieldText(f.type) ||
          fieldText(f.host) ||
          fieldText(f.action),
        fieldText(f.error) || fieldText(f.err),
        at,
        1 + repeats,
      );
    if (
      file === "system.log" &&
      /^(process-|launcher|restart|lease|vault-|kill-switch)/.test(event)
    )
      report.processes.push({
        at: new Date(at).toISOString(),
        event,
        detail: [
          f.role,
          f.pid !== undefined ? `pid ${fieldText(f.pid)}` : "",
          f.commit ? `commit ${fieldText(f.commit)}` : "",
          f.reason ??
            f.exitCode ??
            f.signal ??
            f.message ??
            f.source ??
            f.action ??
            "",
        ]
          .filter((part) => part !== "" && part !== undefined)
          .join(" "),
      });
  }

  report.errors = [...groups.values()]
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, options.top ?? 40);
  return report;
}

const iso = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");
const pad = (text: string, width: number) =>
  text.length >= width ? text : text + " ".repeat(width - text.length);
const mb = (bytes: number) =>
  bytes >= 1_048_576
    ? `${(bytes / 1_048_576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export function renderReport(report: Report) {
  const out: string[] = [];
  out.push(
    `Janela: ${report.window.since} → ${report.window.until}` +
      (report.filter.position ? `  posição ${report.filter.position}` : "") +
      (report.filter.pool ? `  pool ${report.filter.pool}` : ""),
  );
  out.push("", "== Arquivos e retenção ==");
  for (const r of report.retention)
    out.push(
      `${pad(r.name, 16)} ${pad(`${r.files} arq`, 7)} ${pad(mb(r.bytes), 9)} de ${r.oldest ?? "?"} até ${r.newest ?? "?"}`,
    );
  if (report.telegram.rotatedOut)
    out.push(
      `(${report.telegram.rotatedOut} aviso(s) de rotação descartando arquivo antigo na janela)`,
    );

  out.push("", "== Eventos por arquivo ==");
  for (const [file, events] of Object.entries(report.events)) {
    out.push(`${file}`);
    for (const [event, data] of Object.entries(events).sort(
      (a, b) => b[1].count - a[1].count,
    )) {
      const outcomes = Object.entries(data.outcomes)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([key, n]) => `${key}=${n}`)
        .join(" ");
      out.push(`  ${pad(event, 28)} ${pad(String(data.count), 7)} ${outcomes}`);
    }
  }

  out.push("", "== Telegram: chamadas enviadas ==");
  for (const [key, n] of Object.entries(report.telegram.outbound).sort())
    out.push(`  ${pad(key, 40)} ${n}`);
  out.push("", "== Telegram: atualizações recebidas ==");
  for (const [key, n] of Object.entries(report.telegram.inbound).sort())
    out.push(`  ${pad(key, 40)} ${n}`);
  out.push(
    "",
    "== Avisos por tipo ==",
    `  ${pad("tipo", 26)} decididos enviados falhos silenciados resumo fila descartados  retidos (motivo)`,
  );
  for (const [type, row] of Object.entries(report.telegram.notices).sort())
    out.push(
      `  ${pad(type, 26)} ${pad(String(row.decided), 9)} ${pad(String(row.sent), 8)} ${pad(String(row.failed), 5)} ${pad(String(row.muted), 11)} ${pad(String(row.digest), 6)} ${pad(String(row.queued), 4)} ${pad(String(row.dropped), 10)}  ${
        Object.entries(row.suppressed)
          .map(([reason, n]) => `${reason}=${n}`)
          .join(" ") || "-"
      }`,
    );

  out.push("", "== Erros agrupados por mensagem ==");
  if (!report.errors.length) out.push("  nenhum");
  for (const e of report.errors)
    out.push(
      `  ${pad(String(e.count) + "×", 7)} ${iso(e.first)} → ${iso(e.last)}  [${e.source} ${e.event}${e.context ? ` ${e.context}` : ""}]`,
      `          ${e.message.slice(0, 200)}`,
    );

  out.push("", "== Processo e cofre (início, parada, travas) ==");
  if (!report.processes.length) out.push("  nenhum");
  for (const p of report.processes.slice(-40))
    out.push(`  ${p.at} ${pad(p.event, 18)} ${p.detail}`);
  return out.join("\n");
}
