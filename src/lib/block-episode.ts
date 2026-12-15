import Decimal from "decimal.js";

/** A reshape in blocks under way, from its first plan to its end
 * (reshape-blocks.ts has the plan): the shared record of the Auto Grid's
 * wide rebalance (AutoGridState.episode) and of the owner's "Redistribuir por
 * blocos" (Operation.reshapeEpisode). Types and pure rules only, no network
 * and nothing of the server: the panel reads them too. How a plan, a send, a
 * landing and a send that did not land change it: block-episode-record.ts. */

/** One block of an episode: a window of at most one transaction's bins
 * whose bins of the position (`remove`) are withdrawn and whose bins of the
 * target range (`add`) get their share of the one profile, in one
 * rebalance_liquidity. */
export type BlockEpisodeStep = {
  minBin: number;
  maxBin: number;
  remove?: { minBin: number; maxBin: number };
  add?: { minBin: number; maxBin: number };
  /** todo: to send; sent: its operation is linked (it may land); done: it
   * landed; skipped: nothing to move in it (within the dust). */
  state: "todo" | "sent" | "done" | "skipped";
  operation?: string;
  signature?: string;
  /** The liquidity it moved, as the program allows it to land (atomic units,
   * signed): positive was handed to the wallet, negative taken from it.
   * Claimed fees are never part of it. Set when it lands. */
  netX?: string;
  netY?: string;
  /** What the plan expects it to move (atomic, signed like `netX`), and the
   * tokens of which it takes at most what the episode has in the wallet
   * when it is built (reshape-blocks.ts BlockStep.cap). */
  planX?: string;
  planY?: string;
  cap?: { x?: true; y?: true };
  at?: string;
};

/** What every episode records, whoever runs it. */
export type BlockEpisode = {
  id: string;
  startedAt: string;
  /** From when the caps count: the start, or the owner's Retomar. */
  capSince: string;
  range: { minBin: number; maxBin: number };
  /** The plan the blocks follow (reshape-blocks.ts BlockTarget): the active
   * bin it is anchored at and the one profile over `range`. */
  target: {
    anchor: number;
    x0: string;
    y0: string;
    deltaX: string;
    deltaY: string;
    favorX: boolean;
    totalX: string;
    totalY: string;
  };
  steps: BlockEpisodeStep[];
  /** The liquidity the landed blocks handed to the wallet and the later
   * ones did not take back yet (atomic units, never negative): from the
   * landed operations, never from the wallet's balances. */
  transit: { x: string; y: string };
  /** What the plan leaves in the wallet once every block landed (the
   * rounding the shape cannot place): an end with more than that in transit
   * plans again. */
  leftover: { x: string; y: string };
  /** The next block waits for a new plan at the price of then (a paid send
   * that did not land, a block the funds no longer covered). */
  replan?: true;
  /** Plans made (the first one counts): a paid send that did not land, or
   * a block the price or the funds no longer allowed, plans again. */
  attempts: number;
  /** Sends that reached the chain (landed or not). */
  sends: number;
  /** The most blocks a plan of this episode had: what its cap of paid sends
   * (2K + 4) counts, so a later plan with fewer blocks never shrinks it. */
  blocks?: number;
  /** How the owner reads its amounts: the pair's decimals and the token's
   * ticker, read when it started. */
  token?: { decimalsX: number; decimalsY: number; symbolX: string };
  /** The fees its landed blocks collected to the wallet (raw, the pool's
   * real X and Y; only a rebuild's blocks claim): told at its end. */
  claimed?: { x: string; y: string };
  lastAttemptAt?: string;
};

/** Most plans of one episode before it stops (landings do not reset it). */
export const BLOCK_EPISODE_MAX_ATTEMPTS = 4;
/** Most paid sends of one episode of `blocks` blocks: 2K + 4. */
export const blockEpisodeMaxSends = (blocks: number) => 2 * blocks + 4;
/** Longest an episode runs before it stops (from `capSince`). */
export const BLOCK_EPISODE_MAX_MS = 60 * 60_000;
/** The budget an episode of `blocks` blocks needs before it starts: every
 * block and one more round of them (`perBlockLamports`: the reservation of
 * one block's send, its renewals included). */
export const episodeBudgetLamports = (
  blocks: number,
  perBlockLamports: bigint,
) => BigInt(2 * Math.max(1, blocks)) * perBlockLamports;
/** The block of an episode that is not done yet, in its order: the first
 * "sent" one (its operation may still land) or the first "todo". */
export const episodeNextStep = (episode: Pick<BlockEpisode, "steps">) =>
  episode.steps.findIndex((s) => s.state === "sent" || s.state === "todo");
/** Blocks that count for the owner ("2 de 3 blocos"): the plan's blocks
 * that are sent, without the ones with nothing to move. */
export function episodeProgress(episode: Pick<BlockEpisode, "steps">) {
  const real = episode.steps.filter((s) => s.state !== "skipped");
  return {
    done: real.filter((s) => s.state === "done").length,
    total: real.length,
  };
}
/** The episode after the owner gives it back (Retomar, the end of a manual
 * operation): a new allowance of its caps from now (plans, paid sends, the
 * hour), planned again at the price of then. */
export const episodeResumed = <T extends BlockEpisode>(
  episode: T,
  now = Date.now(),
): T => ({
  ...episode,
  capSince: new Date(now).toISOString(),
  attempts: 0,
  sends: 0,
  replan: true,
});
export function episodeTransitText(
  episode: Pick<BlockEpisode, "transit">,
  token: { decimalsX: number; decimalsY: number; symbolX: string },
  quoteName: string,
) {
  const amount = (value: string, decimals: number) =>
    new Decimal(value || "0")
      .div(new Decimal(10).pow(decimals))
      .toSignificantDigits(6)
      .toFixed();
  const parts = [
    new Decimal(episode.transit.y || "0").gt(0)
      ? `${amount(episode.transit.y, token.decimalsY)} ${quoteName}`
      : undefined,
    new Decimal(episode.transit.x || "0").gt(0)
      ? `${amount(episode.transit.x, token.decimalsX)} ${token.symbolX}`
      : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" e ") : "nada";
}
/** Funds of the episode sitting in the wallet (both tokens). */
export const episodeHasTransit = (
  episode: Pick<BlockEpisode, "transit"> | undefined,
) =>
  !!episode &&
  (new Decimal(episode.transit.x || "0").gt(0) ||
    new Decimal(episode.transit.y || "0").gt(0));
/** Why the episode must stop now (its caps: plans, paid sends, time), or
 * undefined. Price races before signing never count; landings do not reset
 * anything. */
export function episodeCapReason(
  episode: Pick<
    BlockEpisode,
    "attempts" | "sends" | "blocks" | "steps" | "capSince"
  >,
  now = Date.now(),
): "attempts" | "sends" | "time" | undefined {
  const blocks = Math.max(
    1,
    episode.blocks ?? 0,
    episode.steps.filter((s) => s.state !== "skipped").length,
  );
  if (episode.attempts > BLOCK_EPISODE_MAX_ATTEMPTS) return "attempts";
  if (episode.sends >= blockEpisodeMaxSends(blocks)) return "sends";
  const since = Date.parse(episode.capSince);
  if (!Number.isFinite(since) || now - since >= BLOCK_EPISODE_MAX_MS)
    return "time";
  return undefined;
}
