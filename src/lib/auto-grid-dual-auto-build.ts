import { PriceMovedDuringBuild } from "./follow-rebalance";
import BN from "bn.js";
import { dualLeftoverTooBig } from "./auto-grid-dual-shape";
import {
  DUAL_ALREADY_SHAPED_TEXT,
  DUAL_LEFTOVER_TEXT,
  DualAlreadyShaped,
  DualLeftoverTooBig,
  dualRebalanceDecision,
  dualReshapeNegligible,
  type PreviewAmounts,
} from "./auto-grid-dual-auto-rebalance";
import type {
  AutoGridDualRule,
  DualOperationInput,
} from "./auto-grid-dual-policy";

/** The build-time check of the follower's own rebalance (the planner,
 * execution.ts, calls it). Apart from the pure module because it names
 * `PriceMovedDuringBuild`, which the screens must not load. */

/** At the build (and at the rebuild before signing) of the follower's OWN
 * rebalance: it is only what the trigger asks for at the active bin it is
 * built on, only when it would move something, and never past the 0.1%
 * leftover ceiling. The finishing of a half rebalance skips only the trigger
 * (its own due check is the planner's: `dualHalfRedoDue`); the owner's
 * "Rebalancear agora" is judged elsewhere. */
export function assertDualAutoRebalance(
  rule: Pick<
    AutoGridDualRule,
    "minBin" | "maxBin" | "referenceBin" | "lastDirection" | "settings"
  >,
  dual: Extract<DualOperationInput, { kind: "rebalance" }>,
  built: {
    active: number;
    bins: PreviewAmounts[];
    /** Summed over the sides: what is redeposited and what stays in the wallet. */
    amountXRaw: string;
    amountYRaw: string;
    remainderXRaw: string;
    remainderYRaw: string;
  },
  binStep: number,
) {
  if (dual.auto !== true || dual.now === true) return;
  if (dual.outOfBand) {
    // The one redistribution out of the band: the price must still be out
    // on that side at the bin it is built on.
    const out =
      dual.outOfBand === "down"
        ? built.active < rule.minBin
        : built.active > rule.maxBin;
    if (!out)
      throw new PriceMovedDuringBuild(
        "O preço voltou para a faixa enquanto a redistribuição fora dela era montada. Nada foi enviado; a próxima leitura decide de novo.",
        true,
      );
  } else if (
    // A half is finished even with the price back under the trigger.
    dual.finishHalf !== true &&
    dualRebalanceDecision(rule, rule.settings, built.active, binStep).kind !==
      "rebalance"
  )
    throw new PriceMovedDuringBuild(
      "O preço saiu do gatilho do rebalanceamento automático enquanto ele era montado. Nada foi enviado; a próxima leitura decide de novo.",
      true,
    );
  if (dualReshapeNegligible(built.bins))
    throw new DualAlreadyShaped(DUAL_ALREADY_SHAPED_TEXT);
  // The ceiling of the opening and of the move (0.1% of a token): a shape
  // that leaves more of a token in the wallet is not sent. Curve does.
  const bins = rule.maxBin - rule.minBin + 1;
  for (const [left, total] of [
    [built.remainderXRaw, built.amountXRaw],
    [built.remainderYRaw, built.amountYRaw],
  ] as const)
    if (dualLeftoverTooBig(new BN(left), new BN(total), bins))
      throw new DualLeftoverTooBig(DUAL_LEFTOVER_TEXT);
}
