import { openingMarkFromOperation, type OpeningMark } from "./position-opening";
import type { Operation } from "./types";

/** `GET position-openings?positions=a,b`: the opening mark of positions that
 * are NOT an Auto Grid dual's (the dual rule carries its own), read from the
 * opening operations the bot saved. Read-only: nothing here touches the
 * network, signs or writes. The operations are found by the position address
 * they carry (`details.position`, and `input.position` where the dual sets it)
 * in the wallet's saved operations, in small slices that give the engine's
 * loop back between them, and the answer is remembered: a mark is final once
 * found (an opening never changes) and a miss is looked for again only after
 * `MISS_MS`. A position with no record (opened outside the bot) has no mark. */

export const OPENING_MISS_MS = 30 * 60_000;
const CACHE_MAX = 2000;
/** Operations decoded per slice. */
export const OPENING_SLICE = 150;
const MAX_POSITIONS = 60;

export type OpeningMarks = Record<string, OpeningMark | null>;

export type OpeningReadDeps = {
  now: () => number;
  /** The row ids of the wallet's operations (cheap: an index read). */
  ids: (wallet: string) => Promise<number[]>;
  /** The payloads of these rows that are opening operations and mention one
   * of the addresses (a plain text test, no JSON decoding of the others). */
  slice: (
    wallet: string,
    rows: number[],
    positions: string[],
  ) => Promise<Operation[]>;
  /** Let the event loop run between two slices. */
  yieldLoop: () => Promise<void>;
};

type Entry = { mark: OpeningMark | null; at: number };
const caches = new WeakMap<object, Map<string, Entry>>();
const sharedKey = {};

const isAddress = (v: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);

/** The marks of these positions. `network` keeps a record of another network
 * out (the position addresses are unique, this is only the guard). */
export async function readOpeningMarks(
  deps: OpeningReadDeps,
  wallet: string,
  network: string,
  positions: string[],
  cacheKey: object = sharedKey,
): Promise<OpeningMarks> {
  const wanted = [...new Set(positions)]
    .filter(isAddress)
    .slice(0, MAX_POSITIONS);
  let cache = caches.get(cacheKey);
  if (!cache) caches.set(cacheKey, (cache = new Map()));
  const now = deps.now();
  const out: OpeningMarks = {};
  const missing: string[] = [];
  for (const position of wanted) {
    const hit = cache.get(`${wallet}:${position}`);
    if (hit && (hit.mark || now - hit.at < OPENING_MISS_MS))
      out[position] = hit.mark;
    else missing.push(position);
  }
  if (!missing.length) return out;
  const found = new Map<string, Operation[]>();
  const rows = await deps.ids(wallet);
  for (let at = 0; at < rows.length; at += OPENING_SLICE) {
    const ops = await deps.slice(
      wallet,
      rows.slice(at, at + OPENING_SLICE),
      missing,
    );
    for (const op of ops) {
      if (op.network !== network || op.input?.action !== "open") continue;
      for (const position of missing) {
        if (op.details?.position === position || op.input.position === position)
          found.set(position, [...(found.get(position) ?? []), op]);
      }
    }
    if (at + OPENING_SLICE < rows.length) await deps.yieldLoop();
  }
  if (cache.size > CACHE_MAX) cache.clear();
  for (const position of missing) {
    // The first send of the position: the earliest opening that landed.
    const mark = (found.get(position) ?? [])
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((op) => openingMarkFromOperation(op))
      .find((m): m is OpeningMark => !!m);
    cache.set(`${wallet}:${position}`, { mark: mark ?? null, at: now });
    out[position] = mark ?? null;
  }
  return out;
}

/** The real reading: the store's SQLite, `kind = 'operation'`. */
export async function engineOpeningMarks(
  wallet: string,
  network: string,
  positions: string[],
): Promise<OpeningMarks> {
  const { storeDatabase } = await import("./store");
  const sqlite = () => storeDatabase();
  const deps: OpeningReadDeps = {
    now: () => Date.now(),
    ids: async (owner) =>
      (
        sqlite()
          .prepare(
            "SELECT rowid AS r FROM records WHERE kind='operation' AND wallet=?",
          )
          .all(owner) as { r: number | bigint }[]
      ).map((row) => Number(row.r)),
    slice: async (owner, rows, addresses) => {
      if (!rows.length) return [];
      const marks = rows.map(() => "?").join(",");
      const any = addresses.map(() => "instr(payload, ?) > 0").join(" OR ");
      const found = sqlite()
        .prepare(
          `SELECT payload FROM records WHERE kind='operation' AND wallet=? AND rowid IN (${marks}) AND instr(payload, '"action":"open"') > 0 AND (${any})`,
        )
        .all(owner, ...rows, ...addresses) as { payload: string }[];
      return found.flatMap((row) => {
        try {
          return [JSON.parse(row.payload) as Operation];
        } catch {
          return [];
        }
      });
    },
    yieldLoop: () => new Promise((resolve) => setImmediate(resolve)),
  };
  return readOpeningMarks(deps, wallet, network, positions);
}
