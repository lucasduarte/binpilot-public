import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { redactSecrets } from "./http-errors";
import { logContextTag } from "./log-context";
import { restrictDirectoryToCurrentUser } from "./secure-file";

/** Lines that could not be written (disk full, permissions, a locked file),
 * per log file, for this process. A failed write is swallowed, never retried
 * and never reaches the caller; it is only counted here, and the next line
 * that does get written says how many were lost before it. */
const health = globalThis as unknown as {
  binpilotLogFailures?: Map<string, number>;
};
export function logWriteFailures() {
  const files = Object.fromEntries(health.binpilotLogFailures ?? []);
  return {
    total: Object.values(files).reduce((sum, count) => sum + count, 0),
    files,
  };
}

/** How much of the live file is read for its first line: above the longest
 * line a trail writes (`TRAIL_LINE_LIMIT` characters, up to 3 bytes each). */
const FIRST_LINE_BYTES = 128 * 1024;

/** Size-rotated, redacted log file: `engine.log`, `engine.log.1` … `.N`.
 * Synchronous appends keep ordering and survive an abrupt exit; a line costs
 * microseconds, far below the network reads that produce it. */
export type RotatingLog = {
  file: string;
  write(level: "info" | "warn" | "error", message: string): void;
};
export function createRotatingLog(
  directory: string,
  name = "engine.log",
  options: {
    maxBytes?: number;
    files?: number;
    now?: () => Date;
    /** Write `message` as the whole line instead of the `<time> <LEVEL>
     * <message>` layout, without redacting it: whole-line redaction truncates
     * and unquotes JSON. The caller must redact (see diagnostic-log). */
    raw?: boolean;
    /** Age retention. The live file is also rotated every `maxAgeMs / files`
     * and rotated files last written longer ago than `maxAgeMs` are deleted,
     * so no line outlives `maxAgeMs` by more than one such slice. */
    maxAgeMs?: number;
  } = {},
): RotatingLog {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const files = options.files ?? 5;
  const now = options.now ?? (() => new Date());
  const file = join(directory, name);
  let size: number | undefined;
  /** Lines lost since the last one that was written. */
  let lost = 0;
  let prunedAt = 0;
  /** The last file a rotation deleted, until the next line says so. */
  let dropped: { bytes: number; lastLineAt: number } | undefined;
  /** When the live file received its first line (its oldest content). */
  let liveSince: number | undefined;
  /** When it received its last one, by this log's own clock. */
  let liveLast: number | undefined;
  const sliceMs = options.maxAgeMs
    ? Math.max(60_000, Math.floor(options.maxAgeMs / Math.max(1, files)))
    : Infinity;
  function prune() {
    if (!options.maxAgeMs) return;
    const at = now().getTime();
    // A quiet log would otherwise keep old lines in the live file forever.
    if (size && liveSince !== undefined && at - liveSince >= sliceMs) {
      // Another process may have rotated it since this one last looked.
      resync();
      if (size && liveSince !== undefined && at - liveSince >= sliceMs)
        dropped = rotate() ?? dropped;
    }
    if (at - prunedAt < Math.min(60 * 60_000, sliceMs)) return;
    prunedAt = at;
    try {
      for (const entry of readdirSync(/* turbopackIgnore: true */ directory)) {
        if (!entry.startsWith(`${name}.`)) continue;
        if (!/^\d+$/.test(entry.slice(name.length + 1))) continue;
        const path = join(directory, entry);
        if (
          at - statSync(/* turbopackIgnore: true */ path).mtimeMs >
          options.maxAgeMs
        )
          unlinkSync(path);
      }
    } catch {
      /* absent or locked: retention is retried on a later write */
    }
  }
  /** Rotate the live file; returns the oldest rotated file, the one this
   * rotation had to delete to stay inside `files` (absent: nothing lost). */
  function rotate() {
    let gone: { bytes: number; lastLineAt: number } | undefined;
    try {
      const oldest = `${file}.${files}`;
      const stat = statSync(/* turbopackIgnore: true */ oldest);
      gone = { bytes: stat.size, lastLineAt: stat.mtimeMs };
      unlinkSync(oldest);
    } catch {
      /* absent */
    }
    for (let index = files - 1; index >= 1; index--)
      try {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      } catch {
        /* absent or locked: keep going */
      }
    try {
      renameSync(file, `${file}.1`);
      // Age retention reads this stamp: keep it on the clock that wrote the
      // lines, whatever touched the file since.
      if (liveLast !== undefined)
        utimesSync(`${file}.1`, new Date(liveLast), new Date(liveLast));
    } catch {
      /* a reader holds it open (Windows): keep appending */
    }
    size = 0;
    liveSince = undefined;
    liveLast = undefined;
    return gone;
  }
  /** What a rotation deleted, said in the file that replaced it: the oldest
   * line still on disk is then known, and so is a size budget that cuts
   * history shorter than the age this log promises (`early`). */
  function droppedNotice(gone: { bytes: number; lastLineAt: number }) {
    const at = now().getTime();
    // A rotation by age drops a file about `maxAgeMs` old, give or take one
    // slice: only a clearly younger one means the size budget cut history.
    const early = options.maxAgeMs
      ? at - gone.lastLineAt < options.maxAgeMs - 2 * sliceMs
      : undefined;
    const upTo = new Date(gone.lastLineAt).toISOString();
    return options.raw
      ? `${JSON.stringify({
          at: new Date(at).toISOString(),
          event: "log-rotated-out",
          file: name,
          bytes: gone.bytes,
          upTo,
          ...(early !== undefined ? { early } : {}),
        })}\n`
      : `${new Date(at).toISOString()} INFO  [log] ${name}: arquivo mais antigo descartado na rotação (${gone.bytes} bytes, linhas até ${upTo}${early ? "; antes do prazo de retenção — orçamento de tamanho esgotado" : ""}).\n`;
  }
  /** When a live file this process did not start received its first line: the
   * stamp on that line. A rotation recreates the file under the name it just
   * freed, and NTFS hands such a file the creation time of the one that held
   * the name (file tunneling): every generation of a log reports the day the
   * first one was created, and a restart would take a young file for an old
   * one. The last write is no answer either: a restart every few days would
   * keep a quiet file young forever. */
  function firstLineAt(stat: Stats) {
    try {
      const head = Buffer.alloc(Math.min(stat.size, FIRST_LINE_BYTES));
      const descriptor = openSync(/* turbopackIgnore: true */ file, "r");
      try {
        readSync(descriptor, head, 0, head.length, 0);
      } finally {
        closeSync(descriptor);
      }
      const line = head.toString("utf8").split("\n", 1)[0];
      const stamp = options.raw
        ? (JSON.parse(line) as { at?: unknown }).at
        : line.slice(0, 24);
      // This log's own format only: `new Date` reads a date in almost anything.
      const at = new Date(String(stamp));
      if (at.toISOString() === stamp) return at.getTime();
    } catch {
      /* unreadable, or not a line of this log */
    }
    // Creation time where the filesystem records it; otherwise the last
    // write, which only delays this file's first age rotation. A stale
    // creation time costs one rotation: the next file starts with a stamp.
    return stat.birthtimeMs > 0
      ? Math.min(stat.birthtimeMs, stat.mtimeMs)
      : stat.mtimeMs;
  }
  /** The live file as it is on disk now: its size and when it received its
   * first line. A log shared by several processes (`system.log`) is rotated
   * by whichever writes first past the limit; the others must see the new,
   * young file before deciding to rotate, or each rotates it again. */
  function resync() {
    try {
      const stat = statSync(/* turbopackIgnore: true */ file);
      size = stat.size;
      liveSince = stat.size ? firstLineAt(stat) : undefined;
    } catch {
      size = 0;
      liveSince = undefined;
    }
  }
  return {
    file,
    write(level, message) {
      try {
        if (size === undefined) {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          // Windows ignores `mode`; rotated files inherit the directory ACL.
          restrictDirectoryToCurrentUser(directory);
          resync();
        }
        size ??= 0;
        const body = options.raw
          ? `${message.replace(/\r?\n/g, " ")}\n`
          : `${now().toISOString()} ${level.toUpperCase().padEnd(5)} ${redactSecrets(message).replace(/\r?\n/g, " ⏎ ")}\n`;
        // The gap is evidence too: say it in the file, in the file's format.
        let line = lost
          ? `${
              options.raw
                ? JSON.stringify({
                    lost,
                    at: now().toISOString(),
                    event: "log-gap",
                  })
                : `${now().toISOString()} WARN  [log] ${lost} linha(s) não gravada(s) antes desta (falha de escrita).`
            }\n${body}`
          : body;
        prune();
        if (size + Buffer.byteLength(line) > maxBytes) {
          resync();
          if (size + Buffer.byteLength(line) > maxBytes)
            dropped = rotate() ?? dropped;
        }
        if (dropped && size === 0) {
          const notice = droppedNotice(dropped);
          if (Buffer.byteLength(notice + line) <= maxBytes)
            line = notice + line;
          dropped = undefined;
        }
        appendFileSync(file, line, { mode: 0o600 });
        size += Buffer.byteLength(line);
        lost = 0;
        liveLast = now().getTime();
        liveSince ??= liveLast;
      } catch {
        /* logging never breaks the engine: swallowed and counted */
        lost++;
        try {
          const failures = (health.binpilotLogFailures ??= new Map());
          failures.set(file, (failures.get(file) ?? 0) + 1);
        } catch {
          /* the count is best effort as well */
        }
      }
    },
  };
}

