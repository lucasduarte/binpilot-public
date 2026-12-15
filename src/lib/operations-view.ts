import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Operation } from "./types";
import { enrichClosedOperations, enrichedCloses } from "./position-pnl";
import { enrichCycleOperations } from "./cycle-pnl";
import { redactSecrets } from "./http-errors";

/** How long a closed position's enriched PnL is served as current while none
 * of the operations it is computed from changed: long once its closed and
 * cycle results are final ("ready"), short while one still waits for
 * history, events or a chain proof (it may complete without any operation
 * being written). Past that time it is still served at once and computed
 * again in the background: the next poll has the new one. */
export const OPERATIONS_VIEW_READY_MS = 10 * 60_000;
export const OPERATIONS_VIEW_PENDING_MS = 60_000;
/** Wallets whose closes are kept (the vault's one in practice). */
const WALLETS = 8;
/** A background refresh that keeps failing is logged at most this often. */
const FAILURE_LOG_MS = 10 * 60_000;

type Entry = {
  key: string;
  at: number;
  settled: boolean;
  operation: Operation;
};

export type OperationsViewPersist = {
  load: (wallet: string) => [string, Entry][] | undefined;
  save: (wallet: string, entries: [string, Entry][]) => void;
};

const validEntry = (value: unknown): value is [string, Entry] => {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [id, entry] = value as [unknown, Partial<Entry> | null];
  return (
    typeof id === "string" &&
    !!entry &&
    typeof entry.key === "string" &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at) &&
    typeof entry.settled === "boolean" &&
    !!entry.operation &&
    (entry.operation as { id?: unknown }).id === id
  );
};

/** The file behind OperationsViewPersist: one JSON with every wallet's
 * closes, replaced whole (temporary file, then rename). A missing, broken
 * or foreign file is no closes; a failed write is only a slower next start. */
