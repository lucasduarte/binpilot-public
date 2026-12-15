import { isSweepMint, keepSymbol, sweepAlwaysProtected } from "./keep-mints";
import { gridLive } from "./auto-grid-policy";
import { list } from "./store";
import {
  TELEGRAM_KIND,
  defaultTelegramStore,
  type TelegramStore,
} from "./telegram-store";
import type { TelegramOwner } from "./telegram-auth";
import type { SweepKeepToken } from "./wallet-sweep";
import type { RangeFollowRule } from "./types";

/** Where the owner's "🔒 Não vender" list lives: one record per wallet of
 * the vault and network (kind "keep-list", id "<network>:<wallet>"), read
 * straight from the store by whoever sells (the exits, the sweeps).
 *
 * It does NOT depend on the Telegram pairing: the paired owner edits it in
 * the bot, and unpairing, turning the commands off or changing the phone
 * neither clears it nor switches it off. Only an explicit action of the
 * owner changes it. The list is the wallet's: another wallet starts with
 * an empty one, and the former wallet's stays stored.
 *
 * A read that fails, and a record that is not what this module writes, are
 * both "unreadable" (KeepListUnreadableError), never "nothing marked":
 * nobody sells on a list that could not be read.
 *
 * The sales read it with the token of every live Auto Grid of
 * the wallet added (readSellKeepList): its opening puts the token on the
 * list, but its protection never depends on the token still being there. */
export const KEEP_LIST_KIND = "keep-list";
export const keepListId = (network: string, wallet: string) =>
  `${network}:${wallet}`;
/** The mark that the list once kept with the bot's preferences
 * (`keepTokens`) was already copied to a wallet: it is copied once. */
export const keepListLegacyId = (network: string) => `legacy:${network}`;
export type KeepListRecord = {
  version: 1;
  tokens: SweepKeepToken[];
  updatedAt: string;
  /** Copied from the bot's preferences (the list's former home). */
  migrated?: true;
};
export type KeepListStore = TelegramStore;

/** The cause in the owner's words, and what to do: shown as it is by the
 * "saída não começou" notice, the reviews and the sweep. */
export const KEEP_LIST_UNREADABLE =
  "Não consegui ler a lista de tokens que você marcou para não vender, então nada foi vendido. Tento de novo sozinho; se continuar, abra ⚙️ Ajustes → 🧹 Varredura automática no bot e refaça a lista.";
export class KeepListUnreadableError extends Error {
  constructor(cause?: unknown) {
    super(KEEP_LIST_UNREADABLE, { cause });
    this.name = "KeepListUnreadableError";
  }
}
const malformed = (what: string) =>
  new KeepListUnreadableError(new Error(`lista malformada: ${what}`));

/** A stored list, entry by entry. Every entry must name a mint: one that
 * does not is a token the owner marked and that can no longer be told, so
 * the whole list is unreadable. A bad symbol drops nothing (the short mint
 * names it); the always-protected mints and repeats are left out. */
function strictTokens(raw: unknown, legacy = false): SweepKeepToken[] {
  if (!Array.isArray(raw)) throw malformed("não é uma lista");
  const tokens: SweepKeepToken[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    // The preferences once accepted a bare mint.
    const mint =
      legacy && typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? (item as { mint?: unknown }).mint
          : undefined;
    if (!isSweepMint(mint)) throw malformed("entrada sem mint válido");
    if (sweepAlwaysProtected(mint) || seen.has(mint)) continue;
    seen.add(mint);
    tokens.push({
      mint,
      symbol: keepSymbol((item as { symbol?: unknown } | null)?.symbol, mint),
    });
  }
  return tokens;
}
function recordTokens(raw: unknown): SweepKeepToken[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw malformed("registro inválido");
  return strictTokens((raw as { tokens?: unknown }).tokens);
}
const record = (tokens: readonly SweepKeepToken[], migrated = false) =>
  ({
    version: 1,
    tokens: strictTokens(tokens),
    updatedAt: new Date().toISOString(),
    ...(migrated ? { migrated: true } : {}),
  }) satisfies KeepListRecord;

