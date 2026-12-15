import {
  episodeHasTransit,
  episodeProgress,
  episodeTransitText,
  type BlockEpisode,
} from "./block-episode";
import { strategyLabels } from "./strategies";
import type { Operation, Strategy, TokenTransferTax } from "./types";

/** The owner's "Redistribuir por blocos" (reshape-episode.ts runs it): one
 * profile of the preset over the whole range, the one a single reshape of
 * that range would give at the price the blocks start from, sent in blocks
 * of one transaction each (bins the price crosses between two blocks stay as
 * the pool left them). Its
 * plan operation carries this record (Operation.reshapeEpisode) and no
 * transaction of its own; each block is an operation of its own, built
 * only after the block before it landed. Types, rules and texts only: the
 * panel and the bot read them too. */
export type ReshapeEpisode = BlockEpisode & {
  /** The preset of the one profile. */
  strategy: Strategy;
  /** "bidask-spot" only: the Bid-Ask's share of the profile (the Auto Grid
   * dual's Bid-Ask + Spot mix); 50 when absent. */
  bidaskPercent?: number;
  /** review: planned, not executed; running: the engine sends the blocks
   * one after another (the position's TP/SL and follower paused); paused:
   * stopped with the owner's "▶️ Retomar o resto" (its caps, the vault, a
   * new plan refused, a restart it could not resume), the TP/SL and
   * follower watching again; done: every block landed. */
  state: "review" | "running" | "paused" | "done";
  /** What it is doing or why it stopped (pt-BR). */
  message?: string;
  /** Blocks of it that landed (a new plan rewrites the steps; this stays). */
  landed?: number;
  /** When its job last said it is alive (a restart resumes only a recent
   * one). */
  at?: string;
};

/** A reshape in blocks keeps the older plan of separate blocks (each block
 * its own ramp, the result differs from the whole range) unless both tokens
 * are known to carry no transfer fee setting: one of any kind (even 0% or
 * only scheduled) would be paid twice on what a block hands back and the
 * next one puts in, and a status that could not be read ("unknown", or none
 * read) counts as one. The engine (reshape-episode-plan.ts
 * reshapeBlocksKeepSeparate), the panel and the bot route by this rule. */
export const reshapeBlocksSeparate = (
  tokens: readonly { transferTax?: Pick<TokenTransferTax, "status"> }[],
) => tokens.some((token) => token.transferTax?.status !== "none");

/** The plan operation of a reshape in blocks with one profile. */
export const isReshapeEpisode = (
  op: Pick<Operation, "input" | "reshapeEpisode">,
) => op.input.action === "reshape" && !!op.reshapeEpisode;
/** Its blocks are being sent (not cancelled). */
export const reshapeEpisodeRunning = (
  op: Pick<Operation, "reshapeEpisode" | "cancelledAt">,
) => !op.cancelledAt && op.reshapeEpisode?.state === "running";
/** A block of it landed or may still land (it changed the position). */
export const reshapeEpisodeTouched = (op: Pick<Operation, "reshapeEpisode">) =>
  (op.reshapeEpisode?.landed ?? 0) > 0 ||
  !!op.reshapeEpisode?.steps.some(
    (step) => step.state === "done" || step.state === "sent",
  );
/** It holds its pool's tokens: running, or stopped with liquidity of it in
 * the wallet (handed back by a block, not yet taken by the next one) or with
 * a block still linked (it may land and hand some back). No sweep, burn or
 * automatic sale touches them meanwhile. */
export const reshapeEpisodeHolds = (
  op: Pick<Operation, "reshapeEpisode" | "cancelledAt">,
) =>
  !op.cancelledAt &&
  !!op.reshapeEpisode &&
  (op.reshapeEpisode.state === "running" ||
    (op.reshapeEpisode.state === "paused" &&
      (episodeHasTransit(op.reshapeEpisode) ||
        op.reshapeEpisode.steps.some((step) => step.state === "sent"))));
/** Not over and not to be dropped unasked: running, or stopped after a
 * block of it landed or went out, or with liquidity of it in the wallet. A
 * new plan of the position never cancels it as abandoned; the owner ends it
 * (Retomar o resto, Cancelar). A stop that never moved anything is not. */
export const reshapeEpisodeOpen = (
  op: Pick<Operation, "reshapeEpisode" | "cancelledAt">,
) =>
  reshapeEpisodeHolds(op) ||
  (!op.cancelledAt &&
    op.reshapeEpisode?.state === "paused" &&
    reshapeEpisodeTouched(op));
/** "▶️ Retomar o resto": stopped before its last block, not cancelled. */
export const reshapeEpisodeResumable = (
  op: Pick<Operation, "reshapeEpisode" | "cancelledAt">,
) => !op.cancelledAt && op.reshapeEpisode?.state === "paused";

/** How far it got: the blocks that landed, of those plus the ones its plan
 * still has to send (a new plan leaves out the blocks already in shape). */
export function reshapeEpisodeProgress(episode: ReshapeEpisode) {
  const done = Math.max(episode.landed ?? 0, episodeProgress(episode).done);
  const left = episode.steps.filter(
    (step) => step.state === "todo" || step.state === "sent",
  ).length;
  return { done, total: Math.max(1, done + left) };
}
/** "2 de 3 blocos". */
export function reshapeEpisodeProgressText(episode: ReshapeEpisode) {
  const { done, total } = reshapeEpisodeProgress(episode);
  return `${done} de ${total} bloco${total === 1 ? "" : "s"}`;
}
/** The transactions the owner reviews: one a block with something to move. */
export const reshapeEpisodeTransactions = (episode: ReshapeEpisode) =>
  Math.max(1, episodeProgress(episode).total);
