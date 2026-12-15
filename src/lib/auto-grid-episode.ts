import type { AutoGridEpisode } from "./auto-grid-policy";
import type { GridBlockPlan } from "./auto-grid-blocks";
import { blockEpisodeFromPlan } from "./block-episode-record";

/** The record of a wide Auto Grid's rebalance in blocks
 * (AutoGridState.episode): the shared record of a reshape in blocks
 * (block-episode-record.ts) and what only a grid's says (its kind, its
 * reason, where it started). */

export {
  blockNetOfLanded,
  episodeAfterLanding,
  episodeAfterSent,
  episodeAfterSkipped,
  episodeAfterUnlanded,
  episodeBudgetLamports,
  episodeCapText,
  episodeLeftoverFits,
  episodeProgressText,
  episodeStepsDone,
  episodeStuckSide,
  episodeTransitBeyondRounding,
  episodeTransitText,
} from "./block-episode-record";

/** The episode of a new plan: a fresh one, or (`previous`) the same episode
 * planned again at the price of now, its transit, sends and caps kept and
 * one more attempt counted. */
export function episodeFromPlan(input: {
  plan: GridBlockPlan;
  kind: AutoGridEpisode["kind"];
  reason: AutoGridEpisode["reason"];
  fromBin: number;
  fromRange: { minBin: number; maxBin: number };
  now?: number;
  previous?: AutoGridEpisode;
}): AutoGridEpisode {
  const previous = input.previous;
  const { id, startedAt, capSince, ...rest } = blockEpisodeFromPlan(input);
  return {
    id,
    kind: previous?.kind ?? input.kind,
    reason: previous?.reason ?? input.reason,
    startedAt,
    capSince,
    fromBin: previous?.fromBin ?? input.fromBin,
    fromRange: previous?.fromRange ?? { ...input.fromRange },
    ...rest,
  };
}
