/** What one evaluation of a rule (tick, range-follow-tick.ts) shares with the
 * phases it is split into. The phases read and write it in place; the
 * failure handling and the end of the evaluation read it as it was left. */
import type { RangeFollowRule } from "./types";
import type { Job, RebalanceNowRequest } from "./range-follow-state";

export type TickContext = {
  id: string;
  job: Job;
  /** A websocket notification woke this evaluation. */
  woken: boolean;
  /** Filled as the evaluation advances and written once, in `finally`. `step`
   * is what was running (it names where an error happened); `outcome` is how
   * the evaluation ended. */
  trace: Record<string, unknown>;
  /** The rule as last read or written by this evaluation. */
  rule: RangeFollowRule | null;
  /** Set once a move is being built or sent: only failures from here on count
   * toward the pause. Reads before it back off instead. */
  acting: boolean;
  /** Only while the move is being built: a failure then left nothing stored,
   * signed or sent. */
  building: boolean;
  /** The owner's "Rebalancear agora" this observation took (rebalanceNow). */
  manualRequest: RebalanceNowRequest | undefined;
  /** What the move being built or sent is: the grid's rebalance in place, or
   * a reposition (a follower's move, a grid's rebuild above its top). */
  moveKind: "grid-rebalance" | "reposition" | undefined;
};
