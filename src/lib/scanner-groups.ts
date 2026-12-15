/** The scanner shows each token once: its pools grouped by the token's mint
 * (never its ticker, which two tokens may share). A group keeps the order of
 * its first pool in `items` (the current sort), and that first pool leads
 * it; the others follow in the same order. Only the pools already loaded
 * are grouped: a group of one may still have pools on a page not read. */
export type TokenGroup<T> = { mint: string; lead: T; others: T[] };
export function groupByToken<T>(
  items: readonly T[],
  mintOf: (item: T) => string,
): TokenGroup<T>[] {
  const groups = new Map<string, TokenGroup<T>>();
  for (const item of items) {
    const mint = mintOf(item);
    const group = groups.get(mint);
    if (group) group.others.push(item);
    else groups.set(mint, { mint, lead: item, others: [] });
  }
  return [...groups.values()];
}
/** "+2 pools" of a group's lead (none for a single pool). */
export const otherPoolsLabel = (others: number) =>
  others ? `+${others} ${others === 1 ? "pool" : "pools"}` : undefined;
/** "Mostrar a outra pool de MEME nesta lista" (the chip's accessible name). */
export const otherPoolsAria = (open: boolean, others: number, symbol: string) =>
  `${open ? "Esconder" : "Mostrar"} ${others === 1 ? "a outra pool" : `as outras ${others} pools`} de ${symbol} nesta lista`;
export function toggleGroup(open: ReadonlySet<string>, mint: string) {
  const next = new Set(open);
  if (!next.delete(mint)) next.add(mint);
  return next;
}
