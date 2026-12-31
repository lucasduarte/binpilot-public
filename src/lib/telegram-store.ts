import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { create, get, put, remove, replace } from "./store";
import type { NotificationType } from "./notify";
import type { TelegramOwner } from "./telegram-auth";
import type { ReanchorState } from "./opening-reanchor";
import {
  mutedTypes,
  parsePrefs,
  TPSL_FEE_OWNER_CHOICE,
  type TelegramPrefs,
} from "./telegram-prefs";

/** Persisted Telegram bot state (kind "telegram"): the paired owner, the
 * getUpdates offset, the ref secret, follow-ups, the bulk run, recent
 * commands, the owner's preferences, the daily summary state, the
 * numbering of the positions and the last list each chat was shown. Nothing
 * here is a credential: refs only resolve for the paired owner's chat,
 * against the wallet's current positions. */
export const TELEGRAM_KIND = "telegram";
export type TelegramOffset = { botId: string; offset: number };
export type TelegramStore = {
  get: <T>(kind: string, id: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
  remove: (kind: string, id: string) => Promise<void>;
  /** Insert-only write (false: the record was already there). Optional:
   * only the first copy of the "🔒 Não vender" list asks for it. */
  create?: <T>(
    kind: string,
    id: string,
    wallet: string,
    value: T,
  ) => Promise<boolean>;
  /** Compare-and-swap (false: the record is not `before` any more).
   * Optional: only the one-time migrations ask for it. */
  replace?: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
    after: T,
  ) => Promise<boolean>;
};
export const defaultTelegramStore: TelegramStore = {
  get: (kind, id) => get(kind, id),
  put: (kind, id, wallet, value) => put(kind, id, wallet, value),
  remove: (kind, id) => remove(kind, id),
  create: (kind, id, wallet, value) => create(kind, id, wallet, value),
  replace: (kind, id, wallet, before, after) =>
    replace(kind, id, wallet, before, after),
};

export const readOwner = (store: TelegramStore = defaultTelegramStore) =>
  store.get<TelegramOwner>(TELEGRAM_KIND, "owner");
export const saveOwner = (
  owner: TelegramOwner,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, "owner", "", owner);
export const clearOwner = (store: TelegramStore = defaultTelegramStore) =>
  store.remove(TELEGRAM_KIND, "owner");
export const readOffset = (store: TelegramStore = defaultTelegramStore) =>
  store.get<TelegramOffset>(TELEGRAM_KIND, "offset");
export const saveOffset = (
  value: TelegramOffset,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, "offset", "", value);

// ---- stateless refs ----------------------------------------------------------
const secrets = new WeakMap<TelegramStore, Promise<string>>();
/** HMAC key of the button refs, generated once and kept (refs survive
 * restarts). Concurrent first reads share one generation. */
export function readRefSecret(store: TelegramStore = defaultTelegramStore) {
  let secret = secrets.get(store);
  if (!secret) {
    secret = (async () => {
      const saved = await store.get<{ value: string }>(
        TELEGRAM_KIND,
        "ref-secret",
      );
      if (saved?.value && saved.value.length >= 32) return saved.value;
      const value = randomBytes(32).toString("base64url");
      await store.put(TELEGRAM_KIND, "ref-secret", "", { value });
      return value;
    })();
    secrets.set(store, secret);
    // A failed read must not stick.
    secret.catch(() => secrets.delete(store));
  }
  return secret;
}
export const telegramRef = (secret: string, chatId: number, subject: string) =>
  createHmac("sha256", secret)
    .update(`${chatId}:${subject}`)
    .digest("base64url")
    .slice(0, 16);
