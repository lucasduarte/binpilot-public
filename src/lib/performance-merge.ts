import type { WalletClosedPosition } from "./types";

/** A new reading of the history in which some pools did not answer: the
 * closes of those pools come from the reading before, so the total does not
 * jump by what was only not read. `missing` are the pools with nothing from
 * before either: their closes are not in the total. */
export function mergeClosedReads(
  before: readonly WalletClosedPosition[] | undefined,
  read: {
    positions: readonly WalletClosedPosition[];
    failedPools: readonly string[];
  },
): { positions: WalletClosedPosition[]; kept: number; missing: number } {
  const failed = new Set(read.failedPools);
  const seen = new Set(read.positions.map((p) => p.address));
  const old = (before ?? []).filter(
    (p) => failed.has(p.pool.address) && !seen.has(p.address),
  );
  const kept = new Set(old.map((p) => p.pool.address)).size;
  return {
    positions: [...read.positions, ...old],
    kept,
    missing: failed.size - kept,
  };
}

/** What the page says beside the number of closes while a pool or more did
 * not answer. */
export function missingPoolsText({
  kept,
  missing,
}: {
  kept: number;
  missing: number;
}): string {
  const pools = (n: number) => `${n} ${n === 1 ? "pool" : "pools"}`;
  return [
    missing > 0 &&
      `${missing === 1 ? "falta" : "faltam"} ${pools(missing)} que ${missing === 1 ? "não respondeu" : "não responderam"}`,
    kept > 0 && `${pools(kept)} com os números da leitura anterior`,
  ]
    .filter(Boolean)
    .join(" · ");
}
