/** "Marcar como lido" of the panel's alerts (bell and /alertas), per viewer:
 * pure model, kept in the browser's localStorage by use-alerts-inbox.ts.
 *
 * An item is read when the state holds its key with the same signature.
 * - Live conditions ("Fora da faixa ↑", "Perto da borda"...): `rearm`. One
 *   that is gone from a complete list (the condition ended) is forgotten,
 *   so the next time it starts it is unread again; one whose signature
 *   changed (out of range above → below) is unread again.
 * - Notices (the bot's history): read by id, never re-armed.
 * An entry absent from a complete list and not seen for READ_PRUNE_MS is
 * dropped (a notice the engine no longer keeps). A list still loading (or
 * whose read failed) never drops anything: the marks wait for it. */
export type ReadEntry = { sig: string; readAt: number; seen: number };
export type ReadState = Record<string, ReadEntry>;
export type ReadItem = { key: string; sig: string };

export const READ_PRUNE_MS = 7 * 86_400_000;
/** At most this many entries are kept (oldest seen dropped first). */
export const READ_STATE_LIMIT = 2000;

/** What makes a live alert "the same": its own signature, else its title
 * (which carries the ↑/↓ of an out-of-range alert). */
export const alertSignature = (alert: { signature?: string; title: string }) =>
  alert.signature ?? alert.title;

/** The live alerts of an operation ("Operação parcial", "Verificar
 * operação"): this prefix and the operation's id. */
export const OPERATION_ALERT_PREFIX = "op-";
/** The live list is complete for an alert once ITS read loaded: the
 * operations' alerts come from the operations read, the others from the
 * positions (with the alert rules). The two answer in any order: one landing
 * first never ends the other's alerts. */
export const liveAlertsComplete =
  (positions: boolean, operations: boolean) => (key: string) =>
    key.startsWith(OPERATION_ALERT_PREFIX) ? operations : positions;

export const isRead = (state: ReadState, item: ReadItem) =>
  state[item.key]?.sig === item.sig;

export function markRead(
  state: ReadState,
  items: ReadItem[],
  now: number,
): ReadState {
  if (!items.length) return state;
  const next = { ...state };
  for (const item of items)
    next[item.key] = { sig: item.sig, readAt: now, seen: now };
  return next;
}

/** The state against the items listed now. `complete`: the list is the
 * whole truth (data loaded), so an absent live alert has ended; per key when
 * its items come from reads that load apart (liveAlertsComplete). Returns
 * the same object when nothing changed. */
export function reconcileReadState(
  state: ReadState,
  items: ReadItem[],
  now: number,
  options: { complete: boolean | ((key: string) => boolean); rearm: boolean },
): ReadState {
  const { complete, rearm } = options;
  const loaded = typeof complete === "function" ? complete : () => complete;
  const present = new Map(items.map((item) => [item.key, item.sig]));
  let next: ReadState | undefined;
  const edit = () => (next ??= { ...state });
  for (const [key, entry] of Object.entries(state)) {
    const sig = present.get(key);
    if (sig === undefined) {
      if (loaded(key) && (rearm || now - entry.seen > READ_PRUNE_MS))
        delete edit()[key];
    } else if (sig !== entry.sig) delete edit()[key];
    // `seen` is only moved forward once an hour: no write on every poll.
    else if (now - entry.seen > 3_600_000)
      edit()[key] = { ...entry, seen: now };
  }
  return next ?? state;
}

/** Parsed from storage; anything unreadable is dropped. */
export function parseReadState(raw: string | null | undefined): ReadState {
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const state: ReadState = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>))
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as ReadEntry).sig === "string" &&
      Number.isFinite((entry as ReadEntry).readAt) &&
      Number.isFinite((entry as ReadEntry).seen)
    ) {
      const { sig, readAt, seen } = entry as ReadEntry;
      state[key] = { sig, readAt, seen };
    }
  return state;
}

export function serializeReadState(state: ReadState): string {
  const rows = Object.entries(state);
  if (rows.length > READ_STATE_LIMIT)
    rows.sort((a, b) => b[1].seen - a[1].seen).splice(READ_STATE_LIMIT);
  return JSON.stringify(Object.fromEntries(rows));
}
