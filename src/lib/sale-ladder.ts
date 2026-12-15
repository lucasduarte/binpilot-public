import { formatNumber } from "./display-format";

/** Limits of the sale ladder (protective-sale.ts), apart from it: that
 * module reaches @solana/web3.js, which the page loads only on demand, and
 * the reviews must say these numbers as they apply. */
export const PROTECTIVE_MAX_SLIPPAGE_BPS = 9900;
/** From this step on the price-impact limit no longer applies. */
export const PROTECTIVE_IMPACT_FREE_FROM_BPS = 6500;

const percent = (bps: number) =>
  `${formatNumber(bps / 100, { maximumFractionDigits: 2 })}%`;
const valid = (bps: number | undefined): bps is number =>
  bps !== undefined &&
  Number.isSafeInteger(bps) &&
  bps >= 1 &&
  bps <= PROTECTIVE_MAX_SLIPPAGE_BPS;

/** How far a sale on the ladder goes: "até 99% de slippage, sem limite de
 * impacto a partir de 65%". `ceilingBps` is the plan's own ceiling
 * (`exitMaxSlippageBps`, written by a TP/SL; absent = the default) and
 * `startBps` its slippage, the first step: the top step is the higher of
 * the two, as protectiveLadder builds it. */
export function saleLadderReach(ceilingBps?: number, startBps?: number) {
  const ceiling = Math.max(
    valid(startBps) ? startBps : 0,
    valid(ceilingBps) ? ceilingBps : PROTECTIVE_MAX_SLIPPAGE_BPS,
  );
  return `até ${percent(ceiling)} de slippage${
    ceiling >= PROTECTIVE_IMPACT_FREE_FROM_BPS
      ? `, sem limite de impacto a partir de ${percent(PROTECTIVE_IMPACT_FREE_FROM_BPS)}`
      : ""
  }`;
}

/** The review line of a Zap Out sold by steps (not atomic): where its
 * limits stop applying. The typed impact binds only the first attempt and
 * the typed minimum only the atomic Zap Out. */
export const saleLadderReview = (
  ceilingBps?: number,
  startBps?: number,
  /** The sale's output: SOL (as ever) or USDC (the dollar world). */
  output = "SOL",
) =>
  `Segue ${saleLadderReach(ceilingBps, startBps)}; mínimo em ${output} não se aplica`;