/** The first read of the vault's wallet copies the list the paired owner
 * kept with the bot's preferences, once (the mark says to which wallet).
 * Nobody paired: nothing to copy yet, and nothing is marked as copied.
 * Undefined when there is nothing to copy. */
async function migrateLegacy(
  wallet: string,
  network: string,
  store: KeepListStore,
): Promise<SweepKeepToken[] | undefined> {
  if (await store.get(KEEP_LIST_KIND, keepListLegacyId(network)))
    return undefined;
  const owner = await store.get<TelegramOwner>(TELEGRAM_KIND, "owner");
  if (!owner) return undefined;
  const prefs = await store.get<unknown>(
    TELEGRAM_KIND,
    `prefs:${owner.userId}`,
  );
  const legacy =
    prefs && typeof prefs === "object"
      ? (prefs as { keepTokens?: unknown }).keepTokens
      : undefined;
  const tokens =
    legacy === undefined || legacy === null ? [] : strictTokens(legacy, true);
  const id = keepListId(network, wallet);
  const value = record(tokens, true);
  // Insert-only where the store has it: an edit made by the owner while
  // two processes read for the first time is never overwritten.
  let current = value.tokens;
  if (store.create) {
    if (!(await store.create(KEEP_LIST_KIND, id, wallet, value)))
      current = recordTokens(await store.get(KEEP_LIST_KIND, id));
  } else await store.put(KEEP_LIST_KIND, id, wallet, value);
  // The list first, the mark after: a stop between the two loses no token.
  await store.put(KEEP_LIST_KIND, keepListLegacyId(network), "", {
    wallet,
    at: value.updatedAt,
  });
  return current;
}

/** The wallet's list as it is now. `migrate: false` for a wallet that is
 * not the vault's (an external-wallet session): the list once kept with
 * the bot's preferences is never copied to it. */
export async function readKeepList(
  wallet: string,
  network: string,
  store: KeepListStore = defaultTelegramStore,
  options: { migrate?: boolean } = {},
): Promise<SweepKeepToken[]> {
  try {
    const stored = await store.get<unknown>(
      KEEP_LIST_KIND,
      keepListId(network, wallet),
    );
    if (stored !== null && stored !== undefined) return recordTokens(stored);
    if (options.migrate === false) return [];
    return (await migrateLegacy(wallet, network, store)) ?? [];
  } catch (error) {
    throw error instanceof KeepListUnreadableError
      ? error
      : new KeepListUnreadableError(error);
  }
}
/** Where a wallet's Auto Grids are read from: the store's rules, unless
 * the caller has its own reader (the bot's). */
export type GridRules = (
  wallet: string,
) => Promise<
  readonly Pick<RangeFollowRule, "grid" | "endedAt" | "mintX" | "network">[]
>;
const storedGrids: GridRules = (wallet) =>
  list<RangeFollowRule>("range-follow", wallet);
/** The token of every Auto Grid live on this wallet and network
 * (gridLive), once each, named by its short mint (the rule has no ticker). */
export async function liveGridTokens(
  wallet: string,
  network: string,
  rules: GridRules = storedGrids,
): Promise<SweepKeepToken[]> {
  const mints = new Set<string>();
  for (const rule of await rules(wallet))
    if (
      gridLive(rule) &&
      (!rule.network || rule.network === network) &&
      isSweepMint(rule.mintX) &&
      !sweepAlwaysProtected(rule.mintX)
    )
      mints.add(rule.mintX);
  return [...mints].map((mint) => ({ mint, symbol: keepSymbol("", mint) }));
}
/** The list as every sale reads it: the owner's tokens and the token of
 * every live Auto Grid of the wallet, listed or not ("🗑 Refazer
 * a lista" or an older release by hand may have taken it out; the grid
 * still runs, and its token is still never sold). Either one that cannot be
 * read: KeepListUnreadableError, and nothing is sold. */
