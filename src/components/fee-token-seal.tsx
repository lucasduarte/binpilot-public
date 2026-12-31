import { uiText } from "@/lib/i18n";
import { singleTokenFees } from "@/lib/pool-fee-mode";
import type { Pool } from "@/lib/types";

/** "taxa só em SOL" on a pool that charges every swap in one token
 * (pool-fee-mode.ts), wherever a pool is chosen or shown. Nothing on one that
 * charges in both, nor while its mode was not read. */
export function FeeTokenSeal({
  pool,
}: {
  pool: Pick<Pool, "collectFeeMode" | "x" | "y">;
}) {
  const fees = singleTokenFees(pool);
  if (!fees) return null;
  return (
    <span
      className={`fee-token-seal${fees.sol ? " is-sol" : ""}`}
      title={uiText(fees.title)}
    >
      {uiText(`taxa só em ${fees.symbol}`)}
    </span>
  );
}
