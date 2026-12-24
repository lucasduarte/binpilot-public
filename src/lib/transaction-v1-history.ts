import type { DatabaseSync } from "node:sqlite";
import { storeDatabase } from "./store";
import { decisionLabels, type V1Record } from "./transaction-comparison";
import { safeV1Code } from "./transaction-v1-error";

// Like the history outbox, this is an additive, private table in terminal.db.
// No store schema bump, no record-change hooks and no export to the outbox.
const initialized = new WeakSet<DatabaseSync>();
let failedWrites = 0;
let retries = 0;
export const v1StorageStatus = () => ({ failedWrites });
export const v1WritePending = () => retries > 0;

const extraColumns = {
  code: "TEXT",
  previewSteps: "INTEGER",
  planFee: "INTEGER",
  previewFee: "INTEGER",
  selected: "INTEGER",
  partial: "INTEGER",
  planId: "TEXT",
  decisionReason: "TEXT",
};
function safePlanId(id: unknown) {
  return typeof id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
      id,
    )
    ? id
    : undefined;
}
function safeDecision(value: unknown) {
  return typeof value === "string" && Object.hasOwn(decisionLabels, value)
    ? value
    : undefined;
}
export const v1Fields = `id, at, action, pair, mode, outcome, reason, steps, planBytes,
  previewBytes, planUnits, previewUnits, elapsedMs, accounts, engine, ${Object.keys(extraColumns).join(", ")}`;

// Only public fields selected by v1Fields are decoded here. Preserve nulls
// as missing fields, particularly the difference between false and unknown.
export function decodeV1Record(row: Record<string, unknown>): V1Record {
  const fields: Record<string, unknown> = {
    ...row,
    code: safeV1Code(row.code),
    planId: safePlanId(row.planId),
    decisionReason: safeDecision(row.decisionReason),
  };
  for (const name of Object.keys(fields)) {
    if (fields[name] == null) delete fields[name];
    else if (name === "selected" || name === "partial")
      fields[name] = fields[name] === 1;
  }
  return fields as V1Record;
}

function ensure(db: DatabaseSync) {
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS transaction_v1_history (
        id TEXT PRIMARY KEY, wallet TEXT NOT NULL, network TEXT NOT NULL,
        at INTEGER NOT NULL, action TEXT NOT NULL, pair TEXT NOT NULL,
        mode TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
        steps INTEGER NOT NULL, planBytes INTEGER NOT NULL, previewBytes INTEGER,
        planUnits INTEGER, previewUnits INTEGER, elapsedMs INTEGER,
        accounts INTEGER, engine TEXT,
        ${Object.entries(extraColumns)
          .map(([key, type]) => key + " " + type)
          .join(", ")}
      ) STRICT;
      CREATE INDEX IF NOT EXISTS v1_period ON transaction_v1_history(wallet, network, at DESC, id DESC);
    `);
    // An older release can keep reading and writing its original columns.
    // Recheck on every new connection so interrupted upgrades can resume.
    const existing = new Set(
      db
        .prepare("PRAGMA table_info(transaction_v1_history)")
        .all()
        .map((r) => r.name),
    );
    for (const [name, type] of Object.entries(extraColumns))
      if (!existing.has(name))
        db.exec(
          `ALTER TABLE transaction_v1_history ADD COLUMN ${name} ${type}`,
        );
    initialized.add(db);
  }
  return db;
}

// Diagnostics never get the five-second busy wait allowed for critical writes.
// This is entirely synchronous. Restore the original timeout before yielding.
export function withV1Database<T>(work: (db: DatabaseSync) => T) {
  const db = storeDatabase();
  const { timeout } = db.prepare("PRAGMA busy_timeout").get() as {
    timeout: number;
  };
  db.exec("PRAGMA busy_timeout=0");
  try {
    return work(ensure(db));
  } finally {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
  }
}

/** No serialization of the original transaction, simulator input or error.
 * Contention with another SQLite writer is retried outside the engine loop. */
export function writeV1Record(wallet: string, network: string, r: V1Record) {
  function save(attempt: number) {
    if (attempt > 0) retries--;
    try {
      withV1Database((db) =>
        db
          .prepare(
            `
        INSERT INTO transaction_v1_history
          (wallet, network, ${v1Fields})
        VALUES (${Array(v1Fields.split(",").length + 2)
          .fill("?")
          .join(",")}) ON CONFLICT(id) DO NOTHING
      `,
          )
          .run(
            wallet,
            network,
            r.id,
            r.at,
            r.action,
            r.pair,
            r.mode,
            r.outcome,
            r.reason ?? null,
            r.steps,
            r.planBytes,
            r.previewBytes ?? null,
            r.planUnits ?? null,
            r.previewUnits ?? null,
            r.elapsedMs ?? null,
            r.accounts ?? null,
            r.engine ?? null,
            safeV1Code(r.code) ?? null,
            r.previewSteps ?? null,
            r.planFee ?? null,
            r.previewFee ?? null,
            r.selected == null ? null : Number(r.selected),
            r.partial == null ? null : Number(r.partial),
            safePlanId(r.planId) ?? null,
            safeDecision(r.decisionReason) ?? null,
          ),
      );
    } catch (error) {
      if ((error as { errcode?: number })?.errcode === 5 && attempt < 3) {
        retries++;
        setTimeout(save, 100 * 4 ** attempt, attempt + 1).unref();
        return;
      }
      failedWrites++;
    }
  }
  save(0);
}

export function readV1History(
  wallet: string,
  network: string,
  since: number,
  until = Date.now(),
): V1Record[] {
  return withV1Database((db) => {
    const rows = db
      .prepare(
        `
      SELECT ${v1Fields}
      FROM transaction_v1_history
      WHERE wallet=? AND network=? AND at BETWEEN ? AND ?
      ORDER BY at DESC, id DESC
    `,
      )
      .all(wallet, network, since, until);
    return rows.map(decodeV1Record);
  });
}