export async function readSellKeepList(
  wallet: string,
  network: string,
  store: KeepListStore = defaultTelegramStore,
  options: { migrate?: boolean; grids?: GridRules } = {},
): Promise<SweepKeepToken[]> {
  const [listed, grids] = await Promise.all([
    readKeepList(wallet, network, store, { migrate: options.migrate }),
    liveGridTokens(wallet, network, options.grids).catch((error) => {
      throw new KeepListUnreadableError(error);
    }),
  ]);
  const mints = new Set(listed.map((token) => token.mint));
  return [...listed, ...grids.filter((token) => !mints.has(token.mint))];
}
/** The owner's explicit change (a tap in the bot): the whole list of this
 * wallet, as read just before and changed by that tap. */
export async function saveKeepList(
  wallet: string,
  network: string,
  tokens: readonly SweepKeepToken[],
  store: KeepListStore = defaultTelegramStore,
) {
  await store.put(
    KEEP_LIST_KIND,
    keepListId(network, wallet),
    wallet,
    record(tokens),
  );
}
/** One change of a wallet's list, applied atomically: the list is read,
 * `change` computes the new one from it, and it is written only if the
 * record is still the one read (compare-and-swap); after a race, `change`
 * runs again on the fresh list. Two writers at once (two Auto Grid
 * openings, an opening and a tap in the bot) never lose each other's
 * token, and the limit is checked on the list actually written. `change`
 * returns undefined to write nothing. A store without compare-and-swap (a
 * test's fake) writes as `saveKeepList` does. */
export async function changeKeepList(
  wallet: string,
  network: string,
  change: (tokens: SweepKeepToken[]) => SweepKeepToken[] | undefined,
  store: KeepListStore = defaultTelegramStore,
): Promise<{ written: boolean; tokens: SweepKeepToken[] }> {
  const id = keepListId(network, wallet);
  const read = async () => {
    try {
      return await store.get<unknown>(KEEP_LIST_KIND, id);
    } catch (error) {
      throw new KeepListUnreadableError(error);
    }
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    const stored = await read();
    const absent = stored === null || stored === undefined;
    // Absent: the first read may copy the old list into a record of its
    // own; then the change applies to that record.
    const tokens = absent
      ? await readKeepList(wallet, network, store)
      : recordTokens(stored);
    if (absent && (await read()) !== null && (await read()) !== undefined)
      continue;
    const next = change(tokens);
    if (!next) return { written: false, tokens };
    const value = record(
      next,
      !absent && !!(stored as { migrated?: unknown }).migrated,
    );
    const written = absent
      ? store.create
        ? await store.create(KEEP_LIST_KIND, id, wallet, value)
        : (await store.put(KEEP_LIST_KIND, id, wallet, value), true)
      : store.replace
        ? await store.replace(KEEP_LIST_KIND, id, wallet, stored, value)
        : (await store.put(KEEP_LIST_KIND, id, wallet, value), true);
    if (written) return { written: true, tokens: value.tokens };
  }
  throw new Error(
    "A lista 🔒 Não vender mudou várias vezes enquanto era gravada. Nada foi alterado; tente de novo.",
  );
}
/** "Refazer a lista": the owner's way out of a list that cannot be read.
 * The list of this wallet starts over with only the token of each live
 * Auto Grid (it leaves the list when that one ends, never
 * before), and the list once kept with the bot's preferences is not copied
 * over it later. Resolves to the list written. */
export async function resetKeepList(
  wallet: string,
  network: string,
  store: KeepListStore = defaultTelegramStore,
  grids: GridRules = storedGrids,
) {
  const tokens = await liveGridTokens(wallet, network, grids);
  await saveKeepList(wallet, network, tokens, store);
  await store.put(KEEP_LIST_KIND, keepListLegacyId(network), "", {
    wallet,
    at: new Date().toISOString(),
    reset: true,
  });
  return tokens;
}
