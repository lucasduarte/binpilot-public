import { currentHistoryOrigin } from "./history-capture";
import { SECRET_KEY, recordSystem, redactFields } from "./diagnostic-log";

/** Every change to what the owner configured, as a line in `system.log`:
 * which record, who changed it (the bot, the panel or the engine itself) and
 * each field that changed from its old value to the new one, as
 * `changed: { <field>: { from, to } }`. The field is a KEY of that object, so
 * the trail's own redaction by name sees it too; on top of that a field named
 * like a credential, an account, a phone, a URL or a chat never shows its
 * value (`[hidden]`: the line says THAT it changed). A value that is long is
 * cut. Which records count is decided here, by kind: the keep list, the prefs
 * the bot keeps for its owner, the opening, volume and safety settings,
 * manual pauses. Nothing here can throw into a write. */
const CONFIG_RECORDS: Record<string, (id: string) => boolean> = {
  "keep-list": () => true,
  "opening-settings": () => true,
  "volume-alert": () => true,
  "automation-safety": () => true,
  "manual-pause": () => true,
  "fees-above": () => true,
  // The bot's pairing and the owner's preferences; not its offsets, menus
  // and follow-ups.
  telegram: (id) => id === "owner" || id.startsWith("prefs:"),
};
export const isConfigRecord = (kind: string, id: string) =>
  CONFIG_RECORDS[kind]?.(id) === true;

/** Field names whose value never reaches a line: everything the trail drops
 * by name (`SECRET_KEY`) plus what identifies the owner or a channel (chat,
 * user, owner, phone, telegram), a URL or webhook, an RPC node. `tokens`
 * (the keep list: public mints) is not a credential. */
const HIDDEN_FIELD =
  /chat|user|owner|phone|telegram|webhook|url|rpc|key|secret|password|passphrase|token(?!s$)|mnemonic|seed|authorization|cookie|session|grant/i;
export const hiddenField = (field: string) =>
  SECRET_KEY.test(field) || HIDDEN_FIELD.test(field);

const MAX_VALUE = 300;
const shown = (value: unknown): unknown => {
  if (value === undefined) return null;
  if (typeof value === "string")
    return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value;
  const text = JSON.stringify(value);
  return text !== undefined && text.length > MAX_VALUE
    ? { cut: true, length: text.length, head: text.slice(0, MAX_VALUE) }
    : value;
};
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

export type FieldChange = { from: unknown; to: unknown };
/** What differs between two versions of a record, by field; a list of plain
 * values is told as what was added and what was removed. Hidden fields keep
 * only the fact that they changed (booleans, which are never an identity,
 * are shown). Pure. */
export function configDiff(before: unknown, after: unknown) {
  const was = (before && typeof before === "object" ? before : {}) as Record<
    string,
    unknown
  >;
  const now = (after && typeof after === "object" ? after : {}) as Record<
    string,
    unknown
  >;
  const changed: Record<string, FieldChange> = {};
  let count = 0;
  for (const field of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (/^(?:updatedAt|at|checkedAt|createdAt)$/.test(field)) continue;
    if (same(was[field], now[field])) continue;
    if (++count > 40) break;
    const a = was[field];
    const b = now[field];
    if (
      hiddenField(field) &&
      !(typeof a === "boolean" || typeof b === "boolean")
    ) {
      changed[field] = { from: "[hidden]", to: "[hidden]" };
      continue;
    }
    if (
      Array.isArray(a ?? []) &&
      Array.isArray(b ?? []) &&
      [...((a as unknown[]) ?? []), ...((b as unknown[]) ?? [])].every(
        (item) => typeof item === "string" || typeof item === "number",
      )
    ) {
      const old = new Set((a as unknown[] | undefined) ?? []);
      const next = new Set((b as unknown[] | undefined) ?? []);
      changed[field] = {
        from: { items: old.size },
        to: {
          items: next.size,
          added: [...next].filter((item) => !old.has(item)).slice(0, 50),
          removed: [...old].filter((item) => !next.has(item)).slice(0, 50),
        },
      };
    } else changed[field] = { from: shown(a), to: shown(b) };
  }
  // One more pass by name and value: a record that nests a secret-named
  // field, or a string that looks like a credential, is redacted here too.
  return redactFields(changed) as Record<string, FieldChange>;
}

/** The server-side settings file (RPC, transport, tips, notification
 * channels, bot commands) saved: which fields changed and, for the ones
 * that are not credentials, from what to what. */
export function noteSettingsChange(before: unknown, after: unknown) {
  try {
    const changed = configDiff(before, after);
    if (!Object.keys(changed).length) return;
    recordSystem("config-change", {
      kind: "integration-settings",
      id: "settings",
      actor: currentHistoryOrigin() ?? "engine",
      change: "updated",
      changed,
    });
  } catch {
    /* a missing line never stops a write */
  }
}

/** A configured record deleted (the pairing removed, a setting cleared). */
export function noteConfigRemoved(kind: string, id: string) {
  try {
    if (!isConfigRecord(kind, id)) return;
    recordSystem("config-change", {
      kind,
      id: id.replace(/^prefs:\d+$/, "prefs"),
      actor: currentHistoryOrigin() ?? "engine",
      change: "removed",
      changed: {},
    });
  } catch {
    /* a missing line never stops a write */
  }
}

export function noteConfigChange(
  kind: string,
  id: string,
  wallet: string,
  before: unknown,
  after: unknown,
) {
  try {
    if (!isConfigRecord(kind, id)) return;
    // The owner's pairing names an account: said as it happened, not as data.
    const pairing = kind === "telegram" && id === "owner";
    const changed = pairing ? {} : configDiff(before, after);
    if (!pairing && !Object.keys(changed).length) return;
    recordSystem("config-change", {
      kind,
      id: id.replace(/^prefs:\d+$/, "prefs"),
      wallet: wallet || undefined,
      actor: currentHistoryOrigin() ?? "engine",
      change: pairing
        ? after
          ? before
            ? "updated"
            : "paired"
          : "unpaired"
        : before
          ? "updated"
          : "created",
      changed,
    });
  } catch {
    /* a missing line never stops a write */
  }
}