export function operationsViewFile(
  /** Read when first used (the data directory is an environment setting). */
  file: () => string,
): OperationsViewPersist {
  type Saved = { version: 1; wallets: Record<string, [string, Entry][]> };
  let saved: Saved | undefined;
  /** The file's closes; undefined when it exists and could not be read now
   * (held by another program): nothing is served from it and nothing is
   * written over it this time. */
  const read = (): Saved | undefined => {
    if (saved) return saved;
    let text: string | undefined;
    try {
      text = readFileSync(file(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return undefined;
    }
    const next: Saved = { version: 1, wallets: {} };
    try {
      const raw = (text ? JSON.parse(text) : {}) as Partial<Saved>;
      if (raw.version === 1 && raw.wallets && typeof raw.wallets === "object")
        for (const [wallet, entries] of Object.entries(raw.wallets))
          if (Array.isArray(entries))
            next.wallets[wallet] = entries.filter(validEntry);
    } catch {
      /* broken: nothing kept, replaced at the next write */
    }
    return (saved = next);
  };
  return {
    load: (wallet) => read()?.wallets[wallet],
    save: (wallet, entries) => {
      const all = read();
      if (!all) return;
      const path = file();
      delete all.wallets[wallet];
      all.wallets[wallet] = entries;
      const wallets = Object.keys(all.wallets);
      while (wallets.length > WALLETS) delete all.wallets[wallets.shift()!];
      try {
        mkdirSync(dirname(path), { recursive: true });
        const temporary = `${path}.tmp`;
        writeFileSync(temporary, JSON.stringify(all));
        renameSync(temporary, path);
      } catch {
        /* the list still works from memory */
      }
    },
  };
}

/** Both PnL the enrichment attached to the close are final. */
const settled = (op: Operation) =>
  (!op.closedPnl || op.closedPnl.status === "ready") &&
  (!op.cyclePnl || op.cyclePnl.status === "ready");

/** The listed operations a close's closed and cycle PnL are computed from,
 * in list order: every operation of its position (the opening, additions,
 * removals, claims, reshapes and follow moves the flow reconciliation and
 * cyclePnl read, and the close itself) and the Zap Out conversions of any of
 * them (details.zapParentId). enrichClosedOperations and
 * enrichCycleOperations read no other operation of the list; they also match
 * the wallet, the network and the pool, so this is a superset. */
export function closeDependencies(close: Operation, operations: Operation[]) {
  const position = close.input.position;
  const parents = new Set(
    operations
      .filter((op) => op.input.position === position)
      .map((op) => op.id),
  );
  return operations.filter(
    (op) =>
      op.input.position === position ||
      (typeof op.details?.zapParentId === "string" &&
        parents.has(op.details.zapParentId)),
  );
}

/** The closed positions' and cycles' PnL of `targets` (closes of the list),
 * computed over the wallet's whole list; `targets` defaults to the whole
 * list, as one full enrichment. */
export async function enrichOperationsPnl(
  wallet: string,
  operations: Operation[],
  targets = operations,
): Promise<Operation[]> {
  const closed = await enrichClosedOperations(wallet, operations, targets);
  // cyclePnl reads no closedPnl: the listed records are its ledger.
  return enrichCycleOperations(wallet, operations, closed);
}

/** The panel's list of operations (GET /operations), enriched with the PnL of
 * the closed positions and their cycles. The panel asks for it every ~30 s,
 * and that enrichment reads position histories, indexed events and chain
 * proofs for up to 20 closes: 8-10 s with 271 operations. Each close's result
 * is kept per wallet and computed again only when one of the operations it
 * depends on (closeDependencies) differs from the ones it was computed from,
 * or its time is up: a write to any other operation (an in-flight one, a
 * recovery tick) recomputes nothing. The key is a digest of the listed
 * payloads themselves, never of a second read of the store: a write landing
 * between the list and that read (or two writes in the same ms) would key the
 * old payload with the new state and serve it as current. Only the closes the
 * enrichment looks at are kept: one that leaves them is forgotten. */
export function createOperationsView(
  deps: {
    now?: () => number;
    warn?: (message: string) => void;
    /** Absent: the closes are kept in memory only. */
    persist?: OperationsViewPersist;
  } = {},
) {
  const views = new Map<string, Map<string, Entry>>();
  /** The wallet's closes read back from the disk, once. */
  const hydrate = (wallet: string) => {
    let loaded: [string, Entry][] | undefined;
    try {
      loaded = deps.persist?.load(wallet);
    } catch {
      loaded = undefined;
    }
    return new Map<string, Entry>(loaded ?? []);
  };
  const persist = (wallet: string, entries: Map<string, Entry>) => {
    try {
      deps.persist?.save(wallet, [...entries]);
    } catch {
      /* memory only this time */
    }
  };
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  let warnedAt = -Infinity;
  /** The background refresh of each wallet's closes past their time: one at
   * a time; a close that comes due meanwhile waits for the next poll. */
  const refreshing = new Map<string, Promise<void>>();
  return {
    async read(
      wallet: string,
      operations: Operation[],
      /** Returns `targets` (closes of `operations`) enriched, computed over
       * all of `operations` (enrichOperationsPnl). */
      enrich: (
        operations: Operation[],
        targets: Operation[],
      ) => Promise<Operation[]>,
    ): Promise<{
      operations: Operation[];
      /** No close was computed again before answering. */
      kept: boolean;
      recomputed: number;
      cached: number;
      /** Closes past their time, served as kept and now computed again in
       * the background (counted in `cached`; none while one runs). */
      refreshing: number;
    }> {
      const closes = enrichedCloses(wallet, operations);
      // Exactly the data the enrichment is given, read before it runs (it
      // may annotate the records it receives).
      const payloads = new Map<Operation, string>();
      const keyOf = (close: Operation) => {
        const hash = createHash("sha256");
        for (const op of closeDependencies(close, operations)) {
          let payload = payloads.get(op);
          if (payload === undefined)
            payloads.set(op, (payload = JSON.stringify(op)));
          hash.update(`${op.id}\n${payload.length}\n`).update(payload);
        }
        return hash.digest("hex");
      };
      const keys = new Map(closes.map((op) => [op, keyOf(op)]));
      const entries = views.get(wallet) ?? hydrate(wallet);
      views.delete(wallet);
      views.set(wallet, entries);
      while (views.size > WALLETS) views.delete(views.keys().next().value!);
      // What is served for each close, settled before any await: a poll
      // running meanwhile may replace an entry with one of other payloads.
      const served = new Map<Operation, Operation>();
      // Never computed, or an operation it depends on changed: computed
      // before answering (its data is not the one kept).
      const stale: Operation[] = [];
      // The same data, its time up: served as kept, computed again after.
      const due = new Map<Operation, Entry>();
      const at = now();
      for (const op of closes) {
        const entry = entries.get(op.id);
        if (!entry || entry.key !== keys.get(op)) {
          stale.push(op);
          continue;
        }
        served.set(op, entry.operation);
        if (
          at - entry.at >=
          (entry.settled
            ? OPERATIONS_VIEW_READY_MS
            : OPERATIONS_VIEW_PENDING_MS)
        )
          due.set(op, entry);
      }
      const refresh =
        due.size && !refreshing.has(wallet) ? [...due.keys()] : [];
      if (refresh.length) {
        const job = (async () => {
          let fresh: Map<string, Operation> | undefined;
          try {
            fresh = new Map(
              (await enrich(operations, refresh)).map((op) => [op.id, op]),
            );
          } catch (error) {
            // Kept as they were; tried again only after their time again.
            if (now() - warnedAt >= FAILURE_LOG_MS) {
              warnedAt = now();
              try {
                warn(
                  `[terminal] PnL de ${refresh.length} fechamento(s) não recalculado em segundo plano: ${redactSecrets(error instanceof Error ? error.message : String(error))}. A lista segue com o último valor.`,
                );
              } catch {
                /* the log never stops the backoff below */
              }
            }
          }
          const done = now();
          for (const op of refresh) {
            const current = entries.get(op.id);
            if (!current) continue;
            // Keep any fresher result computed while this request ran.
            if (current !== due.get(op)) continue;
            const enriched = fresh?.get(op.id);
            entries.set(
              op.id,
              enriched
                ? {
                    key: current.key,
                    at: done,
                    settled: settled(enriched),
                    operation: enriched,
                  }
                : { ...current, at: done },
            );
          }
          if (views.get(wallet) === entries) persist(wallet, entries);
        })()
          // Never reaches a poll.
          .catch(() => {})
          .finally(() => refreshing.delete(wallet));
        refreshing.set(wallet, job);
      }
      // An entry was set or forgotten: only then is the file written.
      let changed = false;
      if (stale.length) {
        const fresh = new Map(
          (await enrich(operations, stale)).map((op) => [op.id, op]),
        );
        const done = now();
        for (const op of stale) {
          const enriched = fresh.get(op.id);
          if (!enriched) continue;
          changed = true;
          served.set(op, enriched);
          entries.set(op.id, {
            key: keys.get(op)!,
            at: done,
            settled: settled(enriched),
            operation: enriched,
          });
        }
      }
      const listed = new Set(closes.map((op) => op.id));
      let forgot = false;
      for (const id of entries.keys())
        if (!listed.has(id)) forgot = entries.delete(id) || forgot;
      if (changed || forgot) persist(wallet, entries);
      return {
        operations: operations.map((op) => served.get(op) ?? op),
        kept: !stale.length,
        recomputed: stale.length,
        cached: closes.length - stale.length,
        refreshing: refresh.length,
      };
    },
    /** Tests only: the background refreshes under way have ended. */
    async idle() {
      await Promise.all(refreshing.values());
    },
    /** Tests only: the closes kept for a wallet. */
    size(wallet: string) {
      return views.get(wallet)?.size ?? 0;
    },
    /** Tests only. */
    clear() {
      views.clear();
    },
  };
}
