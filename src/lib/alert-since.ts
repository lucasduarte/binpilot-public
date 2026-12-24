/** Since when each live position alert ("Fora da faixa ↑", "Perto da borda",
 * "Liquidez abaixo do limite") is on, as this browser saw it: the panel
 * alerts carry the time of the last read, so one on for hours read as new.
 * Pure model, kept in localStorage by use-alerts-inbox.ts.
 *
 * - `exact`: the alert appeared between two reads this browser made less
 *   than SINCE_GAP_MS apart, so it began at `since` (to the read).
 * - Not exact: it was already on at `since` (first look of the panel, or
 *   back after a gap with nobody watching): it began at `since` or before.
 * A signature change (out of range above → below) starts again. An alert
 * absent from a complete list ended and is forgotten. A list still loading
 * changes nothing. */

import { uiLocale } from "./i18n";
export type SinceEntry = {
  sig: string;
  since: number;
  /** Last read that still listed it. */
  seen: number;
  exact: boolean;
};
export type SinceState = {
  entries: Record<string, SinceEntry>;
  /** Last complete read: a new alert is exact when this is recent. */
  checked?: number;
};
export type SinceItem = { key: string; sig: string };

/** Longer than this without a read: what happened in between was not seen. */
export const SINCE_GAP_MS = 10 * 60_000;
/** `seen`/`checked` move forward at most this often (fewer storage writes). */
export const SINCE_STEP_MS = 60_000;

export function reconcileSince(
  state: SinceState,
  items: SinceItem[],
  now: number,
  complete: boolean,
): SinceState {
  if (!complete) return state;
  const watched =
    state.checked !== undefined && now - state.checked <= SINCE_GAP_MS;
  const entries: Record<string, SinceEntry> = {};
  let changed = false;
  for (const item of items) {
    const old = state.entries[item.key];
    if (old && old.sig === item.sig && now - old.seen <= SINCE_GAP_MS) {
      if (now - old.seen >= SINCE_STEP_MS) {
        entries[item.key] = { ...old, seen: now };
        changed = true;
      } else entries[item.key] = old;
      continue;
    }
    // New, turned to the other side, or back after a gap.
    entries[item.key] = {
      sig: item.sig,
      since: now,
      seen: now,
      exact: watched && (!old || old.sig !== item.sig),
    };
    changed = true;
  }
  if (Object.keys(state.entries).some((key) => !(key in entries)))
    changed = true;
  const checked =
    state.checked !== undefined && now - state.checked < SINCE_STEP_MS
      ? state.checked
      : now;
  if (!changed && checked === state.checked) return state;
  return { entries: changed ? entries : state.entries, checked };
}

/** Parsed from storage; anything unreadable is dropped. */
export function parseSinceState(raw: string | null | undefined): SinceState {
  if (!raw) return { entries: {} };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { entries: {} };
  }
  const body = value as { entries?: unknown; checked?: unknown } | null;
  if (!body || typeof body !== "object") return { entries: {} };
  const entries: Record<string, SinceEntry> = {};
  if (body.entries && typeof body.entries === "object")
    for (const [key, entry] of Object.entries(
      body.entries as Record<string, unknown>,
    )) {
      const e = entry as Partial<SinceEntry> | null;
      if (
        e &&
        typeof e.sig === "string" &&
        Number.isFinite(e.since) &&
        Number.isFinite(e.seen) &&
        typeof e.exact === "boolean"
      )
        entries[key] = {
          sig: e.sig,
          since: e.since!,
          seen: e.seen!,
          exact: e.exact,
        };
    }
  return Number.isFinite(body.checked)
    ? { entries, checked: body.checked as number }
    : { entries };
}

const TIME_ZONE = "America/Sao_Paulo";
const day = (at: number) =>
  new Date(at).toLocaleDateString(uiLocale(), { timeZone: TIME_ZONE });

/** "desde 14:32" (began then), "desde antes de 14:32" (already on then);
 * another day's time carries its date ("desde 07/12 14:32"). */
export function sinceText(
  entry: { since: number; exact: boolean },
  now: number,
) {
  const time = new Date(entry.since).toLocaleTimeString(uiLocale(), {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  });
  const date =
    day(entry.since) === day(now)
      ? ""
      : `${new Date(entry.since).toLocaleDateString(uiLocale(), {
          timeZone: TIME_ZONE,
          day: "2-digit",
          month: "2-digit",
        })} `;
  return `desde ${entry.exact ? "" : "antes de "}${date}${time}`;
}

/** The heading of a day in a list, newest first: "Hoje", "Ontem", "21/12". */
export function dayLabel(at: number, now: number) {
  if (day(at) === day(now)) return "Hoje";
  if (day(at) === day(now - 86_400_000)) return "Ontem";
  return new Date(at).toLocaleDateString(uiLocale(), {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
  });
}

/** `items` (newest first) under their days, the unread ones first in each.
 * `unread` says which still count as unread: one marked on this visit keeps
 * its place, so a row never moves away under the finger. */
export function byDay<T>(
  items: readonly T[],
  at: (item: T) => number,
  unread: (item: T) => boolean,
  now: number,
): { label: string; items: T[] }[] {
  const days: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = dayLabel(at(item), now);
    const last = days.at(-1);
    if (last?.label === label) last.items.push(item);
    else days.push({ label, items: [item] });
  }
  return days.map(({ label, items }) => ({
    label,
    items: [...items.filter(unread), ...items.filter((i) => !unread(i))],
  }));
}

/** The tooltip of a sinceText. */
export const sinceTitle = (exact: boolean) =>
  exact
    ? "Começou entre duas leituras deste navegador."
    : "Já estava assim quando este navegador olhou; o começo não foi visto.";
