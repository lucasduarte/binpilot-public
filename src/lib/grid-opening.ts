import {
  autoGridRange,
  autoGridStrategy,
  type AutoGridSettings,
} from "./auto-grid-policy";
import { USDC_REFUSALS, usdcTotalAtReview } from "./auto-grid-guard";
import { quoteOfPool } from "./quote";
import { RefusalError } from "./refusal";
import { gridForBinStep } from "./telegram-open-link";
import { SOL } from "./tokens";
import { gridSolSide, viewBin, viewRange } from "./grid-mirror";
import type { OperationInput, Pool } from "./types";
import { assertUsdcOpenAmount } from "./usdc-limits";
import { assertUsdcWorldEnabled, usdcWorldState } from "./usdc-flag";
import { headroomPercent } from "./headroom";

/** What an Auto Grid opening shares between its two doors: the
 * Telegram `g`/`a`/`u`/`v` link review (telegram-bot.ts, prepareGridOpening /
 * prepare) and the engine's `open-position` command (engine-open-position.ts).
 * Both build the SAME operation input and run the SAME review-time checks, so
 * the plan, the guards and the submission that follow (planVaultOperation,
 * executeVaultOperation) see one shape. Pure but for the dollar world's
 * switches and the committed-exposure read of `usdcTotalAtReview`. */

export async function assertUsdcGridOpeningReview(
  amountUsd: number,
  wallet: string,
): Promise<{ warning?: string }> {
  assertUsdcWorldEnabled("grid");
  const state = usdcWorldState();
  if (!state.strategies.includes("autogrid"))
    throw new RefusalError("limit", USDC_REFUSALS.strategy);
  assertUsdcOpenAmount(amountUsd, state.maxOpenUsd);
  return usdcTotalAtReview(amountUsd, wallet, state.maxTotalUsd);
}

export type GridOpeningInput<T extends { bps: number }> =
  | { ok: false; problem: string }
  | {
      ok: true;
      input: OperationInput;
      settings: AutoGridSettings;
      /** What to tell the owner when the link's width/trigger were fitted. */
      note?: string;
      tolerance: T;
    };

export function gridOpeningInput<T extends { bps: number }>(
  pool: Pool,
  grid: AutoGridSettings,
  amount: { dollar: boolean; value: string; name: string },
  limits: { priorityFeeLamports: number },
  tolerance: (pool: Pool) => T,
): GridOpeningInput<T> {
  // SOL-TOKEN too (SOL as token X): the grid is mirrored (grid-mirror.ts).
  const side = {
    solSide: amount.dollar
      ? undefined
      : gridSolSide({ mintX: pool.x.mint, mintY: pool.y.mint }),
  };
  const wrongPool = amount.dollar
    ? quoteOfPool(pool) !== "USDC"
    : pool.y.mint !== SOL && !side.solSide;
  if (wrongPool)
    return {
      ok: false,
      problem: `O ${amount.name} exige uma pool ${amount.dollar ? "TOKEN-USDC" : "TOKEN-SOL ou SOL-TOKEN"}.`,
    };
  const fitted = gridForBinStep(grid, pool.binStep);
  if (!fitted.ok) return { ok: false, problem: fitted.problem };
  const settings = fitted.settings;
  if (!Number.isSafeInteger(pool.activeId))
    return { ok: false, problem: "Não consegui ler o preço atual da pool." };
  const tolerant = tolerance(pool);
  // Its own range (execution.ts re-derives it from the active bin it reads at
  // the plan); the one here only has to be a valid bid range.
  const range = viewRange(
    side,
    autoGridRange(
      settings.widthPercent,
      pool.binStep,
      viewBin(side, pool.activeId!),
      headroomPercent(settings),
    ),
  );
  return {
    ok: true,
    settings,
    ...(fitted.note ? { note: fitted.note } : {}),
    tolerance: tolerant,
    input: {
      action: "open",
      pool: pool.address,
      strategy: autoGridStrategy(settings),
      minBin: range.minBin,
      maxBin: range.maxBin,
      amountX: side.solSide ? amount.value : "0",
      amountY: side.solSide ? "0" : amount.value,
      followRange: true,
      autoGrid: settings,
      // The order of the keys the Telegram input always had.
      slippageBps: tolerant.bps,
      priorityFeeLamports: limits.priorityFeeLamports,
    },
  };
}
