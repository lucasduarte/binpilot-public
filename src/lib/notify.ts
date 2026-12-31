import { buttonLabels, uiText } from "./i18n";
import { createHmac, createHash, randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { get, list, put, remove } from "./store";
import {
  notificationSettings,
  serverEnv,
  telegramCommandSettings,
} from "./runtime-config";
import { redactSecrets } from "./http-errors";
import { telegramTrail, logSwallowed } from "./diagnostic-log";
import { telegramHtml } from "./telegram-html";
import {
  NOTIFICATION_HISTORY_KIND,
  noticeHistoryEntry,
  type NoticeHistoryEntry,
} from "./notification-history";
import { tokenMetadata, type TokenMetadata } from "./token-images";
import { shortDuration } from "./display-format";
import {
  formatLocalStamp,
  formatSignedPercent,
  formatSolAmount,
  solscanUrl,
} from "./telegram-format";
import {
  attentionKeyboard,
  openingEndedKeyboard,
  closedNotificationKeyboard,
  digestKeyboard,
  notificationKeyboard,
  sweepForceKeyboard,
  ladderNoticeKeyboard,
} from "./telegram-menu";
import {
  rememberAttentionNotice,
  telegramNotifyContext,
  type TelegramNotifyContext,
} from "./telegram-store";
import { noticeMutable, noticeRings } from "./notice-sound";
import {
  createNoticeSlots,
  moveSlot,
  rewritable as slotRewritable,
  slotPlan,
  type NoticeSlot,
} from "./notice-slots";
import type { InlineButton } from "./telegram-api";
import type { RangeAt } from "./telegram-format-range";
import type { Operation } from "./types";
import { isMintPrefixSymbol } from "./tokens";
import { usdText } from "./portfolio-usd-totals";
import type { Quote } from "./quote";

/** Outbound notifications (Telegram, Discord, signed generic webhook).
 *
 * Delivery is strictly best effort: callers fire and forget, every failure is
 * logged redacted and never reaches the automation that raised the event.
 * Dedupe/cooldown state is persisted in the store, so a restart does not
 * repeat a notice that was already sent. Warnings and errors are never
 * dropped by the rate limit (they wait for it), and Telegram's 429 is
 * honoured. A one-shot protective notice (OUTBOX_TYPES) is kept in the store
 * until a channel delivered it and sent again from the engine's tick, also
 * after a restart (flushNotificationOutbox). On Telegram, the paired owner's
 * silenced types and positions are skipped, position notices carry review
 * buttons, and a burst of "saiu da faixa" becomes one digest. */
export type NotificationType =
  | "range-exit"
  | "range-enter"
  | "pnl-alert"
  /** A position open for longer than the hours the owner picked
   * (hold-time-alert.ts), once per position and setting. */
  | "hold-time"
  /** The wallet's SOL almost out for the fees of what is automatic
   * (sol-fuel-alert.ts), once per shortage. In no group the owner can
   * silence: without it no exit goes out either. */
  | "sol-low"
  /** The 24 h volume of a position's pool under the owner's floor for the
   * hours he set (volume-alert.ts), once per episode. */
  | "volume-drop"
  /** An Auto Grid position with the price under its range (all token, not
   * earning): repeated while it stays out (range-alerts.ts). The type keeps
   * the name it had as the Acumula's alert. */
  | "accumulate-below"
  | "follow-moved"
  | "follow-failed"
  | "follow-stopped"
  | "exit-triggered"
  | "exit-completed"
  | "exit-failed"
  /** A take profit reached but held for lack of a confirming price. */
  | "exit-held"
  | "operation-attention"
  | "automation-paused"
  /** A follower or a TP/SL turned itself on over a position other than the
   * reviewed one (an opening ended as partial). In no group the owner can
   * silence: it is how they learn what now acts on the position. */
  | "automation-armed"
  /** What became of an opening that stopped half way (opening-aftermath.ts):
   * ended as partial, or its empty position closed and the rent returned,
   * or an empty position left for the owner to close. In no group the owner
   * can silence. */
  | "opening-ended"
  | "kill-switch"
  | "automation-error"
  /** The Jupiter quota near its limit, or refusing lookups for a while
   * (jupiter-budget.ts). */
  | "jupiter-quota"
  /** The main RPC's credits about to end (2 days or fewer), gone, or the RPC
   * refusing calls (rpc-credits.ts). In no group the owner can silence: the
   * bot stops when the RPC does. */
  | "rpc-credits"
  | "engine-lifecycle"
  /** Operations the automatic recovery took up again after an engine restart
   * (recovery-restart.ts): it re-sends signatures and renews steps of the
   * owner's operation. In no group the owner can silence (the "⚙️ Engine"
   * group, off by default, only holds "iniciado" / "encerrado"). */
  | "operation-resumed"
  | "engine-crash"
  | "vault-auto-unlock-failed"
  /** The engine came up without the vault key (locked-start-notice.ts). */
  | "vault-locked-start"
  | "vault-locked"
  /** A pass of the automatic wallet sweep that sold something. */
  | "wallet-sweep"
  /** "Taxas ao sair por cima": one per collection, and its failures. */
  | "fees-above"
  /** A purchase ordered through the local control channel
   * (engine-buy-token.ts): told on every purchase, in no group the owner can
   * silence. */
  | "buy-token"
  /** The trigger advisor (trigger-advice.ts): an open Auto Grid or Auto Grid
   * dual would do better with another trigger, by its simulation. Advice
   * only (nothing was changed); one per new or changed advice, the same one
   * again only after 7 days. In the "💡 Gatilho" group of 🔔 Avisos. */
  | "trigger-advice"
  /** The ladder ("escada", split-ladder-watch.ts): the next part's time,
   * the price under it, its rebuild above, a part closed by hand. In no group
   * the owner can silence: the next part only opens when they act. */
  | "split-ladder"
  | "engine-updated"
  | "test";

export interface NotificationEvent {
  type: NotificationType;
  title: string;
  wallet?: string;
  pool?: string;
  pair?: string;
  position?: string;
  details?: string[];
  signature?: string;
  level?: "info" | "warning" | "error";
  /** Cooldown subject; defaults to the position, the pool or "global". */
  subject?: string;
  /** The words of the Telegram notice, in place of `title`: one line
   * `${emoji} PAIR · ${text}` ("rebalanceou para baixo · preço …"; a text
   * that starts with ":" or a space reads the same). With it, `details` stay
   * out of Telegram (the bins, the cycle and the reference are in the panel
   * and the position card): what is worth reading there is `brief` and
   * `fold`. Other channels keep `title` and `details`. */
  headline?: { emoji: string; text: string };
  /** Telegram only: the lines right under the headline, always in sight (what
   * the owner needs without opening anything). */
  brief?: string[];
  /** Telegram only: what the folded part holds, in place of `details` (which
   * the other channels keep). Empty: nothing folded. */
  fold?: string[];
  /** Telegram only: the range as it is now (real bins), said at the end of
   * `brief` in the token's market cap (US$ in a dollar pool). */
  rangeNow?: RangeAt;
  /** A step of a movement of the position (its start, a retry the bot makes
   * by itself) or its end: on Telegram they are one message, rewritten
   * (notice-slots.ts), unless the notice rings. */
  move?: "step" | "end";
  /** Telegram without sound whatever its level: the bot goes on by itself
   * and there is nothing to do (notice-sound.ts). */
  quiet?: true;
  /** Legacy flag of a notice built by an older version (the old Acumula): read
   * as `autoGrid`, never written any more. */
  accumulate?: true;
  /** The notice is about an Auto Grid position (Telegram buttons only): it
   * refuses Zap Out and Reshape (auto-grid-guard.ts), so the notice carries
   * neither. */
  autoGrid?: true;
  /** A "range-exit" whose own words must reach the owner (the Auto Grid dual's:
   * "nada se move", "pausado"): it is never folded into the digest "N posições
   * saíram da faixa" (Telegram), which would drop them. */
  noDigest?: true;
  /** The operation an "operation-attention" is about (Telegram buttons
   * only): a Zap Out, and `zapPaused` when what is left is selling a
   * withdrawal already done. */
  operation?: {
    id: string;
    zapOut?: boolean;
    zapPaused?: boolean;
    /** The rest of it can still be sent: "▶️ Retomar" comes first. */
    resumable?: boolean;
  };
  /** `details` for the Telegram notice that carries buttons: it points at
   * them instead of at the panel, which does not open on a phone. Every
   * other channel (and Telegram without buttons) keeps `details`. */
  buttonDetails?: string[];
  /** A token the automatic sweep's value lock held (Telegram button only):
   * "vender mesmo assim", reviewed and confirmed by the bot. */
  sweepForce?: { mint: string };
  /** A ladder's notice (Telegram buttons only): "🪜 Ver escada", and with
   * `openPart` (0-based) "🪜 Abrir P{n} ({sol} SOL)", which opens that
   * part of the ladder as drawn `rebuilds` times. */
  ladder?: {
    ref: string;
    rebuilds: number;
    openPart?: number;
    sol?: string;
  };
  /** The opening an "opening-ended" is about (Telegram buttons only), each
   * one a review the bot confirms like any other: `rest`, "➕ Adicionar o
   * restante"; `empty`, "🧹 Fechar posição vazia" (the position's own
   * "Encerrar"). `closed`: the position is gone, only the operation is
   * left to look at. */
  opening?: {
    operation: string;
    rest?: boolean;
    empty?: boolean;
    closed?: boolean;
  };
}

const MINUTE = 60_000;
/** Minimum spacing between two notices of one type for one subject. Types
 * with 0 are distinct events (a move, an exit) and are only deduplicated. */
export const NOTIFICATION_COOLDOWN_MS: Record<NotificationType, number> = {
  "range-exit": 15 * MINUTE,
  "range-enter": 15 * MINUTE,
  "pnl-alert": 60 * MINUTE,
  // Once per position and setting already (hold-time-alert.ts).
  "hold-time": 60 * MINUTE,
  // Once per shortage already, under a subject of its own (sol-fuel-alert.ts).
  "sol-low": 0,
  // Once per episode already (a new one needs a recovery and hours under
  // the floor again): this only backs it up.
  "volume-drop": 60 * MINUTE,
  // Repeated once a day by its own monitor (range-alerts.ts). This only
  // spaces the runs of a price that keeps crossing the bottom of the range.
  "accumulate-below": 350 * MINUTE,
  "follow-moved": 0,
  "follow-failed": 10 * MINUTE,
  // One per stop reason and activation (the subject carries both).
  "follow-stopped": 0,
  "exit-triggered": 0,
  "exit-completed": 0,
  "exit-failed": 10 * MINUTE,
  // The monitor repeats it hourly (position-exit.ts): a little under the
  // hour, so the reminder itself is never swallowed.
  "exit-held": 55 * MINUTE,
  "operation-attention": 10 * MINUTE,
  "automation-paused": 0,
  // One per rule and opening (the subject carries both).
  "automation-armed": 0,
  // One per opening and outcome (the subject carries both).
  "opening-ended": 0,
  "kill-switch": 0,
  "automation-error": 30 * MINUTE,
  // The budget already sends one per episode; this only backs it up.
  "jupiter-quota": 30 * MINUTE,
  // Repeated while it lasts, at most every 3 h per kind (the subject).
  "rpc-credits": 180 * MINUTE,
  // Start/stop are distinct events (each one carries its own subject).
  "engine-lifecycle": 0,
  // One per restart (the subject carries the operations).
  "operation-resumed": 0,
  // A crash loop restarted by the Task Scheduler reports every 10 minutes.
  "engine-crash": 10 * MINUTE,
  "vault-auto-unlock-failed": 30 * MINUTE,
  // One per start, but an engine restarting in a loop (every minute or so)
  // tells once per window, across restarts.
  "vault-locked-start": 10 * MINUTE,
  "vault-locked": 0,
  // One per pass that sold (the subject carries the pass).
  "wallet-sweep": 0,
  // One per collection or sale (the subject carries the operation).
  "fees-above": 0,
  // One per purchase (the subject carries the operation).
  "buy-token": 0,
  // One per advice (the subject carries the position, the triggers and the
  // run); the advisor keeps its own 7-day dedupe.
  "trigger-advice": 0,
  // One per event already (the ladder stores what it told).
  "split-ladder": 0,
  // One per result (the subject carries the version and its time).
  "engine-updated": 0,
  // The updater keeps its own count of what was told (once a week).
  test: 0,
};
/** An identical notice (same fingerprint) is never repeated inside this window. */
export const NOTIFICATION_DEDUPE_MS = 24 * 60 * MINUTE;
export const NOTIFICATION_RATE_LIMIT = { max: 20, windowMs: MINUTE };
export const NOTIFICATION_TIMEOUT_MS = 8_000;
/** Warnings and errors keep retrying a failed delivery for this long (the
 * one-shot protective ones are then kept in the outbox). */
export const NOTIFICATION_RETRY_MS = 5 * MINUTE;
/** One-shot protective notices: told once (cooldown 0, a subject of their
 * own) about something that does not repeat by itself (an automation left
 * paused, a follower stopped, the global pause, a TP/SL done, an automation
 * that armed itself, the wallet running out of SOL). Each one is written to the outbox before it is sent
 * and removed once a channel delivered it: an outage longer than the retry
 * window, or a restart in the middle of it, never loses it. */
const OUTBOX_TYPES = new Set<NotificationType>([
  "automation-paused",
  "follow-stopped",
  "kill-switch",
  "exit-completed",
  "automation-armed",
  "sol-low",
]);
export const NOTIFICATION_OUTBOX_KIND = "notification-outbox";
/** At most this many notices wait in the outbox; past it the oldest go. */
export const NOTIFICATION_OUTBOX_LIMIT = 100;
/** A notice still undelivered this long after it was raised is dropped
 * (logged): past the 24 h dedupe, a delivered one could no longer be told
 * from a lost one. */
export const NOTIFICATION_OUTBOX_MAX_AGE_MS = NOTIFICATION_DEDUPE_MS;
/** Informative types that still wait for the rate limit instead of being
 * dropped: what an automation did with the owner's capital. */
const QUEUED_TYPES = new Set<NotificationType>([
  "exit-triggered",
  "exit-completed",
  "follow-moved",
  "automation-armed",
  "opening-ended",
  "operation-resumed",
  "wallet-sweep",
  "fees-above",
  "buy-token",
]);
/** What "🔕 1h" silences for a position: what it informs, never what
 * protects it (TP/SL fired or done, an operation needing attention). Not the
 * trigger advice either: told once a week at most (the advisor keeps its own
 * 7-day dedupe), an hour's mute would silence it for the whole week; the
 * owner silences it for good with "💡 Gatilho". */
const POSITION_MUTABLE = new Set<NotificationType>([
  "range-exit",
  "range-enter",
  "pnl-alert",
  "hold-time",
  "volume-drop",
  "accumulate-below",
  "follow-moved",
]);
/** A notice that closes an earlier one of the same position rewrites its
 * message on Telegram instead of adding another: the chat keeps one message
 * for one episode. Only what informs: Telegram makes no sound for an edit. */
const CLOSES: Partial<Record<NotificationType, NotificationType>> = {
  "range-enter": "range-exit",
};
/** A notice that ends an earlier one which protects the position goes out as
 * a new message (it rings), as a reply to that one (the chat keeps the
 * thread): "TP/SL concluído" with what was received, under "TP/SL disparou",
 * which was sent maybe many minutes before. */
const ANSWERS: Partial<Record<NotificationType, NotificationType>> = {
  "exit-completed": "exit-triggered",
};
const CLOSED_TYPES = new Set([
  ...Object.values(CLOSES),
  ...Object.values(ANSWERS),
]);
/** Older than this, a message has scrolled away and rewriting it would hide
 * the news: a new message goes out. */
const REWRITE_WINDOW_MS = 60 * MINUTE;
const urgent = (event: NotificationEvent) =>
  event.level === "warning" ||
  event.level === "error" ||
  QUEUED_TYPES.has(event.type);
/** Position notices that get review buttons (the position is still open). */
const BUTTON_TYPES = new Set<NotificationType>([
  "range-exit",
  "range-enter",
  "pnl-alert",
  "hold-time",
  "volume-drop",
  "accumulate-below",
  "follow-moved",
  "follow-failed",
  "follow-stopped",
  "exit-failed",
  "automation-paused",
  "automation-armed",
]);
const QUEUE_LIMIT = 200;

type Settings = ReturnType<typeof notificationSettings>;
type Channel = "telegram" | "discord" | "webhook";
export type NotificationState = {
  /** The last attempt of this key: the cooldown counts from it. Written
   * before sending, so a failing provider never turns into a storm. */
  lastSentAt: number;
  /** The last notice of this key that a channel delivered (the 24 h
   * dedupe); "" until one is. A failed or unsent attempt never writes it. */
  fingerprint: string;
  /** When that one was delivered. Absent in records of older versions,
   * which marked a notice before sending it: `lastSentAt` is it there. */
  deliveredAt?: number;
};
/** A one-shot protective notice not delivered yet (NOTIFICATION_OUTBOX_KIND,
 * one record per notice). */
export type NotificationOutboxEntry = {
  id: string;
  /** The notice as it was sent (already redacted). */
  event: NotificationEvent;
  /** When it was first attempted. */
  at: number;
  /** Its sends may all have arrived but none was confirmed (a slow or
   * half-dead network): sent one last time once this moment passes, then
   * removed once it went out — "maybe three times" beats "lost". */
  uncertainResendAt?: number;
  /** When it was found unconfirmed: a delivery of the same notice confirmed
   * after this (another caller) makes the last send unnecessary. */
  uncertainAt?: number;
};
export type NotifierDependencies = {
  settings: () => Settings;
  fetch: typeof fetch;
  now: () => number;
  get: typeof get;
  put: typeof put;
  /** The outbox of the one-shot protective notices needs both; without
   * them those are only retried for NOTIFICATION_RETRY_MS, like the rest. */
  list?: typeof list;
  remove?: typeof remove;
  log: (message: string) => void;
  network: () => string;
  /** Best-effort pair name for a pool the monitors did not name. */
  pairName?: (pool: string, wallet?: string) => Promise<string | undefined>;
  /** `rangeNow` of a notice in words ("$41.8M – $45.9M"). */
  rangeText?: (range: RangeAt) => Promise<string | undefined>;
  /** The paired bot owner (silenced types/positions, button refs). */
  telegram?: () => Promise<TelegramNotifyContext | undefined>;
  /** Bot commands enabled: only then do notification buttons work. */
  telegramCommands?: () => boolean;
  /** "saiu da faixa" digest window on Telegram; 0 = one notice each. */
  digestMs?: number;
  /** Timer for digests and queued warnings (tests drive it by hand). */
  schedule?: (run: () => void, ms: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Diagnostic trail: every notice that passed dedupe, with what was done
   * with it. Already scrubbed of credentials. */
  trail?: (event: string, fields: Record<string, unknown>) => void;
  /** Every notice that passed dedupe and cooldown (not one the rate limit
   * dropped), for the panel's /alertas history (notification-history.ts):
   * one entry per subject until its notice is delivered, its retries and
   * later versions put again under the same id. Never awaited by the
   * delivery; a failure only logs. */
  history?: (entry: NoticeHistoryEntry, wallet: string) => Promise<void>;
  /** An "operation-attention" with buttons reached the owner's chat: which
   * message it is. */
  attentionSent?: (notice: {
    operation: string;
    wallet?: string;
    chatId: number;
    messageId: number;
  }) => Promise<void>;
};

const short = (value: string) =>
  value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
const runtime = globalThis as unknown as {
  binpilotPoolNames?: Map<string, string>;
  binpilotNotifier?: ReturnType<typeof createNotifier>;
};
const poolNames = () => (runtime.binpilotPoolNames ??= new Map());
/** Remember a pool's pair name from data already read by a monitor. */
export function rememberPair(pool: string | undefined, name?: string) {
  if (!pool || !name) return;
  const names = poolNames();
  names.delete(pool);
  names.set(pool, name);
  while (names.size > 500) names.delete(names.keys().next().value!);
}
export { solscanUrl, formatLocalStamp };
/** The bot's formatters, so every channel reads the same numbers. */
export const formatSol = (value: number | undefined) => formatSolAmount(value);
/** An amount in the unit of its world: SOL ("1.6 SOL") or, for the dollar
 * world (TOKEN-USDC), US$ ("$12,34"). A figure of a USDC ledger is never
 * printed with `formatSol` (it would read as SOL): events of the dollar world
 * use this one. Network costs stay SOL in both worlds (`formatSol`). */
export const formatQuote = (quote: Quote, value: number | undefined) =>
  quote === "USDC" ? usdText(value) : formatSolAmount(value);
export const formatPercent = (value: number | undefined) =>
  formatSignedPercent(value);

/** Discord renders markdown: dynamic text is escaped (links stay links). */
export const escapeDiscord = (value: string) =>
  value.replace(/[\\[\]()*_~`>|]/g, "\\$&");
/** Plain text, Portuguese, concise: headline, pair/position, values, link.
 * `escape` applies to every dynamic part (Discord markdown). */
export function formatNotification(
  event: NotificationEvent,
  network: string,
  escape: (value: string) => string = (value) => value,
) {
  const pair =
    event.pair || (event.pool ? poolNames().get(event.pool) : undefined);
  const lines = [`BinPilot · ${escape(event.title)}`];
  const identity = [
    pair ? escape(pair) : event.pool ? `Pool ${short(event.pool)}` : undefined,
    event.position ? `posição ${short(event.position)}` : undefined,
  ].filter(Boolean);
  if (identity.length) lines.push(identity.join(" · "));
  for (const line of event.details || []) if (line) lines.push(escape(line));
  if (event.signature)
    lines.push(`Solscan: ${solscanUrl(event.signature, network)}`);
  return lines.join("\n").slice(0, 1900);
}
const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const TYPE_EMOJI: Partial<Record<NotificationType, string>> = {
  "range-exit": "🔴",
  "range-enter": "🟢",
  "accumulate-below": "🔴",
  "pnl-alert": "📊",
  "hold-time": "⏰",
  "sol-low": "⛽",
  "volume-drop": "📉",
  "follow-moved": "📈",
  "follow-stopped": "📈",
  "exit-triggered": "🎯",
  "exit-completed": "🎯",
  "kill-switch": "🛑",
  "jupiter-quota": "🚦",
  "vault-auto-unlock-failed": "🔒",
  "vault-locked-start": "🔒",
  "vault-locked": "🔒",
  "wallet-sweep": "🧹",
  "fees-above": "💸",
  "buy-token": "🛒",
  "trigger-advice": "💡",
  "split-ladder": "🪜",
  "engine-updated": "🔄",
  test: "✅",
};
const LEVEL_EMOJI = { info: "✅", warning: "⚠️", error: "❌" } as const;
export const notificationEmoji = (event: NotificationEvent) =>
  (event.level === "error" ? undefined : TYPE_EMOJI[event.type]) ??
  LEVEL_EMOJI[event.level || "info"];
export const pairStyle = (name: string) =>
  name.replace(/\s*-\s*(?=[^-]+$)/, "/");
const accountLink = (address: string) =>
  `<a href="https://solscan.io/account/${encodeURIComponent(address)}">${escapeHtml(short(address))}</a>`;
export const TELEGRAM_NOTIFICATION_LIMIT = 3500;
/** A title without the pair its sender put first ("ALFA/SOL: um bloco não
 * entrou"), when the notice already opens with it. */
const withoutPair = (title: string, name: string) => {
  for (const written of [pairStyle(name), name]) {
    if (title.startsWith(`${written}:`))
      return title.slice(written.length + 1).trimStart();
    // "Redistribuir ALFA-SOL: parou no meio dos blocos".
    if (title.includes(` ${written}:`))
      return title.replace(` ${written}:`, ":");
  }
  return title;
};
/** A notice of the outbox that leaves this long after it was first
 * attempted says when it is from. */
export const NOTICE_LATE_MS = 2 * 60_000;
/** "⏱ Este aviso é de 30/12 14:32: só foi entregue agora, 18 min depois."
 * A protective notice kept through an outage (NOTIFICATION_OUTBOX_KIND) is
 * about what happened then, not about now. `final`: the one extra send of
 * a notice whose earlier sends may have arrived, which is not said to be
 * the first. Undefined for a notice sent in its own time. */
export function lateNoticeLine(
  firstAt: number | undefined,
  now: number,
  final = false,
) {
  if (firstAt === undefined || !(now - firstAt >= NOTICE_LATE_MS))
    return undefined;
  const stamp = formatLocalStamp(firstAt);
  return final
    ? `⏱ Este aviso é de ${stamp}: reenviado porque a entrega anterior não foi confirmada.`
    : `⏱ Este aviso é de ${stamp}: só foi entregue agora, ${shortDuration(now - firstAt)} depois.`;
}
/** Telegram only (parse_mode HTML, everything escaped). The pair comes first,
 * to be read on a locked screen:
 *   🔴 <b>PAIR/SOL</b> · abaixo da faixa há 2 dias
 *   Volta a render se subir 3.3%                        (brief)
 *   <blockquote expandable>details (or fold)
 *   📍 position link · 🔗 Ver no Solscan</blockquote>
 * Telegram shows the first three lines of a folded quote and opens the rest
 * on a tap. Without anything to fold, the links are a line of their own. */
export function formatTelegramNotification(
  event: NotificationEvent,
  network: string,
  pair?: string,
) {
  const name =
    pair ||
    event.pair ||
    (event.pool ? poolNames().get(event.pool) : undefined);
  const who = name
    ? `<b>${escapeHtml(pairStyle(name))}</b>`
    : event.pool
      ? accountLink(event.pool)
      : "";
  const said = event.headline
    ? event.headline.text.replace(/^[:·\s]+/, "")
    : name
      ? withoutPair(event.title, name)
      : event.title;
  const emoji = escapeHtml(event.headline?.emoji ?? notificationEmoji(event));
  const first = who
    ? `${emoji} ${who} · ${escapeHtml(said)}`
    : `<b>${emoji} ${escapeHtml(said)}</b>`;
  const links = [
    event.position ? `📍 ${accountLink(event.position)}` : "",
    event.signature
      ? `🔗 <a href="${escapeHtml(solscanUrl(event.signature, network))}">Ver no Solscan</a>`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const brief = (event.brief || []).filter(Boolean).map(escapeHtml);
  const build = (folded: string[]) =>
    [
      first,
      ...brief,
      ...(folded.length
        ? [
            `<blockquote expandable>${[...folded.map(escapeHtml), links]
              .filter(Boolean)
              .join("\n")}</blockquote>`,
          ]
        : links
          ? [links]
          : []),
    ].join("\n");
  // Drop trailing details (never cut inside a tag) to stay under the limit.
  const folded = (
    event.fold ?? (event.headline ? [] : event.details || [])
  ).filter(Boolean);
  let text = build(folded);
  while (text.length > TELEGRAM_NOTIFICATION_LIMIT && folded.length) {
    folded.pop();
    text = build(folded);
  }
  return text;
}
/** "🔴 3 posições saíram da faixa: A/SOL, B/SOL, C/SOL". */
export function formatRangeDigest(names: string[]) {
  return `<b>🔴 ${names.length} posições saíram da faixa:</b> ${names.map((name) => escapeHtml(pairStyle(name))).join(", ")}`.slice(
    0,
    TELEGRAM_NOTIFICATION_LIMIT,
  );
}
export async function storedPairName(
  pool: string,
  wallet?: string,
  lookup: (mints: string[]) => Promise<TokenMetadata[]> = tokenMetadata,
) {
  if (!wallet) return undefined;
  const operations = await list<Operation>("operation", wallet);
  const op = operations
    .filter(
      (row) =>
        row.input?.pool === pool && typeof row.details?.name === "string",
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!op) return undefined;
  const name = op.details.name as string;
  const { tokenX, symbolX } = op.details;
  if (
    typeof tokenX === "string" &&
    typeof symbolX === "string" &&
    isMintPrefixSymbol(tokenX, symbolX)
  ) {
    const symbol = (
      await lookup([tokenX]).catch(
        (error) => (logSwallowed("notify:storedPairName", error), []),
      )
    )[0]?.symbol?.trim();
    if (symbol && !isMintPrefixSymbol(tokenX, symbol))
      return symbolX && name.includes(symbolX)
        ? name.replace(symbolX, symbol)
        : `${symbol}/${String(op.details.symbolY || "SOL")}`;
  }
  return name;
}
export function notificationFingerprint(event: NotificationEvent) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        event.type,
        event.title,
        event.details || [],
        event.signature || "",
        event.position || "",
        event.pool || "",
      ]),
    )
    .digest("hex");
}
export function notificationKey(event: NotificationEvent) {
  const subject = event.subject || event.position || event.pool || "global";
  return `${event.wallet || "global"}:${event.type}:${subject}`;
}
/** Pure dedupe + cooldown decision. */
export function shouldNotify(
  event: NotificationEvent,
  previous: NotificationState | null,
  now: number,
) {
  if (event.type === "test" || !previous) return true;
  const elapsed = now - previous.lastSentAt;
  if (elapsed < 0) return true;
  if (elapsed < NOTIFICATION_COOLDOWN_MS[event.type]) return false;
  const age = now - (previous.deliveredAt ?? previous.lastSentAt);
  return !(
    previous.fingerprint === notificationFingerprint(event) &&
    age >= 0 &&
    age < NOTIFICATION_DEDUPE_MS
  );
}
/** Why `shouldNotify` said no: the cooldown of its type, or the identical
 * notice already delivered inside the 24 h dedupe. Pure. */
export function suppressionReason(
  event: NotificationEvent,
  previous: NotificationState | null,
  now: number,
) {
  if (shouldNotify(event, previous, now) || !previous) return undefined;
  const cooldownMs = NOTIFICATION_COOLDOWN_MS[event.type];
  return now - previous.lastSentAt < cooldownMs
    ? ({
        reason: "cooldown",
        cooldownMs,
        sinceLastMs: now - previous.lastSentAt,
      } as const)
    : ({
        reason: "duplicate-within-24h",
        sinceDeliveredMs: now - (previous.deliveredAt ?? previous.lastSentAt),
      } as const);
}
export function webhookSignature(
  secret: string,
  timestamp: string,
  body: string,
) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}
export function configuredChannels(settings: Settings): Channel[] {
  return [
    settings.telegramBotToken && settings.telegramChatId
      ? ("telegram" as const)
      : undefined,
    settings.discordWebhookUrl ? ("discord" as const) : undefined,
    settings.webhookUrl ? ("webhook" as const) : undefined,
  ].filter((c): c is Channel => !!c);
}
/** Never let a credential reach a log line, even inside a URL or message. */
function scrub(text: string, settings: Settings) {
  let result = text;
  for (const secret of [
    settings.telegramBotToken,
    settings.webhookSecret,
    settings.discordWebhookUrl,
    settings.webhookUrl,
  ])
    if (secret) result = result.split(secret).join("[omitido]");
  return redactSecrets(result);
}
/** Every outgoing text is redacted, for every channel: titles and details
 * may carry a raw error message (an RPC URL with its key, a token). */
function sanitize(event: NotificationEvent, settings: Settings) {
  const clean = (text: string) => scrub(text, settings);
  return {
    ...event,
    title: clean(event.title),
    ...(event.details
      ? { details: event.details.map((line) => (line ? clean(line) : line)) }
      : {}),
    ...(event.buttonDetails
      ? {
          buttonDetails: event.buttonDetails.map((line) =>
            line ? clean(line) : line,
          ),
        }
      : {}),
    ...(event.pair ? { pair: clean(event.pair) } : {}),
    ...(event.brief ? { brief: event.brief.map(clean) } : {}),
    ...(event.fold ? { fold: event.fold.map(clean) } : {}),
    ...(event.headline
      ? {
          headline: {
            emoji: event.headline.emoji,
            text: clean(event.headline.text),
          },
        }
      : {}),
  };
}
/** A failed delivery; `permanent` (4xx other than 429) is never retried. */
class DeliveryError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    readonly permanent = false,
  ) {
    super(message);
  }
  /** What the provider said when it refused (Telegram's description). */
  detail?: string;
}
function failed(response: Response, retryAfter?: number) {
  if (response.status === 429)
    return new DeliveryError(
      "HTTP 429",
      Math.min(60, retryAfter && retryAfter > 0 ? retryAfter : 1) * 1000,
    );
  return new DeliveryError(
    `HTTP ${response.status}`,
    undefined,
    response.status < 500 && response.status !== 408,
  );
}
const NOT_SENT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
]);
/** Each send carries this header with an id of its own: undici's diagnostics
 * channels (global fetch) tell when its request was created and when its
 * headers were written to the socket. A request created whose headers never
 * left (stuck connecting: dropped packets, a firewall, slow DNS) failed
 * without sending anything, whatever the error (our 8 s timeout fires before
 * undici's own 10 s connect timeout, with no code). */
export const NOTIFICATION_SEND_HEADER = "x-binpilot-send";
/** Per send under way: "pending" (not seen by undici yet), "created", then
 * "written" once its headers left. Removed when the send ends. */
const sendPhases = new Map<string, "pending" | "created" | "written">();
const SEND_HEADER_LINE = new RegExp(
  `${NOTIFICATION_SEND_HEADER}:\\s*([\\w-]+)`,
  "i",
);
/** The send id in an undici diagnostics message, if it is one of ours. */
function sendIdOf(message: unknown): string | undefined {
  const request = (message as { request?: { headers?: unknown } })?.request;
  const headers = request?.headers;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2)
      if (String(headers[i]).toLowerCase() === NOTIFICATION_SEND_HEADER)
        return String(headers[i + 1]);
  } else if (typeof headers === "string") {
    const found = SEND_HEADER_LINE.exec(headers);
    if (found) return found[1];
  }
  return undefined;
}
let watchingSends = false;
function watchSends() {
  if (watchingSends) return;
  watchingSends = true;
  try {
    subscribe("undici:request:create", (message) => {
      const id = sendIdOf(message);
      if (id && sendPhases.has(id)) sendPhases.set(id, "created");
    });
    subscribe("undici:client:sendHeaders", (message) => {
      const id = sendIdOf(message);
      if (id && sendPhases.has(id)) sendPhases.set(id, "written");
    });
  } catch (error) {
    logSwallowed("notify:watchSends", error);
  }
}
/** A send that failed with no HTTP answer, and how far its request got:
 * "created" (never written: nothing was sent), "written" (its headers left:
 * it may have arrived) or undefined (not seen: judged by the error). */
class SendFailure extends Error {
  constructor(
    readonly error: unknown,
    readonly phase: "created" | "written" | undefined,
  ) {
    super(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}
/** True when a failed send may still have been delivered: no HTTP answer,
 * and its request headers left (or, not seen leaving or not, nothing proving
 * the request never left). */
export function deliveryOutcomeUnknown(error: unknown): boolean {
  if (error instanceof DeliveryError) return false;
  if (error instanceof SendFailure && error.phase)
    return error.phase === "written";
  let current: unknown = error instanceof SendFailure ? error.error : error;
  for (let depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NOT_SENT_CODES.has(code)) return false;
    current = (current as { cause?: unknown }).cause;
  }
  return true;
}
/** A send whose outcome is unknown is taken as possibly delivered: never sent
 * again blindly. Only a notice that must not be lost (warnings, errors and
 * the queued types) gets one more send, after this wait: "maybe twice" beats
 * "lost", never more than that. */
export const NOTIFICATION_UNKNOWN_RETRY_MS = 30_000;
/** A one-shot protective notice (OUTBOX_TYPES) whose sends were all left
 * unconfirmed stays in the outbox and is sent one last time after this
 * wait: two timeouts in a row may mean Telegram never got it at all. */
export const NOTIFICATION_UNCERTAIN_RESEND_MS = 5 * 60_000;
/** A channel's report for a send that may have been delivered. */
export const POSSIBLY_DELIVERED = "talvez entregue";
const defaultSchedule = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
};
const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => defaultSchedule(resolve, ms));

/** One notice past dedupe and cooldown, until its delivery ends. */
type Attempt = {
  event: NotificationEvent;
  key: string;
  fingerprint: string;
  /** When it was attempted (its cooldown mark). */
  at: number;
  /** Once its delivery ended (queue and digest included): `delivered`. */
  outcome: Promise<boolean>;
  end: (delivered: boolean) => void;
  /** In the outbox: a failed delivery is sent again later, not dropped. */
  kept?: boolean;
  /** A resend of the outbox: when its notice was first attempted (its row in
   * the panel's history, also after a restart). */
  firstAt?: number;
  /** Delivered only as POSSIBLY_DELIVERED: no channel confirmed it. */
  uncertain?: boolean;
  /** The outbox's last send of a notice left unconfirmed. */
  final?: boolean;
};
function newAttempt(
  event: NotificationEvent,
  key: string,
  at: number,
): Attempt {
  let end: (delivered: boolean) => void = () => undefined;
  const outcome = new Promise<boolean>((resolve) => (end = resolve));
  return {
    event,
    key,
    fingerprint: notificationFingerprint(event),
    at,
    outcome,
    end,
  } satisfies Attempt;
}
type Report = Partial<Record<Channel, string>>;
/** A channel delivered it, or the owner silenced it on Telegram (his
 * choice, not a failure) and no other channel failed it. */
const delivered = (report: Report) => {
  const outcomes = Object.values(report);
  return (
    outcomes.includes("ok") ||
    outcomes.includes(POSSIBLY_DELIVERED) ||
    (outcomes.length > 0 &&
      outcomes.every((outcome) => outcome === "silenciado"))
  );
};

/** Who a notice is about, for every line the trail writes on its way. */
const noticeIdentity = (event: NotificationEvent) => ({
  type: event.type,
  level: event.level,
  title: event.title,
  subject: event.subject,
  key: notificationKey(event),
  position: event.position,
  pool: event.pool,
  pair: event.pair,
});

export function createNotifier(d: NotifierDependencies) {
  const sent: number[] = [];
  /** A line in the Telegram trail; a lost line never holds a notice. */
  const note = (event: string, fields: Record<string, unknown>) => {
    try {
      d.trail?.(event, fields);
    } catch {
      /* diagnostics never hold a notice */
    }
  };
  /** What a failed delivery said, scrubbed of credentials. */
  const failureText = (error: unknown, settings: Settings) => {
    const message = error instanceof Error ? error.message : String(error);
    const detail = error instanceof DeliveryError ? error.detail : undefined;
    return scrub(detail ? `${message}: ${detail}` : message, settings);
  };
  const retryFields = (
    failure: {
      attempt: number;
      error: unknown;
      waitMs?: number;
      uncertain?: boolean;
    },
    settings: Settings,
  ) => ({
    attempt: failure.attempt + 1,
    error: failureText(failure.error, settings),
    ...(failure.waitMs !== undefined ? { retryInMs: failure.waitMs } : {}),
    ...(failure.uncertain ? { mayHaveArrived: true } : {}),
  });
  let droppedLogged = 0;
  const schedule = d.schedule ?? defaultSchedule;
  const sleep = d.sleep ?? defaultSleep;
  /** Warnings and errors waiting for the rate limit window. They are not
   * marked as delivered: lost with the process, a restart sends them again
   * once their condition repeats past the cooldown (a one-shot protective
   * one, from the outbox). */
  const queue: Attempt[] = [];
  let draining = false;
  /** "saiu da faixa" notices waiting for the digest window, per wallet.
   * `attempt`: one whose delivery is the digest's (no other channel took
   * it), marked once the digest goes out. */
  const digests = new Map<
    string,
    {
      html: string;
      name: string;
      keyboard?: InlineButton[][];
      urgent: boolean;
      rings: boolean;
      attempt?: Attempt;
      position?: string;
    }[]
  >();
  /** The last message of a notice that a later one may rewrite (CLOSES), by
   * type and position. After a restart a new message goes out, as before. */
  const rewritable = new Map<string, { messageId: number; at: number }>();
  const slots = createNoticeSlots(d);
  const rewriteKey = (type: NotificationType, position: string) =>
    `${type}:${position}`;
  const rememberSent = (
    type: NotificationType,
    position: string | undefined,
    messageId: number | undefined,
  ) => {
    if (!position || messageId === undefined || !CLOSED_TYPES.has(type)) return;
    for (const [key, sent] of rewritable)
      if (d.now() - sent.at >= REWRITE_WINDOW_MS) rewritable.delete(key);
    rewritable.set(rewriteKey(type, position), { messageId, at: d.now() });
  };
  /** The message this notice may rewrite (CLOSES) or answer (ANSWERS),
   * taken: it is rewritten or answered once. */
  const takeRewritable = (
    event: NotificationEvent,
    closes: Partial<Record<NotificationType, NotificationType>> = CLOSES,
  ) => {
    const earlier = closes[event.type];
    if (!earlier || !event.position) return undefined;
    const key = rewriteKey(earlier, event.position);
    const sent = rewritable.get(key);
    rewritable.delete(key);
    return sent && d.now() - sent.at < REWRITE_WINDOW_MS ? sent : undefined;
  };
  /** Attempts under way, by key and fingerprint: the same notice raised
   * again while one is queued, retrying or in the digest is not sent twice
   * (its dedupe is written only once it is delivered). */
  const attempts = new Map<string, Attempt>();
  const attemptId = (attempt: Pick<Attempt, "key" | "fingerprint">) =>
    `${attempt.key}\n${attempt.fingerprint}`;
  /** The panel's history row of each subject (notification key) whose
   * notice is not delivered yet: its retries (the outbox's, a caller's
   * `again` with fresh details, "há N min" or the price now, the same notice
   * raised again past its cooldown, or another version of it) rewrite that
   * one row with the latest text instead of adding one per attempt.
   * Forgotten once the notice it shows is delivered, or
   * NOTIFICATION_DEDUPE_MS after the row was started. */
  const historyRows = new Map<
    string,
    {
      id: string;
      /** When the row was started (its id). */
      start: number;
      /** The time it shows: when the text it shows was first raised. */
      at: number;
      fingerprint: string;
      /** As written (absent: the write failed, the next attempt writes it
       * again). */
      muted?: boolean;
    }
  >();
  /** Its delivery ended (`done`: delivered); the first end counts. */
  const release = (attempt: Attempt, done = false) => {
    if (attempts.get(attemptId(attempt)) === attempt)
      attempts.delete(attemptId(attempt));
    // Delivered what its row shows: the next notice of the key is a new row.
    if (
      done &&
      historyRows.get(attempt.key)?.fingerprint === attempt.fingerprint
    )
      historyRows.delete(attempt.key);
    attempt.end(done);
  };
  /** Writes of one key's state, in order: a dedupe written after a delivery
   * is never undone by an older attempt's cooldown mark. */
  const writing = new Map<string, Promise<void>>();
  function writeState(
    key: string,
    wallet: string,
    next: (current: NotificationState | null) => NotificationState,
  ) {
    const run = (writing.get(key) ?? Promise.resolve())
      .catch((error) => (logSwallowed("notify:writeState#1", error), undefined))
      .then(async () => {
        const current = await d.get<NotificationState>(
          "notification-state",
          key,
        );
        await d.put<NotificationState>(
          "notification-state",
          key,
          wallet,
          next(current),
        );
      });
    writing.set(key, run);
    void run
      .finally(() => {
        if (writing.get(key) === run) writing.delete(key);
      })
      .catch(
        (error) => (logSwallowed("notify:writeState#2", error), undefined),
      );
    return run;
  }
  /** Delivered: its dedupe is written. A store failure only logs (the
   * notice may then be sent again later, never lost). */
  async function remember(attempt: Attempt) {
    try {
      await writeState(attempt.key, attempt.event.wallet || "", (current) => ({
        lastSentAt: Math.max(current?.lastSentAt ?? attempt.at, attempt.at),
        fingerprint: attempt.fingerprint,
        deliveredAt: d.now(),
      }));
    } catch (error) {
      d.log(
        `[notify] Aviso entregue sem registro de envio: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  /** The end of a delivery: remembered when delivered; still open while its
   * Telegram part waits in the digest with nothing delivered yet. */
  async function settle(attempt: Attempt, report: Report) {
    const done = delivered(report);
    const outcomes = Object.values(report);
    attempt.uncertain =
      done &&
      outcomes.includes(POSSIBLY_DELIVERED) &&
      !outcomes.includes("ok") &&
      !outcomes.includes("silenciado");
    if (done) await remember(attempt);
    // A protective notice no channel confirmed: kept for one last send
    // later, written before its delivery ends (a flush never sees the row
    // without its mark and drops it).
    if (attempt.kept && attempt.uncertain && !attempt.final) {
      note("notice-kept", {
        ...noticeIdentity(attempt.event),
        uncertain: true,
      });
      if (!(await keep(attempt, d.now() + NOTIFICATION_UNCERTAIN_RESEND_MS)))
        attempt.uncertain = false;
    }
    if (!done && report.telegram === "agrupado") return;
    release(attempt, done);
  }
  function rateLimited(now: number) {
    while (sent.length && now - sent[0] > NOTIFICATION_RATE_LIMIT.windowMs)
      sent.shift();
    if (sent.length >= NOTIFICATION_RATE_LIMIT.max) return true;
    sent.push(now);
    return false;
  }
  /** Until the oldest send leaves the rate window. */
  const windowWait = () =>
    Math.max(
      50,
      (sent[0] ?? d.now()) + NOTIFICATION_RATE_LIMIT.windowMs - d.now() + 50,
    );
  /** Informative notices: a 429 is retried twice (retry_after), nothing
   * else. Warnings/errors and queued types (`critical`): any failure that
   * proves nothing was sent (no connection, 429, 5xx), with backoff and the
   * provider's retry_after, for up to NOTIFICATION_RETRY_MS. A failure that
   * leaves the outcome unknown (deliveryOutcomeUnknown) is never retried
   * blindly: only a `critical` notice gets one more send, after
   * NOTIFICATION_UNKNOWN_RETRY_MS. Resolves "sent", or "uncertain" when it
   * gave up after a send that may have been delivered (the caller takes it
   * as delivered: not sent again by the queue, the outbox or a caller's
   * `again`). Throws when nothing can have been delivered. */
  async function retrying(
    work: () => Promise<void>,
    critical: boolean,
    /** Told about each failed attempt, and whether another follows. */
    onFailure?: (failure: {
      attempt: number;
      error: unknown;
      waitMs?: number;
      uncertain?: boolean;
    }) => void,
    /** No extra send after one with an unknown outcome (the outbox's last
     * send of a notice whose earlier sends may have arrived). */
    lastChance = false,
  ): Promise<"sent" | "uncertain"> {
    let waited = 0;
    let unknown = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        await work();
        return "sent";
      } catch (error) {
        const delivery = error instanceof DeliveryError ? error : undefined;
        if (delivery?.permanent) {
          onFailure?.({ attempt, error });
          if (unknown) return "uncertain";
          throw error;
        }
        const uncertain = deliveryOutcomeUnknown(error);
        if (uncertain) unknown++;
        const wait = uncertain
          ? NOTIFICATION_UNKNOWN_RETRY_MS
          : (delivery?.retryAfterMs ?? Math.min(60_000, 2000 * 2 ** attempt));
        const retry = uncertain
          ? critical &&
            !lastChance &&
            unknown === 1 &&
            waited + wait <= NOTIFICATION_RETRY_MS
          : critical
            ? waited + wait <= NOTIFICATION_RETRY_MS
            : delivery?.retryAfterMs !== undefined && attempt < 2;
        if (!retry) {
          onFailure?.({ attempt, error, ...(uncertain ? { uncertain } : {}) });
          if (unknown) return "uncertain";
          throw error;
        }
        onFailure?.({
          attempt,
          error,
          waitMs: wait,
          ...(uncertain ? { uncertain } : {}),
        });
        waited += wait;
        await sleep(wait);
      }
    }
  }
  /** Telegram sendMessage; a 429 carries its retry_after. */
  /** Rewrites a sent notice. False when Telegram refuses it (the message was
   * deleted, or it is too old): the caller sends a new one. */
  async function rewriteTelegram(
    settings: Settings,
    messageId: number,
    html: string,
    keyboard?: InlineButton[][],
  ) {
    const response = await d
      .fetch(
        `https://api.telegram.org/bot${settings.telegramBotToken}/editMessageText`,
        {
          method: "POST",
          signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: settings.telegramChatId,
            message_id: messageId,
            text: telegramHtml(uiText(html)),
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            ...(keyboard?.length
              ? { reply_markup: { inline_keyboard: buttonLabels(keyboard) } }
              : {}),
          }),
        },
      )
      .catch(
        (error) => (logSwallowed("notify:rewriteTelegram", error), undefined),
      );
    if (response?.ok) return true;
    // It already reads that way: nothing to write, and nothing was lost.
    const refusal = await response?.text().catch(() => "");
    return !!refusal && /message is not modified/i.test(refusal);
  }
  /** Takes a message of the bot out of the chat (a newer one says it).
   * Best effort: Telegram refuses one older than 48 h, and it then stays. */
  async function removeTelegram(settings: Settings, messageId: number) {
    const response = await d
      .fetch(
        `https://api.telegram.org/bot${settings.telegramBotToken}/deleteMessage`,
        {
          method: "POST",
          signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: settings.telegramChatId,
            message_id: messageId,
          }),
        },
      )
      .catch(
        (error) => (logSwallowed("notify:removeTelegram", error), undefined),
      );
    await response?.arrayBuffer().catch(() => undefined);
    return !!response?.ok;
  }
  /** d.fetch with the send's id, watched (watchSends): a failure with no
   * HTTP answer comes out as a SendFailure saying how far it got. */
  async function sendFetch(url: string, init: RequestInit) {
    watchSends();
    const id = randomUUID();
    sendPhases.set(id, "pending");
    try {
      return await d.fetch(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          [NOTIFICATION_SEND_HEADER]: id,
        },
      });
    } catch (error) {
      const phase = sendPhases.get(id);
      throw new SendFailure(error, phase === "pending" ? undefined : phase);
    } finally {
      sendPhases.delete(id);
    }
  }
  async function deliverTelegram(
    settings: Settings,
    html: string,
    keyboard?: InlineButton[][],
    options: {
      /** The message it answers (sent anyway when that one is gone). */
      replyTo?: number;
      /** Arrives without sound. */
      silent?: boolean;
    } = {},
  ) {
    const { replyTo, silent } = options;
    const response = await sendFetch(
      `https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`,
      {
        method: "POST",
        signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: settings.telegramChatId,
          text: telegramHtml(uiText(html)),
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(silent ? { disable_notification: true } : {}),
          ...(keyboard?.length
            ? { reply_markup: { inline_keyboard: buttonLabels(keyboard) } }
            : {}),
          ...(replyTo !== undefined
            ? {
                reply_parameters: {
                  message_id: replyTo,
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        }),
      },
    );
    if (response.status === 429) {
      const body = (await response.json().catch(() => ({}))) as {
        parameters?: { retry_after?: number };
      };
      throw failed(response, Number(body.parameters?.retry_after));
    }
    if (!response.ok) {
      // Drains the body so the connection can be reused; only Telegram's
      // description of the refusal is kept, for the trail.
      const refusal = failed(response);
      const body = await response.text().catch(() => "");
      try {
        const description = (JSON.parse(body) as { description?: unknown })
          .description;
        if (typeof description === "string")
          refusal.detail = description.slice(0, 200);
      } catch {
        /* not JSON */
      }
      throw refusal;
    }
    // Only the id of the message is read (a notice the bot may rewrite).
    const sent = (await response.json().catch(() => undefined)) as
      | { result?: { message_id?: unknown } }
      | undefined;
    return typeof sent?.result?.message_id === "number"
      ? sent.result.message_id
      : undefined;
  }
  async function deliver(
    channel: Exclude<Channel, "telegram">,
    settings: Settings,
    event: NotificationEvent,
    text: string,
  ) {
    const signal = AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS);
    let response: Response;
    if (channel === "discord") {
      response = await sendFetch(settings.discordWebhookUrl, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: uiText(text),
          allowed_mentions: { parse: [] },
        }),
      });
    } else {
      const network = d.network();
      const body = JSON.stringify({
        event: event.type,
        level: event.level || "info",
        title: uiText(event.title),
        text: uiText(text),
        wallet: event.wallet,
        pool: event.pool,
        pair:
          event.pair || (event.pool ? poolNames().get(event.pool) : undefined),
        position: event.position,
        details: (event.details || []).map((detail) => uiText(detail)),
        signature: event.signature,
        solscanUrl: event.signature
          ? solscanUrl(event.signature, network)
          : undefined,
        network,
        sentAt: new Date(d.now()).toISOString(),
      });
      const timestamp = String(Math.floor(d.now() / 1000));
      response = await sendFetch(settings.webhookUrl, {
        method: "POST",
        signal,
        // A redirect must not re-POST the signed body to another host.
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "X-BinPilot-Event": event.type,
          "X-BinPilot-Timestamp": timestamp,
          ...(settings.webhookSecret
            ? {
                "X-BinPilot-Signature": webhookSignature(
                  settings.webhookSecret,
                  timestamp,
                  body,
                ),
              }
            : {}),
        },
        body,
      });
    }
    const retryAfter =
      response.status === 429
        ? Number(
            (
              (await response.json().catch(() => ({}))) as {
                retry_after?: number;
              }
            ).retry_after ?? response.headers.get("retry-after"),
          )
        : undefined;
    // Drain the body so the connection can be reused; content is not logged.
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw failed(response, retryAfter);
  }
  /** Telegram pair: the stored operation's name with the real ticker (cached
   * 10 min per pool and wallet), else the monitor's name, else the remembered
   * one. Bounded: a slow store or metadata provider never holds the notice,
   * and a timed-out lookup is not cached. */
  const resolved = new Map<string, { name?: string; at: number }>();
  async function resolvePair(event: NotificationEvent) {
    const fallback =
      event.pair || (event.pool ? poolNames().get(event.pool) : undefined);
    if (!event.pool || !d.pairName) return fallback;
    const key = `${event.pool}:${event.wallet || ""}`;
    const cached = resolved.get(key);
    if (cached && d.now() - cached.at < 10 * MINUTE)
      return cached.name || fallback;
    const TIMEOUT = Symbol("timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const name = await Promise.race([
        d.pairName(event.pool, event.wallet),
        new Promise<typeof TIMEOUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT), 1500);
          timer.unref?.();
        }),
      ]);
      if (name === TIMEOUT) return fallback;
      resolved.delete(key);
      resolved.set(key, { name, at: d.now() });
      while (resolved.size > 500)
        resolved.delete(resolved.keys().next().value!);
      return name || fallback;
    } catch (error) {
      logSwallowed("notify:resolvePair", error);
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** What Telegram does with this event: skip it (silenced by the owner;
   * errors always pass), fold it into the range digest, and which buttons it
   * carries. */
  async function telegramPlan(event: NotificationEvent, settings: Settings) {
    const context = await d
      .telegram?.()
      .catch(
        (error) => (logSwallowed("notify:telegramPlan", error), undefined),
      );
    if (context && event.level !== "error") {
      if (context.mutedTypes.has(event.type) && noticeMutable(event))
        return { muted: true, reason: "type-muted-by-owner" } as const;
      const until =
        event.position && POSITION_MUTABLE.has(event.type)
          ? context.mutedUntil(event.position)
          : undefined;
      if (until !== undefined && until > d.now())
        return {
          muted: true,
          reason: "position-muted-by-owner",
          mutedUntil: new Date(until).toISOString(),
        } as const;
    }
    // Buttons only resolve in the paired owner's private chat.
    const buttons =
      !!context &&
      !!d.telegramCommands?.() &&
      String(context.chatId) === String(settings.telegramChatId);
    return {
      muted: false,
      rings: noticeRings(event, context?.sound),
      buttons,
      digest:
        event.type === "range-exit" && !event.noDigest && (d.digestMs ?? 0) > 0,
      keyboard:
        buttons && event.position && BUTTON_TYPES.has(event.type)
          ? notificationKeyboard(context!.ref(event.position), {
              actions:
                !event.accumulate &&
                !event.autoGrid &&
                event.type !== "range-enter",
              mute: POSITION_MUTABLE.has(event.type),
            })
          : // TP/SL done: the closed position's PnL card.
            buttons && event.position && event.type === "exit-completed"
            ? closedNotificationKeyboard(context!.ref(event.position))
            : // An operation that stopped: its way out (each button is
              // checked and confirmed by the bot like any other tap).
              buttons && event.type === "operation-attention" && event.operation
              ? attentionKeyboard(
                  context!.opRef(event.operation.id),
                  event.operation.zapPaused
                    ? "zap-paused"
                    : event.operation.zapOut
                      ? "zap"
                      : "other",
                  !!event.operation.resumable,
                )
              : // An opening that was ended: what is left to decide.
                buttons && event.type === "opening-ended" && event.opening
                ? openingEndedKeyboard({
                    opRef: context!.opRef(event.opening.operation),
                    ...(event.position && !event.opening.closed
                      ? { ref: context!.ref(event.position) }
                      : {}),
                    rest: !!event.opening.rest,
                    empty: !!event.opening.empty,
                  })
                : // A token the automatic sweep would not sell by itself.
                  buttons && event.sweepForce
                  ? sweepForceKeyboard(event.sweepForce.mint)
                  : // A ladder's: open its next part, or look at it.
                    buttons && event.ladder
                    ? ladderNoticeKeyboard(event.ladder)
                    : undefined,
    } as const;
  }
  type Plan = Awaited<ReturnType<typeof telegramPlan>>;
  /** The digest is one message: it takes one rate slot when it goes out. */
  async function flushDigest(key: string) {
    const entries = digests.get(key) ?? [];
    if (!entries.length) {
      digests.delete(key);
      return;
    }
    if (rateLimited(d.now())) {
      schedule(() => void flushDigest(key), windowWait());
      return;
    }
    digests.delete(key);
    const settings = d.settings();
    let sent = false;
    const startedAt = d.now();
    const tries: unknown[] = [];
    let digestMessage: number | undefined;
    try {
      const result = await retrying(
        async () => {
          const sound = { silent: !entries.some((e) => e.rings) };
          digestMessage = await (entries.length === 1
            ? deliverTelegram(
                settings,
                entries[0].html,
                entries[0].keyboard,
                sound,
              )
            : deliverTelegram(
                settings,
                formatRangeDigest(entries.map((e) => e.name)),
                entries.some((e) => e.keyboard) ? digestKeyboard() : undefined,
                sound,
              ));
        },
        entries.some((e) => e.urgent),
        (failure) => tries.push(retryFields(failure, settings)),
      );
      // Possibly delivered counts as delivered: never sent again.
      sent = true;
      if (result === "uncertain")
        d.log(
          "[notify] Envio sem confirmação (telegram): pode ter chegado; resumo não reenviado.",
        );
      if (entries.length === 1)
        rememberSent("range-exit", entries[0].position, digestMessage);
      note("notice-delivery", {
        type: "range-exit",
        channel: "telegram",
        outcome: result === "sent" ? "sent" : "uncertain",
        digest: true,
        grouped: entries.length,
        names: entries.map((e) => e.name).slice(0, 30),
        messageId: digestMessage,
        attempts: tries.length + (result === "sent" ? 1 : 0),
        ...(tries.length ? { failedAttempts: tries } : {}),
        ms: d.now() - startedAt,
      });
      for (const entry of entries)
        if (entry.attempt) await remember(entry.attempt);
    } catch (error) {
      note("notice-delivery", {
        type: "range-exit",
        channel: "telegram",
        outcome: "failed",
        digest: true,
        grouped: entries.length,
        names: entries.map((e) => e.name).slice(0, 30),
        attempts: tries.length,
        failedAttempts: tries,
        error: failureText(error, settings),
        ms: d.now() - startedAt,
      });
      d.log(
        `[notify] Falha ao enviar (telegram): ${scrub(error instanceof Error ? error.message : String(error), settings)}${entries.some((e) => e.urgent) ? " — resumo descartado após novas tentativas" : ""}`,
      );
    } finally {
      for (const entry of entries)
        if (entry.attempt) release(entry.attempt, sent);
    }
  }
  /** The range now at the end of what is always in sight ("agora $41.8M –
   * $45.9M"). A slow or failed lookup leaves it out: the notice never waits
   * for it. */
  async function withRange(event: NotificationEvent) {
    if (!event.rangeNow || !d.rangeText) return event;
    const text = await d
      .rangeText(event.rangeNow)
      .catch((error) => (logSwallowed("notify:withRange", error), undefined));
    if (!text) return event;
    const lines = (event.brief || []).filter(Boolean);
    const last = lines.pop();
    return {
      ...event,
      brief: [...lines, last ? `${last} · agora ${text}` : `Agora ${text}`],
    };
  }
  /** One message per episode (notice-slots.ts). A notice that does not ring
   * rewrites the open message of its episode; one that rings, or that finds
   * none it can rewrite, goes out as a new message FIRST, and only then the
   * ones it makes stale leave the chat. */
  async function inSlot(
    settings: Settings,
    event: NotificationEvent,
    plan: NonNullable<ReturnType<typeof slotPlan>>,
    rewrite: (messageId: number | undefined) => Promise<boolean>,
    send: () => Promise<void>,
    sentAs: () => number | undefined,
  ) {
    const chatId = settings.telegramChatId;
    const keys = [
      ...new Set([...plan.closes, ...(plan.keeps ? [plan.keeps] : [])]),
    ];
    const settle = async (open: [key: string, slot: NoticeSlot][]) => {
      const messageId = sentAs();
      // Not known to have arrived: what the chat has is still the news.
      if (messageId === undefined) return;
      for (const [key, slot] of open) {
        if (slot.messageId === messageId) continue;
        if (!plan.leaves) await removeTelegram(settings, slot.messageId);
        if (key !== plan.keeps) await slots.clear(key);
      }
      if (plan.keeps)
        await slots.write(plan.keeps, event.wallet || "", {
          messageId,
          chatId,
          at: d.now(),
        });
      else for (const key of plan.closes) await slots.clear(key);
    };
    const openOf = async () => {
      const open: [string, NoticeSlot][] = [];
      for (const key of plan.closes) {
        const slot = await slots.read(key, chatId);
        if (slot) open.push([key, slot]);
      }
      return open;
    };
    // One that rings never waits for a slower message of its episode.
    if (!plan.rewrite) {
      await send();
      await slots.inTurn(keys, async () => settle(await openOf()));
      return;
    }
    await slots.inTurn(keys, async () => {
      const open = await openOf();
      const at = d.now();
      const target = open.find(([key, slot]) => slotRewritable(key, slot, at));
      if (!(await rewrite(target?.[1].messageId))) await send();
      await settle(open);
    });
  }
  /** The movement under way, said over its own open message ("1 de 2 blocos
   * prontos"): Telegram only, without a message to rewrite nothing goes out,
   * and it is not a notice (no history, dedupe or rate slot). */
  async function progress(input: NotificationEvent) {
    const settings = d.settings();
    const key = moveSlot(input);
    if (!key || !configuredChannels(settings).includes("telegram"))
      return false;
    const event = sanitize(input, settings);
    const plan = await telegramPlan(event, settings);
    if (plan.muted) return false;
    const html = formatTelegramNotification(
      event,
      d.network(),
      await resolvePair(event),
    );
    return slots.inTurn([key], async () => {
      const open = await slots.read(key, settings.telegramChatId);
      if (!open || !slotRewritable(key, open, d.now())) return false;
      if (
        !(await rewriteTelegram(settings, open.messageId, html, plan.keyboard))
      )
        return false;
      await slots.write(key, event.wallet || "", { ...open, at: d.now() });
      return true;
    });
  }
  async function sendNow(
    event: NotificationEvent,
    settings: Settings,
    planned?: Plan,
    /** Handed to the digest when Telegram folds the notice into it. */
    attempt?: Attempt,
  ) {
    const channels = configuredChannels(settings);
    const network = d.network();
    const critical = urgent(event);
    const report: Partial<Record<Channel, string>> = {};
    const startedAt = d.now();
    // A notice that leaves late says when it is from: one kept through an
    // outage counts from its first attempt, any other from this send's
    // start. Asked by each try, at the time it leaves: the retries of one
    // send run for minutes.
    const since = attempt?.firstAt ?? startedAt;
    const lateNow = () => lateNoticeLine(since, d.now(), attempt?.final);
    /** Per channel: what was sent, the failed attempts on the way. */
    const facts: Partial<
      Record<
        Channel,
        {
          tries: unknown[];
          messageId?: number;
          html?: string;
          buttons?: string[][];
          muted?: Record<string, unknown>;
          /** Arrived without sound; over the message it says it rewrote. */
          silent?: boolean;
          rewrote?: boolean;
        }
      >
    > = {};
    const work = channels.map(async (channel) => {
      const fact = (facts[channel] = { tries: [] as unknown[] });
      if (channel !== "telegram") {
        const result = await retrying(
          () => {
            const late = lateNow();
            return deliver(
              channel,
              settings,
              event,
              formatNotification(
                late
                  ? { ...event, details: [late, ...(event.details || [])] }
                  : event,
                network,
                channel === "discord" ? escapeDiscord : undefined,
              ),
            );
          },
          critical,
          (failure) => fact.tries.push(retryFields(failure, settings)),
          attempt?.final,
        );
        if (result === "uncertain") report[channel] = POSSIBLY_DELIVERED;
        return;
      }
      const plan = planned ?? (await telegramPlan(event, settings));
      if (plan.muted) {
        report.telegram = "silenciado";
        Object.assign(fact, {
          muted: {
            reason: plan.reason,
            ...("mutedUntil" in plan ? { mutedUntil: plan.mutedUntil } : {}),
          },
        });
        return;
      }
      const name = await resolvePair(event);
      const ranged = await withRange(
        plan.keyboard && event.buttonDetails
          ? { ...event, details: event.buttonDetails }
          : event,
      );
      // "Este aviso é de…" among the lines read without opening the message
      // (never folded), on a line of its own after the range's.
      const written = (late: string | undefined) =>
        formatTelegramNotification(
          late ? { ...ranged, brief: [...(ranged.brief || []), late] } : ranged,
          network,
          name,
        );
      let html = written(lateNow());
      if (plan.digest) {
        const key = event.wallet || "global";
        const entries = digests.get(key) ?? [];
        if (!entries.length) schedule(() => void flushDigest(key), d.digestMs!);
        entries.push({
          html,
          name: name || (event.position ? short(event.position) : "?"),
          ...(plan.keyboard ? { keyboard: plan.keyboard } : {}),
          urgent: critical,
          rings: plan.rings,
          ...(attempt ? { attempt } : {}),
          ...(event.position ? { position: event.position } : {}),
        });
        digests.set(key, entries);
        report.telegram = "agrupado";
        return;
      }
      let messageId: number | undefined;
      Object.assign(fact, {
        html,
        buttons: plan.keyboard?.map((row) => row.map((item) => item.text)),
      });
      const earlier = takeRewritable(event);
      const answered = takeRewritable(event, ANSWERS);
      const rewrite = async (id: number | undefined) => {
        if (
          id === undefined ||
          !(await rewriteTelegram(settings, id, html, plan.keyboard))
        )
          return false;
        messageId = id;
        Object.assign(fact, { rewrote: true });
        return true;
      };
      const send = async () => {
        const result = await retrying(
          async () => {
            // The words of the try that leaves (see `lateNow`).
            html = written(lateNow());
            Object.assign(fact, { html });
            messageId = await deliverTelegram(settings, html, plan.keyboard, {
              replyTo: answered?.messageId,
              silent: !plan.rings,
            });
          },
          critical,
          (failure) => fact.tries.push(retryFields(failure, settings)),
          attempt?.final,
        );
        if (result === "uncertain") report.telegram = POSSIBLY_DELIVERED;
        else if (!plan.rings) Object.assign(fact, { silent: true });
      };
      // The exit this return answers (CLOSES), else a message of its own.
      const fresh = async () => {
        if (!(await rewrite(earlier?.messageId))) await send();
      };
      const slot = slotPlan(event, plan.rings);
      if (slot)
        await inSlot(settings, event, slot, rewrite, fresh, () => messageId);
      else await fresh();
      Object.assign(fact, { messageId });
      // Words that must reach the owner (`noDigest`) are not rewritten away.
      if (!event.noDigest) rememberSent(event.type, event.position, messageId);
      // Where the notice went, for the bot to rewrite it if the operation
      // is closed and replaced by itself (opening-reanchor).
      if (
        messageId !== undefined &&
        plan.keyboard &&
        event.type === "operation-attention" &&
        event.operation
      )
        await d
          .attentionSent?.({
            operation: event.operation.id,
            wallet: event.wallet,
            chatId: Number(settings.telegramChatId),
            messageId,
          })
          .catch((error) => (logSwallowed("notify:sendNow", error), undefined));
    });
    const results = await Promise.allSettled(work);
    results.forEach((result, index) => {
      const channel = channels[index];
      if (result.status === "fulfilled") {
        report[channel] ??= "ok";
        if (report[channel] === POSSIBLY_DELIVERED) {
          const last = facts[channel]?.tries.at(-1) as
            | { error?: string }
            | undefined;
          d.log(
            `[notify] Envio sem confirmação (${channel}): ${last?.error ?? "?"} — pode ter chegado; não reenviado: ${event.title}`,
          );
        }
      } else {
        const detail = scrub(
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
          settings,
        );
        report[channel] = detail;
        d.log(
          `[notify] Falha ao enviar (${channel}): ${detail}${
            attempt?.kept
              ? ` — aviso guardado; nova tentativa no próximo ciclo: ${event.title}`
              : critical
                ? ` — aviso descartado após novas tentativas: ${event.title}`
                : ""
          }`,
        );
      }
      // One line per channel: how it ended, with the message that left.
      const fact = facts[channel];
      const outcome =
        result.status === "rejected"
          ? "failed"
          : report[channel] === "silenciado"
            ? "muted"
            : report[channel] === "agrupado"
              ? "digest-queued"
              : report[channel] === POSSIBLY_DELIVERED
                ? "uncertain"
                : "sent";
      note("notice-delivery", {
        ...noticeIdentity(event),
        channel,
        outcome,
        critical,
        attempts: (fact?.tries.length ?? 0) + (outcome === "sent" ? 1 : 0),
        ...(fact?.tries.length ? { failedAttempts: fact.tries } : {}),
        ...(fact?.messageId !== undefined ? { messageId: fact.messageId } : {}),
        ...(fact?.silent ? { silent: true } : {}),
        ...(fact?.rewrote ? { rewrote: true } : {}),
        ...(fact?.html ? { text: fact.html.split("\n").slice(0, 60) } : {}),
        ...(fact?.buttons ? { buttons: fact.buttons } : {}),
        ...(fact?.muted ?? {}),
        ...(result.status === "rejected"
          ? { error: failureText(result.reason, settings) }
          : {}),
        ms: d.now() - startedAt,
      });
    });
    return report;
  }
  /** The notice key was delivered after this attempt was raised. */
  async function deliveredSince(attempt: Attempt) {
    await writing.get(attempt.key)?.catch(() => undefined);
    const state = await d
      .get<NotificationState>("notification-state", attempt.key)
      .catch(
        (error) => (logSwallowed("notify:deliveredSince", error), undefined),
      );
    return state?.deliveredAt !== undefined && state.deliveredAt > attempt.at;
  }
  /** Send queued warnings/errors as the rate window frees up. */
  function drainLater() {
    if (draining || !queue.length) return;
    draining = true;
    schedule(() => {
      void (async () => {
        try {
          while (queue.length && !rateLimited(d.now())) {
            const attempt = queue.shift()!;
            // Its notice key reached the owner while it waited (another
            // attempt of the same subject, delivered or possibly delivered):
            // not sent twice.
            if (await deliveredSince(attempt)) {
              sent.pop();
              note("notice-suppressed", {
                ...noticeIdentity(attempt.event),
                reason: "delivered-while-queued",
              });
              release(attempt, true);
              continue;
            }
            const delivery = sendNow(
              attempt.event,
              d.settings(),
              undefined,
              attempt,
            )
              .then((report) => settle(attempt, report))
              .catch((error) => {
                release(attempt);
                d.log(
                  `[notify] Falha ao enviar da fila: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
                );
              });
            // In order, but a delivery that keeps retrying (warnings: up to
            // 5 min) never holds the queued notices behind it.
            await Promise.race([
              delivery,
              new Promise<void>((resolve) =>
                schedule(resolve, NOTIFICATION_TIMEOUT_MS),
              ),
            ]);
          }
        } finally {
          draining = false;
          drainLater();
        }
      })();
    }, windowWait());
  }
  /** The notice on the panel's history (silenced ones too): one row per
   * subject until its notice is delivered, however many attempts and
   * versions that takes (historyRows), with the latest text and the time it
   * was raised. */
  function recordHistory(attempt: Attempt, muted: boolean) {
    if (!d.history) return;
    try {
      const { event, key, fingerprint } = attempt;
      for (const [subject, row] of historyRows)
        if (attempt.at - row.start >= NOTIFICATION_DEDUPE_MS)
          historyRows.delete(subject);
      const open = historyRows.get(key);
      const same = open?.fingerprint === fingerprint;
      // Already written as it is: nothing to rewrite.
      if (open && same && open.muted === muted) return;
      // An outbox resend after a restart: the row of its first attempt.
      const start = open?.start ?? attempt.firstAt ?? attempt.at;
      const at = !open ? start : same ? open.at : attempt.at;
      const id =
        open?.id ??
        createHash("sha256")
          .update(`${key}\n${start}`)
          .digest("hex")
          .slice(0, 32);
      const row = { id, start, at, fingerprint };
      historyRows.set(key, { ...row, muted });
      const pair =
        event.pair || (event.pool ? poolNames().get(event.pool) : undefined);
      void d
        .history(
          noticeHistoryEntry(event, id, at, { pair, muted }),
          event.wallet || "",
        )
        .catch((error) => {
          if (historyRows.get(key)?.id === id) historyRows.set(key, row);
          logSwallowed("notify:history", error);
        });
    } catch (error) {
      logSwallowed("notify:history#2", error);
    }
  }
  /** Rate limit, the cooldown mark, then delivery. `handOver`: the queue or
   * the digest keeps the attempt open (they end it). */
  async function attemptSend(
    attempt: Attempt,
    settings: Settings,
    channels: Channel[],
    handOver: () => void,
  ): Promise<Report | undefined> {
    const { event, key, at: now } = attempt;
    const plan = channels.includes("telegram")
      ? await telegramPlan(event, settings)
      : undefined;
    // Silenced on Telegram, or folded into its digest (counted when sent):
    // only another channel delivering now takes a rate slot.
    const direct =
      channels.some((channel) => channel !== "telegram") ||
      (!!plan && !plan.muted && !plan.digest);
    const limited = direct && rateLimited(now);
    try {
      d.trail?.("notice", {
        type: event.type,
        level: event.level,
        title: event.title,
        details: event.details,
        subject: event.subject,
        position: event.position,
        pool: event.pool,
        pair: event.pair,
        signature: event.signature,
        channels,
        // Labels only: the callback data is a reference valid in the chat.
        buttons:
          plan && !plan.muted
            ? plan.keyboard?.map((row) => row.map((item) => item.text))
            : undefined,
        ...(plan?.muted ? { reason: plan.reason } : {}),
        outcome: !limited
          ? plan?.muted
            ? "muted-on-telegram"
            : plan && !plan.muted && plan.digest
              ? "digest"
              : "sending"
          : urgent(event)
            ? "queued"
            : "dropped-rate-limit",
      });
    } catch {
      /* diagnostics never hold a notice */
    }
    if (!limited || urgent(event)) recordHistory(attempt, !!plan?.muted);
    if (limited && !urgent(event)) {
      if (now - droppedLogged > MINUTE) {
        droppedLogged = now;
        d.log(
          "[notify] Limite de envio atingido; avisos informativos descartados.",
        );
      }
      return undefined;
    }
    // Mark the attempt before sending, the cooldown only: a failing provider
    // must not turn a flapping condition into a retry storm. The dedupe of
    // the delivered notice it keeps is written again once this one is.
    await writeState(key, event.wallet || "", (current) => ({
      lastSentAt: now,
      fingerprint: current?.fingerprint ?? "",
      ...(current?.fingerprint
        ? { deliveredAt: current.deliveredAt ?? current.lastSentAt }
        : {}),
    }));
    if (limited) {
      // Never dropped: waits for the window (bounded queue, oldest first).
      if (queue.length >= QUEUE_LIMIT) {
        const dropped = queue.shift()!;
        release(dropped);
        note("notice-dropped", {
          ...noticeIdentity(dropped.event),
          reason: "queue-full",
          queueLimit: QUEUE_LIMIT,
        });
        d.log(`[notify] Fila cheia; aviso descartado: ${dropped.event.title}`);
      }
      queue.push(attempt);
      handOver();
      drainLater();
      return Object.fromEntries(
        channels.map((channel) => [channel, "na fila"]),
      ) as Report;
    }
    const report = await sendNow(event, settings, plan, attempt);
    await settle(attempt, report);
    if (!delivered(report) && report.telegram === "agrupado") handOver();
    return report;
  }
  const outboxOn = !!d.list && !!d.remove;
  /** One record per notice: the same notice raised twice is one record. */
  const outboxId = (attempt: Pick<Attempt, "key" | "fingerprint">) =>
    createHash("sha256").update(attemptId(attempt)).digest("hex").slice(0, 32);
  /** Written before the first attempt: false when the store refused it (the
   * notice is then only retried like any other). */
  async function keep(attempt: Attempt, uncertainResendAt?: number) {
    const uncertainAt = uncertainResendAt === undefined ? undefined : d.now();
    const id = outboxId(attempt);
    try {
      await d.put<NotificationOutboxEntry>(
        NOTIFICATION_OUTBOX_KIND,
        id,
        attempt.event.wallet || "",
        {
          id,
          event: attempt.event,
          at: attempt.firstAt ?? attempt.at,
          ...(uncertainResendAt !== undefined
            ? { uncertainResendAt, uncertainAt }
            : {}),
        },
      );
      return true;
    } catch (error) {
      logSwallowed("notify:keep", error);
    }
    return false;
  }
  async function unkeep(id: string) {
    await d
      .remove?.(NOTIFICATION_OUTBOX_KIND, id)
      .catch((error) => logSwallowed("notify:unkeep", error));
  }
  /** Each notice of the outbox, oldest first, sent again unless its first
   * attempt is still on its way; removed once delivered (or found already
   * delivered). Past NOTIFICATION_OUTBOX_LIMIT or MAX_AGE, dropped and
   * logged. Resolves to how many were delivered. */
  async function flushOutbox() {
    if (!outboxOn) return 0;
    let rows: NotificationOutboxEntry[] | undefined;
    try {
      rows = await d.list!<NotificationOutboxEntry>(NOTIFICATION_OUTBOX_KIND);
    } catch (error) {
      logSwallowed("notify:flushOutbox", error);
    }
    if (!rows) return 0;
    const valid = rows.filter(
      (row) =>
        typeof row?.id === "string" &&
        typeof row.event?.type === "string" &&
        Number.isFinite(row.at),
    );
    const now = d.now();
    const expired = valid.filter(
      (row) => now - row.at > NOTIFICATION_OUTBOX_MAX_AGE_MS,
    );
    const entries = valid
      .filter((row) => !expired.includes(row))
      .sort((a, b) => a.at - b.at);
    const full = entries.splice(
      0,
      Math.max(0, entries.length - NOTIFICATION_OUTBOX_LIMIT),
    );
    for (const [reason, dropped] of [
      ["outbox-expired", expired],
      ["outbox-full", full],
    ] as const)
      for (const entry of dropped) {
        await unkeep(entry.id);
        note("notice-dropped", { ...noticeIdentity(entry.event), reason });
        d.log(
          `[notify] Aviso de proteção não entregue ${reason === "outbox-full" ? "(caixa de saída cheia)" : "em 24 h"}; descartado: ${entry.event.title}`,
        );
      }
    let sent = 0;
    for (const entry of entries) {
      const last = entry.uncertainResendAt;
      if (typeof last === "number" && now < last) continue;
      const running = attempts.get(
        attemptId({
          key: notificationKey(entry.event),
          fingerprint: notificationFingerprint(entry.event),
        }),
      );
      if (running) continue;
      try {
        const final = typeof last === "number";
        const started = await submit(entry.event, true, {
          at: entry.at,
          ...(final ? { final, uncertainAt: entry.uncertainAt ?? 0 } : {}),
        });
        // No channel configured: kept for when there is one (or its age).
        const done = !!started && (await started.outcome);
        if (done) sent++;
        // Left unconfirmed again: settle re-kept it for its last send.
        if (!done || (!final && started?.uncertain?.())) continue;
        // Suppressed as already delivered: only if the row is still the one
        // listed (an attempt that just ended may have re-kept it meanwhile).
        if (!started?.attempted) {
          const current = await d
            .get<NotificationOutboxEntry>(NOTIFICATION_OUTBOX_KIND, entry.id)
            .catch(() => null);
          if (current && current.uncertainResendAt !== last) continue;
        }
        // Delivered, or its last send went out (its earlier sends may have
        // arrived; never a fourth). A last send that provably failed stays
        // and is tried again next tick: nothing of it arrived.
        await unkeep(entry.id);
      } catch (error) {
        logSwallowed("notify:flushOutbox#2", error);
      }
    }
    return sent;
  }
  let outboxPass: Promise<number> | undefined;
  /** Past the dedupe and the cooldown, then attemptSend. `again`: the caller
   * keeps its own record of what was delivered and is trying a notice that
   * never was: the cooldown (marked by its own earlier attempt) does not
   * hold it back. Only a delivery writes the dedupe, so this very notice
   * delivered inside its window, with no attempt of the key since, was
   * told: nothing more is owed. `held`: that record is the outbox (a resend
   * of flushOutbox), with when it was first attempted. A one-shot protective
   * notice sent for the first time is written to the outbox and removed once
   * delivered. `outcome`: whether its delivery, once ended, delivered it. */
  async function submit(
    input: NotificationEvent,
    again: boolean,
    held?: { at: number; final?: boolean; uncertainAt?: number },
  ) {
    const settings = d.settings();
    const channels = configuredChannels(settings);
    if (!channels.length) {
      note("notice-suppressed", {
        ...noticeIdentity(input),
        reason: "no-channel-configured",
      });
      return undefined;
    }
    const event = sanitize(input, settings);
    const now = d.now();
    const key = notificationKey(event);
    const previous = await d.get<NotificationState>("notification-state", key);
    const attempt = newAttempt(event, key, now);
    if (held) attempt.firstAt = held.at;
    if (held?.final) attempt.final = true;
    if (again) {
      // A record of an older version (marked before sending), or one a later
      // cooldown mark carried over, proves nothing. The outbox's last send
      // of an unconfirmed notice knows its record proves nothing either.
      // The last send of an unconfirmed notice: only a delivery after it was
      // found unconfirmed counts.
      const at = previous?.deliveredAt;
      if (
        (!held?.final || (at !== undefined && at > (held.uncertainAt ?? 0))) &&
        previous?.fingerprint === attempt.fingerprint &&
        at !== undefined &&
        at >= previous.lastSentAt &&
        now - at >= 0 &&
        now - at < NOTIFICATION_DEDUPE_MS
      ) {
        note("notice-suppressed", {
          ...noticeIdentity(event),
          reason: "already-delivered",
          sinceDeliveredMs: now - at,
        });
        return { report: undefined, outcome: Promise.resolve(true) };
      }
    } else if (!shouldNotify(event, previous, now)) {
      note("notice-suppressed", {
        ...noticeIdentity(event),
        ...suppressionReason(event, previous, now),
      });
      return undefined;
    }
    // The same notice already on its way (queued, retrying, in the digest):
    // not sent twice, its delivery answers for both.
    const running = attempts.get(attemptId(attempt));
    if (running) {
      note("notice-suppressed", {
        ...noticeIdentity(event),
        reason: "same-notice-in-flight",
      });
      return { report: undefined, outcome: running.outcome };
    }
    attempts.set(attemptId(attempt), attempt);
    // Released here unless the queue or the digest took it over.
    let open = false;
    try {
      const first = !again && outboxOn && OUTBOX_TYPES.has(event.type);
      attempt.kept = !!held || (first && (await keep(attempt)));
      if (first && attempt.kept) {
        note("notice-kept", noticeIdentity(event));
        // Unconfirmed: settle re-kept it for its last send.
        void attempt.outcome.then((done) =>
          done && !attempt.uncertain ? unkeep(outboxId(attempt)) : undefined,
        );
      }
      const report = await attemptSend(attempt, settings, channels, () => {
        open = true;
      });
      return {
        report,
        outcome: attempt.outcome,
        attempted: true,
        uncertain: () => !!attempt.uncertain,
      };
    } finally {
      if (!open) release(attempt);
    }
  }
  return {
    /** Dedupe, cooldown and rate limit, then deliver. Resolves to the per
     * channel report, or undefined when suppressed / nothing configured. */
    async send(input: NotificationEvent, options: { again?: boolean } = {}) {
      return (await submit(input, !!options.again))?.report;
    },
    /** `send` with `again`, resolved once the delivery ended (a queued or
     * digest-folded notice is waited for): true when it was delivered
     * (`delivered`) or already had been. False: no channel configured,
     * dropped by the rate limit (informative), or not delivered. */
    async deliver(input: NotificationEvent) {
      const started = await submit(input, true);
      return started ? started.outcome : false;
    },
    /** "Enviar teste": bypasses dedupe and cooldown, still rate limited. */
    async test() {
      const settings = d.settings();
      const channels = configuredChannels(settings);
      if (!channels.length)
        throw new Error(
          "Configure Telegram, Discord ou um webhook antes de enviar o teste.",
        );
      if (rateLimited(d.now()))
        throw new Error("Muitas notificações em sequência. Aguarde 1 minuto.");
      return sendNow(
        {
          type: "test",
          title: "Notificação de teste",
          details: ["Os alertas das automações chegarão por este canal."],
          level: "info",
        },
        settings,
      );
    },
    /** The one-shot protective notices not delivered yet (the outbox, also
     * those of before a restart), sent again: from the engine's tick. A
     * pass still going on (a resend waiting for its retries) is not started
     * twice. Resolves to how many were delivered; never throws. */
    flushOutbox() {
      outboxPass ??= flushOutbox()
        .catch((error) => logSwallowed("notify:flushOutbox#3", error))
        .then((sent) => (typeof sent === "number" ? sent : 0))
        .finally(() => {
          outboxPass = undefined;
        });
      return outboxPass;
    },
    progress,
    /** A movement of this position has its message open: its end rewrites it,
     * so it is never held back for a digest. */
    async moveOpen(event: NotificationEvent) {
      const settings = d.settings();
      const key = moveSlot(event);
      if (!key || !configuredChannels(settings).includes("telegram"))
        return false;
      return slots.inTurn([key], async () => {
        const open = await slots.read(key, settings.telegramChatId);
        return !!open && slotRewritable(key, open, d.now());
      });
    },
    /** Pending digests and queued notices (tests, shutdown). */
    pending: () => ({
      queued: queue.length,
      digests: [...digests.values()].reduce((n, e) => n + e.length, 0),
    }),
  };
}

const notifier = () =>
  (runtime.binpilotNotifier ??= createNotifier({
    settings: notificationSettings,
    fetch: (...args) => fetch(...args),
    now: Date.now,
    get,
    put,
    list,
    remove,
    log: (message) => console.error(message),
    network: () => serverEnv().SOLANA_NETWORK,
    pairName: storedPairName,
    // Loaded when a notice asks: the market cap lookup imports this module.
    rangeText: async (range) =>
      (await import("./notice-range")).noticeRangeText(range),
    telegram: () => telegramNotifyContext(),
    telegramCommands: () => telegramCommandSettings().enabled,
    trail: (event, fields) => telegramTrail().record(event, fields),
    history: (entry, wallet) =>
      put(NOTIFICATION_HISTORY_KIND, entry.id, wallet, entry),
    attentionSent: (notice) =>
      rememberAttentionNotice({
        opId: notice.operation,
        ...(notice.wallet ? { wallet: notice.wallet } : {}),
        chatId: notice.chatId,
        messageId: notice.messageId,
        at: Date.now(),
      }),
    digestMs: 20_000,
  }));

/** Fire and forget: never awaits the provider, never throws to the caller. */
export function notify(event: NotificationEvent) {
  try {
    void notifier()
      .send(event)
      .catch((error) =>
        console.error(
          "[notify] Falha ao preparar a notificação:",
          redactSecrets(error instanceof Error ? error.message : String(error)),
        ),
      );
  } catch (error) {
    console.error(
      "[notify] Configuração de notificações ilegível:",
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}
/** For a notice whose sender keeps it on record until it arrived
 * (opening-hold.ts): resolves once its delivery ended (one waiting for the
 * rate window or the digest is waited for), true when a channel delivered
 * it, or the owner silenced it on Telegram and no other channel failed it.
 * False: no channel is configured, dropped by the rate limit (informative),
 * or every channel failed past its retries (warnings: about five minutes).
 * Never throws. */
export async function notifyDelivered(event: NotificationEvent) {
  try {
    return await notifier().deliver(event);
  } catch (error) {
    console.error(
      "[notify] Falha ao entregar a notificação:",
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}
/** The movement under way over its own message (Telegram only). Fire and
 * forget: never throws, and says nothing without a message to rewrite. */
export function notifyProgress(event: NotificationEvent) {
  try {
    void notifier()
      .progress(event)
      .catch((error) => logSwallowed("notify:notifyProgress", error));
  } catch (error) {
    logSwallowed("notify:notifyProgress#2", error);
  }
}
/** The position's movement has its message open on Telegram. Never throws. */
export async function moveMessageOpen(event: NotificationEvent) {
  let open = false;
  try {
    open = await notifier().moveOpen(event);
  } catch (error) {
    logSwallowed("notify:moveMessageOpen", error);
  }
  return open;
}
export const sendTestNotification = () => notifier().test();
/** From the engine's one-minute tick: the one-shot protective notices that
 * were not delivered (an outage past their retries, a restart) are sent
 * again until a channel takes them. Never throws. */
export function flushNotificationOutbox(): Promise<number> {
  try {
    return notifier().flushOutbox();
  } catch (error) {
    logSwallowed("notify:flushNotificationOutbox", error);
  }
  return Promise.resolve(0);
}
/** Like notify(), but resolves when delivery finished or after `timeoutMs`
 * (engine shutdown: the process is about to exit). Never throws. */
export async function notifyAndWait(
  event: NotificationEvent,
  timeoutMs = 3000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notifier()
        .send(event)
        .catch(
          (error) => (logSwallowed("notify:notifyAndWait", error), undefined),
        ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    /* configuration unreadable: same as notify() */
  } finally {
    if (timer) clearTimeout(timer);
  }
}
