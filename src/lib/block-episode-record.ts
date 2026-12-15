import { randomUUID } from "node:crypto";
import {
  BLOCK_EPISODE_MAX_ATTEMPTS,
  blockEpisodeMaxSends,
  episodeProgress,
  type BlockEpisode,
} from "./block-episode";
import type { BlockPlan } from "./reshape-blocks";
import { addClaimedFees, claimedFeesOf } from "./claimed-fees";
import type { Operation } from "./types";

/** The record of a reshape in blocks (block-episode.ts): how a plan, a
 * send, a landing and a send that did not land change it, for the Auto
 * Grid's wide rebalance (AutoGridState.episode) and the owner's "Redistribuir
 * por blocos" (Operation.reshapeEpisode) alike. Pure (no network, no store):
 * who runs the episode writes what these return before it signs anything
 * (write-ahead). The funds in transit come from the landed operations (what
 * the program let each block hand back or take), never from the wallet's
 * balances. */

const raw = (value: unknown) => {
  const text = String(value ?? "0");
  if (!/^-?\d+$/.test(text))
    throw new Error("Valor do bloco da redistribuição inválido.");
  return BigInt(text);
};

/** The shared part of the episode of a new plan: a fresh one, or
 * (`previous`) the same episode planned again at the price of now, its
 * transit, sends and caps kept and one more attempt counted. Who runs it
 * adds its own fields (auto-grid-episode.ts, reshape-episode.ts). */
export function blockEpisodeFromPlan(input: {
  plan: BlockPlan;
  now?: number;
  previous?: BlockEpisode;
}): BlockEpisode {
  const at = new Date(input.now ?? Date.now()).toISOString();
  const previous = input.previous;
  return {
    id: previous?.id ?? randomUUID(),
    startedAt: previous?.startedAt ?? at,
    capSince: previous?.capSince ?? at,
    range: { ...input.plan.range },
    target: { ...input.plan.target },
    steps: input.plan.steps.map((step) => ({
      minBin: step.minBin,
      maxBin: step.maxBin,
      ...(step.remove ? { remove: { ...step.remove } } : {}),
      ...(step.add ? { add: { ...step.add } } : {}),
      state: step.skip ? ("skipped" as const) : ("todo" as const),
      planX: step.net.x.toString(),
      planY: step.net.y.toString(),
      ...(step.cap ? { cap: { ...step.cap } } : {}),
    })),
    transit: previous?.transit ?? { x: "0", y: "0" },
    leftover: {
      x: input.plan.leftover.x.toString(),
      y: input.plan.leftover.y.toString(),
    },
    ...(previous?.token ? { token: { ...previous.token } } : {}),
    ...(previous?.claimed ? { claimed: { ...previous.claimed } } : {}),
    attempts: previous ? previous.attempts + 1 : 1,
    sends: previous?.sends ?? 0,
    blocks: Math.max(
      previous?.blocks ?? 0,
      input.plan.steps.filter((step) => !step.skip).length,
    ),
    lastAttemptAt: at,
  };
}

/** The block's operation is linked to the episode (it may be signed). */
export function episodeAfterSent<T extends BlockEpisode>(
  episode: T,
  index: number,
  operation: string,
): T {
  return {
    ...episode,
    steps: episode.steps.map((step, i) =>
      i === index ? { ...step, state: "sent" as const, operation } : step,
    ),
  };
}

/** What a landed block moved, per token (positive: handed to the wallet,
 * negative: taken from it), liquidity only (its claimed fees never count):
 * what the program let it land with (its exact minimum withdrawal and
 * maximum deposit, as built), or what its verified receipt shows when that
 * is less in the wallet's favour of the episode. Never a wallet balance. */
export function blockNetOfLanded(
  op: Operation,
  mints: { x: string; y: string },
): { x: bigint; y: bigint } {
  const enforced = {
    x: raw(op.details.gridBlockNetXRaw),
    y: raw(op.details.gridBlockNetYRaw),
  };
  const liquidity = [...op.steps]
    .reverse()
    .find((step) => step.status === "confirmed" && step.signature);
  const receipt = liquidity
    ? op.events?.find(
        (event) =>
          event.signature === liquidity.signature && event.receiptVerified,
      )
    : undefined;
  if (!receipt) return enforced;
  const side = (key: "x" | "y") => {
    const mint = mints[key];
    const delta = raw(
      receipt.tokens.find((token) => token.mint === mint)?.delta ?? "0",
    );
    const wrapped = raw(
      op.details[key === "x" ? "gridBlockWrapXRaw" : "gridBlockWrapYRaw"],
    );
    const fees = raw(
      op.details[key === "x" ? "gridBlockFeesXRaw" : "gridBlockFeesYRaw"],
    );
    const seen = delta - wrapped - fees;
    return seen < enforced[key] ? seen : enforced[key];
  };
  return { x: side("x"), y: side("y") };
}

/** A block landed: done, and what it moved goes into the transit. Throws if
 * the transit would go negative (a block took what was not handed back:
 * never signed by the funding gate, so a record that says so is wrong). */
