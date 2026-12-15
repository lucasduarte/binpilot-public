import { pools } from "./meteora";
import {
  scannerFiltersSchema,
  matchesScannerPool,
  scannerFilterReasons,
  type ScannerFilters,
} from "./scanner-filters";
import type { Pool } from "./types";
import { logSwallowed } from "./diagnostic-log";
import {
  matchesTokenList,
  tokenListFilter,
  type TokenListMode,
} from "./scanner-categories";
export { scannerFiltersSchema, type ScannerFilters } from "./scanner-filters";
/** Pools the filters hid sent with each read: the closest to passing. */
export const HIDDEN_POOLS_LIMIT = 100;
/** How long ready results still wait for the unfloored read. */
export const UNFLOORED_WAIT_MS = 1_500;
export async function searchScannerPools(
  query: string,
  sort: string,
  firstPage: number,
  input: unknown,
  read = pools,
  unflooredWaitMs = UNFLOORED_WAIT_MS,
) {
  const filters = scannerFiltersSchema.parse(input);
  const filterBy = [
    "is_blacklisted=false",
    `tvl>=${filters.minTvl}`,
    `volume_${filters.volumeWindow}>=${filters.minVolume}`,
  ].join(" && ");
  const found = new Map<
    string,
    Awaited<ReturnType<typeof pools>>["pools"][number]
  >();
  const hidden = new Map<string, Pool>();
  let page = firstPage,
    pages = firstPage,
    scanned = 0;
  // A pair/CA search also reads its matches under the TVL/volume floor (cut
  // by the provider), so the panel can say they exist and why they are
  // hidden. Best effort: it runs alongside the results, never holds them up
  // past a short wait, and a failure only leaves it out.
  const unfloored =
    query && firstPage === 1 && (filters.minTvl > 0 || filters.minVolume > 0)
      ? Promise.resolve()
          .then(() =>
            read(query, sort, 1, {
              filterBy: "is_blacklisted=false",
              pageSize: 100,
            }),
          )
          .catch(
            (error) => (
              logSwallowed("scanner-search:searchScannerPools", error),
              undefined
            ),
          )
      : undefined;
  // Provider-side numeric filters cover the entire index. SOL orientation and
  // bin-step (not supported by filter_by) are scanned across bounded pages,
  // with an explicit continuation cursor rather than a silent first-page cap.
  do {
    const result = await read(query, sort, page, { filterBy, pageSize: 100 });
    pages = result.pages;
    for (const pool of result.pools) {
      scanned++;
      if (matchesScannerPool(pool, filters)) found.set(pool.address, pool);
      else hidden.set(pool.address, pool);
    }
    page++;
  } while (page <= pages && page < firstPage + 5 && found.size < 40);
  const extra = unfloored && (await within(unfloored, unflooredWaitMs));
  for (const pool of extra?.pools ?? [])
    if (!found.has(pool.address) && !matchesScannerPool(pool, filters))
      hidden.set(pool.address, pool);
  return {
    pools: [...found.values()],
    scanned,
    nextPage: page <= pages ? page : null,
    ...closestHidden([...hidden.values()], filters),
  };
}

/** A category or watchlist tab: the pools of `mints` under `mode`
 * (matchesTokenList), with the pair/CA search on top. The Degen filters
 * don't apply (a stablecoin pool is never a SOL pair with a fresh token's
 * volume); blacklisted pools stay out, and below `minTvl` (categories: a
 * pool nobody can trade is noise; the watchlist shows every pool of the
 * tokens the owner picked). Pages are read until 40 match or 5 pages pass,
 * with the same continuation cursor. */
export async function searchTokenListPools(
  mints: readonly string[],
  query: string,
  sort: string,
  firstPage: number,
  read = pools,
  { mode = "all", minTvl = 0 }: { mode?: TokenListMode; minTvl?: number } = {},
) {
  const list = tokenListFilter(mints, mode);
  if (!list)
    return {
      pools: [],
      scanned: 0,
      nextPage: null,
      hidden: [],
      hiddenOmitted: 0,
    };
  const filterBy = [
    "is_blacklisted=false",
    ...(minTvl > 0 ? [`tvl>=${minTvl}`] : []),
    list,
  ].join(" && ");
  const listed = new Set(mints);
  const found = new Map<string, Pool>();
  let page = firstPage,
    pages = firstPage,
    scanned = 0;
  do {
    const result = await read(query, sort, page, { filterBy, pageSize: 100 });
    pages = result.pages;
    for (const pool of result.pools) {
      scanned++;
      if (matchesTokenList(pool, listed, mode)) found.set(pool.address, pool);
    }
    page++;
  } while (page <= pages && page < firstPage + 5 && found.size < 40);
  return {
    pools: [...found.values()],
    scanned,
    nextPage: page <= pages ? page : null,
    hidden: [] as Pool[],
    hiddenOmitted: 0,
  };
}

/** `promise`'s value, or undefined once `ms` pass first. */
async function within<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** At most HIDDEN_POOLS_LIMIT hidden pools, the fewest failed filters
 * first chosen, in the search order. */
function closestHidden(hidden: Pool[], filters: ScannerFilters) {
  const kept = hidden
    .map((pool, index) => ({
      pool,
      index,
      failed: scannerFilterReasons(pool, filters).length,
    }))
    .sort((a, b) => a.failed - b.failed || a.index - b.index)
    .slice(0, HIDDEN_POOLS_LIMIT)
    .sort((a, b) => a.index - b.index);
  return {
    hidden: kept.map((entry) => entry.pool),
    hiddenOmitted: hidden.length - kept.length,
  };
}
