import type { Operation } from "./types";
import { randomUUID } from "node:crypto";
import { auditContext } from "./audit-context";
import {
  auditRecordChange,
  auditedKinds,
  isBlockchainAudit,
  sanitizeAudit,
  type AuditEvent,
  type AuditInput,
  type AuditQuery,
} from "./audit-model";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describeError } from "./http-errors";
import { restrictDirectoryToCurrentUser } from "./secure-file";
import { dataDirectory } from "./engine-control";
import { noteRecordChange } from "./operation-log";
import { recordAuditLine } from "./diagnostic-log";
import {
  isConfigRecord,
  noteConfigChange,
  noteConfigRemoved,
} from "./config-log";
import { currentHistoryOrigin } from "./history-capture";
import { logSwallowed } from "./diagnostic-log";
import {
  NOTIFICATION_HISTORY_DAYS,
  NOTIFICATION_HISTORY_LIMIT,
} from "./notification-history";
const state = globalThis as unknown as {
  terminalSqlite?: DatabaseSync;
  terminalPruneTimer?: ReturnType<typeof setInterval>;
  terminalPruneStartup?: ReturnType<typeof setTimeout>;
};
/** Bumped together with a new step in `migrateSqlite`. */
export const SCHEMA_VERSION = 3;
// Operation fields the hot loops filter on, kept in their own columns (NULL
// for other kinds) so those loops never decode the whole history. Every write
// below maintains them; the migrations fill existing rows from the payload.
type StoredStep = Partial<Operation["steps"][number]> | null | undefined;
/** A step that can still land, or that the approved queue will still send. A
 * signed step never broadcast stays out once its operation was cancelled or
 * its queue stopped at a failed/expired step: nothing can send it any more. */
function liveStep(
  op: Partial<Operation>,
  step: StoredStep,
  steps: StoredStep[],
) {
  if (step?.status === "submitted" || step?.status === "unknown") return true;
  if (step?.status !== "signed") return false;
  if (step.submittedAt || step.lastBroadcastAt || step.broadcastAttempts)
    return true;
  if (op.cancelledAt) return false;
  const stopped = (s: StoredStep) =>
    s?.status === "failed" || s?.status === "expired";
  return op.details?.parallelOpening
    ? !steps.some(stopped)
    : !stopped(steps.find((s) => s?.status !== "confirmed"));
}
function operationColumns(kind: string, value: unknown) {
  if (kind !== "operation") return [null, null, null, null];
  const op = (
    value && typeof value === "object" ? value : {}
  ) as Partial<Operation>;
  const steps: StoredStep[] = Array.isArray(op.steps) ? op.steps : [];
  // An unverified completion, a step that can still land, or a cancelled
  // operation whose steps all landed and that reconcile has not judged yet
  // (it completes once verified). Terminal failures and cancellations
  // without such a step stay out.
  const live =
    op.status === "completed"
      ? op.verified !== true
      : steps.some((step) => liveStep(op, step, steps)) ||
        (!!op.cancelledAt &&
          op.status === "cancelled" &&
          op.details?.landedUnverifiedAt === undefined &&
          steps.length > 0 &&
          steps.every((step) => step?.status === "confirmed"));
  return [
    typeof op.status === "string" ? op.status : null,
    typeof op.input?.position === "string" ? op.input.position : null,
    typeof op.network === "string" ? op.network : null,
    live ? "1" : "0",
  ];
}
const OPERATION_COLUMNS = "op_status,op_position,op_network,op_live";
const DAY = 86400000;
function migrateSqlite(sqlite: DatabaseSync) {
  const { user_version: version } = sqlite
    .prepare("PRAGMA user_version")
    .get() as { user_version: number };
  if (version > SCHEMA_VERSION)
    console.error(
      `[store] Banco criado por uma versão mais nova (esquema ${version}); mantendo compatibilidade.`,
    );
  if (version < 1) {
    // list() filters by kind+wallet and sorts by updated_at; audit pages by
    // kind+wallet ordered by id. records_wallet is a prefix of both.
    sqlite.exec(
      "BEGIN IMMEDIATE; CREATE INDEX IF NOT EXISTS records_wallet_updated ON records(kind,wallet,updated_at); CREATE INDEX IF NOT EXISTS records_wallet_id ON records(kind,wallet,id); DROP INDEX IF EXISTS records_wallet; PRAGMA user_version=1; COMMIT;",
    );
  }
  // An older release recreates its JSON index whenever it opens the database
  // and writes without these columns; a backfill that never ran leaves them
  // NULL. Either way, re-derive the columns from the payload before any loop
  // reads them. Columns, backfill and version commit together or not at all.
  const olderRelease = sqlite
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='operations_observation'",
    )
    .get();
  // Answered by the operations_unfilled partial index (empty when healthy).
  const unfilled =
    version >= SCHEMA_VERSION &&
    sqlite
      .prepare(
        "SELECT 1 FROM records WHERE kind='operation' AND op_live IS NULL LIMIT 1",
      )
      .get();
  if (version >= SCHEMA_VERSION && !olderRelease && !unfilled) return;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    if (version < 2) {
      // Additive: materialized operation columns and the small indexes of
      // the observation loop and per-position reads.
      const existing = new Set(
        (
          sqlite.prepare("PRAGMA table_info(records)").all() as {
            name: string;
          }[]
        ).map((column) => column.name),
      );
      for (const [name, type] of [
        ["op_status", "TEXT"],
        ["op_position", "TEXT"],
        ["op_network", "TEXT"],
        ["op_live", "INTEGER"],
      ])
        if (!existing.has(name))
          sqlite.exec(`ALTER TABLE records ADD COLUMN ${name} ${type}`);
      sqlite.exec(
        "CREATE INDEX IF NOT EXISTS operations_live ON records(kind,op_live,updated_at) WHERE kind='operation' AND op_live=1; CREATE INDEX IF NOT EXISTS operations_position ON records(kind,wallet,op_position) WHERE kind='operation';",
      );
    }
    backfillOperationColumns(sqlite);
    sqlite.exec(
      "DROP INDEX IF EXISTS operations_observation; CREATE INDEX IF NOT EXISTS operations_unfilled ON records(kind) WHERE kind='operation' AND op_live IS NULL;",
    );
    if (version < SCHEMA_VERSION)
      sqlite.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    sqlite.exec("COMMIT");
  } catch (error) {
    try {
      sqlite.exec("ROLLBACK");
    } catch {
      /* SQLite may have rolled back already */
    }
    throw error;
  }
}
/** Same predicate as every write (operationColumns), rewriting only the rows
 * that differ. A malformed payload (never written by this store) reads as {}
 * instead of aborting the open. */
