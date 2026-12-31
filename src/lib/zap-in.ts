import { headroomPercent } from "./headroom";
import { liquidityRange } from "./math";
import { strategies } from "./strategies";
import { SOL } from "./tokens";
import { defaultFollowLimits } from "./range-follow-budget";
import type { OperationInput, Pool, Strategy } from "./types";

/** Zap In: open a SOL-only position right below the price from a saved
 * preset; the user only types the SOL amount. */
export const ZAP_IN_STORAGE_KEY = "binpilot-community:zap-in:v1";
export const ZAP_IN_MAX_BINS = 1400;
export interface ZapInPreset {
  strategy: Strategy;
  /** How far below the price the range reaches, in percent. */
  widthPercent: number;
  /** Arm the automatic range follow on opening. */
  followRange: boolean;
  /** Room above the price, in percent (headroom.ts; absent: none): the SOL
   * goes below as always and the range goes on above it, born empty. */
  abovePercent?: number;
}
export const defaultZapInPreset: ZapInPreset = {
  strategy: "bidask-spot",
  widthPercent: 20,
  followRange: false,
};
export function parseZapInPreset(raw: string | null): ZapInPreset | null {
  try {
    const value = JSON.parse(raw || "null");
    if (
      !value ||
      !strategies.includes(value.strategy) ||
      typeof value.widthPercent !== "number" ||
      !Number.isFinite(value.widthPercent) ||
      value.widthPercent <= 0 ||
      value.widthPercent >= 100 ||
      typeof value.followRange !== "boolean"
    )
      return null;
    return {
      strategy: value.strategy,
      widthPercent: value.widthPercent,
      followRange: value.followRange,
    };
  } catch {
    return null;
  }
}

/** Only SOL-quoted pools can take SOL below the price. */
export const zapInEligible = (pool: Pick<Pool, "y">) => pool.y.mint === SOL;

/** Range from `widthPercent` below the price to the bin right below the
 * active one (SOL side only). */
export function zapInRange(
  pool: Pick<Pool, "price" | "binStep" | "x" | "y" | "activeId">,
  preset: ZapInPreset,
) {
  const above = headroomPercent(preset);
  const range = liquidityRange(
    pool.price,
    preset.widthPercent,
    above,
    pool.binStep,
    pool.x.decimals,
    pool.y.decimals,
    above ? "room" : "bid",
    pool.activeId,
  );
  const bins = range.maxBin - range.minBin + 1;
  if (bins > ZAP_IN_MAX_BINS)
    throw new Error(
      `A faixa teria ${bins} bins; reduza a largura do preset (máximo ${ZAP_IN_MAX_BINS}).`,
    );
  return { ...range, bins };
}

const SOL_AMOUNT = /^\d+(\.\d{1,9})?$/;
export function zapInInput(
  pool: Pool,
  preset: ZapInPreset,
  amountSol: string,
  limits: Pick<OperationInput, "slippageBps" | "priorityFeeLamports">,
  options: { follow: boolean },
): OperationInput {
  if (!zapInEligible(pool))
    throw new Error("Zap In exige uma pool cotada em SOL.");
  if (
    !Number.isFinite(preset.widthPercent) ||
    preset.widthPercent <= 0 ||
    preset.widthPercent >= 100
  )
    throw new Error("Faixa abaixo do preço entre 0 e 100%.");
  const amount = amountSol.trim();
  if (!SOL_AMOUNT.test(amount) || !(Number(amount) > 0))
    throw new Error("Informe uma quantidade de SOL válida.");
  const range = zapInRange(pool, preset);
  // Room above and the follower do not go together (validation.ts).
  const above = headroomPercent(preset) > 0;
  const follow = options.follow && preset.followRange && !above;
  return {
    action: "open",
    pool: pool.address,
    strategy: preset.strategy,
    minBin: range.minBin,
    maxBin: range.maxBin,
    amountX: "0",
    amountY: amount,
    followRange: follow,
    ...(above ? { headroom: true as const } : {}),
    ...(follow
      ? {
          followLimits: defaultFollowLimits,
          // Same anchor as the open wizard; the server re-derives it.
          followAnchorBin: pool.activeId ?? range.maxBin + 1,
        }
      : {}),
    ...limits,
  };
}