/** Output a dependency prints as an error although the engine already handles
 * the condition. Kept as one short INFO line so real errors stand out.
 *
 * The Meteora SDK logs `Error::` with a full stack when its compute-unit
 * estimate cannot simulate (for example before the wallet's token account
 * exists) and then falls back to a fixed budget; the engine sets its own
 * budget from its own simulation, so nothing failed. */
export function knownNoise(text: string) {
  // The exact label the SDK prints (dlmm `getEstimatedComputeUnitUsageWithBuffer`).
  if (!text.startsWith("Error::getEstimatedComputeUnitUsageWithBuffer"))
    return undefined;
  const cause =
    /Error Code: (\w+)/.exec(text)?.[1] ??
    /custom program error: (0x[0-9a-f]+)/i.exec(text)?.[1] ??
    // Not a refused simulation (for example an RPC failure): keep what the
    // SDK reported, first line only.
    text
      .slice("Error::getEstimatedComputeUnitUsageWithBuffer".length)
      .split("\n")[0]
      .trim()
      .slice(0, 200);
  return `[meteora-sdk] estimativa de computação indisponível (ignorada): ${cause || "sem detalhe"}`;
}

/** A websocket subscription the RPC refused with its own "Internal error":
 * web3.js subscribes again and the engine keeps reading by polling, so it is
 * a warning (Helius answers it now and then). Any other refusal (a bad
 * key, a limit reached) stays an error. */
export const refusedSubscription = (text: string) =>
  /^Received JSON-RPC error calling `\w+Subscribe`/.test(text) &&
  /code: -32603\b/.test(text) &&
  /message: 'Internal error'/.test(text);

/** Mirror console.* into the log (redacted) while keeping console output. */
export function teeConsole(
  log: RotatingLog,
  options: { quiet?: boolean } = {},
) {
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  const wrap =
    (level: "info" | "warn" | "error", target: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      const text = format(...args);
      const noise = level === "error" ? knownNoise(text) : undefined;
      // Which operation, rule and position the line belongs to, when the
      // code that printed it runs inside a log scope.
      let scope = "";
      try {
        scope = logContextTag(text);
      } catch {
        /* a line without its scope is still a line */
      }
      const shown =
        level === "error" && refusedSubscription(text) ? "warn" : level;
      log.write(noise ? "info" : shown, `${noise ?? text}${scope}`);
      if (!options.quiet) target(...args);
    };
  console.log = wrap("info", original.log);
  console.info = wrap("info", original.info);
  console.warn = wrap("warn", original.warn);
  console.error = wrap("error", original.error);
  return () => Object.assign(console, original);
}
