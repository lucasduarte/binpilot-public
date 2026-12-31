import type { ManualPause } from "./manual-automation-pause";
import type { PositionExitCompletionProof } from "./position-exit-completion";
import type { TransientStreak } from "./transient-failure";
import type { RealizableGap } from "./realizable-pnl";
import type { QuoteLogEntry, QuoteLogRecord } from "./quote-log";
import type {
  ExitCostMeasure,
  PositionExitRule,
  PositionExitTriggerKind,
  RangeFollowRule,
} from "./types";
import type { previewSummary } from "./position-exit-helpers";

/** The TP/SL monitor's own types (position-exit.ts): a rule's job, the
 * follower pause a trigger holds, and the error of an exit refused by its
 * sale preview. Shared by position-exit.ts and the position-exit-*.ts
 * modules it is split into. */

export type Monitor = { stop: () => void; wake: () => void };
/** The follower as a trigger found it (`before`) and left it (`paused`).
 * `owner`: the record of the operation that had it paused already, when the
 * trigger took that pause over (range-follow pauseForPositionExit). */
export type FollowPause = {
  before: RangeFollowRule | null;
  paused: RangeFollowRule | null;
  owner?: ManualPause;
};
/** One notice of positions that could not be read, shared by the rules it
 * listed: the oldest failure and whether one of them was read again. */
