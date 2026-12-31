import type { Pool } from "./types";

/** The pools chosen in the Scanner to be seen side by side: which are in,
 * and as they were read last. Pure. */
export const COMPARE_MIN = 2;
export const COMPARE_MAX = 4;

/** The choice with `pool` in it, or out of it; full, it stays as it is. */
export function withCompared(chosen: readonly Pool[], pool: Pool): Pool[] {
  const without = chosen.filter((p) => p.address !== pool.address);
  if (without.length < chosen.length) return without;
  return chosen.length >= COMPARE_MAX ? [...chosen] : [...chosen, pool];
}

/** The chosen pools as the list reads them now; one that left the list (a
 * new search) stays as it was read. */
export function freshChosen(
  chosen: readonly Pool[],
  pools: readonly Pool[],
): Pool[] {
  const now = new Map(pools.map((p) => [p.address, p]));
  return chosen.map((p) => now.get(p.address) ?? p);
}
