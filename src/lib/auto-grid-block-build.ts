import type DLMM from "@meteora-ag/dlmm";
import type { LbPosition } from "@meteora-ag/dlmm";
import type { PublicKey } from "@solana/web3.js";
import {
  BlockEdgeCrossed,
  BlockNothing,
  BlockRangeShrunk,
  BlockShortfall,
  buildReshapeBlock,
  type BlockInput,
} from "./reshape-block-build";

/** One block of a wide Auto Grid's rebalance, built unsigned: the shared
 * builder of a reshape in blocks (reshape-block-build.ts), with the grid's
 * own refusal of a token with a transfer fee. */

export {
  BlockEdgeCrossed as GridBlockEdgeCrossed,
  BlockNothing as GridBlockNothing,
  BlockRangeShrunk as GridBlockRangeShrunk,
  BlockShortfall as GridBlockShortfall,
};
export type GridBlockInput = Omit<BlockInput, "feeTokenRefusal">;

export const buildGridBlock = (
  client: DLMM,
  position: LbPosition,
  wallet: PublicKey,
  input: GridBlockInput,
) =>
  buildReshapeBlock(client, position, wallet, {
    ...input,
    feeTokenRefusal:
      "O Auto Grid em blocos não aceita token com taxa de transferência: cada bloco pagaria a taxa duas vezes. Nada foi enviado.",
  });