export function reshapeEpisodeTransitWords(
  op: Pick<Operation, "reshapeEpisode" | "details">,
) {
  const episode = op.reshapeEpisode!;
  const decimalsX = Number(op.details.decimalsX ?? episode.token?.decimalsX),
    decimalsY = Number(op.details.decimalsY ?? episode.token?.decimalsY);
  return episodeTransitText(
    episode,
    {
      decimalsX: Number.isSafeInteger(decimalsX) ? decimalsX : 0,
      decimalsY: Number.isSafeInteger(decimalsY) ? decimalsY : 0,
      symbolX: String(op.details.symbolX || "token X"),
    },
    String(op.details.symbolY || "token Y"),
  );
}
/** The amounts of an episode for the owner, or the privacy mask. */
const transitShown = (
  op: Pick<Operation, "reshapeEpisode" | "details">,
  hidden?: boolean,
) => (hidden ? "••••••" : reshapeEpisodeTransitWords(op));
/** What an ended episode left in the wallet, said after its end (" Voltou
 * para a carteira: ..."), or "": the rounding the profile cannot place, as
 * the single reshape's remainder, and the share of the bins the price
 * crossed between blocks (left as the pool left them). */
export function reshapeEpisodeLeftoverText(
  op: Pick<Operation, "reshapeEpisode" | "details">,
  options: { hidden?: boolean } = {},
) {
  return op.reshapeEpisode && episodeHasTransit(op.reshapeEpisode)
    ? ` Voltou para a carteira: ${transitShown(op, options.hidden)} (arredondamento e, se o preço andou no meio, a parte dos bins que ele cruzou).`
    : "";
}
/** What happens to the bins the price crosses while the blocks go out. */
export const RESHAPE_EPISODE_CROSSED_TEXT =
  "Bins que o preço cruzar no meio ficam como a pool deixou e a parte deles volta para a carteira.";
/** A block of it still linked (it may land): the amounts read from the
 * record leave it out. */
export const reshapeEpisodeBlockOut = (op: Pick<Operation, "reshapeEpisode">) =>
  !!op.reshapeEpisode?.steps.some((step) => step.state === "sent");
/** Said after amounts read while a block was still on its way. */
export const RESHAPE_EPISODE_BLOCK_OUT_TEXT =
  "Um bloco ainda estava a caminho e não entra nestes valores: se ele entrar, o que devolver também fica na carteira.";
const blockOutText = (op: Pick<Operation, "reshapeEpisode">) =>
  reshapeEpisodeBlockOut(op) ? ` ${RESHAPE_EPISODE_BLOCK_OUT_TEXT}` : "";
/** What becomes of the position's TP/SL and follower (reshape-episode.ts):
 * paused only while the blocks go out, given back at every stop, a cancel
 * and the end. */
export const RESHAPE_EPISODE_AUTOMATIONS_TEXT =
  "O TP/SL e o Acompanhar desta posição ficam pausados só enquanto os blocos são enviados: voltam se a redistribuição parar, se você cancelar e no fim.";
/** What the review says, in a line (panel and bot): one even profile over
 * the whole range, in how many transactions, the bins the price crosses,
 * what a failure does and when it stops instead, and the TP/SL. */
export function reshapeEpisodeReviewText(episode: ReshapeEpisode) {
  const transactions = reshapeEpisodeTransactions(episode);
  return `Uma rampa só de ${strategyLabels[episode.strategy]} na faixa inteira, ${transactions === 1 ? "em 1 transação" : `em ${transactions} transações (um bloco depois do outro)`}. ${RESHAPE_EPISODE_CROSSED_TEXT} Se um bloco falhar, tento de novo sozinho; se não der para montar o resto (o preço fora da faixa, ou andando sem parar), paro e aviso. O que um bloco devolver à carteira fica parado lá até o próximo e nunca é vendido nem varrido. ${RESHAPE_EPISODE_AUTOMATIONS_TEXT}`;
}
/** The state for the owner, in a line. `hidden`: the privacy mode (no
 * amount, and none of the stored messages, which carry amounts). */
export function reshapeEpisodeStateText(
  op: Pick<Operation, "reshapeEpisode" | "details" | "cancelledAt">,
  options: { hidden?: boolean } = {},
) {
  const { hidden } = options;
  const episode = op.reshapeEpisode!;
  const progress = reshapeEpisodeProgressText(episode);
  if (op.cancelledAt)
    return `${
      episodeHasTransit(episode)
        ? `Cancelada com ${progress}: ficaram na carteira ${transitShown(op, hidden)}.`
        : `Cancelada com ${progress}.`
    }${blockOutText(op)}`;
  if (episode.state === "done")
    return `Concluída: uma rampa só, ${progress}.${reshapeEpisodeLeftoverText(op, options)}`;
  if (episode.state === "running")
    return (
      (hidden ? undefined : episode.message) ??
      `Redistribuindo em blocos: ${progress}.`
    );
  if (episode.state === "paused")
    return (
      (hidden ? undefined : episode.message) ??
      `Parada com ${progress}. Estão na carteira: ${transitShown(op, hidden)}.${blockOutText(op)} Retomar o resto termina a redistribuição.`
    );
  return reshapeEpisodeReviewText(episode);
}
