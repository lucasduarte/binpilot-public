import { DEFAULT_LANGUAGE } from "./default";
import english from "./en.json";

export type Language = "en" | "pt-BR";

// The panel and the engine run in separate processes. SSR always starts in the
// default. Only the engine entry point selects an unattended language.
let language: Language = DEFAULT_LANGUAGE;
export const currentLanguage = () => language;
export const uiLocale = () => (language === "en" ? "en-US" : "pt-BR");
export function setLanguage(next: Language) {
  language = next;
}
export function parseLanguage(value?: string | null): Language {
  if (/^pt(?:[-_]|$)/i.test(value ?? "")) return "pt-BR";
  return /^en(?:[-_]|$)/i.test(value ?? "") ? "en" : DEFAULT_LANGUAGE;
}

type Phrase = { key: string; value: string };
const exact = new Map(Object.entries(english));
const folded = new Map<string, string>();
const phrases = new Map<string, Phrase[]>();
const word = /[\p{L}\p{M}\d_]/u;
// A phrase ends at the end of a word. One that ends in a symbol ("(bins ",
// "≈") or in a loose letter ("a transação d" + "3") takes a value right after.
function endsPhrase(key: string, next: string) {
  if (!word.test(next) || !word.test(key[key.length - 1])) return true;
  return /\d/.test(next) && /[\s(][a-z]$/.test(key);
}
const lead = /^[^\p{L}\p{M}\d_]+/u;
function addPhrase(key: string, value: string) {
  const first = key.match(/^[\p{L}\p{M}\d_]+/u)?.[0];
  if (!first) return;
  const list = phrases.get(first) ?? [];
  list.push({ key, value });
  phrases.set(first, list);
}
for (const [source, value] of exact) {
  const key = source.toLowerCase();
  if (folded.has(key)) continue;
  folded.set(key, value);
  addPhrase(key, value);
}
// Inside a longer message a phrase starts at a word, so "(contas da pool…"
// is also found by its first word, when both sides open with a symbol.
for (const [source, value] of exact) {
  if (!lead.test(source) || !lead.test(value)) continue;
  const key = source.toLowerCase().replace(lead, "");
  if (key.includes(" ") && !folded.has(key))
    addPhrase(key, value.replace(lead, ""));
}
for (const list of phrases.values())
  list.sort((a, b) => b.key.length - a.key.length);

// Names keep their capital inside a sentence ("o PnL" → "PnL", not "pnL").
const properName =
  /^(?:PnL|Telegram|Jupiter|Jito|Zap|Auto Grid|Meteora|Solana|Bid-Ask|Spot|Curve|Helius|Windows|Linux|Claude|DexScreener|Discord|Brasília|Solscan|GitHub|Token-2022|Node)(?![\p{L}\d])/u;

// Only for a phrase found under another capitalization: an entry with the
// source's own case is already written the way it is shown.
function matchCase(source: string, value: string) {
  if (/^\p{Lu}{3,}$/u.test(source)) return value.toUpperCase();
  if (/^\p{Lu}/u.test(source)) return value[0].toUpperCase() + value.slice(1);
  if (
    /^\p{Ll}/u.test(source) &&
    /^\p{Lu}\p{Ll}/u.test(value) &&
    !properName.test(value)
  )
    return value[0].toLowerCase() + value.slice(1);
  return value;
}

// What no phrase covers is mostly live values. Two words of Portuguese stay
// between them: the article of a name ("O WIF é vendido") and, once every
// phrase is in place, the "a" of a range ("de 1% a 4%").
const article = /(^|[\s(“"])Os? (?=[\p{Lu}\d\p{Extended_Pictographic}])/gu;
const range =
  /(\d[\d.,]*\s?(?:%|×|SOL|USDC|USD|min|h|s|K|M|B|bins?)?) a (?=[+−–$-]?\d)/g;
const leftover = (text: string) => text.replace(article, "$1");

const ordinal = (_: string, digits: string) => {
  const n = Number(digits) % 100;
  const end =
    n > 10 && n < 14 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return digits + end;
};

// Resolve a full label first. Messages assembled from multiple backend
// fields can contain several labels separated by live values.
function translate(text: string) {
  if (!/[a-zÀ-ÿ]/i.test(text)) return text;
  const core = text.trim();
  const lower = core.toLowerCase();
  const own = exact.get(core);
  if (own) return text.replace(core, () => own);
  const full = folded.get(lower);
  if (full) return text.replace(core, () => matchCase(core, full));
  if (/^[\w-]{28,}$/.test(core)) return text;
  const tokens = /[\p{L}\p{M}\d_]+/gu;
  let result = "",
    offset = 0;
  for (let hit = tokens.exec(lower); hit; hit = tokens.exec(lower)) {
    const start = hit.index;
    // "discord.com" is a host, not "discord with".
    if (/[\p{L}\d]\.$/u.test(lower.slice(Math.max(0, start - 2), start)))
      continue;
    const match = phrases
      .get(hit[0])
      ?.find(
        ({ key }) =>
          lower.startsWith(key, start) &&
          endsPhrase(key, lower[start + key.length] ?? ""),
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
      leftover(core.slice(offset, start)) +
      (exact.get(source) ?? matchCase(source, match.value));
    tokens.lastIndex = offset = end;
  }
  if (!offset) return text;
  const translated = (result + leftover(core.slice(offset)))
    .replace(
      /\b[Aa]go (\d+\s*(?:min|s|m|h|d|days?|hours?|minutes?|seconds?|slots?)(?:\s\d+\s*(?:min|s|m|h))?)\b/g,
      "$1 ago",
    )
    .replace(/\b[Aa]go (\d+ passes)\b/g, "for $1")
    .replace(/\b(\d+)[ªº](?!\p{L})/gu, ordinal)
    .replace(range, "$1 to ");
  return text.replace(core, () => translated);
}

// Leave routes, bot commands, HTML attributes, code spans and addresses
// untouched. No text is sent to a translation service.
const protectedParts =
  /(<(?:code|pre)\b[^>]*>[\s\S]*?<\/(?:code|pre)>|<[^<>\n]+>|&(?:#\d+|[a-z]+);|https?:\/\/[^\s<>]+|(?<![\w.%)])\/[a-z_]+(?:@[a-z_0-9]+)?\b|[1-9A-HJ-NP-Za-km-z]{32,88}|\x60[^\x60\n]+\x60)/gi;
export function uiText<T>(value: T): T extends string ? string : T;
export function uiText(value: unknown) {
  if (language !== "en" || typeof value !== "string" || !value) return value;
  if (/^[\d., +%−$–—-]+$/.test(value)) return value;
  if (/^(?:[A-Z0-9._$-]+[/-])(?:SOL|USDC|USDT|USD)$/.test(value)) return value;
  if (exact.has(value)) return exact.get(value);
  return value
    .split(protectedParts)
    .map((part, i) => (i % 2 ? part : translate(part)))
    .join("");
}

/** The catalog entry of a whole text, whatever language is in use here. */
export const inEnglish = (text: string) => exact.get(text) ?? text;

// Telegram matches reply-keyboard text as input. Only inline button labels
// can be localized independently from their callback data.
export function buttonLabels<T extends { text: string }>(rows: T[][]) {
  return rows.map((row) =>
    row.map((button) => ({ ...button, text: uiText(button.text) })),
  );
}
