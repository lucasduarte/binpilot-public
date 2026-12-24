import { USDC_MINT, SOL_MINT, type Quote } from "./quote";

export interface SaleOutput {
  quote: Quote;
  /** The mint the token is sold into. */
  mint: string;
  /** Decimals of that mint (a floor "1.5" is 1_500_000_000 or 1_500_000). */
  decimals: number;
  /** Name in prose ("SOL", "USDC"). */
  name: string;
  /** Short tag before/after an amount ("SOL", "US$"). */
  tag: string;
}

export const SOL_OUTPUT: SaleOutput = Object.freeze({
  quote: "SOL",
  mint: SOL_MINT,
  decimals: 9,
  name: "SOL",
  tag: "SOL",
});
export const USDC_OUTPUT: SaleOutput = Object.freeze({
  quote: "USDC",
  mint: USDC_MINT,
  decimals: 6,
  name: "USDC",
  tag: "USD",
});

/** The output of a world; absent = SOL (every record written before the
 * dollar world, and every SOL pool). */
export const saleOutputOf = (quote?: Quote): SaleOutput =>
  quote === "USDC" ? USDC_OUTPUT : SOL_OUTPUT;

/** The output a mint is, or undefined for any other mint (a floor or an
 * exit limit is only ever judged in one of the two). */
export const saleOutputOfMint = (mint?: string): SaleOutput | undefined =>
  mint === SOL_MINT ? SOL_OUTPUT : mint === USDC_MINT ? USDC_OUTPUT : undefined;

/** Decimals of the unit an approved floor (`zapMinOutputSol`) is written in
 * for a sale into `outputMint`: SOL's 9 for SOL (as ever), USDC's 6 ONLY for a
 * sale marked as the dollar world's (`quote` "USDC"). Any other output, or a
 * USDC output of an unmarked (SOL-world) swap, has no floor unit: a floor
 * there is refused, so a number written in one unit is never read in the
 * other. */
export function outputFloorDecimals(
  outputMint?: string,
  quote?: Quote,
): number | undefined {
  const output = saleOutputOfMint(outputMint);
  if (!output) return undefined;
  return output.quote === "USDC" && quote !== "USDC"
    ? undefined
    : output.decimals;
}