function backfillOperationColumns(sqlite: DatabaseSync) {
  const changed: (string | number | bigint | null)[][] = [];
  const rows = sqlite
    .prepare(
      "SELECT rowid AS r, payload, op_status, op_position, op_network, op_live FROM records WHERE kind='operation'",
    )
    .iterate() as Iterable<{
    r: number | bigint;
    payload: string;
    op_status: string | null;
    op_position: string | null;
    op_network: string | null;
    op_live: number | null;
  }>;
  for (const row of rows) {
    let value: unknown = {};
    try {
      value = JSON.parse(row.payload);
    } catch {
      /* malformed: no columns */
    }
    const columns = operationColumns("operation", value);
    if (
      columns[0] !== row.op_status ||
      columns[1] !== row.op_position ||
      columns[2] !== row.op_network ||
      row.op_live === null ||
      String(row.op_live) !== columns[3]
    )
      changed.push([...columns, row.r]);
  }
  const update = sqlite.prepare(
    "UPDATE records SET op_status=?, op_position=?, op_network=?, op_live=? WHERE rowid=?",
  );
  for (const args of changed) update.run(...args);
}
function openSqlite() {
  // PostgreSQL support was removed: with DATABASE_URL still set, the records
  // live in that server. Starting on an empty local database would lose sight
  // of rules and operations in flight, so refuse instead.
  if (process.env.DATABASE_URL?.trim())
    throw new Error(
      "DATABASE_URL não é mais suportado: o BinPilot usa somente o SQLite em data/terminal.db. Remova a variável do .env.local.",
    );
  const directory = dataDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Windows ignores `mode`: restrict the directory so terminal.db and its
  // WAL/SHM files (sessions, operations, wallets) inherit owner-only access.
  if (!restrictDirectoryToCurrentUser(directory))
    // Typical cause: the directory was created by an elevated account (its
    // owner is Administrators), so this user cannot change its permissions.
    // Files written as private (secure-file.ts) are still restricted one by
    // one; the database and what else inherits the directory's are not.
    console.warn(
      `Não foi possível restringir o acesso ao diretório de dados (${directory}) ao usuário atual: o banco e os logs seguem com as permissões herdadas da pasta. Em geral a pasta foi criada como administrador; corrija as permissões dela uma vez, num terminal de administrador.`,
    );
  const sqlite = new DatabaseSync(join(directory, "terminal.db"));
  try {
    sqlite.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=4194304; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, wallet TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(kind,id));",
    );
    migrateSqlite(sqlite);
    // Reclaim a WAL left large by a previous crash; a busy reader only makes
    // this a partial checkpoint, never an error. Not by a one-off script
    // running beside the engine (history backfill).
    if (!maintenanceOff()) sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return sqlite;
}
/** BINPILOT_STORE_MAINTENANCE=off: a one-off script that may run beside
 * the engine (history backfill) neither prunes nor truncates the WAL. */
