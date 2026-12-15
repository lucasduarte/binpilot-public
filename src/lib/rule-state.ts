import type { PositionExitRule, RangeFollowRule } from "./types";

/** States in which a rule still watches its position or runs its own
 * move/exit (the panel, the bot and the engine use the same ones). */
export const FOLLOW_ACTIVE_STATES: readonly RangeFollowRule["state"][] = [
  "arming",
  "watching",
  "moving",
];
export const EXIT_ACTIVE_STATES: readonly PositionExitRule["state"][] = [
  "arming",
  "watching",
  "exiting",
];
type RuleState<T extends { state: string }> = Pick<T, "state"> & {
  endedAt?: string;
};
/** Acompanhar is on: an active state, and not ended with its position. */
export const isFollowActive = (rule?: RuleState<RangeFollowRule> | null) =>
  !!rule && !rule.endedAt && FOLLOW_ACTIVE_STATES.includes(rule.state);
/** TP/SL is on: an active state, and not ended with its position. */
export const isExitActive = (rule?: RuleState<PositionExitRule> | null) =>
  !!rule && !rule.endedAt && EXIT_ACTIVE_STATES.includes(rule.state);
