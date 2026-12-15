import type DLMM from "@meteora-ag/dlmm";
import type { Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { toAmountIntoBins } from "./sdk";
import { reshapeBlockDeposit, type BlockTarget } from "./reshape-blocks";
import { dualLeftoverTooBig } from "./auto-grid-dual-shape";
import {
  buildOpeningWithParameters,
  type OpeningParams,
} from "./opening-parameters";

/** The transactions of one ladder part's opening (split-ladder-policy.ts):
 * a new position over the part's range, wholly below the price, holding the
 * ladder's one profile over those bins, re-expressed at the active bin read
 * now (reshapeBlockDeposit: the same amount in every bin as when the ladder
 * was drawn). Refused, before anything is signed, when the price went into
 * the range since the plan, when a token X amount is given, or when what the
 * profile places is not the amount planned. */
export async function buildSplitLadderPartTransactions(
  pool: DLMM,
  params: OpeningParams,
  target: BlockTarget,
  /** "x" in a SOL-TOKEN pool: the part is above the price, in X. */
  solSide?: "x",
  /** "floor": a "próximo andar" (next-floor.ts), the same opening of a line
   * over a range wholly below the price; only its words change. */
  kind: "ladder" | "floor" = "ladder",
): Promise<Transaction[]> {
  const solX = solSide === "x";
  const w =
    kind === "floor"
      ? {
          the: "O andar",
          a: "Um andar",
          of: "deste andar",
          range: "Faixa do andar inválida.",
        }
      : {
          the: "A parte da escada",
          a: "Uma parte da escada",
          of: "desta parte da escada",
          range: "Faixa da parte da escada inválida.",
        };
  const { minBinId, maxBinId } = params.strategy;
  const width = maxBinId - minBinId + 1;
  const active = pool.lbPair.activeId;
  if (!Number.isSafeInteger(width) || width < 1) throw new Error(w.range);
  if (solX ? minBinId <= active : maxBinId >= active)
    throw new Error(
      `O preço entrou na faixa ${w.of} depois do plano. Nada foi aberto; peça a abertura de novo.`,
    );
  if (!(solX ? params.totalYAmount : params.totalXAmount).isZero())
    throw new Error(
      `${w.a} fica abaixo do preço e recebe só SOL. Nada foi aberto.`,
    );
  const total = solX ? params.totalXAmount : params.totalYAmount;
  if (total.isZero()) throw new Error(`${w.the} não tem SOL para depositar.`);
  const deposit = reshapeBlockDeposit(
    target,
    { minBin: minBinId, maxBin: maxBinId },
    active,
  );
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
  const token = solX ? placed.y : placed.x;
  const sol = solX ? placed.x : placed.y;
  if (!token.isZero())
    throw new Error(
      `${w.the} depositaria token acima do preço. Nada foi aberto.`,
    );
  if (
    sol.isZero() ||
    sol.gt(total) ||
    dualLeftoverTooBig(total.sub(sol), total, width)
  )
    throw new Error(
      `${w.the} depositaria ${sol.toString()} lamports, e o plano pediu ${total.toString()}. Nada foi aberto; peça a abertura de novo.`,
    );
  return buildOpeningWithParameters(pool, params, deposit, bins);
}
