import type DLMM from "@meteora-ag/dlmm";
import type { LbPosition } from "@meteora-ag/dlmm";
import type { PublicKey } from "@solana/web3.js";
import type { Mint } from "@solana/spl-token";
import { tokenTransferTax } from "./token-transfer-tax";
import { MAX_BINS_PER_POSITION } from "./sdk";
import { assertSupportedMint } from "./position-reshape";
import {
  BlockPlanRefused,
  planReshapeBlocks,
  reshapeBlockAmounts,
  type BlockAmounts,
  type BlockPlan,
  type BlockRange,
} from "./reshape-blocks";
import { blockEpisodeFromPlan } from "./block-episode-record";
import {
  reshapeBlocksSeparate,
  type ReshapeEpisode,
} from "./reshape-episode-view";
import type { Strategy } from "./types";

/** The plan the owner reviews for "Redistribuir por blocos"
 * (reshape-episode.ts runs it): the position read now, cut into blocks of
 * one transaction each (reshape-blocks.ts), all of them following the one
 * profile a single reshape of the whole range would give. No transaction is
 * built here: each block is built (and simulated) only after the one before
 * it landed, from what it handed back. */

/** A reshape in blocks of a pair with a transfer fee setting (any, even 0%
 * or only scheduled), or one that cannot be read, keeps the older plan of
 * separate blocks, each with its own ramp (position-reshape.ts, its review
 * says the result differs): one profile would pay the fee twice on
 * everything a block hands to the wallet and the next one takes back. The
 * statuses the panel and the bot read (tokenTransferTax) and the same rule
 * (reshapeBlocksSeparate); read with no epoch, a change scheduled for a
 * later epoch counts as a setting too. */
export const reshapeBlocksKeepSeparate = (mints: { x: Mint; y: Mint }) =>
  reshapeBlocksSeparate(
    [mints.x, mints.y].map((mint) => ({ transferTax: tokenTransferTax(mint) })),
  );
/** A token with a transfer fee would pay it twice on everything a block
 * hands to the wallet and the next one takes back. */
export const RESHAPE_BLOCKS_FEE_TOKEN_REFUSAL =
  "Token com taxa de transferência: em blocos, o que um bloco devolve à carteira e o próximo põe de volta pagaria a taxa duas vezes. Use a faixa inteira. Nada foi enviado.";

/** Every block of the plan is already in its shape: nothing to send. */
export class ReshapeEpisodeNothing extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReshapeEpisodeNothing";
  }
}

/** What the position holds in every bin of its range, read and checked as
 * the single reshape checks it (position-reshape.ts buildPositionReshape). */
export async function readReshapeBins(
  client: DLMM,
  position: LbPosition,
  wallet: PublicKey,
) {
  const data = position.positionData;
  if (!data.owner.equals(wallet))
    throw new Error("A posição não pertence ao cofre.");
  if (position.version !== 1)
    throw new Error(
      "Esta versão da posição não suporta redistribuição atômica.",
    );
  const feeX = assertSupportedMint(client.tokenX, client.clock?.epoch);
  const feeY = assertSupportedMint(client.tokenY, client.clock?.epoch);
  if (feeX || feeY) throw new Error(RESHAPE_BLOCKS_FEE_TOKEN_REFUSAL);
  const raw = await client.program.account.positionV2.fetch(position.publicKey);
  if (!raw.lbPair.equals(client.pubkey) || !raw.owner.equals(wallet))
    throw new Error("A posição não pertence à pool e à carteira selecionadas.");
  const range: BlockRange = {
    minBin: data.lowerBinId,
    maxBin: data.upperBinId,
  };
  const width = range.maxBin - range.minBin + 1;
  if (
    !Number.isSafeInteger(range.minBin) ||
    !Number.isSafeInteger(range.maxBin) ||
    width < 1 ||
    width > MAX_BINS_PER_POSITION.toNumber() ||
    raw.lowerBinId !== range.minBin ||
    raw.upperBinId !== range.maxBin
  )
    throw new Error(
      "A faixa da posição mudou ou é inválida. Atualize antes de redistribuir.",
    );
  const bins = new Map<number, BlockAmounts>();
  for (const bin of data.positionBinData) {
    if (
      !Number.isSafeInteger(bin.binId) ||
      bin.binId < range.minBin ||
      bin.binId > range.maxBin ||
      bins.has(bin.binId) ||
      !/^\d+$/.test(bin.positionXAmount) ||
      !/^\d+$/.test(bin.positionYAmount)
    )
      throw new Error("Liquidez por bin inválida. Atualize a posição.");
    const x = BigInt(bin.positionXAmount),
      y = BigInt(bin.positionYAmount);
    if (x >= 1n << 64n || y >= 1n << 64n)
      throw new Error("Liquidez por bin excede o limite do token.");
    bins.set(bin.binId, { x, y });
  }
  if (bins.size !== width)
    throw new Error("Liquidez por bin incompleta. Atualize a posição.");
  return { range, bins, active: client.lbPair.activeId };
}

