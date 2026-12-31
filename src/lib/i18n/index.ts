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

type Phrase = { key: string; value: string; source: string };
const exact = new Map(Object.entries(english));
const folded = new Map<string, Phrase>();
const phrases = new Map<string, Phrase[]>();
const word = /[\p{L}\p{M}\d_]/u;
// A phrase ends at the end of a word. One that ends in a symbol ("(bins ",
// "≈") or in a loose letter ("a transação d" + "3") takes a value right after.
function endsPhrase(key: string, next: string) {
  if (!word.test(next) || !word.test(key[key.length - 1])) return true;
  return /\d/.test(next) && /[\s(][a-z]$/.test(key);
}
const lead = /^[^\p{L}\p{M}\d_]+/u;
function addPhrase(phrase: Phrase) {
  const first = phrase.key.match(/^[\p{L}\p{M}\d_]+/u)?.[0];
  if (!first) return;
  const list = phrases.get(first) ?? [];
  list.push(phrase);
  phrases.set(first, list);
}
for (const [source, value] of exact) {
  const key = source.toLowerCase();
  if (folded.has(key)) continue;
  const phrase = { key, value, source };
  folded.set(key, phrase);
  addPhrase(phrase);
}
// Inside a longer message a phrase starts at a word, so "(contas da pool…"
// is also found by its first word, when both sides open with a symbol.
for (const [source, value] of exact) {
  if (!lead.test(source) || !lead.test(value)) continue;
  const own = source.replace(lead, "");
  const key = own.toLowerCase();
  if (key.includes(" ") && !folded.has(key))
    addPhrase({ key, value: value.replace(lead, ""), source: own });
}
for (const list of phrases.values())
  list.sort((a, b) => b.key.length - a.key.length);

// Names keep their capital inside a sentence ("o PnL" → "PnL", not "pnL").
const properName =
  /^(?:PnL|Telegram|Jupiter|Jito|Zap|Auto Grid|Meteora|Solana|Bid-Ask|Spot|Curve|Helius|Windows|Linux|Claude|DexScreener|Discord|Brasília|Solscan|GitHub|Token-2022|Node)(?![\p{L}\d])/u;

// A word in capitals is a token's symbol, not the word it spells: NOVA is not
// "new" and ALTA is not "rise". It only matches an entry that writes it in
// capitals too ("SOL", "RPC", the titles of the PnL card).
const words = (text: string) => text.match(/[\p{L}\p{M}\d_]+/gu) ?? [];
const shouted = (text: string) =>
  /\p{Lu}.*\p{Lu}/u.test(text) && text === text.toUpperCase();
function namesSymbol(source: string, phrase: Phrase) {
  if (exact.has(source)) return false;
  if (/^\p{Lu}$/u.test(source)) return true; // an avatar's one letter
  const written = words(phrase.source);
  return words(source).some((w, i) => shouted(w) && w !== written[i]);
}
// The quote of a pair ("ASTRA/SOL agora conta em…") belongs to its name, so
// no phrase starts there ("SOL agora").
const pairQuote = /[\p{L}\d][/-](?:sol|usdc|usdt|usd)(?![\p{L}\d_])/uy;
function quotesPair(lower: string, start: number) {
  pairQuote.lastIndex = Math.max(0, start - 2);
  return start > 1 && pairQuote.test(lower);
}

// Only for a phrase found under another capitalization: an entry with the
// source's own case is already written the way it is shown.
function matchCase(source: string, value: string) {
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
// phrase is in place, the "a" of a range ("de 1% a 4%", "−$50 a −$10").
const article = /(^|[\s(“"])Os? (?=[\p{Lu}\d\p{Extended_Pictographic}])/gu;
const range =
  /(\d[\d.,]*\s?(?:%|×|SOL|USDC|USD|min|h|s|[Kk]|M|B|bins?)?) a (?=[+−–-]?\$?\d)/g;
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
  if (full && !namesSymbol(core, full))
    return text.replace(core, () => matchCase(core, full.value));
  if (/^[\w-]{28,}$/.test(core)) return text;
  const tokens = /[\p{L}\p{M}\d_]+/gu;
  let result = "",
    offset = 0;
  for (let hit = tokens.exec(lower); hit; hit = tokens.exec(lower)) {
    const start = hit.index;
    // "discord.com" is a host, not "discord with".
    if (/[\p{L}\d]\.$/u.test(lower.slice(Math.max(0, start - 2), start)))
      continue;
    if (quotesPair(lower, start)) continue;
    const match = phrases
      .get(hit[0])
      ?.find(
        (phrase) =>
          lower.startsWith(phrase.key, start) &&
          endsPhrase(phrase.key, lower[start + phrase.key.length] ?? "") &&
          !namesSymbol(core.slice(start, start + phrase.key.length), phrase),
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
  if (!offset) return text.replace(range, "$1 to ");
  const translated = (result + leftover(core.slice(offset)))
    .replace(
      /\b[Aa]go (\d+\s*(?:min|s|mo|m|h|d|y|days?|months?|hours?|minutes?|seconds?|slots?)(?:\s\d+\s*(?:min|s|mo|m|h))?)\b/g,
      "$1 ago",
    )
    .replace(/\b[Aa]go (\d+ passes)\b/g, "for $1")
    // Something under way since then lasts "for 3 min"; it did not happen
    // "3 min ago". And a reading is "from 14:12", never "of" it.
    .replace(
      /\b((?:rebalancing|moving|changing)\b[^·:()]*?)(?: now)? (\d+ [a-z]+(?: \d+ [a-z]+)?) ago\b/gi,
      "$1 for $2",
    )
    // The streak of the card: "In range for 7 h", not 7 h ago.
    .replace(/^(In range|Out) (\d+ .+) ago$/, "$1 for $2")
    .replace(/\b([Oo])f (?=(?:\d{2}\/\d{2},? )?\d{1,2}:\d{2}\b)/g, (_, o) =>
      o === "O" ? "From " : "from ",
    )
    .replace(/\b([Ii])n (?=\d{2}\/\d{2}\b)/g, (_, i) =>
      i === "I" ? "On " : "on ",
    )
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
  // A line with a tag, a command or a code in it is cut at those parts below,
  // so its own entry is looked for first, whole, as when it comes alone.
  const lines = value.split("\n");
  const own = lines.findIndex(
    (line) => exact.has(line) && line.split(protectedParts).length > 1,
  );
  if (own >= 0 && lines.length > 1)
    return [
      ...(own ? [uiText(lines.slice(0, own).join("\n"))] : []),
      exact.get(lines[own]),
      ...(own < lines.length - 1
        ? [uiText(lines.slice(own + 1).join("\n"))]
        : []),
    ].join("\n");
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
