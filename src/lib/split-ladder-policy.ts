import {
  reshapeBlockAmounts,
  reshapeBlockTarget,
  RESHAPE_POSITION_MAX_BINS,
  type BlockRange,
} from "./reshape-blocks";
import { autoGridBins } from "./auto-grid-policy";
import {
  ladderBin,
  ladderRange,
  lamportsOf,
  splitLadderNextPart,
  SPLIT_LADDER_PART_MIN_BINS,
  SPLIT_LADDER_PARTS_MAX,
  SPLIT_LADDER_PARTS_MIN,
  SPLIT_LADDER_WIDTH_MAX,
  SPLIT_LADDER_WIDTH_MIN,
  type SplitLadderPart,
  type SplitLadderRule,
  type SplitLadderSettings,
} from "./split-ladder-model";
export * from "./split-ladder-model";


/** Why these settings make no ladder in this bin step (pt-BR), or undefined. */
export function splitLadderSettingsProblem(
  settings: SplitLadderSettings,
  binStep: number,
): string | undefined {
  if (settings.shape !== "bidask" && settings.shape !== "spot")
    return "Formato da escada inválido: use Bid-Ask ou Spot.";
  if (
    !Number.isSafeInteger(settings.parts) ||
    settings.parts < SPLIT_LADDER_PARTS_MIN ||
    settings.parts > SPLIT_LADDER_PARTS_MAX
  )
    return `A escada tem de ${SPLIT_LADDER_PARTS_MIN} a ${SPLIT_LADDER_PARTS_MAX} partes.`;
  if (
    !Number.isFinite(settings.widthPercent) ||
    settings.widthPercent < SPLIT_LADDER_WIDTH_MIN ||
    settings.widthPercent > SPLIT_LADDER_WIDTH_MAX
  )
    return `A faixa da escada vai de ${SPLIT_LADDER_WIDTH_MIN}% a ${SPLIT_LADDER_WIDTH_MAX}% abaixo do preço.`;
  const lamports = lamportsOf(settings.totalSol);
  if (lamports === undefined || lamports <= 0n)
    return "Informe o total de SOL da escada como número maior que zero (até 9 casas).";
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    return "Passo de bin da pool inválido.";
  const bins = autoGridBins(settings.widthPercent, binStep);
  if (bins > RESHAPE_POSITION_MAX_BINS)
    return `Uma faixa de ${settings.widthPercent}% nesta pool tem ${bins} bins; a escada vai até ${RESHAPE_POSITION_MAX_BINS}. Use uma faixa menor.`;
  if (bins < settings.parts * SPLIT_LADDER_PART_MIN_BINS)
    return `Uma faixa de ${settings.widthPercent}% nesta pool tem só ${bins} bins: não cabem ${settings.parts} partes de pelo menos ${SPLIT_LADDER_PART_MIN_BINS} bins. Use uma faixa maior ou menos partes.`;
  return undefined;
}

/** The parts' windows: `range` cut into `parts` contiguous slices of equal
 * bins from the top (the first part right below the price), the deepest
 * one taking the remainder. */
export function splitLadderWindows(
  range: BlockRange,
  parts: number,
): BlockRange[] {
  const width = range.maxBin - range.minBin + 1;
  const each = Math.floor(width / parts);
  const out: BlockRange[] = [];
  for (let index = 0; index < parts; index++) {
    const maxBin = range.maxBin - index * each;
    const minBin = index === parts - 1 ? range.minBin : maxBin - each + 1;
    out.push({ minBin, maxBin });
  }
  return out;
}

const sumSol = (
  side: Pick<SplitLadderRule, "solSide">,
  amounts: Map<number, { x: bigint; y: bigint }>,
) => {
  let total = 0n;
  for (const amount of amounts.values())
    total += side.solSide === "x" ? amount.x : amount.y;
  return total;
};

/** The ladder drawn at the active bin `active`: the whole range right below
 * it (its top is the bin under the price, like the Auto Grid's), the one
 * profile of the shape over it spreading the total, and each part's slice of
 * that profile. Throws a pt-BR message for settings that make no ladder. */
export function splitLadderLayout(
  settings: SplitLadderSettings,
  binStep: number,
  active: number,
  /** "x" in a SOL-TOKEN pool (SplitLadderRule.solSide): mirrored, above. */
  solSide?: "x",
) {
  const side = { solSide };
  const problem = splitLadderSettingsProblem(settings, binStep);
  if (problem) throw new Error(problem);
  if (!Number.isSafeInteger(active))
    throw new Error("Não consegui ler o preço atual da pool.");
  const width = autoGridBins(settings.widthPercent, binStep);
  // Right below the price in the ladder's own direction (ladderBin): in a
  // SOL-TOKEN pool that is right ABOVE the active bin.
  const at = ladderBin(side, active);
  const own = { minBin: at - width, maxBin: at - 1 };
  const range = ladderRange(side, own);
  if (range.minBin < -443636 || range.maxBin > 443636)
    throw new Error("A faixa da escada ultrapassa os limites do protocolo.");
  const total = lamportsOf(settings.totalSol)!;
  const target = reshapeBlockTarget(
    range,
    active,
    binStep,
    solSide === "x" ? { x: total, y: 0n } : { x: 0n, y: total },
    settings.shape,
  );
  const parts: SplitLadderPart[] = splitLadderWindows(own, settings.parts).map(
    (ownWindow, index) => {
      const window = ladderRange(side, ownWindow);
      return {
        index,
        ...window,
        lamports: sumSol(
          side,
          reshapeBlockAmounts(target, window, active, binStep),
        ).toString(),
        state: "waiting",
      };
    },
  );
  return { range, target, parts };
}

/** What opening `part` deposits with the price at `active`: its window, cut
 * at the bin under the price when the price already went into it (SOL is
 * never placed at or above the price: those bins are lost to this part), and
 * the profile's amount over that window. Undefined when no bin of the part
 * is left below the price. */
export function splitLadderPartOpening(
  rule: Pick<SplitLadderRule, "target" | "solSide">,
  part: Pick<SplitLadderPart, "minBin" | "maxBin">,
  active: number,
  binStep: number,
) {
  // In the ladder's own direction (ladderBin): "below the price" is above
  // the active bin in a SOL-TOKEN pool.
  const own = ladderRange(rule, part);
  const top = Math.min(own.maxBin, ladderBin(rule, active) - 1);
  if (top < own.minBin) return undefined;
  const window = ladderRange(rule, { minBin: own.minBin, maxBin: top });
  const lamports = sumSol(
    rule,
    reshapeBlockAmounts(rule.target, window, active, binStep),
  );
  if (lamports <= 0n) return undefined;
  return { window, lamports, cut: top < own.maxBin };
}

/** The next part the owner can open now, with what it asks at the price
 * now (the profile over the bins still below it); undefined when none. */
export function splitLadderNextOpening(
  rule: SplitLadderRule,
  active: number | undefined,
  binStep: number | undefined,
) {
  const next = splitLadderNextPart(rule, active);
  if (!next) return undefined;
  const opening =
    active !== undefined && binStep !== undefined
      ? splitLadderPartOpening(rule, next.part, active, binStep)
      : undefined;
  return {
    part: next.part,
    lamports: opening ? opening.lamports : BigInt(next.part.lamports),
    cut: !!opening?.cut,
    gone: active !== undefined && binStep !== undefined && !opening,
  };
}
