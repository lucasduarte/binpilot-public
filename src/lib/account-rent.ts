import type { Connection } from "@solana/web3.js";

// Estimates only, for offline descriptions of accounts the bot refuses to
// create. Mainnet SIMD-0437 step 3. Never use this to fund an account.
export const estimateRent = (size: number) => (size + 128) * 2575;
export const BIN_ARRAY_BYTES = 10136;
export const BITMAP_BYTES = 1576;
export type RentReader = Pick<Connection, "getMinimumBalanceForRentExemption">;

type Entry = { until: number; value: Promise<number> };
type Cache = { epoch?: bigint; sizes: Map<number, Entry> };
const caches = new WeakMap<RentReader, Cache>();

// Reuse the DLMM clock, without an extra epoch RPC in the signing path.
// An endpoint switch creates a different Connection. Do not let delayed
// responses from the previous epoch repopulate the current cache.
export function observeRentEpoch(reader: RentReader, epoch: bigint) {
  const cache = caches.get(reader);
  if (epoch < 0n || (cache?.epoch !== undefined && cache.epoch >= epoch))
    return;
  caches.set(reader, { epoch, sizes: new Map() });
}

export function accountRent(reader: RentReader, size: number): Promise<number> {
  if (!Number.isSafeInteger(size) || size <= 0 || size > 10_485_760)
    throw new Error("Tamanho de conta inválido.");
  let cache = caches.get(reader);
  if (!cache) {
    cache = { sizes: new Map() };
    caches.set(reader, cache);
  }
  const { sizes } = cache;
  const existing = sizes.get(size);
  if (existing && existing.until > Date.now()) return existing.value;
  const entry = {
    until: Date.now() + 60_000,
    value: Promise.resolve()
      .then(() => reader.getMinimumBalanceForRentExemption(size, "confirmed"))
      .then((value) => {
        // web3.js may return 0 if the provider refuses the request.
        if (!Number.isSafeInteger(value) || value <= 0)
          throw new Error("Aluguel da conta indisponível.");
        return value;
      }),
  };
  sizes.set(size, entry);
  entry.value.catch(() => {
    if (sizes.get(size) === entry) sizes.delete(size);
  });
  return entry.value;
}