const maintenanceOff = () => process.env.BINPILOT_STORE_MAINTENANCE === "off";
function schedulePruning() {
  if (state.terminalPruneTimer || maintenanceOff()) return;
  const run = () =>
    void pruneEphemeralRecords().catch((error) =>
      console.error("[store] Limpeza de registros:", describeError(error)),
    );
  state.terminalPruneTimer = setInterval(run, DAY);
  state.terminalPruneTimer.unref?.();
  state.terminalPruneStartup = setTimeout(() => {
    state.terminalPruneStartup = undefined;
    run();
  }, 0);
  state.terminalPruneStartup.unref?.();
}
function sqliteHandle() {
  if (!state.terminalSqlite) {
    state.terminalSqlite = openSqlite();
    schedulePruning();
  }
  return state.terminalSqlite;
}
export const storeDatabase = () => sqliteHandle();
async function db() {
  const sqlite = sqliteHandle();
  return {
    query: async (sql: string, args: (string | null)[]) => {
      const statement = sqlite.prepare(sql.replace(/\$\d+/g, "?"));
      return /^SELECT/i.test(sql) || /RETURNING/i.test(sql)
        ? (statement.all(...args) as unknown as Row[])
        : (statement.run(...args), []);
    },
  };
}
/** Checkpoint and close every handle (graceful shutdown, test cleanup). The
 * SQLite handle closes synchronously, before the first await. */
export async function closeStore() {
  // A pending startup prune would otherwise reopen the database just closed
  // (an open handle keeps Windows from deleting or replacing the file).
  if (state.terminalPruneTimer) clearInterval(state.terminalPruneTimer);
  if (state.terminalPruneStartup) clearTimeout(state.terminalPruneStartup);
  state.terminalPruneTimer = state.terminalPruneStartup = undefined;
  const sqlite = state.terminalSqlite;
  state.terminalSqlite = undefined;
  if (sqlite) {
    try {
      if (!maintenanceOff()) sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      logSwallowed("store:closeStore", error);
      /* closing still releases the WAL */
    }
    try {
      sqlite.close();
    } catch {
      /* already closed */
    }
  }
}

/** Retention for ephemeral kinds only. Operation history, closed-history,
 * verified events, rules and blockchain audit records are never pruned. */
