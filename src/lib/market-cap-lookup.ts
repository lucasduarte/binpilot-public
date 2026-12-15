import { tokenMarketCaps } from "./token-market";

const validCap = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Bounded so a slow provider never delays a notice for long. */
async function within<T>(read: Promise<T>, timeoutMs: number, fallback: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A token's market cap (USD) for notices: the shared 20 s cache of
 * token-market, bounded so a slow provider never delays a notice for long.
 * Undefined when unknown. */
export async function quickMarketCap(mint: string, timeoutMs = 2500) {
  return within(
    tokenMarketCaps([mint]).then((caps) => {
      const value = caps.find((cap) => cap.mint === mint)?.marketCap;
      return validCap(value) ? value : undefined;
    }),
    timeoutMs,
    undefined,
  );
}

/** Market caps of many tokens in one lookup (30 mints per provider call, in
 * parallel), bounded by one timeout for all: notices and bot screens. A slow
 * or failing provider leaves them unknown (absent), never 0. `field`
 * "usdPrice": the tokens' prices in US$ from the same read instead (the
 * cards' "US$" scale). */
export async function quickMarketCaps(
  mints: string[],
  timeoutMs = 2500,
  lookup: typeof tokenMarketCaps = tokenMarketCaps,
  field: "marketCap" | "usdPrice" = "marketCap",
) {
  const unique = [...new Set(mints)];
  const wanted = new Set(unique);
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += 30)
    batches.push(unique.slice(offset, offset + 30));
  const found = new Map<string, number>();
  await within(
    Promise.all(
      batches.map((batch) =>
        lookup(batch).then(
          (caps) => {
            for (const cap of caps)
              if (wanted.has(cap.mint) && validCap(cap[field]))
                found.set(cap.mint, cap[field]);
          },
          () => undefined,
        ),
      ),
    ),
    timeoutMs,
    undefined,
  );
  return new Map(found);
}
