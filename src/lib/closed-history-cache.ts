import { createHash } from "node:crypto";
import { get, put } from "./store";
import { logSwallowed } from "./diagnostic-log";

export interface HistoryPage<Row> {
  rows: Row[];
  hasNext: boolean;
  identity: string;
  totalCount?: number;
}
interface Archive {
  version: 1;
  pages: unknown[];
  head: string;
  startedAt: number;
  completedAt?: number;
  newestBoundary?: number;
}
interface ArchiveStore {
  read(key: string, wallet: string): Promise<unknown>;
  write(key: string, wallet: string, value: Archive): Promise<void>;
}
interface HistorySnapshot<Row> {
  rows: Row[];
  identity: string;
}
const persistence: ArchiveStore = {
  read: (key, wallet) => get("closed-history", key, wallet),
  write: (key, wallet, value) => put("closed-history", key, wallet, value),
};
export const historyFingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Include the provider, network and wallet in the scope supplied by the caller.
// Only hashes reach storage: a custom provider URL may contain credentials.
export class ClosedHistoryArchive<Row> {
  private readonly pending = new Map<string, Promise<HistorySnapshot<Row>>>();
  constructor(
    private readonly parse: (raw: unknown) => HistoryPage<Row>,
    private readonly id: (row: Row) => string,
    private readonly closedAt: (row: Row) => number | undefined,
    private readonly store = persistence,
    private readonly now = Date.now,
    private readonly pageBudget = 4,
    private readonly ttlMs = 60000,
  ) {}

  async load(
    scope: unknown,
    wallet: string,
    read: (page: number) => Promise<unknown>,
  ): Promise<HistorySnapshot<Row>> {
    const key = historyFingerprint([scope, wallet]);
    let request = this.pending.get(key);
    if (!request) {
      request = this.read(key, wallet, read);
      this.pending.set(key, request);
    }
    try {
      return structuredClone(await request);
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  private collect(pages: unknown[]) {
    if (!pages.length || pages.length > 100) throw new Error("Invalid pages");
    const rows = new Map<string, Row>();
    const first = this.parse(pages[0]);
    pages.forEach((raw, index) => {
      const page = this.parse(raw);
      if (
        page.identity !== first.identity ||
        page.totalCount !== first.totalCount ||
        (index < pages.length - 1 && !page.hasNext) ||
        (page.hasNext && !page.rows.length)
      )
        throw new Error("Historical pages changed");
      for (const row of page.rows) {
        // Pagination drift must not silently hide a missing position.
        if (rows.has(this.id(row))) throw new Error("Duplicate historical row");
        rows.set(this.id(row), row);
      }
    });
    const complete = !this.parse(pages.at(-1)).hasNext;
    if (
      complete &&
      first.totalCount !== undefined &&
      rows.size !== first.totalCount
    )
      throw new Error("Incomplete historical count");
    return { rows: [...rows.values()], complete, identity: first.identity };
  }

  private async read(
    key: string,
    wallet: string,
    read: (page: number) => Promise<unknown>,
  ) {
    const now = this.now();
    let saved: Archive | undefined;
    try {
      const raw = (await this.store.read(key, wallet)) as Archive | null;
      if (
        raw?.version === 1 &&
        Array.isArray(raw.pages) &&
        Number.isFinite(raw.startedAt) &&
        raw.startedAt <= now &&
        typeof raw.head === "string" &&
        raw.head === historyFingerprint(raw.pages[0])
      ) {
        const checked = this.collect(raw.pages);
        if (
          checked.complete &&
          raw.completedAt !== undefined &&
          raw.completedAt <= now &&
          now - raw.completedAt < this.ttlMs
        )
          return { rows: checked.rows, identity: checked.identity };
        // A staged scan has a bounded lifetime; a completed, expired snapshot
        // is never mixed into a fresh PnL basis.
        if (!checked.complete && now - raw.startedAt < 60 * 60_000) saved = raw;
      }
    } catch (error) {
      logSwallowed("closed-history-cache:read#1", error);
      // Corrupt/unavailable cache cannot authorize an incomplete result.
    }
    const first = await read(1);
    this.parse(first);
    const head = historyFingerprint(first);
    const archive: Archive =
      saved?.head === head
        ? { ...saved, pages: [...saved.pages] }
        : { version: 1, pages: [first], head, startedAt: now };
    let result = this.collect(archive.pages);
    await this.store.write(key, wallet, archive).catch((error) => {
      logSwallowed("closed-history-cache:read#2", error);
    });
    let reads = 1;
    while (
      !result.complete &&
      reads < this.pageBudget &&
      archive.pages.length < 100
    ) {
      const next = await read(archive.pages.length + 1);
      const pages = [...archive.pages, next];
      result = this.collect(pages);
      archive.pages = pages;
      await this.store.write(key, wallet, archive).catch((error) => {
        logSwallowed("closed-history-cache:read#3", error);
      });
      reads++;
    }
    // Offset pages have no snapshot cursor. Recheck the head before publishing
    // a multi-page result; an insertion/removal during the scan restarts it.
    if (result.complete && archive.pages.length > 1) {
      if (historyFingerprint(await read(1)) !== head)
        throw new Error(
          "O histórico mudou durante a paginação. Atualize novamente.",
        );
    }
    archive.newestBoundary = result.rows.reduce<number | undefined>(
      (latest, row) => {
        const time = this.closedAt(row);
        return time === undefined ? latest : Math.max(latest ?? 0, time);
      },
      undefined,
    );
    if (result.complete) archive.completedAt = this.now();
    await this.store.write(key, wallet, archive).catch((error) => {
      logSwallowed("closed-history-cache:read#4", error);
    });
    if (!result.complete)
      throw new Error(
        "Histórico em atualização. As páginas completas foram guardadas para a próxima consulta.",
      );
    return { rows: result.rows, identity: result.identity };
  }
}
