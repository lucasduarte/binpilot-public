import { PublicKey } from "@solana/web3.js";
import { indexedPoolMetrics, network } from "./meteora";
import { poolRiskWarnings } from "./pool-quality";
import { JsonReadError } from "./read-json";
import type { Pool } from "./types";

type IndexOptions = {
  read?: (
    address: string,
    options?: { fresh?: boolean },
  ) => Promise<Pool | undefined>;
  timeoutMs?: number;
  /** A read of its own, never the cached record nor one in flight (a
   * confirmation that must be a new reading). */
  fresh?: boolean;
};
/** Informational warnings for a pool about to receive SOL (open/add review,
 * Telegram pool pick). Reads the cached Meteora index record of the pool;
 * a slow or failing index never delays or blocks the review (a note says
 * then that no warning was checked). Off mainnet there is no index to
 * judge, nor for what is not an address. */
export async function poolWarnings(
  address: string,
  options: IndexOptions = {},
): Promise<string[]> {
  if (network !== "mainnet-beta" || !isAddress(address)) return [];
  return poolRiskWarnings(await poolIndexRecord(address, options));
}
function isAddress(address: string) {
  try {
    new PublicKey(address);
    return true;
  } catch {
    return false;
  }
}
/** The pool's cached Meteora index record (read anew with `fresh`): null
 * when the index does not list it, undefined when it could not be read in
 * time (or off mainnet, or not an address). */
export async function poolIndexRecord(
  address: string,
  options: IndexOptions = {},
): Promise<Pool | null | undefined> {
  if (network !== "mainnet-beta" || !isAddress(address)) return undefined;
  const read = options.read ?? indexedPoolMetrics;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const index = await Promise.race([
      read(address, options.fresh ? { fresh: true } : undefined).then(
        (pool) => pool ?? null,
        (error) =>
          // The index answers 404 for a pool it does not list.
          error instanceof JsonReadError && [400, 404].includes(error.status)
            ? null
            : undefined,
      ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), options.timeoutMs ?? 2500);
        timer.unref?.();
      }),
    ]);
    return index;
  } finally {
    clearTimeout(timer);
  }
}
