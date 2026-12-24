import { isFollowActive } from "./rule-state";
import { type RefusalStreak } from "./follow-repeat";
import type { Connection } from "@solana/web3.js";
import { replace } from "./store";
import {
  type FollowClockMemory,
  type FollowSnapshot,
  type FollowWakeBand,
} from "./range-follow-policy";
import { FollowMonitorScheduler } from "./range-follow-monitor";
import { type FollowReading } from "./range-follow-policy";
import { type RebalanceNowActor, type RebalancePreview } from "./rebalance-now";
import type { StandingRefusal } from "./follow-failure";
import type { RangeFollowRule } from "./types";

export type Job = {
  grant: string;
  busy: boolean;
  errors: number;
  lastStartedAt?: string;
  lastFinishedAt?: string;
  restorePending?: boolean;
  timer: ReturnType<typeof setTimeout>;
  scheduler?: FollowMonitorScheduler;
  observerConnection?: Connection;
  unwatch?: () => void;
  /** Active bins that can change the next decision; undefined wakes on any. */
  wakeBand?: FollowWakeBand;
  /** Adaptive HTTP fallback chosen by the last observation. */
  fallbackMs?: number;
  /** A websocket notification is pending: the next read does not wait to be
   * shared with other monitors (also the monitor trail's wake source). */
  woken?: boolean;
  /** Chain reads failing in a row: backoff until retryAt, never a pause. */
  readErrors?: number;
  /** Reads behind the landing of our move, in a row (FollowReadError). */
  landingLags?: number;
  readFailingSince?: number;
  readNoticeSent?: boolean;
  retryAt?: number;
  /** Builds in a row that the price outran before anything was signed
   * (priceRaced): spaced retries, never a count toward the pause. */
  priceRace?: {
    since: number;
    attempts: number;
    /** No build before this instant; observations go on meanwhile. */
    retryAt: number;
    noticed?: boolean;
  };
  /** When the owner was last told of such an episode (one per window). */
  priceRaceNoticeAt?: number;
  failureNoticeAt?: number;
  /** The same build refusal in a row, nothing signed (follow-repeat.ts). */
  refusal?: RefusalStreak;
  /** Builds in a row refused by the size or the compute limit of one
   * transaction, or by Meteora's minimum liquidity, nothing signed
   * (tooLargeRefused): the third pauses. Ends with the run: a look with no
   * move due, a deferral, a landing. */
  tooLarge?: { cause: StandingRefusal; count: number; at?: number };
  /** Refusals by the value tolerance (6003) taken for a price race since
   * the last move that went out or landed (amountRefusalRaced): past
   * FOLLOW_AMOUNT_RACES_MAX they are a standing refusal. Not ended by the
   * price leaving the trigger: a refusal that comes back at every crossing
   * is that same refusal. */
  amountRaces?: number;
  /** The run of observations of THIS job that saw the price where the time
   * trigger's clock counts (followOutClock). Nothing else is ever counted:
   * a new job starts without one. */
  clock?: FollowClockMemory;
  /** Active bins this job's own observations read in the last
   * FOLLOW_SPEED_WINDOW_MS: the speed of the market the next move is
   * signed for (followSpeed). Never read for it: a new job starts calm. */
  readings?: FollowReading[];
  /** Resolves when the observation in flight finishes (engine stop). */
  idle?: Promise<void>;
  /** The owner's "Rebalancear agora" for this rule, in memory only (never
   * stored on the rule): the next observation that reaches the grid's
   * rebalance takes it instead of asking the trigger. */
  rebalanceNow?: RebalanceNowRequest;
};
/** One explicit request to rebalance now (see rebalanceNow below). */
export type RebalanceNowRequest = {
  actor: RebalanceNowActor;
  requestedAt: number;
  /** Dropped after this instant: nothing is rebalanced by a stale request. */
  expiresAt: number;
  /** The active bin of the preview the owner confirmed. */
  previewActive: number;
  /** The preview he read, kept for the logs. */
  preview?: RebalancePreview;
  /** An observation took it (its build began): the wait for it is over. */
  started: boolean;
  /** Its operation was handed to the send (signing, the gate, delivery):
   * from here on it may have gone out. */
  sending?: boolean;
  settled: boolean;
  resolve: (operation: string) => void;
  reject: (message: string) => void;
};

/** A chain/RPC read failed: transient by nature, so it backs off instead of
 * counting toward the pause reserved for build/send failures. */
export class FollowReadError extends Error {
  constructor(
    cause: unknown,
    /** The read came from a node behind the landing of our own move: read
     * again shortly (a node catches up in a slot or two). */
    readonly landingLag = false,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "FollowReadError";
  }
}
/** Reads behind our landing retried at this pace before they back off like
 * any failed read (readFailed). */
export const LANDING_LAG_RETRY_MS = 2_000,
  LANDING_LAG_FAST_RETRIES = 15;
export async function reading<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    throw new FollowReadError(error);
  }
}
export type FollowRead = {
  snapshot: FollowSnapshot;
  /** Context slot of the account read (monitor trail). */
  slot?: number;
  /** SOL the liquidity becomes above the range (followExitAmountY). */
  exitAmountY: () => string;
  tokenX: { mint: string; decimals: number };
  tokenY: { mint: string; decimals: number };
};
const runtime = globalThis as unknown as {
  rangeFollowJobs?: Map<string, Job>;
  rebalanceNowPreviews?: Map<string, RebalancePreview>;
};
export const jobs = (runtime.rangeFollowJobs ||= new Map());
/** The previews the owner was shown, per rule: the numbers the confirm logs. */
export const rebalancePreviews = (runtime.rebalanceNowPreviews ||= new Map<
  string,
  RebalancePreview
>());
export const active = (r: RangeFollowRule) => isFollowActive(r);
export const idFor = (wallet: string, position: string) =>
  `${wallet}:${position}`;
export const stamp = () => new Date().toISOString();
export async function update(
  before: RangeFollowRule,
  patch: Partial<RangeFollowRule>,
) {
  const after = { ...before, ...patch, updatedAt: stamp() };
  // Whose pause it is belongs to the write that paused it: any later
  // change of state or message that does not say so again drops it.
  if (
    (patch.state !== undefined || patch.message !== undefined) &&
    !("pausedBy" in patch)
  )
    delete after.pausedBy;
  return (await replace(
    "range-follow",
    before.id,
    before.wallet,
    before,
    after,
  ))
    ? after
    : null;
}