export type BlindNotice = { since: number; wallet: string; back?: boolean };
export type Job = {
  grant: string;
  busy: boolean;
  /** This evaluation saw a trigger and is turning it into an exit (build,
   * confirmation, commit): a change of the fee alone (configure with
   * `expected`) is refused meanwhile, so it never makes the exit lose its
   * compare-and-swap. Cleared when the evaluation ends. */
  triggering?: boolean;
  errors: number;
  lastStartedAt?: string;
  lastFinishedAt?: string;
  restorePending?: boolean;
  retryAt?: number;
  /** A take profit (or another ordinary exit, isOrdinaryExit) whose exit
   * could not be prepared is not built again before this instant. Unlike
   * `retryAt` it holds back no reading: every one is still judged, so the
   * stop loss and the trailing keep working (and the trailing peak keeps
   * being tracked) while it lasts. */
  takeProfitHold?: number;
  /** Builds of the ordinary exits refused in a row. A count of its own: a
   * protective trigger starts its fast retries from zero whatever the take
   * profit went through, and never restarts the take profit's backoff. */
  takeProfitFailures?: number;
  /** Evaluations that failed in a row inside the backoff of a take profit's
   * build. Those readings are extra: what they count is theirs alone, and
   * `errors` stays what it was when the backoff began, so the reading that
   * ends it (and every one after it) waits exactly as long as it would
   * have with no reading in between. */
  holdErrors?: number;
  scheduler?: Monitor;
  unwatch?: () => void;
  /** The RPC connection the account notifications are subscribed on. */
  connection?: unknown;
  /** Adaptive fallback chosen by the last evaluation (base when unknown). */
  fallbackMs?: number;
  /** Consecutive evaluations that saw a trigger and could not start the exit. */
  triggerFailures?: number;
  /** A committed exit failing on the provider (transient-failure.ts), or
   * refused by the price before anything was signed: it is tried again,
   * never paused for it. Ended by any evaluation that fails on nothing. */
  exitFailures?: TransientStreak;
  /** Notices of that streak: when it starts, once it lasts
   * TRANSIENT_WINDOW_MS, then every hour. */
  exitFailureNotices?: { count: number; at: number };
  /** Committed exits of this rule that went nowhere in a row, each taken up
   * again by the rule instead of pausing it: an atomic exit whose quote
   * lapsed unlanded (given up for a new one), or one whose recovery gave up
   * on the provider or on three renewals (executed again). Unlike
   * `exitFailures` it outlives the evaluations in between; a new run starts
   * after EXIT_RESTART_RUN_MS without one. `told`: the owner's last notice. */
  exitRestarts?: { count: number; since: number; at: number; told: number };
  /** Exits that failed for a reason that is not the price and were built
   * again (`rebuildRevertedExit`): how many in this run, when the last. */
  exitReverts?: { count: number; at: number };
  /** The failed exit waits for the proof that its failure is final
   * (`rebuildRevertedExit`): of which operation, since when. */
  revertWait?: { operation: string; since: number };
  /** The linked exit waits for the proof that its transaction expired
   * (`tellExpiryWait`): of which operation, since when, when last told. */
  expiryWait?: { operation: string; since: number; told: number };
  /** A protective trigger observed and not yet turned into an operation.
   * It outlives the evaluation that saw it: a read that fails on the next
   * attempt is still an exit that should be happening. */
  /** Since when a confirmed trigger waits for a fee claim's sent
   * transaction (conflict). */
  feeClaimWaitSince?: number;
  /** The follower pause of a trigger that has not become an exit yet. It
   * outlives the evaluation: the trigger may be gone only at a later one.
   * Dropped once the exit is committed (that pause is never given back). */
  followPause?: FollowPause;
  /** The rule's own record of that pause (`rule.followPause`) was looked at
   * by this job: a new job (a restart, a resume) takes it up once. */
  followLoaded?: boolean;
  /** This job looked for a follower left paused by a trigger with no
   * record to give back (tellKeptFollower). */
  followKeptChecked?: boolean;
  /** Since when the exit is finished with its sale proven and its SOL
   * result not (EXIT_COSTS_UNPROVEN_AFTER_MS). */
  costsUnprovenSince?: number;
  /** Since when the exit is finished and its records can never prove it
   * (EXIT_UNPROVABLE_AFTER_MS). */
  unprovableSince?: number;
  pendingTrigger?: {
    kind: PositionExitTriggerKind;
    percent?: number;
    slot?: number;
    at: number;
  };
  /** Volume control of the "trigger reached, exit not started" records: one
   * episode lasts until 30 minutes pass without an occurrence. */
  notStarted?: {
    seenAt: number;
    recorded: number;
    lastAt: number;
    suppressed: number;
    notices: number;
    noticeAt: number;
  };
  /** Last "trigger not confirmed" audit record (at most one per minute). */
  unconfirmedAuditAt?: number;
  exitCost?: {
    measure?: ExitCostMeasure;
    last?: { at: number; rate: number };
    quotedAt?: number;
    failedAt?: number;
    /** Quotes that failed or were refused as implausible in a row (each
     * one doubles the wait before the next), and what the last one said. */
    failures?: number;
    lastFailure?: { code: RealizableGap; reason: string };
    /** The failures as they stood when the backoff of a take profit's build
     * began: the quotes asked inside it are not the take profit's, and the
     * reading that builds it again finds what it would have found with no
     * reading in between. */
    /** This evaluation is the one that ends that backoff: its confirming
     * reading is not refused its quote for a confirmation asked inside
     * the backoff. */
    holdEnded?: boolean;
    beforeHold?: {
      failedAt?: number;
      failures?: number;
      lastFailure?: { code: RealizableGap; reason: string };
    };
    /** A protective limit the realizable value alone crossed, by the quote
     * answered at `at`: the exit is built only when a second quoted reading
     * 15 to 30 s later crosses it too. */
    protective?: { kind: PositionExitTriggerKind; at: number };
    /** That protection seen crossed (by a quote, or by the estimate between
     * quotes) with no pair of quotes to fire it yet: since when, the last
     * reading that showed it, and the last notice about it. */
    pairWait?: {
      since: number;
      seenAt: number;
      kind: PositionExitTriggerKind;
      by: "quote" | "estimate";
      percent?: number;
      referencePercent?: number;
    };
    pairNoticeAt?: number;
    /** Last notice of a protective limit the realizable value crossed and
     * was not allowed to fire, per reason. */
    heldNoticeAt?: Record<string, number>;
    /** Triggers seen by the realizable value alone that the confirming
     * reading did not confirm: until `until` no exit is built for another
     * one (the reference PnL is never held back). */
    unconfirmed?: { count: number; at: number; until: number };
    /** Last audit record of a quote refused as implausible. */
    implausibleAt?: number;
  };
  /** The rule's quote log (quote-log.ts) as this job read it from the store
   * and last wrote it: `stored` is the record as saved (the compare-and-set
   * base of the next write), `entries` what the policy reads. Unread until
   * the first reading of a rule judged by the realizable value. */
  quoteLog?: {
    stored: QuoteLogRecord | null;
    entries: QuoteLogEntry[];
    /** The store could not be read: read again before the next write. */
    unread?: boolean;
  };
  /** Its readings are failing: since when, and the notice that told it (one
   * object for every rule the same notice listed). */
  blind?: { since: number; wallet: string; told?: BlindNotice };
  /** A chain notification arrived: the next evaluation needs a snapshot taken
   * after it, never one shared from before. */
  wokenAt?: number;
  /** Resolves when the evaluation in flight finishes (engine stop). */
  idle?: Promise<void>;
};
/** One evaluation of a rule (position-exit-tick.ts, tick): what its phases
 * (the position-exit-tick-*.ts modules) share. `rule`, `triggered` and
 * `followPause` are written by the phase that changes them, so that the
 * failure handling (failTick) sees them as the evaluation left them. */
export type TickRun = {
  id: string;
  job: Job;
  /** When a chain notification woke this evaluation (undefined: periodic). */
  wokenAt: number | undefined;
  /** Filled as the evaluation advances and written once, in `finally`. */
  trace: Record<string, unknown>;
  rule: PositionExitRule | null;
  /** This evaluation read the position. */
  read?: boolean;
  triggered:
    | { kind: PositionExitTriggerKind; percent?: number; slot?: number }
    | undefined;
  followPause: FollowPause | undefined;
};
/** The exit was not built because of what the sale preview showed. Carries
 * the quoted values so the refusal can be explained afterwards. */
export class ExitRefusedError extends Error {
  constructor(
    message: string,
    public readonly preview: ReturnType<typeof previewSummary>,
  ) {
    super(message);
    this.name = "ExitRefusedError";
  }
}
export type CostsUnproven = Extract<
  PositionExitCompletionProof,
  { costsUnproven: unknown }
>["costsUnproven"];
