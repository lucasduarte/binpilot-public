"use client";
import { uiText } from "@/lib/i18n";
import { COMPARE_MAX } from "@/lib/scanner-compare";
import type { Pool } from "@/lib/types";

/** The box that puts a pool in the comparison, in the place of the row's
 * arrow (and in a card's header) while the choice is being made. */
export function CompareBox({
  pool,
  chosen,
  onChange,
}: {
  pool: Pool;
  chosen: readonly Pool[];
  onChange: (pool: Pool) => void;
}) {
  const on = chosen.some((p) => p.address === pool.address);
  const full = !on && chosen.length >= COMPARE_MAX;
  return (
    <input
      type="checkbox"
      className="scan-compare-box"
      checked={on}
      disabled={full}
      aria-label={uiText(`Comparar ${pool.name}, bin step ${pool.binStep}`)}
      title={full ? uiText(`São no máximo ${COMPARE_MAX} pools`) : undefined}
      onChange={() => onChange(pool)}
    />
  );
}