export async function pruneEphemeralRecords(now = Date.now()) {
  const connection = await db();
  const json = (key: string) => `json_extract(payload,'$.${key}')`;
  const before = (days: number) => new Date(now - days * DAY).toISOString();
  const cutoff = Math.floor(now);
  const run = (sql: string, args: string[]) =>
    connection.query(`${sql} RETURNING kind`, args);
  const removed = {
    // Finite sessions past expiry can never authenticate again. Indefinite
    // sessions (expires=null) depend on an in-memory grant and are kept.
    session: await run(
      `DELETE FROM records WHERE kind='session' AND ${json("expires")} IS NOT NULL AND ${json("expires")} < ${cutoff}`,
      [],
    ),
    // Unused derived-position nonces: no record of the wallet mentions them.
    nonce: await run(
      `DELETE FROM records WHERE kind='position-nonce' AND updated_at < $1 AND NOT EXISTS (SELECT 1 FROM records o WHERE o.kind IN ('operation','range-follow','position-exit','command-request','position-command') AND o.wallet=records.wallet AND instr(o.payload, records.id) > 0)`,
      [before(1)],
    ),
    walletHistory: await run(
      "DELETE FROM records WHERE kind='wallet-history-page' AND updated_at < $1",
      [before(7)],
    ),
    // A request still referenced by a position reservation must remain.
    commands: await run(
      `DELETE FROM records WHERE kind='command-request' AND updated_at < $1 AND NOT EXISTS (SELECT 1 FROM records p WHERE p.kind='position-command' AND p.wallet=records.wallet AND json_extract(p.payload,'$.request') = records.id)`,
      [before(30)],
    ),
    system: await run(
      "DELETE FROM records WHERE kind='system-event' AND updated_at < $1",
      [before(30)],
    ),
    // Notice dedupe/cooldown state: longest window is 24 h.
    notifications: await run(
      "DELETE FROM records WHERE kind='notification-state' AND updated_at < $1",
      [before(2)],
    ),
    // TP/SL quote logs (quote-log.ts): only their last minutes are ever
    // read, and a live rule judged by the realizable value writes its own
    // every few minutes.
    quoteLogs: await run(
      "DELETE FROM records WHERE kind='position-exit-quote-log' AND updated_at < $1",
      [before(2)],
    ),
    // What the card's story draws (range-presence.ts, position-series.ts):
    // 30 days after the last sample, so a position closed since then still
    // has it.
    positionStory: await run(
      "DELETE FROM records WHERE kind IN ('range-presence','position-series') AND updated_at < $1",
      [before(30)],
    ),
    // The notices shown on /alertas (notification-history.ts): 30 days,
    // then only the newest 500.
    noticeHistory: [
      ...(await run(
        "DELETE FROM records WHERE kind='notification-history' AND updated_at < $1",
        [before(NOTIFICATION_HISTORY_DAYS)],
      )),
      ...(await run(
        `DELETE FROM records WHERE kind='notification-history' AND id NOT IN (SELECT id FROM records WHERE kind='notification-history' ORDER BY updated_at DESC LIMIT ${NOTIFICATION_HISTORY_LIMIT})`,
        [],
      )),
    ],
  };
  return Object.fromEntries(
    Object.entries(removed).map(([key, rows]) => [key, rows.length]),
  ) as Record<keyof typeof removed, number>;
}
interface Row {
  id: string;
  wallet: string;
  payload: string;
}

/** Every audit input that is not an operation also goes to `audit.log` (who,
 * what, before to after), before the audit table decides what it keeps: the
 * table drops what is not a chain action, and its system events are pruned
 * after 30 days. Operations are NOT mirrored: they are 200 to 750 events a day
 * and each one is already a `timeline` line (with its actor) in
 * `operations.log`. Never throws. */
function withoutPeople(data: Record<string, unknown> | undefined) {
  if (!data) return data;
  const { userId: _userId, username: _username, ...rest } = data;
  return rest;
}
function mirrorAudit(input: AuditInput) {
  try {
    if (input.category === "operation") return;
    const safe = sanitizeAudit(input);
    const data = withoutPeople(safe.data);
    recordAuditLine("audit", {
      category: safe.category,
      level: safe.level,
      message: safe.message,
      wallet: safe.wallet || undefined,
      operation: safe.operation,
      position: safe.position,
      actor: currentHistoryOrigin() ?? "engine",
      requestId: auditContext.getStore()?.requestId,
      data,
    });
  } catch {
    /* the mirror never stops an audit */
  }
}

