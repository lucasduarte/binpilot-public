/** The drawing of a preview that changes a position: what each bin holds
 * now, faded behind what it will hold. For "Rebalancear agora" (the same
 * range, spread again) and "Próximo andar" (this position and the one under
 * it). Shares of the tallest bin, never amounts: it can be shown with the
 * values hidden. Runs in the token's price, low to high. Pure. */

/** What a bin holds, in atomic units of each side. */
export type BinHolding = { quote: bigint; token: bigint };
export type DrawnBin = {
  /** In the token's price order (mirrored in a SOL-TOKEN pool). */
  bin: number;
  before?: BinHolding;
  after?: BinHolding;
};
/** The quote's and the token's part of a column's height, 0 to 1. */
export type DrawnParts = { quote: number; token: number };
export type BeforeAfterColumn = {
  minBin: number;
  maxBin: number;
  before: DrawnParts;
  after: DrawnParts;
};
export type BeforeAfter = {
  columns: BeforeAfterColumn[];
  /** Where the price is on the drawing (0 left, 1 right), and the edge it is
   * past when the bins do not reach it. */
  price: number;
  beyond?: "low" | "high";
};

/** More columns than this are thinner than a pixel in the dialog. */
export const DRAWN_COLUMNS = 120;
const round = (n: number) => Math.round(n * 10_000) / 10_000;

export function beforeAfter(input: {
  bins: DrawnBin[];
  active: number;
  binStep: number;
}): BeforeAfter | undefined {
  const { active, binStep } = input;
  const bins = input.bins
    .filter((b) => Number.isSafeInteger(b.bin))
    .sort((a, b) => a.bin - b.bin);
  if (!bins.length || !(binStep > 0) || !Number.isSafeInteger(active))
    return undefined;
  const low = bins[0].bin;
  const high = bins.at(-1)!.bin;
  const base = 1 + binStep / 10_000;
  // The token side is worth its own bin's price in the quote. The scale is
  // common (the lowest bin is 1): only shares of the tallest come out.
  const parts = (bin: number, holding: BinHolding) => ({
    quote: Number(holding.quote),
    token: Number(holding.token) * base ** bin,
  });
  const per = Math.ceil((high - low + 1) / DRAWN_COLUMNS);
  const columns: BeforeAfterColumn[] = [];
  for (let start = low; start <= high; start += per)
    columns.push({
      minBin: start,
      maxBin: Math.min(high, start + per - 1),
      before: { quote: 0, token: 0 },
      after: { quote: 0, token: 0 },
    });
  // The average of the bins each side has in a column: the last one, and the
  // one where a floor meets the position, hold fewer.
  const held = columns.map(() => ({ before: 0, after: 0 }));
  for (const b of bins) {
    const at = Math.floor((b.bin - low) / per);
    for (const side of ["before", "after"] as const) {
      const holding = b[side];
      if (!holding) continue;
      const part = parts(b.bin, holding);
      columns[at][side].quote += part.quote;
      columns[at][side].token += part.token;
      held[at][side]++;
    }
  }
  columns.forEach((c, i) => {
    for (const side of ["before", "after"] as const) {
      c[side].quote /= held[i][side] || 1;
      c[side].token /= held[i][side] || 1;
    }
  });
  const peak = Math.max(
    ...columns.flatMap((c) => [
      c.before.quote + c.before.token,
      c.after.quote + c.after.token,
    ]),
  );
  if (!(peak > 0) || !Number.isFinite(peak)) return undefined;
  for (const c of columns)
    for (const side of ["before", "after"] as const)
      c[side] = {
        quote: round(c[side].quote / peak),
        token: round(c[side].token / peak),
      };
  const at = (active - low + 0.5) / (high - low + 1);
  return {
    columns,
    price: round(Math.min(1, Math.max(0, at))),
    ...(at < 0 ? { beyond: "low" as const } : {}),
    ...(at > 1 ? { beyond: "high" as const } : {}),
  };
}
