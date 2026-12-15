import { activeBinTolerance } from "./range-follow-policy";

/** Slippage of a deposit (opening, adding) as what it really is: how many
 * bins the active bin may move between the review and the transaction.
 *
 * The program refuses the deposit (6004, ExceededBinSlippageTolerance) when
 * the active bin moved further than that. A percentage says little by
 * itself: 0.5% is 3 bins at bin step 20 and a single bin at bin step 100,
 * where a volatile pool moves several bins in the seconds a transaction
 * takes. So the default is a number of bins, the same in every pool, and the
 * percentage follows the bin step. Pure: the panel and the bot share it. */

/** Bins of tolerance a deposit gets by default, at any bin step. */
export const OPENING_TOLERANCE_BINS = 3;
/** The operation schema's ceiling for `slippageBps` (validation.ts). */
export const MAX_SLIPPAGE_BPS = 500;
/** The panel's default plan slippage, the one Configurações recommends
 * (0.5%); above it the page warns, the saved value is the owner's. */
export const RECOMMENDED_SLIPPAGE_BPS = 50;

/** The slippage (bps) that gives exactly `bins` of tolerance at `binStep`,
 * by the SDK's own conversion (`activeBinTolerance`): one bin of a pool is
 * `binStep` bps, so `bins × binStep`, stepped down by one when the floating
 * division rounds a whole number up. */
export function slippageBpsForBins(bins: number, binStep: number) {
  if (!(binStep > 0) || !(bins > 0)) return 0;
  const exact = Math.round(bins * binStep);
  return (
    [exact, exact - 1].find(
      (bps) => bps >= 1 && activeBinTolerance(bps, binStep) === bins,
    ) ?? exact
  );
}

export type OpeningTolerance = {
  /** What the deposit is planned with. */
  bps: number;
  /** Bins the active bin may move with `bps` at this bin step. */
  bins: number;
  /** What the owner had chosen, and the bins it would give here. */
  chosenBps: number;
  chosenBins: number;
  /** `bps` is above the owner's choice: the review says so. */
  raised: boolean;
  /** Fewer bins than the default (the owner kept his own percentage, or the
   * schema's ceiling does not reach them at this bin step). */
  short: boolean;
  /** The ceiling of the slippage is what keeps it short. */
  capped: boolean;
};
/** The tolerance of a deposit in this pool. With `floor` (the default) the
 * owner's percentage is raised to OPENING_TOLERANCE_BINS when it gives fewer
 * bins here; never lowered, and never past the schema's ceiling. Without it
 * the owner's percentage is used as it is. Nothing is hidden: `raised` and
 * `short` are for the review to say. */
export function openingTolerance(
  chosenBps: number,
  binStep: number,
  options: { floor?: boolean } = {},
): OpeningTolerance {
  const chosen = Math.max(1, Math.min(MAX_SLIPPAGE_BPS, Math.round(chosenBps)));
  const chosenBins = activeBinTolerance(chosen, binStep);
  const wanted = slippageBpsForBins(OPENING_TOLERANCE_BINS, binStep);
  const floored =
    options.floor !== false &&
    binStep > 0 &&
    chosenBins < OPENING_TOLERANCE_BINS;
  const bps = floored
    ? Math.max(chosen, Math.min(MAX_SLIPPAGE_BPS, wanted))
    : chosen;
  const bins = activeBinTolerance(bps, binStep);
  return {
    bps,
    bins,
    chosenBps: chosen,
    chosenBins,
    raised: bps > chosen,
    short: bins < OPENING_TOLERANCE_BINS,
    capped: floored && bins < OPENING_TOLERANCE_BINS,
  };
}

const percent = (bps: number) => `${String(bps / 100)}%`;
const binsText = (bins: number) => `${bins} ${bins === 1 ? "bin" : "bins"}`;
/** "3 bins (3%)": the tolerance in both forms. `percentText` is the
 * caller's own number format (the panel writes "0.5%", the bot "0,5%"). */
export const toleranceLabel = (
  bps: number,
  binStep: number,
  percentText: (bps: number) => string = percent,
) =>
  binStep > 0
    ? `${binsText(activeBinTolerance(bps, binStep))} (${percentText(bps)})`
    : percentText(bps);
/** What a review says about the tolerance, one fact per line (plain text):
 * the value in bins and percent, the owner's choice when it was raised, and
 * the warning when it stays under the default. */
export function toleranceLines(tolerance: OpeningTolerance, binStep: number) {
  const lines = [
    `🎚 Tolerância de preço: ${binsText(tolerance.bins)} (${percent(tolerance.bps)}) · bin step ${binStep}`,
  ];
  if (tolerance.raised)
    lines.push(
      `↗ Sua slippage de ${percent(tolerance.chosenBps)} daria ${binsText(tolerance.chosenBins)} aqui: usei o mínimo de ${OPENING_TOLERANCE_BINS} bins para o depósito.`,
    );
  if (tolerance.short)
    lines.push(
      tolerance.capped
        ? `⚠️ Só ${binsText(tolerance.bins)}: o teto de slippage de ${percent(MAX_SLIPPAGE_BPS)} não chega a ${OPENING_TOLERANCE_BINS} bins neste bin step. Em pool volátil o depósito pode ser recusado (preço andou).`
        : `⚠️ Só ${binsText(tolerance.bins)} de tolerância: em pool volátil o depósito pode ser recusado (preço andou). O mínimo de ${OPENING_TOLERANCE_BINS} bins está desligado.`,
    );
  return lines;
}
