export function withoutEmoji(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}️?\s*/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
}