const auditHealth = globalThis as unknown as { terminalAuditFailure?: string };
export const auditStatus = () => ({ error: auditHealth.terminalAuditFailure });
export async function appendAudit(input: AuditInput) {
  if (input.category === "system") return appendSystemEvent(input);
  mirrorAudit(input);
  if (!isBlockchainAudit(input)) return;
  // Logging must never cause an already committed financial operation to retry.
  // Surface failures explicitly in the audit UI rather than hiding lost records.
  try {
    const timestamp = new Date().toISOString();
    const event: AuditEvent = {
      ...sanitizeAudit({
        ...input,
        data: { ...input.data, requestId: auditContext.getStore()?.requestId },
      }),
      timestamp,
      id: `${timestamp}_${randomUUID()}`,
    };
    await (
      await db()
    ).query(
      "INSERT INTO records(kind,id,wallet,payload,updated_at) VALUES($1,$2,$3,$4,$5)",
      ["audit-event", event.id, event.wallet, JSON.stringify(event), timestamp],
    );
  } catch {
    auditHealth.terminalAuditFailure = `Falha ao persistir eventos em ${new Date().toISOString()}. Pode haver uma lacuna no histórico.`;
    console.error(
      "[audit] Falha ao persistir evento; verifique o armazenamento local.",
    );
  }
}
/** Process/service events (worker start/stop, supervisor failures). Kept apart
 * from the wallet's blockchain audit trail and pruned after 30 days. */