/** Constant-time check of a tapped ref against a computed one. */
export function sameRef(tapped: string, expected: string) {
  const a = Buffer.from(tapped);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- follow-ups ----------------------------------------------------------------
/** An execution the bot reports on: resumed after a restart. */
export type TelegramFollowUp = {
  opId: string;
  chatId: number;
  messageId: number;
  wallet: string;
  label: string;
  emoji?: string;
  position?: string;
  /** Command id (see rememberCommand) for "🔁 Tentar de novo". */
  commandId?: string;
  /** PnL shown at the review (the result's estimate). */
  pnl?: string;
  startedAt: number;
  /** Opening re-sent by itself after the price moved (opening-reanchor). */
  reanchor?: ReanchorState;
};
const FOLLOW_UP_LIMIT = 20;
export const readFollowUps = async (
  store: TelegramStore = defaultTelegramStore,
) => (await store.get<TelegramFollowUp[]>(TELEGRAM_KIND, "followups")) ?? [];
export async function saveFollowUp(
  value: TelegramFollowUp,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = (await readFollowUps(store)).filter(
    (f) => f.opId !== value.opId,
  );
  list.push(value);
  await store.put(TELEGRAM_KIND, "followups", "", list.slice(-FOLLOW_UP_LIMIT));
}
export async function removeFollowUp(
  opId: string,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = await readFollowUps(store);
  if (!list.some((f) => f.opId === opId)) return;
  await store.put(
    TELEGRAM_KIND,
    "followups",
    "",
    list.filter((f) => f.opId !== opId),
  );
}

// ---- openings planned again (opening-reanchor) ---------------------------------
/** An opening the price refused, closed by the bot, and what came after it:
 * `by` is the operation planned again at the new price (absent: the bot
 * gave up and nothing replaced it). A button of the old attempt (its
 * notice, an old card) answers from this instead of "✖ Cancelada 0/3". */
export type TelegramReplacedOpening = {
  opId: string;
  by?: string;
  wallet: string;
  at: number;
};
const REPLACED_LIMIT = 40;
export const readReplacedOpenings = async (
  store: TelegramStore = defaultTelegramStore,
) =>
  (await store.get<TelegramReplacedOpening[]>(TELEGRAM_KIND, "replaced")) ?? [];
export async function rememberReplacedOpening(
  value: TelegramReplacedOpening,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = (await readReplacedOpenings(store)).filter(
    (r) => r.opId !== value.opId,
  );
  list.push(value);
  await store.put(TELEGRAM_KIND, "replaced", "", list.slice(-REPLACED_LIMIT));
}

// ---- "Operação precisa de atenção" already in the chat ---------------------------
/** The Telegram message of an attention notice, by operation: the bot
 * rewrites it when that operation is closed and replaced by itself, so its
 * buttons never ask the owner to resolve what is already resolved. */
export type TelegramAttentionNotice = {
  opId: string;
  /** The operation's wallet (absent on notices recorded before it was kept). */
  wallet?: string;
  chatId: number;
  messageId: number;
  at: number;
};
const ATTENTION_LIMIT = 40;
export const readAttentionNotices = async (
  store: TelegramStore = defaultTelegramStore,
) =>
  (await store.get<TelegramAttentionNotice[]>(TELEGRAM_KIND, "attention")) ??
  [];
export async function rememberAttentionNotice(
  value: TelegramAttentionNotice,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = await readAttentionNotices(store);
  list.push(value);
  await store.put(TELEGRAM_KIND, "attention", "", list.slice(-ATTENTION_LIMIT));
}
export async function forgetAttentionNotices(
  opId: string,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = await readAttentionNotices(store);
  if (!list.some((n) => n.opId === opId)) return;
  await store.put(
    TELEGRAM_KIND,
    "attention",
    "",
    list.filter((n) => n.opId !== opId),
  );
}

// ---- bulk run ("⚡ Zap Out todas" / "⏹ Encerrar todas") -------------------------
export type TelegramBulkRow = {
  address: string;
  pool: string;
  pair: string;
  state: "waiting" | "running" | "done" | "failed" | "skipped";
  detail?: string;
  /** The row's operation, saved before it is executed. */
  opId?: string;
  /** Its operation had not settled when the row ended (not retried). */
  unsettled?: true;
  /** The marked ("🔒 Não vender") mints of its pool the review said this
   * row keeps; its plan must keep exactly these, or it is not executed. */
  keep?: string[];
};
/** "claim": "💸 Coletar + vender todas". */
export type TelegramBulkMode = "zapout" | "close" | "claim";
/** The bulk run in progress (one at a time): a restart finishes the row in
 * flight and reports the rest, never executes them on its own. */
export type TelegramBulkJob = {
  id: string;
  chatId: number;
  messageId: number;
  wallet: string;
  mode: TelegramBulkMode;
  label: string;
  emoji?: string;
  startedAt: number;
  rows: TelegramBulkRow[];
};
export const readBulk = (store: TelegramStore = defaultTelegramStore) =>
  store.get<TelegramBulkJob>(TELEGRAM_KIND, "bulk");
export const saveBulk = (
  value: TelegramBulkJob,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, "bulk", "", value);
export const removeBulk = (store: TelegramStore = defaultTelegramStore) =>
  store.remove(TELEGRAM_KIND, "bulk");

// ---- wallet sweep ("🧹 Vender tudo para SOL") -----------------------------------
export type TelegramSweepRow = {
  mint: string;
  /** Ticker or short mint, as the review showed it. */
  label: string;
  /** Reviewed balance: the exact amount this row sells. */
  amountAtomic: string;
  decimals: number;
  /** The review's quote (lamports): the sale's floor comes from it. */
  expectedOutputAtomic: string;
  state: "waiting" | "running" | "done" | "failed" | "skipped";
  detail?: string;
  /** The row's swap operation, saved before it is executed. */
  opId?: string;
  /** Net SOL the confirmed swap brought (its verified receipt). */
  receivedSol?: number;
  /** Its operation had not settled when the row ended. */
  unsettled?: true;
};
/** A dust token the owner marked to burn in the sweep's review (dust-burn.ts):
 * what the review showed and what became of it. */
export type TelegramSweepBurnRow = {
  mint: string;
  label: string;
  program: "spl-token" | "token-2022";
  /** As reviewed (display); what is burned is the balance read when it runs. */
  amountAtomic: string;
  decimals: number;
  /** Estimated value at the review (lamports). */
  valueLamports: string;
  rentLamports?: number;
  state: "waiting" | "running" | "done" | "failed" | "skipped";
  detail?: string;
  /** Burned for good, and the rent its closed account returned (lamports). */
  burnedAtomic?: string;
  rentRecoveredLamports?: number;
};
/** The sweep in progress (one at a time): a restart finishes the row in
 * flight and reports the rest, never sells them on its own. */
export type TelegramSweepJob = {
  id: string;
  chatId: number;
  /** The progress card; absent once the job moved to another pairing. */
  messageId?: number;
  wallet: string;
  label: string;
  startedAt: number;
  /** The limits the review showed. */
  slippageBps: number;
  priorityFeeLamports: number;
  maxPriceImpactBps: number;
  rows: TelegramSweepRow[];
  /** What the review left out, by reason ("poeira": 3…), for the result. */
  ignored: Record<string, number>;
  /** The dust the owner marked and confirmed to burn, after the sales; its
   * one operation is saved before it is executed. Absent: nothing marked. */
  burn?: { rows: TelegramSweepBurnRow[]; opId?: string; unsettled?: true };
};
export const readSweep = (store: TelegramStore = defaultTelegramStore) =>
  store.get<TelegramSweepJob>(TELEGRAM_KIND, "sweep");
export const saveSweep = (
  value: TelegramSweepJob,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, "sweep", "", value);
export const removeSweep = (store: TelegramStore = defaultTelegramStore) =>
  store.remove(TELEGRAM_KIND, "sweep");

// ---- recent commands (retry / review again) -----------------------------------
export type TelegramCommandRecord = {
  /** Operation id, or a nonce for rule reviews. */
  id: string;
  wallet: string;
  /** The WriteCommand that planned it (JSON), positions by address. */
  command: unknown;
  label?: string;
  emoji?: string;
  at: number;
};
const COMMAND_LIMIT = 30;
export const readCommands = async (
  store: TelegramStore = defaultTelegramStore,
) =>
  (await store.get<TelegramCommandRecord[]>(TELEGRAM_KIND, "commands")) ?? [];
export async function rememberCommand(
  value: TelegramCommandRecord,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = (await readCommands(store)).filter((c) => c.id !== value.id);
  list.push(value);
  await store.put(TELEGRAM_KIND, "commands", "", list.slice(-COMMAND_LIMIT));
}

const NOT_RECOMMENDED_LIMIT = 200;
const NOT_RECOMMENDED_ID = "not-recommended";
export async function readNotRecommended(
  store: TelegramStore = defaultTelegramStore,
) {
  const list = await store.get<unknown>(TELEGRAM_KIND, NOT_RECOMMENDED_ID);
  return Array.isArray(list)
    ? list.filter((id): id is string => typeof id === "string")
    : [];
}
export async function rememberNotRecommended(
  opId: string,
  store: TelegramStore = defaultTelegramStore,
) {
  const list = (await readNotRecommended(store)).filter((id) => id !== opId);
  list.push(opId);
  await store.put(
    TELEGRAM_KIND,
    NOT_RECOMMENDED_ID,
    "",
    list.slice(-NOT_RECOMMENDED_LIMIT),
  );
}

// ---- preferences ("⚙️ Ajustes") -------------------------------------------------
const prefsId = (userId: number) => `prefs:${userId}`;
export const readPrefs = async (
  userId: number,
  store: TelegramStore = defaultTelegramStore,
) => parsePrefs(await store.get(TELEGRAM_KIND, prefsId(userId)));
export const savePrefs = (
  userId: number,
  prefs: TelegramPrefs,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, prefsId(userId), "", prefs);

/** One-time: the TP/SL exit priority fee this owner chose (500,000
 * lamports) becomes his setting on deploy, ONLY if he never set it. "Never
 * set" is the field absent from his stored preferences: it did not exist
 * before this release and only the Ajustes setting writes it (a save of any
 * other preference keeps it absent). Done once per store: a record marks
 * it, so a pairing made later (another owner, a new install) starts at the
 * engine's default like any install. Nobody paired when it runs: nothing to
 * set, marked done all the same.
 *
 * The mark says where it stands: "claimed" by one engine (a token of its
 * own) before it touches the preferences, then "done" with the outcome.
 * Every change of the mark is a compare-and-swap (an insert-only write the
 * first time): of two engines, only the one whose write lands goes on.
 * A failure after the claim (reading the owner, reading or saving the
 * preferences, a crash) leaves it "claimed": it is taken again, by one
 * engine, once that claim is TPSL_FEE_CLAIM_STALE_MS old (an engine still
 * working on it is never overtaken), and applied only if the setting is
 * still missing. "pending": nothing decided this time; ask again later. */
const TPSL_FEE_MIGRATION = "migration:tpsl-exit-fee";
export const TPSL_FEE_CLAIM_STALE_MS = 60_000;
type TpslFeeMark = {
  state: "claimed" | "done";
  at: string;
  /** Who claimed it. */
  token?: string;
  result?: "set" | "kept" | "unpaired";
};
export async function migrateTpslExitFee(
  store: TelegramStore = defaultTelegramStore,
  now = Date.now(),
): Promise<"done" | "set" | "kept" | "unpaired" | "pending"> {
  /** Compare-and-swap of the mark (null: it must not exist yet). Stores
   * without insert-only or compare-and-swap writes (tests' in-memory ones)
   * compare and write in two steps. */
  const swap = async (before: unknown, after: TpslFeeMark) => {
    if (before === null && store.create)
      return store.create(TELEGRAM_KIND, TPSL_FEE_MIGRATION, "", after);
    if (before !== null && store.replace)
      return store.replace(
        TELEGRAM_KIND,
        TPSL_FEE_MIGRATION,
        "",
        before,
        after,
      );
    const current = await store.get(TELEGRAM_KIND, TPSL_FEE_MIGRATION);
    if (JSON.stringify(current ?? null) !== JSON.stringify(before))
      return false;
    await store.put(TELEGRAM_KIND, TPSL_FEE_MIGRATION, "", after);
    return true;
  };
  const stored = await store.get<Record<string, unknown>>(
    TELEGRAM_KIND,
    TPSL_FEE_MIGRATION,
  );
  // Claimed: this state, or the first release's { result: "claimed" }.
  const claimed =
    stored?.state === "claimed" ||
    (stored?.state === undefined && stored?.result === "claimed");
  if (stored && !claimed) return "done";
  if (stored && now - Date.parse(String(stored.at)) < TPSL_FEE_CLAIM_STALE_MS)
    return "pending";
  const mine: TpslFeeMark = {
    state: "claimed",
    at: new Date(now).toISOString(),
    token: randomBytes(8).toString("hex"),
  };
  if (!(await swap(stored ?? null, mine))) return "pending";
  const owner = await readOwner(store);
  let result: "set" | "kept" | "unpaired" = "unpaired";
  if (owner) {
    const prefs = await readPrefs(owner.userId, store);
    if (prefs.tpslPriorityFeeLamports === undefined) {
      await savePrefs(
        owner.userId,
        { ...prefs, tpslPriorityFeeLamports: TPSL_FEE_OWNER_CHOICE },
        store,
      );
      result = "set";
    } else result = "kept";
  }
  await swap(mine, { state: "done", at: new Date().toISOString(), result });
  return result;
}

// ---- daily summary --------------------------------------------------------------
export type TelegramDailyState = {
  /** YYYY-MM-DD (America/Sao_Paulo) of the last summary sent. */
  day?: string;
  /** Unclaimed fees per position at that summary (24 h fee estimate). */
  fees?: Record<string, number>;
  at?: number;
};
export const readDaily = async (store: TelegramStore = defaultTelegramStore) =>
  (await store.get<TelegramDailyState>(TELEGRAM_KIND, "daily")) ?? {};
export const saveDaily = (
  value: TelegramDailyState,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, "daily", "", value);

// ---- position numbering ---------------------------------------------------------
const positionOrderId = (wallet: string) => `order:${wallet}`;
/** The wallet's positions in the order the bot numbered them (addresses,
 * oldest first): see stablePositionOrder. */
export const readPositionOrder = async (
  wallet: string,
  store: TelegramStore = defaultTelegramStore,
) => {
  const saved = await store.get<{ addresses?: unknown }>(
    TELEGRAM_KIND,
    positionOrderId(wallet),
  );
  return Array.isArray(saved?.addresses)
    ? [
        ...new Set(
          saved.addresses.filter((a): a is string => typeof a === "string"),
        ),
      ]
    : [];
};
export const savePositionOrder = (
  wallet: string,
  addresses: string[],
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, positionOrderId(wallet), wallet, { addresses });

// ---- last list shown ---------------------------------------------------------------
/** How long the numbers of a list shown in the chat stay good for
 * "/fechar n" and the like. */
export const TELEGRAM_LISTING_TTL_MS = 24 * 3_600_000;
/** The last list of positions a chat was shown (addresses in the order
 * drawn) and when: what a typed "n" refers to, also after a restart. */
export type TelegramListing = {
  addresses: string[];
  at: number;
  /** How many of `addresses` (the first ones: the list is SOL first) are SOL
   * positions; the dollar world numbers from 1 after them. Absent in a list
   * saved by an older version: its dollar numbers are not known. */
  sol?: number;
};
const listingId = (chatId: number) => `listing:${chatId}`;
export const readListing = async (
  chatId: number,
  store: TelegramStore = defaultTelegramStore,
): Promise<TelegramListing | undefined> => {
  const saved = await store.get<{
    addresses?: unknown;
    at?: unknown;
    sol?: unknown;
  }>(TELEGRAM_KIND, listingId(chatId));
  return Array.isArray(saved?.addresses) &&
    saved.addresses.every((a) => typeof a === "string") &&
    typeof saved.at === "number" &&
    Number.isFinite(saved.at)
    ? {
        addresses: saved.addresses as string[],
        at: saved.at,
        ...(typeof saved.sol === "number" &&
        Number.isInteger(saved.sol) &&
        saved.sol >= 0 &&
        saved.sol <= saved.addresses.length
          ? { sol: saved.sol }
          : {}),
      }
    : undefined;
};
export const saveListing = (
  chatId: number,
  wallet: string,
  listing: TelegramListing,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, listingId(chatId), wallet, listing);

// ---- PnL card memes ---------------------------------------------------------------
/** The memes a chat's PnL cards have still to show, per mood (no repeat
 * until a mood's deck is used up, like the panel), and the last one shown. */
export type TelegramMemeDeck = {
  bullish?: string[];
  sad?: string[];
  last?: string;
};
const memeDeckId = (chatId: number) => `memes:${chatId}`;
export const readMemeDeck = async (
  chatId: number,
  store: TelegramStore = defaultTelegramStore,
) =>
  (await store.get<TelegramMemeDeck>(TELEGRAM_KIND, memeDeckId(chatId))) ?? {};
export const saveMemeDeck = (
  chatId: number,
  deck: TelegramMemeDeck,
  store: TelegramStore = defaultTelegramStore,
) => store.put(TELEGRAM_KIND, memeDeckId(chatId), "", deck);

/** What the notifier needs from the bot: the owner's chat, silenced types
 * and positions, and the position ref for notification buttons. undefined
 * when nobody is paired. */
export type TelegramNotifyContext = {
  chatId: number;
  mutedTypes: Set<NotificationType>;
  /** Groups the owner chose with or without sound (notice-sound.ts). */
  sound?: Readonly<Record<string, boolean>>;
  mutedUntil: (position: string) => number | undefined;
  ref: (address: string) => string;
  /** The same for an operation (the bot's "op:<id>" refs). */
  opRef: (id: string) => string;
};
export async function telegramNotifyContext(
  store: TelegramStore = defaultTelegramStore,
): Promise<TelegramNotifyContext | undefined> {
  const owner = await readOwner(store);
  if (!owner) return undefined;
  const [prefs, secret] = await Promise.all([
    readPrefs(owner.userId, store),
    readRefSecret(store),
  ]);
  return {
    chatId: owner.chatId,
    mutedTypes: mutedTypes(prefs),
    sound: prefs.sound,
    mutedUntil: (position) => prefs.mutes[position],
    ref: (address) => telegramRef(secret, owner.chatId, address),
    opRef: (id) => telegramRef(secret, owner.chatId, `op:${id}`),
  };
}

/** Public pairing view: username and date only, never ids. */
export async function telegramPairingStatus(
  store: TelegramStore = defaultTelegramStore,
) {
  const owner = await readOwner(store);
  return owner
    ? {
        paired: true,
        ...(owner.username ? { pairedUsername: owner.username } : {}),
        pairedAt: owner.pairedAt,
      }
    : { paired: false };
}
