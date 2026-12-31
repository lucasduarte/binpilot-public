import type { AuditInput } from "./audit-model";
import type { NotificationEvent } from "./notify";
import type { Operation, Position, PositionExitRule } from "./types";
import type { PositionExitDependencies } from "./position-exit";
import type { Job } from "./position-exit-types";
import type { createExitNotices } from "./position-exit-notices";
import type { createExitSettle } from "./position-exit-settle";
import type { createExitCommands } from "./position-exit-commands";
import type { createExitReading } from "./position-exit-reading";
import type { createExitWaits } from "./position-exit-waits";
import type { createExitFollow } from "./position-exit-follow";
import type { createExitRetry } from "./position-exit-retry";
import type { createExitTick } from "./position-exit-tick";

/** The context the TP/SL monitor's modules share: createPositionExitService
 * (position-exit.ts) makes one per service, with its dependencies, its jobs
 * and the helpers of every position-exit-*.ts module, which reach each
 * other through it. */

type ExitNotices = ReturnType<typeof createExitNotices>;
type ExitSettle = ReturnType<typeof createExitSettle>;
type ExitCommands = ReturnType<typeof createExitCommands>;
type ExitReading = ReturnType<typeof createExitReading>;
type ExitWaits = ReturnType<typeof createExitWaits>;
type ExitFollow = ReturnType<typeof createExitFollow>;
type ExitRetry = ReturnType<typeof createExitRetry>;
type ExitTick = ReturnType<typeof createExitTick>;

/** What createPositionExitService itself holds: the dependencies, the jobs
 * and the helpers that stay in it. None of them is ever reassigned, so a
 * module's factory reads the ones it uses once, as it is created. */
export interface ExitServiceState {
  d: PositionExitDependencies;
  jobs: Map<string, Job>;
  stamp: () => string;
  emit: (event: NotificationEvent) => void;
  record: (input: AuditInput) => Promise<void>;
  idFor: (wallet: string, position: string) => string;
  positionOperations: (
    wallet: string,
    position: string,
  ) => Promise<Operation[]>;
  zapChildren: (wallet: string, parent: string) => Promise<Operation[]>;
  update: (
    before: PositionExitRule,
    patch: Partial<PositionExitRule>,
  ) => Promise<PositionExitRule | null>;
  holdEndsIn: (job: Job) => number | undefined;
  detach: (id: string) => void;
  attach: (rule: PositionExitRule, grant: string) => void;
  watch: (rule: PositionExitRule, job: Job) => void;
  readRule: (
    wallet: string,
    position: string,
  ) => Promise<PositionExitRule | null>;
  readPosition: (
    rule: Pick<PositionExitRule, "wallet" | "position" | "pool">,
    fresh?: boolean,
    notBefore?: number,
  ) => Promise<{
    position: Position | undefined;
    positions: Position[];
    observedAt: number;
    currentSlot: number;
    covers?: string[];
  }>;
}
/** The state, plus the helpers each module's factory (createExit*) adds. */
export interface ExitService extends ExitServiceState {
  // position-exit-notices.ts
  notStarted: ExitNotices["notStarted"];
  completedNotice: ExitNotices["completedNotice"];
  hold: ExitNotices["hold"];
  unseen: ExitNotices["unseen"];
  remindSaleDoubt: ExitNotices["remindSaleDoubt"];
  // position-exit-settle.ts
  settle: ExitSettle["settle"];
  settleExit: ExitSettle["settleExit"];
  conflict: ExitSettle["conflict"];
  // position-exit-commands.ts
  configure: ExitCommands["configure"];
  arm: ExitCommands["arm"];
  rearmAfterEndedOpening: ExitCommands["rearmAfterEndedOpening"];
  pause: ExitCommands["pause"];
  disable: ExitCommands["disable"];
  resume: ExitCommands["resume"];
  pauseForManual: ExitCommands["pauseForManual"];
  // position-exit-reading.ts
  realizableFor: ExitReading["realizableFor"];
  takeProfitNow: ExitReading["takeProfitNow"];
  judgeAt: ExitReading["judgeAt"];
  noteImplausible: ExitReading["noteImplausible"];
  feeDecayReading: ExitReading["feeDecayReading"];
  // position-exit-waits.ts
  takeProfitWait: ExitWaits["takeProfitWait"];
  noteProtectionHeld: ExitWaits["noteProtectionHeld"];
  holdPair: ExitWaits["holdPair"];
  flushPairNotices: ExitWaits["flushPairNotices"];
  notePairWait: ExitWaits["notePairWait"];
  noteBlind: ExitWaits["noteBlind"];
  readsBack: ExitWaits["readsBack"];
  leavesBlind: ExitWaits["leavesBlind"];
  // position-exit-follow.ts
  followPauseOwner: ExitFollow["followPauseOwner"];
  restoreFollow: ExitFollow["restoreFollow"];
  syncFollowPause: ExitFollow["syncFollowPause"];
  tellFollowKept: ExitFollow["tellFollowKept"];
  tellKeptFollower: ExitFollow["tellKeptFollower"];
  // position-exit-retry.ts
  retryExit: ExitRetry["retryExit"];
  rebuildRefusedExit: ExitRetry["rebuildRefusedExit"];
  rebuildLapsedExit: ExitRetry["rebuildLapsedExit"];
  rebuildStaleQuoteExit: ExitRetry["rebuildStaleQuoteExit"];
  rebuildRevertedExit: ExitRetry["rebuildRevertedExit"];
  exitGoesOn: ExitRetry["exitGoesOn"];
  tellExpiryWait: ExitRetry["tellExpiryWait"];
  tellExitInterrupted: ExitRetry["tellExitInterrupted"];
  backOff: ExitRetry["backOff"];
  retryBy: ExitRetry["retryBy"];
  // position-exit-tick.ts
  tick: ExitTick["tick"];
}
