import english from "./en.json";

export type Language = "en" | "pt-BR";

// The panel and the engine run in separate processes. SSR always starts in
// English. Only the engine entry point selects an unattended language.
let language: Language = "en";
export const currentLanguage = () => language;
export const uiLocale = () => (language === "en" ? "en-US" : "pt-BR");
export function setLanguage(next: Language) {
  language = next;
}
export function parseLanguage(value?: string | null): Language {
  return /^pt(?:[-_]|$)/i.test(value ?? "") ? "pt-BR" : "en";
}

type Phrase = { key: string; value: string };
const exact = new Map(Object.entries(english));
const folded = new Map<string, string>();
const phrases = new Map<string, Phrase[]>();
const word = /[\p{L}\p{M}\d_]/u;
for (const [source, value] of exact) {
  const key = source.toLowerCase();
  if (folded.has(key)) continue;
  folded.set(key, value);
  const first = key.match(/^[\p{L}\p{M}\d_]+/u)?.[0];
  if (!first) continue;
  const list = phrases.get(first) ?? [];
  list.push({ key, value });
  phrases.set(first, list);
}
for (const list of phrases.values())
  list.sort((a, b) => b.key.length - a.key.length);

function matchCase(source: string, value: string) {
  if (/^\p{Lu}{3,}$/u.test(source)) return value.toUpperCase();
  if (/^\p{Lu}/u.test(source)) return value[0].toUpperCase() + value.slice(1);
  if (/^\p{Ll}/u.test(source) && /^\p{Lu}\p{Ll}/u.test(value))
    return value[0].toLowerCase() + value.slice(1);
  return value;
}

// Resolve a full label first. Messages assembled from multiple backend
// fields can contain several labels separated by live values.
function translate(text: string) {
  if (!/[a-zÀ-ÿ]/i.test(text)) return text;
  const core = text.trim();
  const lower = core.toLowerCase();
  const full = exact.get(core) ?? folded.get(lower);
  if (full) return text.replace(core, () => matchCase(core, full));
  if (/^[\w-]{28,}$/.test(core)) return text;
  const tokens = /[\p{L}\p{M}\d_]+/gu;
  let result = "",
    offset = 0;
  for (let hit = tokens.exec(lower); hit; hit = tokens.exec(lower)) {
    const start = hit.index;
    const match = phrases
      .get(hit[0])
      ?.find(
        ({ key }) =>
          lower.startsWith(key, start) &&
          !word.test(lower[start + key.length] ?? ""),
      );
    if (!match) continue;
    const end = start + match.key.length;
    const source = core.slice(start, end);
    if (
      source.length < 3 &&
      (source === source.toUpperCase() || source === "a")
    )
      continue;
    result +=
      core.slice(offset, start) +
      matchCase(source, exact.get(source) ?? match.value);
    tokens.lastIndex = offset = end;
  }
  if (!offset) return text;
  const translated = (result + core.slice(offset)).replace(
    /\b[Aa]go (\d+\s*(?:min|s|m|h|d|days?|hours?|minutes?|seconds?))\b/g,
    "$1 ago",
  );
  return text.replace(core, () => translated);
}

// Leave routes, bot commands, HTML attributes, code spans and addresses
// untouched. No text is sent to a translation service.
const protectedParts =
  /(<(?:code|pre)\b[^>]*>[\s\S]*?<\/(?:code|pre)>|<[^<>\n]+>|&(?:#\d+|[a-z]+);|https?:\/\/[^\s<>]+|(?<![\w])\/[a-z_]+(?:@[a-z_0-9]+)?\b|[1-9A-HJ-NP-Za-km-z]{32,88}|\x60[^\x60\n]+\x60)/gi;
export function uiText<T>(value: T): T extends string ? string : T;
export function uiText(value: unknown) {
  if (language !== "en" || typeof value !== "string" || !value) return value;
  if (/^[\d., +%−$–—-]+$/.test(value)) return value;
  if (/^(?:[A-Z0-9._$-]+[/-])(?:SOL|USDC|USDT|USD)$/.test(value)) return value;
  if (exact.has(value)) return matchCase(value, exact.get(value)!);
  return value
    .split(protectedParts)
    .map((part, i) => (i % 2 ? part : translate(part)))
    .join("");
}

// Telegram matches reply-keyboard text as input. Only inline button labels
// can be localized independently from their callback data.
export function buttonLabels<T extends { text: string }>(rows: T[][]) {
  return rows.map((row) =>
    row.map((button) => ({ ...button, text: uiText(button.text) })),
  );
}