export async function appendSystemEvent(input: AuditInput) {
  mirrorAudit({ ...input, category: "system" });
  try {
    const timestamp = new Date().toISOString();
    const event: AuditEvent = {
      ...sanitizeAudit({ ...input, category: "system" }),
      timestamp,
      id: `${timestamp}_${randomUUID()}`,
    };
    await (
      await db()
    ).query(
      "INSERT INTO records(kind,id,wallet,payload,updated_at) VALUES($1,$2,$3,$4,$5)",
      [
        "system-event",
        event.id,
        event.wallet,
        JSON.stringify(event),
        timestamp,
      ],
    );
  } catch (error) {
    console.error("[system] Falha ao registrar evento:", describeError(error));
  }
}
async function track(
  kind: string,
  id: string,
  wallet: string,
  before: unknown,
  after: unknown,
) {
  // Timeline milestone(s) of this write: a local file append that never
  // throws and never waits (operation-log).
  noteRecordChange(kind, id, before, after);
  // What the owner configured, field by field (config-log).
  noteConfigChange(kind, id, wallet, before, after);
  const event = auditRecordChange(kind, id, wallet, before, after);
  if (event) await appendAudit(event);
}
export async function auditEvents(wallet: string, query: AuditQuery = {}) {
  const args = ["audit-event", wallet];
  const field = (key: string) => `json_extract(payload, '$.${key}')`;
  let where = `kind=$1 AND (wallet=$2 OR wallet='') AND ${field("category")} IN ('operation','automation')`;
  if (query.before) {
    args.push(query.before);
    where += ` AND id<$${args.length}`;
  }
  // Match top-level fields exactly, not strings nested in an error or receipt.
  for (const [key, value] of [
    ["level", query.level],
    ["category", query.category],
  ] as const) {
    if (value) {
      args.push(value);
      where += ` AND ${field(key)}=$${args.length}`;
    }
  }
  if (query.search) {
    args.push(
      `%${query.search.slice(0, 150).replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    );
    where += ` AND LOWER(payload) LIKE LOWER($${args.length}) ESCAPE '\\'`;
  }
  const limit = Math.max(1, Math.min(1000, query.limit || 200));
  const connection = await db();
  const matches: AuditEvent[] = [];
  let scannedBefore: string | undefined;
  // Older automation records include heartbeat/PnL observations. Filter before
  // pagination, with bounded batches, so they cannot hide later chain events.
  while (matches.length <= limit) {
    const batchArgs = [...args];
    let batchWhere = where;
    if (scannedBefore) {
      batchArgs.push(scannedBefore);
      batchWhere += ` AND id<$${batchArgs.length}`;
    }
    const rows = await connection.query(
      `SELECT * FROM records WHERE ${batchWhere} ORDER BY id DESC LIMIT 500`,
      batchArgs,
    );
    for (const row of rows) {
      const event = JSON.parse(row.payload) as AuditEvent;
      if (isBlockchainAudit(event)) matches.push(event);
      if (matches.length > limit) break;
    }
    if (rows.length < 500) break;
    scannedBefore = rows.at(-1)!.id;
  }
  const events = matches.slice(0, limit);
  return {
    events,
    nextCursor: matches.length > limit ? events.at(-1)!.id : undefined,
    ...auditStatus(),
  };
}
export async function put<T>(
  kind: string,
  id: string,
  wallet: string,
  value: T,
) {
  const before =
    auditedKinds.has(kind) || isConfigRecord(kind, id)
      ? await get<T>(kind, id, wallet)
      : undefined;
  await rawPut(kind, id, wallet, value);
  await track(kind, id, wallet, before, value);
}
export async function create<T>(
  kind: string,
  id: string,
  wallet: string,
  value: T,
) {
  const changed = await rawCreate(kind, id, wallet, value);
  if (changed) await track(kind, id, wallet, undefined, value);
  return changed;
}
export async function replace<T>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
  after: T,
) {
  const changed = await rawReplace(kind, id, wallet, before, after);
  if (changed) await track(kind, id, wallet, before, after);
  return changed;
}
export async function replacePair<T, U>(
  first: RecordReplacement<T>,
  second: RecordReplacement<U>,
) {
  const changed = await rawReplacePair(first, second);
  if (changed)
    for (const r of [first, second])
      await track(r.kind, r.id, r.wallet, r.before, r.after);
  return changed;
}
export async function replaceAndCreateRecord<T, U>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
  after: T,
  newKind: string,
  newId: string,
  value: U,
) {
  const changed = await rawReplaceAndCreateRecord(
    kind,
    id,
    wallet,
    before,
    after,
    newKind,
    newId,
    value,
  );
  if (changed) {
    await track(kind, id, wallet, before, after);
    await track(newKind, newId, wallet, undefined, value);
  }
  return changed;
}
const INSERT = `INSERT INTO records(kind,id,wallet,payload,updated_at,${OPERATION_COLUMNS}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`;
const insertArgs = (
  kind: string,
  id: string,
  wallet: string,
  value: unknown,
  at: string,
) => [
  kind,
  id,
  wallet,
  JSON.stringify(value),
  at,
  ...operationColumns(kind, value),
];
// Compare-and-swap on the exact previous payload; also refreshes the columns.
const UPDATE =
  "UPDATE records SET payload=$1,updated_at=$2,op_status=$3,op_position=$4,op_network=$5,op_live=$6 WHERE kind=$7 AND id=$8 AND wallet=$9 AND payload=$10 RETURNING id";
const updateArgs = (record: RecordReplacement<unknown>, at: string) => [
  JSON.stringify(record.after),
  at,
  ...operationColumns(record.kind, record.after),
  record.kind,
  record.id,
  record.wallet,
  JSON.stringify(record.before),
];
async function rawPut<T>(kind: string, id: string, wallet: string, value: T) {
  await (
    await db()
  ).query(
    `${INSERT} ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,op_status=excluded.op_status,op_position=excluded.op_position,op_network=excluded.op_network,op_live=excluded.op_live`,
    insertArgs(kind, id, wallet, value, new Date().toISOString()),
  );
}
export async function get<T>(
  kind: string,
  id: string,
  wallet?: string,
): Promise<T | null> {
  const rows = await (
    await db()
  ).query(
    wallet
      ? "SELECT * FROM records WHERE kind=$1 AND id=$2 AND wallet=$3"
      : "SELECT * FROM records WHERE kind=$1 AND id=$2",
    wallet ? [kind, id, wallet] : [kind, id],
  );
  return rows.length ? (JSON.parse(rows[0].payload) as T) : null;
}
// Insert-only ownership reservation: concurrent requests cannot overwrite a rule.
async function rawCreate<T>(
  kind: string,
  id: string,
  wallet: string,
  value: T,
): Promise<boolean> {
  const rows = await (
    await db()
  ).query(
    `${INSERT} ON CONFLICT(kind,id) DO NOTHING RETURNING id`,
    insertArgs(kind, id, wallet, value, new Date().toISOString()),
  );
  return rows.length === 1;
}
export async function list<T>(kind: string, wallet?: string): Promise<T[]> {
  const rows = await (
    await db()
  ).query(
    wallet
      ? "SELECT * FROM records WHERE kind=$1 AND wallet=$2 ORDER BY updated_at DESC"
      : "SELECT * FROM records WHERE kind=$1 ORDER BY updated_at DESC",
    wallet ? [kind, wallet] : [kind],
  );
  return rows.map((r) => JSON.parse(r.payload) as T);
}
/** The records of a kind with their ids, each payload as stored and
 * unparsed beyond JSON (`value` is null when even that fails): for a caller
 * that must be able to drop a record it cannot read. */
export async function entries(
  kind: string,
  wallet: string,
): Promise<{ id: string; value: unknown }[]> {
  const rows = (await (
    await db()
  ).query(
    "SELECT id, payload FROM records WHERE kind=$1 AND wallet=$2 ORDER BY updated_at DESC",
    [kind, wallet],
  )) as unknown as { id: string; payload: string }[];
  return rows.map((row) => {
    try {
      return { id: row.id, value: JSON.parse(row.payload) as unknown };
    } catch (error) {
      logSwallowed("store:entries", error);
      return { id: row.id, value: null };
    }
  });
}
/** Read only live signatures/unverified completions: the materialized live
 * flag and its partial index hold just those rows, so neither settled history
 * nor terminal failures/cancellations are scanned or decoded. */
export async function observationOperations(): Promise<Operation[]> {
  const rows = await (
    await db()
  ).query(
    "SELECT payload FROM records WHERE kind='operation' AND op_live=1 ORDER BY updated_at ASC",
    [],
  );
  return rows.map((r) => JSON.parse(r.payload) as Operation);
}
/** One wallet's operations written at or after `since` (an ISO stamp), read
 * through the (kind,wallet,updated_at) index: what changed, never the
 * settled history. */
export async function operationsUpdatedSince(
  wallet: string,
  since: string,
): Promise<Operation[]> {
  const rows = await (
    await db()
  ).query(
    "SELECT payload FROM records WHERE kind='operation' AND wallet=$1 AND updated_at >= $2",
    [wallet, since],
  );
  return rows.map((r) => JSON.parse(r.payload) as Operation);
}
/** Operations of these positions only (newest first, like list()). */
export async function operationsForPositions(
  wallet: string,
  positions: string[],
): Promise<Operation[]> {
  const wanted = [...new Set(positions)];
  if (!wanted.length) return [];
  // Sorted here: an ORDER BY would steer SQLite to the wallet-wide index.
  const rows = (await (
    await db()
  ).query(
    `SELECT payload, updated_at FROM records WHERE kind='operation' AND wallet=$1 AND op_position IN (${wanted.map((_, i) => `$${i + 2}`).join(",")})`,
    [wallet, ...wanted],
  )) as unknown as { payload: string; updated_at: string }[];
  return rows
    .sort((a, b) =>
      a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
    )
    .map((r) => JSON.parse(r.payload) as Operation);
}
/** The Zap Out conversions of one operation (details.zapParentId), newest
 * first. Their ids are `${parent}:zap:<mint>:<n>` (zap-out.ts): only those
 * rows are decoded, never the wallet's whole history. */
export async function zapChildOperations(
  wallet: string,
  parentId: string,
): Promise<Operation[]> {
  const prefix = `${parentId.replace(/[\\%_]/g, "\\$&")}:zap:%`;
  const rows = (await (
    await db()
  ).query(
    "SELECT payload, updated_at FROM records WHERE kind='operation' AND wallet=$1 AND id LIKE $2 ESCAPE '\\'",
    [wallet, prefix],
  )) as unknown as { payload: string; updated_at: string }[];
  return rows
    .sort((a, b) =>
      a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
    )
    .map((r) => JSON.parse(r.payload) as Operation)
    .filter((op) => op.details?.zapParentId === parentId);
}
/** Write stamps of every operation (all wallets), without payloads. */
export async function operationStamps() {
  const rows = (await (
    await db()
  ).query(
    "SELECT id, updated_at FROM records WHERE kind='operation'",
    [],
  )) as unknown as { id: string; updated_at: string }[];
  return rows.map((row) => ({ id: row.id, updatedAt: row.updated_at }));
}
/** Operations by id (any wallet), in no particular order. */
export async function operationsById(ids: string[]): Promise<Operation[]> {
  const result: Operation[] = [];
  const wanted = [...new Set(ids)];
  for (let offset = 0; offset < wanted.length; offset += 200) {
    const batch = wanted.slice(offset, offset + 200);
    const rows = await (
      await db()
    ).query(
      `SELECT payload FROM records WHERE kind='operation' AND id IN (${batch.map((_, i) => `$${i + 1}`).join(",")})`,
      batch,
    );
    for (const row of rows) result.push(JSON.parse(row.payload) as Operation);
  }
  return result;
}
/** Identity and write stamp of every operation of a wallet, without payloads. */
export async function operationVersions(wallet: string) {
  const rows = (await (
    await db()
  ).query(
    "SELECT id, updated_at FROM records WHERE kind='operation' AND wallet=$1 ORDER BY id",
    [wallet],
  )) as unknown as { id: string; updated_at: string }[];
  return rows.map((row) => ({ id: row.id, updatedAt: row.updated_at }));
}
export async function remove(kind: string, id: string) {
  noteConfigRemoved(kind, id);
  await (
    await db()
  ).query("DELETE FROM records WHERE kind=$1 AND id=$2", [kind, id]);
}
/** Delete a record only if it still holds exactly `before` (compare-and-delete):
 * a concurrent update makes the removal fail instead of losing that change. */
export async function removeExact<T>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
): Promise<boolean> {
  const rows = await (
    await db()
  ).query(
    "DELETE FROM records WHERE kind=$1 AND id=$2 AND wallet=$3 AND payload=$4 RETURNING id",
    [kind, id, wallet, JSON.stringify(before)],
  );
  return rows.length === 1;
}
export async function removeWalletRecords(kind: string, wallet: string) {
  await (
    await db()
  ).query("DELETE FROM records WHERE kind=$1 AND wallet=$2", [kind, wallet]);
}
// A worker and an API request must not overwrite each other's operation state.
async function rawReplace<T>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
  after: T,
): Promise<boolean> {
  const rows = await (
    await db()
  ).query(
    UPDATE,
    updateArgs({ kind, id, wallet, before, after }, new Date().toISOString()),
  );
  return rows.length === 1;
}

// Retire a reviewed plan and publish its replacement together. Neither a crash
// nor two concurrent requotes may leave two executable reviews for the same
// source plan. A duplicate replacement ID rolls back the retirement as well.
export async function replaceAndCreate<T>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
  after: T,
  newId: string,
  value: T,
): Promise<boolean> {
  return replaceAndCreateRecord(
    kind,
    id,
    wallet,
    before,
    after,
    kind,
    newId,
    value,
  );
}

export type RecordReplacement<T> = {
  kind: string;
  id: string;
  wallet: string;
  before: T;
  after: T;
};

// Transfer execution ownership only if both the rule and its operation are
// unchanged. A concurrent resume must leave both records untouched.
async function rawReplacePair<T, U>(
  first: RecordReplacement<T>,
  second: RecordReplacement<U>,
): Promise<boolean> {
  if (first.kind === second.kind && first.id === second.id)
    throw new Error("A alteração exige dois registros diferentes.");
  if (first.wallet !== second.wallet)
    throw new Error("Os registros precisam pertencer à mesma carteira.");
  await db();
  const at = new Date().toISOString();
  const update = UPDATE;
  const args = (record: RecordReplacement<unknown>) => updateArgs(record, at);
  const sqlite = state.terminalSqlite!;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const statement = sqlite.prepare(update.replace(/\$\d+/g, "?"));
    for (const record of [first, second]) {
      if (!statement.all(...args(record)).length) {
        sqlite.exec("ROLLBACK");
        return false;
      }
    }
    sqlite.exec("COMMIT");
    return true;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

// Commit a rule transition and its executable operation in one transaction.
async function rawReplaceAndCreateRecord<T, U>(
  kind: string,
  id: string,
  wallet: string,
  before: T,
  after: T,
  newKind: string,
  newId: string,
  value: U,
): Promise<boolean> {
  if (newKind === kind && newId === id)
    throw new Error("A revisão precisa de um novo identificador.");
  await db();
  const at = new Date().toISOString();
  const changeArgs = updateArgs({ kind, id, wallet, before, after }, at);
  const createArgs = insertArgs(newKind, newId, wallet, value, at);
  const update = UPDATE;
  const insert = INSERT;
  const sqlite = state.terminalSqlite!;
  // No await inside the SQLite transaction: other local requests cannot enter
  // this connection before both writes are committed or rolled back.
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const changed = sqlite
      .prepare(update.replace(/\$\d+/g, "?"))
      .all(...changeArgs);
    if (!changed.length) {
      sqlite.exec("ROLLBACK");
      return false;
    }
    sqlite.prepare(insert.replace(/\$\d+/g, "?")).run(...createArgs);
    sqlite.exec("COMMIT");
    return true;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}
