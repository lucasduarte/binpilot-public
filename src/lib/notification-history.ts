import type { NotificationEvent, NotificationType } from "./notify";

/** The notices the bot raised (what goes to Telegram), kept for the panel's
 * /alertas page: newest first, read-only. One record per notice that passed
 * dedupe and cooldown (store kind NOTIFICATION_HISTORY_KIND), already
 * redacted (notify.ts sanitize), plain text: no HTML, no buttons, no chat ids.
 * Bounded: NOTIFICATION_HISTORY_LIMIT records and NOTIFICATION_HISTORY_DAYS
 * days (store.ts pruneEphemeralRecords; the reader applies both too).
 * Pure: imported by the panel for its types. */
export const NOTIFICATION_HISTORY_KIND = "notification-history";
export const NOTIFICATION_HISTORY_LIMIT = 500;
export const NOTIFICATION_HISTORY_DAYS = 30;
const DAY = 86_400_000;

export interface NoticeHistoryEntry {
  id: string;
  /** ISO time it was raised. */
  at: string;
  type: NotificationType;
  level: "info" | "warning" | "error";
  title: string;
  pair?: string;
  pool?: string;
  position?: string;
  details: string[];
  signature?: string;
  /** The owner silenced it on Telegram (type or position): it did not reach
   * the chat, only this page. */
  muted?: boolean;
}

const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : undefined;

/** The record of one notice. `id` must be unique per notice (the caller
 * hashes its fingerprint with the time it was first raised: the retries of
 * its delivery rewrite this same record). */
export function noticeHistoryEntry(
  event: NotificationEvent,
  id: string,
  at: number,
  extra: { pair?: string; muted?: boolean } = {},
): NoticeHistoryEntry {
  const pair = text(extra.pair || event.pair, 80);
  return {
    id,
    at: new Date(at).toISOString(),
    type: event.type,
    level: event.level || "info",
    title: text(event.title, 300) || "",
    ...(pair ? { pair } : {}),
    ...(event.pool ? { pool: event.pool } : {}),
    ...(event.position ? { position: event.position } : {}),
    details: (event.details || [])
      .filter((line): line is string => typeof line === "string" && !!line)
      .slice(0, 20)
      .map((line) => line.slice(0, 600)),
    ...(event.signature ? { signature: event.signature } : {}),
    ...(extra.muted ? { muted: true } : {}),
  };
}

/** What the panel gets: this wallet's notices and the global ones (no
 * wallet), valid rows only, newest first, inside the bounds. */
export function noticeHistoryView(
  rows: { wallet: string; value: unknown }[],
  wallet: string,
  now: number,
): NoticeHistoryEntry[] {
  const since = now - NOTIFICATION_HISTORY_DAYS * DAY;
  return rows
    .filter((row) => row.wallet === wallet || row.wallet === "")
    .map((row) => row.value as NoticeHistoryEntry)
    .filter(
      (entry) =>
        !!entry &&
        typeof entry.id === "string" &&
        typeof entry.title === "string" &&
        typeof entry.type === "string" &&
        Number.isFinite(Date.parse(entry.at)) &&
        Date.parse(entry.at) >= since,
    )
    .map((entry) => ({
      ...entry,
      details: Array.isArray(entry.details) ? entry.details : [],
    }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, NOTIFICATION_HISTORY_LIMIT);
}

/** The kinds the /alertas page filters by. */
export const NOTICE_KINDS: {
  key: string;
  label: string;
  match: (entry: Pick<NoticeHistoryEntry, "type" | "level">) => boolean;
}[] = [
  {
    key: "range",
    label: "Faixa",
    match: (e) =>
      e.type === "range-exit" ||
      e.type === "range-enter" ||
      e.type === "accumulate-below",
  },
  {
    key: "tpsl",
    label: "TP/SL",
    match: (e) => e.type.startsWith("exit-"),
  },
  {
    key: "follow",
    label: "Rebalanceamento",
    match: (e) => e.type.startsWith("follow-"),
  },
  { key: "error", label: "Falhas", match: (e) => e.level === "error" },
  {
    key: "other",
    label: "Outros",
    match: (e) => !NOTICE_KINDS.slice(0, 4).some((kind) => kind.match(e)),
  },
];
