/** "1 bin", "3 bins": a count with the word that agrees with it. */
export const countOf = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;
