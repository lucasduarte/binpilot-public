import {
  scannerFilterReasons,
  type ScannerFilterReason,
  type ScannerFilters,
} from "@/lib/scanner-filters";
import type { Pool } from "@/lib/types";

export function wizardHiddenChoices(
  query: string,
  hidden: readonly Pool[],
  shown: readonly Pool[],
  filters: ScannerFilters,
  now = Date.now(),
): { pool: Pool; reasons: ScannerFilterReason[] }[] {
  if (!query.trim()) return [];
  const listed = new Set(shown.map((pool) => pool.address));
  const seen = new Set<string>();
  return hidden.flatMap((pool) => {
    if (listed.has(pool.address) || seen.has(pool.address)) return [];
    seen.add(pool.address);
    return [
      {
        pool,
        reasons: scannerFilterReasons(pool, filters, { risksRead: false, now }),
      },
    ];
  });
}