export function episodeAfterLanding<T extends BlockEpisode>(
  episode: T,
  index: number,
  op: Operation,
  mints: { x: string; y: string },
  now = Date.now(),
): T {
  const net = blockNetOfLanded(op, mints);
  const transit = {
    x: raw(episode.transit.x) + net.x,
    y: raw(episode.transit.y) + net.y,
  };
  if (transit.x < 0n || transit.y < 0n)
    throw new Error(
      "O registro do rebalanceamento em blocos não fecha: um bloco teria usado mais do que os anteriores devolveram.",
    );
  const signature = [...op.steps]
    .reverse()
    .find((step) => step.status === "confirmed" && step.signature)?.signature;
  const claimed = addClaimedFees(episode.claimed, claimedFeesOf(op));
  return {
    ...episode,
    ...(claimed ? { claimed } : {}),
    steps: episode.steps.map((step, i) =>
      i === index
        ? {
            ...step,
            state: "done" as const,
            netX: net.x.toString(),
            netY: net.y.toString(),
            ...(signature ? { signature } : {}),
            at: new Date(now).toISOString(),
          }
        : step,
    ),
    transit: { x: transit.x.toString(), y: transit.y.toString() },
    sends: episode.sends + 1,
  };
}

/** A block's send did not land (refused by the price in flight, failed on
 * chain) or never went out: its step is to do again, after a new plan at the
 * price of then. `paid`: a transaction of it reached the chain. */
export function episodeAfterUnlanded<T extends BlockEpisode>(
  episode: T,
  index: number,
  paid: boolean,
): T {
  return {
    ...episode,
    steps: episode.steps.map((step, i) => {
      if (i !== index) return step;
      const { operation: _operation, ...rest } = step;
      void _operation;
      return { ...rest, state: "todo" as const };
    }),
    sends: episode.sends + (paid ? 1 : 0),
    ...(paid ? { replan: true as const } : {}),
  };
}

/** The price crossed every bin of the block: nothing to send for it. */
export function episodeAfterSkipped<T extends BlockEpisode>(
  episode: T,
  index: number,
): T {
  return {
    ...episode,
    steps: episode.steps.map((step, i) =>
      i === index ? { ...step, state: "skipped" as const } : step,
    ),
  };
}

/** Every block done or skipped. */
export const episodeStepsDone = (episode: Pick<BlockEpisode, "steps">) =>
  episode.steps.every((s) => s.state === "done" || s.state === "skipped");

/** What may stay in the wallet when every block landed: the plan's own
 * rounding, plus ten raw units a block and 0.01% of what the plan spreads. */
export function episodeLeftoverFits(
  episode: Pick<BlockEpisode, "steps" | "transit" | "leftover" | "target">,
) {
  const blocks = BigInt(episode.steps.length);
  const fits = (transit: string, leftover: string, total: string) =>
    raw(transit) <= raw(leftover) + 10n * blocks + raw(total) / 10_000n;
  return (
    fits(episode.transit.x, episode.leftover.x, episode.target.totalX) &&
    fits(episode.transit.y, episode.leftover.y, episode.target.totalY)
  );
}

/** More of one token of the episode is in the wallet than its rounding
 * (ten raw units a block and 0.01% of what the plan spreads). */
const sideBeyondRounding = (
  episode: Pick<BlockEpisode, "steps" | "transit" | "target">,
  side: "x" | "y",
) =>
  raw(episode.transit[side]) >
  10n * BigInt(episode.steps.length) +
    raw(side === "x" ? episode.target.totalX : episode.target.totalY) / 10_000n;

/** The episode leaves more in the wallet than its rounding, of either
 * token: its plan's own leftover (the bins the price crossed, kept as the
 * pool left them, or a token the price left out of the range), so its end
 * tells the owner what stays there. */
export function episodeTransitBeyondRounding(
  episode: Pick<BlockEpisode, "steps" | "transit" | "target">,
) {
  return sideBeyondRounding(episode, "x") || sideBeyondRounding(episode, "y");
}

/** The token of the episode in the wallet that the price left where no
 * Bid-Ask of its range can take it back: the token with the price above the
 * top, the quote with the price under the floor (`beyond`: more of it than
 * the rounding). Undefined with the price in the range or none of that
 * token in the wallet. */
export function episodeStuckSide(
  episode: Pick<BlockEpisode, "range" | "steps" | "transit" | "target">,
  active: number,
): { side: "x" | "y"; beyond: boolean } | undefined {
  const side =
    active > episode.range.maxBin
      ? ("x" as const)
      : active < episode.range.minBin
        ? ("y" as const)
        : undefined;
  if (!side || raw(episode.transit[side]) <= 0n) return undefined;
  return { side, beyond: sideBeyondRounding(episode, side) };
}

/** The budget an episode needs before it starts (block-episode.ts, where
 * the screens read it too). */
export { episodeBudgetLamports } from "./block-episode";

/** "2 de 3 blocos": the card's progress line of a running episode. */
export function episodeProgressText(episode: Pick<BlockEpisode, "steps">) {
  const { done, total } = episodeProgress(episode);
  return `${done} de ${total} bloco${total === 1 ? "" : "s"}`;
}

/** The funds of the episode in the wallet, for the owner (block-episode.ts
 * episodeTransitText). */
export { episodeTransitText } from "./block-episode";

/** Why the caps stop the episode, in the owner's words. */
export function episodeCapText(
  episode: Pick<BlockEpisode, "blocks" | "steps">,
  reason: "attempts" | "sends" | "time",
) {
  const total = Math.max(episode.blocks ?? 0, episodeProgress(episode).total);
  return reason === "attempts"
    ? `${BLOCK_EPISODE_MAX_ATTEMPTS} tentativas sem terminar`
    : reason === "sends"
      ? `${blockEpisodeMaxSends(total)} envios pagos sem terminar`
      : "1 hora sem terminar";
}
