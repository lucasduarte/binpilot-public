/** Tags Telegram's HTML parse mode accepts (Bot API, "HTML style"). */
const TAGS =
  "b|strong|i|em|u|ins|s|strike|del|span|tg-spoiler|a|tg-emoji|code|pre|blockquote";
const TAG = new RegExp(`^</?(?:${TAGS})(?:\\s[^<>]*)?>`, "i");
const ENTITY = /^&(?:#\d+|#x[0-9a-f]+|lt|gt|amp|quot);/i;

export function telegramHtml(text: string) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "<") {
      const tag = TAG.exec(text.slice(i));
      if (tag) {
        out += tag[0];
        i += tag[0].length - 1;
        continue;
      }
      out += "&lt;";
    } else if (c === "&") out += ENTITY.test(text.slice(i)) ? "&" : "&amp;";
    else out += c;
  }
  return out;
}

/** What Telegram would answer for this HTML (tests): undefined when it
 * parses, otherwise a reason like the Bot API's 400 "can't parse entities". */
export function telegramHtmlProblem(text: string): string | undefined {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "&" && !ENTITY.test(text.slice(i)))
      return `Unsupported entity at byte offset ${i}`;
    if (c !== "<") continue;
    const tag = TAG.exec(text.slice(i));
    if (!tag) {
      const name = /^<\/?([^\s>]*)/.exec(text.slice(i))?.[1] ?? "";
      return `Unsupported start tag "${name}" at byte offset ${i}`;
    }
    const name = /^<\/?([a-z-]+)/i.exec(tag[0])![1].toLowerCase();
    if (tag[0].startsWith("</")) {
      if (open.pop() !== name)
        return `Unmatched end tag at byte offset ${i}, expected "</${open.at(-1) ?? ""}>", found "</${name}>"`;
    } else open.push(name);
    i += tag[0].length - 1;
  }
  return open.length
    ? `Can't find end tag corresponding to start tag "${open.at(-1)}"`
    : undefined;
}
