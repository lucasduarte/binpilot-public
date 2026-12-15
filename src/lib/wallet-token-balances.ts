import type { SweepHolding } from "./wallet-sweep";

/** The wallet's balance of each mint asked (UI units, every account of
 * that mint summed; 0 when it holds none). For the opening wizard's
 * "Saldo" and "Máx" of a token side. Pure. */
export function tokenBalancesOf(
  holdings: Pick<SweepHolding, "mint" | "amountAtomic" | "decimals">[],
  mints: string[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const mint of mints)
    out[mint] = holdings
      .filter((h) => h.mint === mint)
      .reduce((sum, h) => sum + Number(h.amountAtomic) / 10 ** h.decimals, 0);
  return out;
}

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** The `mints` of a request: at most 4 distinct addresses, the rest ignored
 * (the wizard asks for a pool's two tokens). */
export const requestedMints = (raw: string | null) =>
  [...new Set((raw || "").split(",").filter((m) => MINT.test(m)))].slice(0, 4);

/** The balances, or null for each mint when the wallet cannot be read now
 * (the wizard then says so and offers no "Máx"). Never throws. */
export async function walletTokenBalances(
  read: () => Promise<{ holdings: SweepHolding[] }>,
  mints: string[],
): Promise<Record<string, number | null>> {
  try {
    return tokenBalancesOf((await read()).holdings, mints);
  } catch {
    return Object.fromEntries(mints.map((mint) => [mint, null]));
  }
}