/** The plan of the owner's reshape in blocks of `strategy`, its first
 * record (state "review") and the preview of where every bin ends: the one
 * profile at the active bin of now. Refused (pt-BR) when nothing can or
 * needs to be sent. */
export function reviewReshapeEpisode(input: {
  bins: ReadonlyMap<number, BlockAmounts>;
  range: BlockRange;
  active: number;
  binStep: number;
  strategy: Strategy;
  /** "bidask-spot" only: the Bid-Ask's share (50 when absent). */
  bidaskPercent?: number;
  token: { decimalsX: number; decimalsY: number; symbolX: string };
}) {
  const { bins, range, active, binStep, strategy } = input;
  const mix =
    strategy === "bidask-spot" &&
    input.bidaskPercent !== undefined &&
    input.bidaskPercent !== 50
      ? input.bidaskPercent
      : undefined;
  let total = { x: 0n, y: 0n };
  for (const held of bins.values())
    total = { x: total.x + held.x, y: total.y + held.y };
  if (total.x === 0n && total.y === 0n)
    throw new Error("A posição não possui liquidez para redistribuir.");
  let plan: BlockPlan;
  try {
    plan = planReshapeBlocks({
      bins,
      current: range,
      target: range,
      active,
      binStep,
      strategy,
      ...(mix !== undefined ? { bidaskPercent: mix } : {}),
    });
  } catch (error) {
    if (error instanceof BlockPlanRefused) throw new Error(error.message);
    throw error;
  }
  const live = plan.steps.filter((step) => !step.skip);
  if (!live.length)
    throw new ReshapeEpisodeNothing(
      "A posição já está nessa distribuição: nenhum bloco mudaria nada. Nada foi enviado.",
    );
  const after = reshapeBlockAmounts(plan.target, range, active, binStep);
  const moved = (bin: number) =>
    live.some((step) => bin >= step.minBin && bin <= step.maxBin);
  const previewBins = Array.from(
    { length: range.maxBin - range.minBin + 1 },
    (_, index) => {
      const binId = range.minBin + index;
      const held = bins.get(binId) ?? { x: 0n, y: 0n };
      const target = after.get(binId) ?? { x: 0n, y: 0n };
      return {
        binId,
        beforeXRaw: held.x.toString(),
        beforeYRaw: held.y.toString(),
        afterXRaw: (moved(binId) ? target.x : held.x).toString(),
        afterYRaw: (moved(binId) ? target.y : held.y).toString(),
        selected: moved(binId),
      };
    },
  );
  const episode: ReshapeEpisode = {
    ...blockEpisodeFromPlan({ plan }),
    token: { ...input.token },
    strategy,
    ...(mix !== undefined ? { bidaskPercent: mix } : {}),
    state: "review",
  };
  return { plan, episode, previewBins, total };
}
