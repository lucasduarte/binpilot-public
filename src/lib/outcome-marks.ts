import { binPrice } from "./math";
import { priceOfResult, type Outcome } from "./position-outcome";
import { tokenIsInverted } from "./token-side";
import type { ExitTriggerConfig, Pool } from "./types";

/** What is marked on a "Resultado por preço" curve (outcome-curve.tsx). */
export type OutcomeMark = {
  key: "now" | "even" | "tp" | "sl";
  /** The token's price in the pool's quote token. */
  price: number;
  label: string;
};

/** Where a TP/SL in percent of the result fires, as a price: only when the
 * curve is counted in the rule's own unit, and only when a price can bring
 * it (a SOL-only range never gains by price alone). */
export function percentExits(
  outcome: Outcome,
  exit:
    | Pick<ExitTriggerConfig, "unit" | "takeProfitPercent" | "stopLossPercent">
    | undefined,
): OutcomeMark[] {
  const placed = outcome.placed;
  if (!exit || !placed || exit.unit !== outcome.unit) return [];
  const mark = (key: "tp" | "sl", percent: number | undefined) => {
    if (percent === undefined || !(percent > 0)) return [];
    const target = ((key === "tp" ? 1 : -1) * placed * percent) / 100;
    const price = priceOfResult(outcome, target);
    if (price === undefined) return [];
    return [
      {
        key,
        price,
        label: key === "tp" ? `TP +${percent}%` : `SL −${percent}%`,
      },
    ];
  };
  return [
    ...mark("tp", exit.takeProfitPercent),
    ...mark("sl", exit.stopLossPercent),
  ];
}

/** The TP/SL at a level of the token's price (its bin in the pool). */
export function levelExits(
  pool: Pick<Pool, "binStep" | "x" | "y">,
  levels: ExitTriggerConfig["levels"],
): OutcomeMark[] {
  const mark = (key: "tp" | "sl", bin: number | undefined) => {
    if (bin === undefined) return [];
    const price = binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals);
    if (!(price > 0) || !Number.isFinite(price)) return [];
    return [
      {
        key,
        price: tokenIsInverted(pool) ? 1 / price : price,
        label: key === "tp" ? "TP" : "SL",
      },
    ];
  };
  return [
    ...mark("tp", levels?.takeProfitBin),
    ...mark("sl", levels?.stopLossBin),
  ];
}
