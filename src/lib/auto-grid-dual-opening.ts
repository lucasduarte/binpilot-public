import type DLMM from "@meteora-ag/dlmm";
import type { Transaction } from "@solana/web3.js";
import BN from "bn.js";
import Decimal from "decimal.js";
import { toAmountIntoBins } from "./sdk";
import {
  buildOpeningWithParameters,
  openingSequential,
  type OpeningParams,
} from "./opening-parameters";
import {
  dualDailyBudgetProblem,
  dualRange,
  dualSettingsProblem,
  dualShapeText,
  dualStrategyOf,
  type AutoGridDualSettings,
} from "./auto-grid-dual-policy";
import { dualDeposits, dualLeftoverTooBig } from "./auto-grid-dual-shape";
import { quoteStrictOfPool, SOL_MINT, type Quote } from "./quote";
import type { OperationInput, Pool } from "./types";

/** A band too wide for independent packets: each packet of the parallel
 * layout carries the creation and EVERY extension of the position, which past
 * `maxParallelOpeningBins` (opening.ts, 525 bins) no longer fits one
 * transaction. Such a band opens in sequence: the first transaction creates
 * the position with its first packet, each next one extends it by that
 * packet and deposits it, one after another (the Auto Grid's wide opening's
 * order, opening.ts buildOpeningTransactions), up to the 1,400 bins of one
 * position. */
export const dualOpeningSequential = openingSequential;

export function dualWorldOf(pool: Pick<Pool, "x" | "y">): Quote | undefined {
  if (pool.y.mint === SOL_MINT) return "SOL";
  return quoteStrictOfPool(pool) === "USDC" ? "USDC" : undefined;
}
export const DUAL_WRONG_POOL =
  "O Auto Grid dual exige uma pool TOKEN-SOL (o segundo token é SOL) ou TOKEN-USDC (o segundo é USDC). Nada foi aberto.";

/** An amount typed as a plain decimal ("0" and "0.0" included): `undefined`
 * when it is not one (empty, negative, an exponent...). */
