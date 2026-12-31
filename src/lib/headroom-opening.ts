import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import type DLMM from "@meteora-ag/dlmm";
import type { Transaction } from "@solana/web3.js";
import BN from "bn.js";
import { toAmountIntoBins } from "./sdk";
import { headroomDeposits } from "./position-reshape";
import { dualLeftoverTooBig } from "./auto-grid-dual-shape";
import {
  buildOpeningWithParameters,
  openingSequential,
  type OpeningParams,
} from "./opening-parameters";
import { oneSidedOver } from "./headroom";
import type { Strategy } from "./types";

/** The transactions of an opening with room above the price (headroom.ts):
 * one token only, in the bins of its own side of the active bin read now, in
 * a range that goes on past the price. The bins of the other side are created
 * with the position and receive nothing: no swap, no token bought. Refused,
 * before anything is signed, when the price left no bin for that token, when
 * the other token is given, or when the shape would leave part of the amount
 * out.
 *
 * Independent packets (opening-parameters.ts) each create the position in its
 * whole range: one whose bins receive nothing is left out. It would carry no
 * check of the price, so it could land alone after the deposits were refused
 * and leave an empty position behind. In sequence each packet extends the
 * position, so there every one stays, and the ones before the first deposit
 * (the empty side of a SOL-TOKEN pool) go in its transaction. */
export async function buildHeadroomOpeningTransactions(
  pool: DLMM,
  params: OpeningParams,
  strategy: Strategy,
): Promise<Transaction[]> {
  const { minBinId, maxBinId } = params.strategy;
  const active = pool.lbPair.activeId;
  const width = maxBinId - minBinId + 1;
  const { totalXAmount: x, totalYAmount: y } = params;
  if (!Number.isSafeInteger(width) || width < 2)
    throw new Error("A faixa com espaço acima precisa de pelo menos 2 bins.");
  if (x.isZero() === y.isZero())
    throw new Error(
      "A faixa com espaço acima recebe um token só. Nada foi aberto.",
    );
  const side = oneSidedOver({ minBin: minBinId, maxBin: maxBinId }, active, {
    x: !x.isZero(),
    y: !y.isZero(),
  });
  if (!side)
    throw new Error(
      "O preço saiu da faixa durante a preparação. Nada foi aberto; atualize a pool e revise a faixa.",
    );
  const [deposit] = headroomDeposits(
    { minBin: minBinId, maxBin: maxBinId },
    active,
    pool.lbPair.binStep,
    x,
    y,
    strategy,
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
    (sum, bin) => ({ x: sum.x.add(bin.amountX), y: sum.y.add(bin.amountY) }),
    { x: new BN(0), y: new BN(0) },
  );
  const [used, other, total] =
    side === "y" ? [placed.y, placed.x, y] : [placed.x, placed.y, x];
  if (!other.isZero())
    throw new Error(
      "A faixa com espaço acima depositaria os dois tokens. Nada foi aberto.",
    );
  if (
    used.isZero() ||
    used.gt(total) ||
    dualLeftoverTooBig(total.sub(used), total, width)
  )
    throw new Error(
      `Quantidade pequena demais para esta faixa: entrariam ${used.toString()} de ${total.toString()} unidades mínimas. Aumente a quantidade ou estreite a faixa. Nada foi aberto.`,
    );
  const transactions = await buildOpeningWithParameters(
    pool,
    params,
    deposit,
    bins,
    true,
  );
  if (openingSequential(width)) return transactions;
  const coder = pool.program.coder.instruction as BorshInstructionCoder;
  return transactions.filter((tx) =>
    tx.instructions.some(
      (ix) =>
        ix.programId.equals(pool.program.programId) &&
        coder.decode(ix.data)?.name === "rebalanceLiquidity",
    ),
  );
}