const amountOf = (value: string | undefined) => {
  try {
    return !!value && /^\d+(\.\d+)?$/.test(value)
      ? new Decimal(value)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Why these two amounts do not open an Auto Grid dual (pt-BR), or undefined.
 * ONE side may be zero (a dual of a single token: the other side of the band
 * stays empty, nothing is swapped), never both: a position with no liquidity
 * at all is no position. Each amount is a plain non-negative decimal. */
export function dualAmountsProblem(
  pool: Pick<Pool, "x" | "y">,
  amounts: { x: string; y: string },
): string | undefined {
  const x = amountOf(amounts.x),
    y = amountOf(amounts.y);
  if (!x || !y)
    return `Informe a quantidade de ${!x ? pool.x.symbol : pool.y.symbol}${!x && !y ? ` e de ${pool.y.symbol}` : ""} como número (0 deixa o lado vazio).`;
  if (x.isZero() && y.isZero())
    return `Informe a quantidade de pelo menos um token (${pool.x.symbol} ou ${pool.y.symbol}), maior que zero: sem nenhum dos dois não há o que depositar. Um lado pode ficar em 0 (abre só com o outro token, sem swap).`;
  return undefined;
}

/** What the opening reads of the settings and the pool, once the pool is
 * read (execution.ts): the band drawn around the active bin, refused with
 * the pool's own limit when a side does not fit. */
export function prepareDualOpening(
  settings: AutoGridDualSettings,
  pool: { binStep: number; activeId: number },
) {
  const problem = dualSettingsProblem(settings, pool.binStep);
  if (problem) throw new Error(problem);
  const range = dualRange(settings, pool.binStep, pool.activeId);
  return {
    range,
    strategy: dualStrategyOf(settings.shape),
    // For the review (details are flat values).
    details: {
      autoGridDual: true,
      dualAbovePercent: settings.abovePercent,
      dualBelowPercent: settings.belowPercent,
      dualAboveBins: range.aboveBins,
      dualBelowBins: range.belowBins,
      dualShape: dualShapeText(settings.shape),
      dualFollowUp: settings.up.follow,
      dualFollowDown: settings.down.follow,
      dualTriggerUp: settings.up.triggerPercent,
      dualTriggerDown: settings.down.triggerPercent,
      dualRebuildAbovePercent: settings.rebuildAbovePercent,
      dualRebuildAboveMinutes: settings.rebuildAboveMinutes,
      dualHysteresisBins: settings.hysteresisBins ?? 0,
      dualAutoRebalance: settings.autoRebalance?.enabled === true,
      dualAutoRebalanceTrigger: settings.autoRebalance?.triggerPercent ?? 0,
      bins: range.width,
    },
  };
}

export type DualOpeningInput<T extends { bps: number }> =
  | { ok: false; problem: string }
  | {
      ok: true;
      input: OperationInput;
      world: Quote;
      range: ReturnType<typeof dualRange>;
      tolerance: T;
    };

/** The operation input of an Auto Grid dual opening: the amount of EACH
 * token in units of the token (never dollars; one of them may be "0": a dual
 * of a single token, the other side of the band stays empty), the band drawn around the
 * active bin read now, one shape for both sides, no follower of the Auto
 * Grid's (the dual's own rule is armed by auto-grid-dual-follower.ts) and the
 * independent packets of the parallel opening (`openingMode`). The planner
 * (execution.ts) derives the range again from the active bin it reads at the
 * plan; the one here is the same function, for the review lines. */
export function dualOpeningInput<T extends { bps: number }>(
  pool: Pool,
  settings: AutoGridDualSettings,
  amounts: { x: string; y: string },
  /** `dailyBudgetSol`: the rule's daily budget (absent: the default). */
  limits: { priorityFeeLamports: number; dailyBudgetSol?: string },
  tolerance: (pool: Pool) => T,
): DualOpeningInput<T> {
  const world = dualWorldOf(pool);
  if (!world) return { ok: false, problem: DUAL_WRONG_POOL };
  if (!Number.isSafeInteger(pool.activeId))
    return { ok: false, problem: "Não consegui ler o preço atual da pool." };
  const amountsProblem = dualAmountsProblem(pool, amounts);
  if (amountsProblem) return { ok: false, problem: amountsProblem };
  const problem = dualSettingsProblem(settings, pool.binStep);
  if (problem) return { ok: false, problem };
  const budgetProblem =
    limits.dailyBudgetSol !== undefined
      ? dualDailyBudgetProblem(limits.dailyBudgetSol)
      : undefined;
  if (budgetProblem) return { ok: false, problem: budgetProblem };
  const tolerant = tolerance(pool);
  const range = dualRange(settings, pool.binStep, pool.activeId!);
  return {
    ok: true,
    world,
    range,
    tolerance: tolerant,
    input: {
      action: "open",
      pool: pool.address,
      strategy: dualStrategyOf(settings.shape),
      minBin: range.minBin,
      maxBin: range.maxBin,
      amountX: amounts.x,
      amountY: amounts.y,
      openingMode: dualOpeningSequential(range.width)
        ? "sequential"
        : "parallel",
      autoGridDual: {
        kind: "open",
        settings,
        ...(limits.dailyBudgetSol !== undefined
          ? { dailyBudgetSol: limits.dailyBudgetSol }
          : {}),
      },
      slippageBps: tolerant.bps,
      priorityFeeLamports: limits.priorityFeeLamports,
    },
  };
}

/** The transactions of the opening, every one independent of the others (each
 * initializes and extends the same position, as the SDK's parallel layout and
 * this repo's `buildParallelOpeningTransactions` do), none a swap. The deposit
 * is the exact one of `dualDeposits`: the token X over the bins above the
 * active bin and the token Y from it downwards, each with exactly the amount
 * it was given, in the settings' shape. The SDK cuts the band in chunks of at
 * most 70 bins (`chunkDepositWithRebalanceEndpoint`), so a side of 130 bins is
 * two packets (a band past `maxParallelOpeningBins` goes in sequence:
 * dualOpeningSequential); the packets land in any order, and each keeps both edges of
 * the position (`preserveParallelRange`). The same function builds the packets
 * for any width, a narrow band (one packet) included. */
export async function buildDualOpeningTransactions(
  pool: DLMM,
  params: OpeningParams,
  settings: AutoGridDualSettings,
): Promise<Transaction[]> {
  const { minBinId, maxBinId } = params.strategy;
  const width = maxBinId - minBinId + 1;
  const active = pool.lbPair.activeId;
  if (!Number.isSafeInteger(width) || width < 2)
    throw new Error("A faixa do Auto Grid dual deve ter pelo menos 2 bins.");
  if (maxBinId <= active || minBinId > active)
    throw new Error(
      "O preço mudou: a faixa do Auto Grid dual não cobre mais os dois lados. Prepare outra revisão.",
    );
  // ONE side may be zero (a dual of a single token: the band keeps both
  // sides, the empty one holds nothing and nothing is swapped), never both.
  if (params.totalXAmount.isZero() && params.totalYAmount.isZero())
    throw new Error(
      "O Auto Grid dual precisa de pelo menos um token: as duas quantidades são zero.",
    );
  const [deposit] = dualDeposits(
    { minBin: minBinId, maxBin: maxBinId },
    active,
    pool.lbPair.binStep,
    params.totalXAmount,
    params.totalYAmount,
    settings.shape,
  );
  // What the shape really places, side by side, against what was given: the
  // share arithmetic leaves a hair, but a small amount in a wide or steep
  // shape can leave a side with nothing (or almost). Refused before anything
  // is signed, as the move refuses a leftover over 0.1%.
  const bins = toAmountIntoBins(
    new BN(active),
    deposit.minDeltaId,
    deposit.maxDeltaId,
    deposit.deltaX,
    deposit.deltaY,
    deposit.x0,
    deposit.y0,
    new BN(pool.lbPair.binStep),
    deposit.favorXInActiveBin,
  );
  const placed = bins.reduce(
    (sum, bin) => ({
      x: sum.x.add(bin.amountX),
      y: sum.y.add(bin.amountY),
    }),
    { x: new BN(0), y: new BN(0) },
  );
  for (const [side, total, used] of [
    ["X", params.totalXAmount, placed.x],
    ["Y", params.totalYAmount, placed.y],
  ] as const) {
    // The side given as zero places nothing and is not judged by the leftover.
    if (total.isZero()) {
      if (!used.isZero())
        throw new Error(
          `O lado do token ${side} não tem quantidade e a forma depositaria ${used.toString()} unidades mínimas. Nada foi aberto.`,
        );
      continue;
    }
    if (used.isZero() || dualLeftoverTooBig(total.sub(used), total, width))
      throw new Error(
        `Quantidade pequena demais para esta faixa: o lado do token ${side} depositaria ${used.toString()} de ${total.toString()} unidades mínimas, e o resto ficaria de fora. Aumente a quantidade, estreite a faixa ou use outra forma. Nada foi aberto.`,
      );
  }
  return buildOpeningWithParameters(pool, params, deposit, bins);
}
