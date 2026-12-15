import { randomUUID } from "node:crypto";
import {
  get,
  list,
  operationsForPositions,
  put,
  removeExact,
  replace,
} from "./store";
import { pausePositionExitForManualOperation } from "./position-exit";
import { EXIT_PAUSED_FOR_MANUAL } from "./position-exit-policy";
import {
  MANUAL_PAUSE_MESSAGE,
  MANUAL_PAUSE_STUCK,
  pauseForManualOperation,
  resumeFollowerAfterManualOperation,
} from "./range-follow";
import { positionExitId } from "./position-exit-access";
import {
  assertPositionExitAttemptsResolved,
  PositionExitResolutionPending,
} from "./position-exit-resolution";
import { notify, type NotificationEvent } from "./notify";
import { gridNoticeFlags } from "./auto-grid-policy";
import { isFeesAboveClaim, isFeesReinvestDeposit } from "./fees-above-policy";
import { operationEverSigned, operationInFlight } from "./operation-state";
import { episodeHasTransit } from "./block-episode";
import {
  reshapeEpisodeOpen,
  reshapeEpisodeTouched,
} from "./reshape-episode-view";
import type { Operation, PositionExitRule, RangeFollowRule } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** What a manual plan paused, per operation: each rule before the pause and
 * the exact paused record it wrote. The automation is restored (plan never
 * executed) or resumed (operation kept the position open) only while the rule
 * is still exactly that paused record, so a user's later change always wins. */
export type ManualPause = {
  operationId: string;
  wallet: string;
  network: string;
  position: string;
  pool?: string;
  exit?: { before: PositionExitRule; paused: PositionExitRule };
  follow?: {
    before: RangeFollowRule;
    paused: RangeFollowRule;
    /** Taken over from an earlier plan that completed and changed the
     * position (its action): `before` is no longer the chain baseline. */
    changedBy?: Operation["input"]["action"];
  };
  createdAt: string;
  /** Written before the pauses of a plan being built, under a provisional
   * id, and replaced by the plan's own record once it is built: a process
   * that dies in between leaves this, and the automations are given back
   * (settleManualPauses). */
  provisional?: true;
  /** Provisional only: a rule as it was right before its pause, whose
   * paused record is not known yet (the process may die right after the
   * pause). Given back only from the pause it shows (pausedFrom). */
  pending?: { exit?: PositionExitRule; follow?: RangeFollowRule };
};
export const MANUAL_PAUSE_KIND = "manual-pause";
/** A review abandoned this long past its expiry (panel closed, Telegram
 * review lost on restart) is cancelled, which restores its pauses. A
 * provisional record no build of this process owns is given back once it
 * is this old. */
export const MANUAL_REVIEW_GRACE_MS = 120_000;
const RETRY_MS = 30_000,
  RETRY_MAX_MS = 10 * 60_000;
/** Provisional records of the builds running in this process. */
const building = () =>
  ((
    globalThis as unknown as { binpilotManualPauseBuilds?: Set<string> }
  ).binpilotManualPauseBuilds ??= new Set());

const defaults = {
  get,
  replace,
  put,
  list,
  remove: removeExact,
  positionOperations: operationsForPositions,
  pauseExit: pausePositionExitForManualOperation,
  pauseFollow: pauseForManualOperation,
  resumeFollow: resumeFollowerAfterManualOperation,
  resolve: assertPositionExitAttemptsResolved as (
    op: Operation,
  ) => Promise<void>,
  cancel: async (
    id: string,
    wallet: string,
    onlyIf?: (op: Operation) => boolean,
  ) =>
    (await import("./operation-recovery")).cancelOperation(id, wallet, {
      onlyIf,
    }),
  notify: notify as (event: NotificationEvent) => void,
  now: Date.now,
};
type Dependencies = typeof defaults;
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const exitRestorable = (
  before: PositionExitRule | null,
  paused: PositionExitRule | null,
): before is PositionExitRule =>
  !!before &&
  paused?.state === "paused" &&
  ["watching", "arming"].includes(before.state) &&
  !before.pendingOperation;
const followRestorable = (
  before: RangeFollowRule | null,
  paused: RangeFollowRule | null,
): before is RangeFollowRule =>
  !!before &&
  paused?.state === "paused" &&
  before.state === "watching" &&
  !before.pendingOperation;
const operationOf = (value: unknown) =>
  value &&
  typeof value === "object" &&
  "id" in value &&
  "wallet" in value &&
  Array.isArray((value as Operation).steps)
    ? (value as Operation)
    : undefined;

/** Pause the position's TP/SL and follower around `build` (a manual plan).
 * Build failure: roll back only our own untouched pause. Success: record it
 * with the plan so cancel/expiry restores it and completion resumes it.
 * Never restores an in-flight exit/rebalance. A provisional record holds
 * the pauses from before they are written until the plan's record does. */
export async function withManualAutomationPause<T>(
  wallet: string,
  position: string,
  network: string,
  build: () => Promise<T>,
  overrides: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  // Earlier plans of this position that settled meanwhile restore/resume
  // first, so this snapshot sees the automation as the owner left it.
  await settleManualPauses(wallet, { position, network }, overrides).catch(
    (error) => (
      logSwallowed("manual-automation-pause:withManualAutomationPause", error),
      undefined
    ),
  );
  const exitId = positionExitId(network, wallet, position),
    followId = `${wallet}:${position}`;
  const beforeExit = await d.get<PositionExitRule>(
    "position-exit",
    exitId,
    wallet,
  );
  const beforeFollow = await d.get<RangeFollowRule>(
    "range-follow",
    followId,
    wallet,
  );
  const provisional = await openProvisional(
    { wallet, network, position },
    beforeExit,
    beforeFollow,
    d,
  );
  let pausedExit: PositionExitRule | null = null,
    pausedFollow: RangeFollowRule | null = null;
  try {
    await d.pauseExit(wallet, position);
    pausedExit = await d.get<PositionExitRule>("position-exit", exitId, wallet);
    await provisional.paused(
      "exit",
      exitRestorable(beforeExit, pausedExit)
        ? { before: beforeExit, paused: pausedExit! }
        : undefined,
    );
    await d.pauseFollow(wallet, position);
    pausedFollow = await d.get<RangeFollowRule>(
      "range-follow",
      followId,
      wallet,
    );
    await provisional.paused(
      "follow",
      followRestorable(beforeFollow, pausedFollow)
        ? { before: beforeFollow, paused: pausedFollow! }
        : undefined,
    );
    const result = await build();
    const op = operationOf(result);
    if (op)
      await record(
        op,
        position,
        { before: beforeExit, paused: pausedExit },
        { before: beforeFollow, paused: pausedFollow },
        d,
        provisional.id,
      );
    await provisional.close();
    return result;
  } catch (error) {
    if (exitRestorable(beforeExit, pausedExit))
      await d.replace("position-exit", exitId, wallet, pausedExit, beforeExit);
    if (followRestorable(beforeFollow, pausedFollow))
      await d.replace(
        "range-follow",
        followId,
        wallet,
        pausedFollow,
        beforeFollow,
      );
    await provisional.close();
    throw error;
  } finally {
    // A record left by a store failure is no longer this build's: the
    // next settlement gives back what it holds.
    building().delete(provisional.id);
  }
}
/** The provisional record of a plan being built: written before anything is
 * paused, with each rule as it was; each pause then goes into it exactly as
 * written. Removed once the plan's record holds the pauses, or once the
 * build failed and they were rolled back. Nothing is written when there is
 * nothing to pause. */
async function openProvisional(
  scope: { wallet: string; network: string; position: string },
  beforeExit: PositionExitRule | null,
  beforeFollow: RangeFollowRule | null,
  d: Dependencies,
) {
  const id = `provisional:${randomUUID()}`;
  building().add(id);
  const pending: NonNullable<ManualPause["pending"]> = {};
  if (
    beforeExit &&
    ["watching", "arming"].includes(beforeExit.state) &&
    !beforeExit.pendingOperation
  )
    pending.exit = beforeExit;
  if (
    beforeFollow &&
    beforeFollow.state === "watching" &&
    !beforeFollow.pendingOperation
  )
    pending.follow = beforeFollow;
  let written: ManualPause | null = null;
  if (pending.exit || pending.follow) {
    const value: ManualPause = {
      operationId: id,
      ...scope,
      createdAt: new Date(d.now()).toISOString(),
      provisional: true,
      pending,
    };
    try {
      await d.put(MANUAL_PAUSE_KIND, id, scope.wallet, value);
    } catch (error) {
      building().delete(id);
      throw error;
    }
    written = value;
  }
  return {
    id,
    /** The pause of `kind` was written: `part` is it with the rule before
     * it, or undefined when it paused nothing of ours to give back. */
    async paused(
      kind: "exit" | "follow",
      part: ManualPause["exit"] | ManualPause["follow"],
    ) {
      if (!written?.pending?.[kind]) return;
      const next = structuredClone(written);
      delete next.pending![kind];
      if (!next.pending!.exit && !next.pending!.follow) delete next.pending;
      if (part) Object.assign(next, { [kind]: part });
      const left = !!(next.exit || next.follow || next.pending);
      if (left) await d.put(MANUAL_PAUSE_KIND, id, scope.wallet, next);
      else await d.remove(MANUAL_PAUSE_KIND, id, scope.wallet, written);
      written = left ? next : null;
    },
    async close() {
      if (written) await d.remove(MANUAL_PAUSE_KIND, id, scope.wallet, written);
      written = null;
    },
  };
}
async function record(
  op: Operation,
  position: string,
  exit: { before: PositionExitRule | null; paused: PositionExitRule | null },
  follow: { before: RangeFollowRule | null; paused: RangeFollowRule | null },
  d: Dependencies,
  /** This plan's own provisional record (removed by its caller). */
  provisional?: string,
) {
  const previous = await d.get<ManualPause>(
    MANUAL_PAUSE_KIND,
    op.id,
    op.wallet,
  );
  const value: ManualPause = previous
    ? structuredClone(previous)
    : {
        operationId: op.id,
        wallet: op.wallet,
        network: op.network,
        position,
        pool: op.input.pool,
        createdAt: new Date(d.now()).toISOString(),
      };
  // A pause written now (the rule was active again) replaces the older one.
  if (exitRestorable(exit.before, exit.paused))
    value.exit = { before: exit.before, paused: exit.paused! };
  if (followRestorable(follow.before, follow.paused))
    value.follow = { before: follow.before, paused: follow.paused! };
  const taken = await takeOver(
    value,
    exit.paused,
    follow.paused,
    d,
    provisional,
  );
  if ((value.exit || value.follow) && !same(value, previous))
    await d.put(MANUAL_PAUSE_KIND, op.id, op.wallet, value);
  // Written after this plan's record, so the pause is never left unowned.
  for (const [other, left] of taken)
    if (left.exit || left.follow || left.pending)
      await d.replace(
        MANUAL_PAUSE_KIND,
        other.operationId,
        other.wallet,
        other,
        left,
      );
    else
      await d.remove(MANUAL_PAUSE_KIND, other.operationId, other.wallet, other);
}
/** The rule is still exactly the pause an earlier plan of this position
 * recorded, its outcome not applied yet (a resume read failed and backs off):
 * this plan's pause found it already paused and takes it over, so only the
 * plan outstanding now restores or resumes it. */
async function takeOver(
  value: ManualPause,
  exit: PositionExitRule | null,
  follow: RangeFollowRule | null,
  d: Dependencies,
  provisional?: string,
) {
  const taken: [ManualPause, ManualPause][] = [];
  if ((value.exit || !exit) && (value.follow || !follow)) return taken;
  for (const other of await d.list<ManualPause>(
    MANUAL_PAUSE_KIND,
    value.wallet,
  )) {
    if (
      other.operationId === value.operationId ||
      other.operationId === provisional ||
      // Another plan still being built here: its own record takes that
      // pause once built (taken now, both plans would own it).
      (other.provisional && building().has(other.operationId)) ||
      other.position !== value.position ||
      other.network !== value.network
    )
      continue;
    const left = structuredClone(other);
    if (!value.exit && other.exit && same(other.exit.paused, exit)) {
      value.exit = other.exit;
      delete left.exit;
    }
    if (!value.follow && other.follow && same(other.follow.paused, follow)) {
      const earlier = await d.get<Operation>(
        "operation",
        other.operationId,
        other.wallet,
      );
      const changed =
        earlier?.status === "completed" &&
        !["claim", "close"].includes(earlier.input.action)
          ? earlier.input.action
          : undefined;
      value.follow = {
        ...other.follow,
        ...((other.follow.changedBy ?? changed)
          ? { changedBy: other.follow.changedBy ?? changed }
          : {}),
      };
      delete left.follow;
    }
    if (!same(left, other)) taken.push([other, left]);
  }
  return taken;
}

/** Execution of a reviewed manual operation: pause again (a no-op on the
 * plan's own pause) and record any automation re-enabled since the plan. */
export async function pauseForManualExecution(
  op: Operation,
  overrides: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  const position = op.input.position!;
  const exitId = positionExitId(op.network, op.wallet, position),
    followId = `${op.wallet}:${position}`;
  const beforeExit = await d.get<PositionExitRule>(
    "position-exit",
    exitId,
    op.wallet,
  );
  const beforeFollow = await d.get<RangeFollowRule>(
    "range-follow",
    followId,
    op.wallet,
  );
  // The same provisional record as around a build: a process that dies
  // between a pause and the plan's record gives the automation back.
  const provisional = await openProvisional(
    { wallet: op.wallet, network: op.network, position },
    beforeExit,
    beforeFollow,
    d,
  );
  try {
    await d.pauseExit(op.wallet, position);
    const pausedExit = await d.get<PositionExitRule>(
      "position-exit",
      exitId,
      op.wallet,
    );
    await provisional.paused(
      "exit",
      exitRestorable(beforeExit, pausedExit)
        ? { before: beforeExit, paused: pausedExit! }
        : undefined,
    );
    await d.pauseFollow(op.wallet, position);
    const pausedFollow = await d.get<RangeFollowRule>(
      "range-follow",
      followId,
      op.wallet,
    );
    await provisional.paused(
      "follow",
      followRestorable(beforeFollow, pausedFollow)
        ? { before: beforeFollow, paused: pausedFollow! }
        : undefined,
    );
    await record(
      op,
      position,
      { before: beforeExit, paused: pausedExit },
      { before: beforeFollow, paused: pausedFollow },
      d,
      provisional.id,
    );
    await provisional.close();
  } finally {
    building().delete(provisional.id);
  }
}

/** The plan's operation was cancelled (panel, Telegram review expiry or
 * discard, replacement before a new plan) or failed. `resolved`: the caller
 * proved that none of its signatures can still land. Without it, a signed
 * operation is proven by the services sweep, never inside the cancel. */
export async function releaseManualPause(
  op: Operation,
  options: { resolved?: boolean } = {},
  overrides: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  const saved = await d.get<ManualPause>(MANUAL_PAUSE_KIND, op.id, op.wallet);
  if (saved)
    await resolve(saved, op, d, options.resolved ? "proven" : "deferred");
}

/** Engine start and every services cycle: settle the recorded pauses whose
 * operation reached an outcome, and cancel reviews abandoned past expiry. */
export async function settleManualPauses(
  wallet: string,
  filter: { position?: string; network?: string } = {},
  overrides: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  const records = await d.list<ManualPause>(MANUAL_PAUSE_KIND, wallet);
  for (const saved of records) {
    if (filter.position && saved.position !== filter.position) continue;
    if (filter.network && saved.network !== filter.network) continue;
    // A plan still being built, here or by a process that may still be
    // writing its record (a reload): not yet.
    if (
      saved.provisional &&
      (building().has(saved.operationId) ||
        Date.parse(saved.createdAt) + MANUAL_REVIEW_GRACE_MS >= d.now() ||
        waiting(saved.operationId, d))
    )
      continue;
    try {
      if (saved.provisional) {
        await restoreProvisional(saved, records, d);
        continue;
      }
      const op = await d.get<Operation>("operation", saved.operationId, wallet);
      await resolve(saved, op, d);
    } catch (error) {
      // A read or store failure leaves the record for the next cycle.
      backoff(saved.operationId, d);
      console.error(
        "[automations] Pausa manual:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/** A follower found paused with the manual-pause text is told as stuck
 * only this long after its last write: a plan being built right now pauses
 * first and records the pause a moment later. */
export const STUCK_FOLLOWER_AFTER_MS = 30 * 60_000;
/** The follower stays paused and the owner has just been told so (by the
 * settlement of its plan): it says that, and is thereby told apart from one
 * nobody ever warned about (tellStuckFollowers). Only the exact record the
 * plan paused; best effort (unmarked, it is told once more, truthfully). */
async function markKept(paused: RangeFollowRule, d: Dependencies) {
  try {
    await d.replace("range-follow", paused.id, paused.wallet, paused, {
      ...paused,
      message: MANUAL_PAUSE_STUCK,
      updatedAt: new Date(d.now()).toISOString(),
    });
  } catch (error) {
    logSwallowed("manual-automation-pause:markKept", error);
    /* told all the same */
  }
}
/** Followers left paused for good, in silence.
 *
 * The pause of a manual operation ("Pausado para uma operação manual nesta
 * posição.") is given back from a record. A follower that shows it with no
 * record at all, and that nobody told the owner about, stays paused for
 * ever without a word: the TP/SL's trigger of an earlier version paused it
 * that way and recorded nothing, and so does a plan made while the
 * follower had a move of its own in flight. (One whose plan settled without
 * giving it back was told then, and no longer shows that text: markKept.)
 *
 * Such a follower is told to the owner ONCE. The write that changes what
 * the follower says (compare-and-swap) is the mark, so it never repeats,
 * across restarts too, and a write that loses its turn tells nothing; the
 * same write says the notice is still to be sent (`stuckNoticePending`),
 * dropped once it was handed to the notifier, so a notice that failed is
 * sent at a later cycle. Nothing is resumed here, and the text claims only
 * what is known: it is paused, and how to switch it on again.
 *
 * Only a pause nothing answers for. Left alone, at this look:
 * - a plan of this position still on record (it restores or resumes the
 *   follower when it settles), or a pause written moments ago;
 * - a TP/SL with an exit under way or linked, or holding a record of the
 *   pause to give back;
 * - a position this app closed (the follower is archived with it).
 * Returns the positions told. */
export async function tellStuckFollowers(
  wallet: string,
  network: string,
  overrides: Partial<Dependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  const told: string[] = [];
  const ours = (rule: RangeFollowRule | null): rule is RangeFollowRule =>
    !!rule &&
    rule.wallet === wallet &&
    (!rule.network || rule.network === network);
  const stuck = (rule: RangeFollowRule | null): rule is RangeFollowRule =>
    ours(rule) &&
    rule.state === "paused" &&
    !rule.endedAt &&
    rule.message === MANUAL_PAUSE_MESSAGE &&
    rule.pausedBy === undefined &&
    !rule.pendingOperation &&
    // An unreadable date is not a recent one.
    !(d.now() - Date.parse(rule.updatedAt) < STUCK_FOLLOWER_AFTER_MS);
  /** The notice, then the end of its mark. False: the notifier refused it,
   * and the mark stays for a later cycle. */
  const tell = async (rule: RangeFollowRule) => {
    try {
      d.notify({
        type: "automation-paused",
        level: "warning",
        wallet,
        pool: rule.pool,
        position: rule.position,
        title: "Acompanhar está pausado e não volta sozinho",
        details: [
          "O acompanhamento desta posição foi pausado para uma operação nela e nada ficou registrado para devolvê-lo: ele continua pausado e não será religado sozinho.",
          "A posição continua aberta, sem acompanhamento. Para religar: abra a posição e ligue o Acompanhar de novo.",
        ],
        subject: `${rule.position}:follow-stuck`,
        ...gridNoticeFlags(rule.grid),
      });
    } catch (error) {
      logSwallowed("manual-automation-pause:tell", error);
      return false;
    }
    told.push(rule.position);
    await sent(rule.id);
    return true;
  };
  /** Handed to the notifier: never sent again. Whatever the rule is by
   * now, only the mark is dropped. */
  const sent = async (id: string) => {
    for (let attempt = 0; attempt < 5; attempt++)
      try {
        const current = await d.get<RangeFollowRule>(
          "range-follow",
          id,
          wallet,
        );
        if (!current?.stuckNoticePending) return;
        const { stuckNoticePending: _pending, ...rest } = current;
        if (await d.replace("range-follow", id, wallet, current, rest)) return;
      } catch (error) {
        logSwallowed("manual-automation-pause:sent", error);
        /* tried again */
      }
  };
  const followers = (
    await d.list<RangeFollowRule>("range-follow", wallet)
  ).filter(ours);
  // A notice an earlier cycle could not hand over: sent now, while the
  // follower is still that pause; otherwise there is nothing left to say.
  for (const rule of followers.filter((r) => r.stuckNoticePending))
    try {
      if (
        rule.state === "paused" &&
        !rule.endedAt &&
        rule.message === MANUAL_PAUSE_STUCK
      )
        await tell(rule);
      else await sent(rule.id);
    } catch (error) {
      logSwallowed("manual-automation-pause:tellStuckFollowers", error);
      /* next cycle */
    }
  const candidates = followers.filter(stuck);
  if (!candidates.length) return told;
  const plans = await d.list<ManualPause>(MANUAL_PAUSE_KIND, wallet);
  for (const candidate of candidates) {
    try {
      if (plans.some((saved) => saved.position === candidate.position))
        continue;
      const exit = await d.get<PositionExitRule>(
        "position-exit",
        positionExitId(network, wallet, candidate.position),
        wallet,
      );
      if (
        exit &&
        !exit.endedAt &&
        (exit.state === "exiting" || exit.pendingOperation || exit.followPause)
      )
        continue;
      const closed = (
        await d.positionOperations(wallet, [candidate.position])
      ).some(
        (op) =>
          op.input.action === "close" &&
          op.input.position === candidate.position &&
          !op.cancelledAt &&
          (op.status === "completed" ||
            op.steps.some((step) => step.status === "confirmed")),
      );
      if (closed) continue;
      // Read again: only the exact record judged above is rewritten.
      const current = await d.get<RangeFollowRule>(
        "range-follow",
        candidate.id,
        wallet,
      );
      const marked: RangeFollowRule | null = stuck(current)
        ? {
            ...current,
            message: MANUAL_PAUSE_STUCK,
            stuckNoticePending: true,
            updatedAt: new Date(d.now()).toISOString(),
          }
        : null;
      if (
        !current ||
        !marked ||
        !same(current, candidate) ||
        !(await d.replace("range-follow", current.id, wallet, current, marked))
      )
        continue;
      await tell(marked);
    } catch (error) {
      // A read or store failure: looked at again at the next cycle.
      console.error(
        "[automations] Acompanhar pausado sem registro:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return told;
}

const retries = new Map<string, { at: number; delay: number }>();
function waiting(id: string, d: Dependencies) {
  const retry = retries.get(id);
  return !!retry && d.now() < retry.at;
}
function backoff(id: string, d: Dependencies) {
  const delay = Math.min(
    RETRY_MAX_MS,
    (retries.get(id)?.delay ?? RETRY_MS / 2) * 2,
  );
  retries.set(id, { at: d.now() + delay, delay });
  while (retries.size > 500) retries.delete(retries.keys().next().value!);
}

async function resolve(
  saved: ManualPause,
  op: Operation | null,
  d: Dependencies,
  proof: "proven" | "deferred" | "check" = "check",
) {
  const proven = proof === "proven";
  if (!op) return restore(saved, d, null);
  // A requote/slippage retry retires the plan for a replacement that
  // carries its pause.
  const successor = [
    op.details.slippageRetryId,
    op.details.requotedOperation,
    op.details.reshapeRequotedOperation,
  ].find((id): id is string => typeof id === "string");
  if (op.cancelledAt && successor) {
    await d.put(MANUAL_PAUSE_KIND, successor, saved.wallet, {
      ...saved,
      operationId: successor,
    });
    await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
    return;
  }
  if (op.status === "completed") {
    // A close keeps its terminal flow (the rules end with the position).
    if (op.input.action === "close")
      return d.remove(
        MANUAL_PAUSE_KIND,
        saved.operationId,
        saved.wallet,
        saved,
      );
    if (!op.verified) return;
    return resume(saved, op, d);
  }
  // A reshape in blocks holds the TP/SL and follower only while its blocks
  // are being sent (reshape-episode.ts). Stopped or cancelled after a block
  // of it moved, the position is the same one in the same range and what of
  // it is in the wallet counts as a withdrawal in the PnL: they watch again
  // at once, the follower from the position as it is now, as after a
  // reshape that completed. Stopped before anything of it moved (no block
  // landed or out, nothing of it in the wallet), nothing of it can land (a
  // block is linked before it is signed): they come back as they were,
  // proof or not. Its Retomar pauses them again (vault-commands).
  const episode = op.reshapeEpisode;
  if (episode && (op.cancelledAt || episode.state === "paused")) {
    if (reshapeEpisodeTouched(op) || episodeHasTransit(episode))
      return resume(saved, op, d);
    if (!op.cancelledAt) return restore(saved, d, op);
  }
  // A reshape in blocks landed when a block of it did (its plan holds no
  // transaction of its own).
  const landed =
    op.steps.some((step) => step.status === "confirmed") ||
    (op.reshapeEpisode?.landed ?? 0) > 0;
  // A failure the caller proved idle: nothing landed, nothing can.
  if (proven && op.status === "failed" && !landed) return restore(saved, d, op);
  if (op.cancelledAt || op.status === "cancelled") {
    // The claim of "taxas ao sair por cima" that ended incomplete: a claim
    // never changes the liquidity, so the follower watches again with its
    // baseline, once none of its signatures can still land.
    // (Only a claim: a step of the TP em escada withdraws liquidity.) The
    // deposit that reinvests fees too: it only puts fees back into the
    // same range, and its rule tells what did not enter.
    if (landed && fromFeesRule(op)) {
      if (proof === "deferred" || waiting(saved.operationId, d)) return;
      if (!proven)
        try {
          await d.resolve(op);
        } catch (error) {
          backoff(saved.operationId, d);
          if (error instanceof PositionExitResolutionPending) return;
          throw error;
        }
      return resume(saved, op, d);
    }
    if (landed) return keep(saved, "operação manual parcial", d);
    if (proven || !operationEverSigned(op)) return restore(saved, d, op);
    // Signed and cancelled: restore once no signature can still land.
    if (proof === "deferred" || waiting(saved.operationId, d)) return;
    try {
      await d.resolve(op);
    } catch (error) {
      backoff(saved.operationId, d);
      if (error instanceof PositionExitResolutionPending) return;
      throw error;
    }
    return restore(saved, d, op);
  }
  const abandoned = (current: Operation) =>
    !current.cancelledAt &&
    ["review", "failed"].includes(current.status) &&
    !current.steps.some((step) => step.status === "confirmed") &&
    !operationInFlight(current) &&
    // A reshape in blocks stopped after something of it moved: the owner
    // ends it (Retomar o resto, Cancelar), never an expiry.
    !reshapeEpisodeOpen(current) &&
    Date.parse(current.expiresAt) + MANUAL_REVIEW_GRACE_MS < d.now();
  if (abandoned(op)) {
    // Re-checked on the record the cancel replaces: a review refreshed or
    // executed meanwhile (new expiry, first signature) is left alone.
    const cancelled = await d.cancel(op.id, op.wallet, abandoned);
    if (!cancelled.cancelledAt) return;
    // The cancel path releases it; repeat for a cancel without that hook.
    const left = await d.get<ManualPause>(
      MANUAL_PAUSE_KIND,
      saved.operationId,
      saved.wallet,
    );
    if (left) await resolve(left, cancelled, d);
  }
}
/** The TP/SL of the position has an exit under way (it is exiting, or an
 * exit of it is still linked: failed and paused, say). A follower paused
 * around the claim of "taxas ao sair por cima" is not given back meanwhile:
 * it would watch, and could move the range, in the middle of the exit. The
 * record stays and is settled once the TP/SL is watching again.
 *
 * Only the automation's claim, or its deposit that reinvests one: the
 * operations a trigger cancels and exits beside (position-exit conflict,
 * `fromFeesRule`); a plan of the owner settles as
 * it always did. Not an archived rule (`endedAt`): its position is closed
 * and nothing is exiting. And not a trigger that is merely being confirmed:
 * the TP/SL takes that pause over itself (range-follow
 * pauseForPositionExit) and, when no exit comes of it, hands the follower
 * and this record back (position-exit restoreFollow). */
/** The claim of "taxas ao sair por cima" / "coletar na faixa", or the
 * deposit that reinvests one: the operations of that automation a trigger
 * cancels and exits beside (position-exit-settle). */
const fromFeesRule = (op: Operation) =>
  (isFeesAboveClaim(op) && op.input.action === "claim") ||
  isFeesReinvestDeposit(op);
export async function exitHoldsFollower(
  saved: ManualPause,
  op: Operation | null | undefined,
  d: Pick<Dependencies, "get">,
) {
  if (!saved.follow || !op || !fromFeesRule(op)) return false;
  const rule = await d.get<PositionExitRule>(
    "position-exit",
    positionExitId(saved.network, saved.wallet, saved.position),
    saved.wallet,
  );
  return (
    !!rule &&
    !rule.endedAt &&
    (rule.state === "exiting" || !!rule.pendingOperation)
  );
}
async function restore(
  saved: ManualPause,
  d: Dependencies,
  op?: Operation | null,
) {
  if (await exitHoldsFollower(saved, op, d)) return;
  if (saved.follow?.changedBy && waiting(saved.operationId, d)) return;
  const at = new Date(d.now()).toISOString();
  if (saved.exit) {
    const current = await d.get<PositionExitRule>(
      "position-exit",
      saved.exit.paused.id,
      saved.wallet,
    );
    if (same(current, saved.exit.paused))
      await d.replace(
        "position-exit",
        saved.exit.paused.id,
        saved.wallet,
        current,
        {
          ...saved.exit.before,
          // The rule was paused in between: a follower pause its trigger
          // still had to give back ended with that (position-exit).
          followPause: undefined,
          updatedAt: at,
        },
      );
  }
  if (saved.follow?.changedBy) {
    // An earlier plan changed the position: its baseline is the chain now.
    if (!(await followAgain(saved, saved.follow.changedBy, d))) return;
  } else if (saved.follow) {
    const current = await d.get<RangeFollowRule>(
      "range-follow",
      saved.follow.paused.id,
      saved.wallet,
    );
    if (same(current, saved.follow.paused))
      await d.replace(
        "range-follow",
        saved.follow.paused.id,
        saved.wallet,
        current,
        {
          ...saved.follow.before,
          updatedAt: at,
        },
      );
  }
  await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
}
/** `current` is the manual-operation pause written over `before` and
 * nothing else: what a pause changes (state, message, stamp, and the marks
 * it drops) aside, the same record. An owner's pause, or any write since,
 * is not. */
function pausedFrom<T extends PositionExitRule | RangeFollowRule>(
  before: T,
  current: T | null,
  message: string,
) {
  if (
    !current ||
    current.state !== "paused" ||
    current.message !== message ||
    current.pendingOperation
  )
    return false;
  const bare = (rule: T) => {
    const {
      state: _state,
      message: _message,
      updatedAt: _updatedAt,
      followPause: _followPause,
      pausedBy: _pausedBy,
      pauseKind: _pauseKind,
      ...rest
    } = rule as T & {
      followPause?: unknown;
      pausedBy?: unknown;
      pauseKind?: unknown;
    };
    // An Auto Grid's pause also stamps when it stopped watching
    // (grid.pausedAt): part of the pause, not a change of the rule.
    const grid = (rest as { grid?: { pausedAt?: string } }).grid;
    if (grid) {
      const { pausedAt: _pausedAt, ...kept } = grid;
      return { ...rest, grid: kept };
    }
    return rest;
  };
  return same(bare(current), bare(before));
}
/** A plan whose build no process owns any more left its provisional record
 * (the process died while building it): each rule still showing the pause
 * it wrote goes back to what it was, unless the plan's own record holds
 * that pause (written right before the process died). Any other change
 * since (the owner's pause, an edit) is kept. */
async function restoreProvisional(
  saved: ManualPause,
  records: ManualPause[],
  d: Dependencies,
) {
  const at = new Date(d.now()).toISOString();
  // A plan's record, or a build running here. Not another record left like
  // this one (two builds that died over the same pause): each would leave
  // it to the other.
  const held = (kind: "exit" | "follow", paused: unknown) =>
    records.some(
      (other) =>
        other.operationId !== saved.operationId &&
        (!other.provisional || building().has(other.operationId)) &&
        other.position === saved.position &&
        other.network === saved.network &&
        same(other[kind]?.paused, paused),
    );
  const exit = saved.exit?.before ?? saved.pending?.exit;
  if (exit) {
    const current = await d.get<PositionExitRule>(
      "position-exit",
      exit.id,
      saved.wallet,
    );
    if (
      (saved.exit
        ? same(current, saved.exit.paused)
        : pausedFrom(exit, current, EXIT_PAUSED_FOR_MANUAL)) &&
      !held("exit", current)
    )
      await d.replace("position-exit", exit.id, saved.wallet, current, {
        ...exit,
        followPause: undefined,
        updatedAt: at,
      });
  }
  const follow = saved.follow?.before ?? saved.pending?.follow;
  if (follow) {
    const current = await d.get<RangeFollowRule>(
      "range-follow",
      follow.id,
      saved.wallet,
    );
    if (
      (saved.follow
        ? same(current, saved.follow.paused)
        : pausedFrom(follow, current, MANUAL_PAUSE_MESSAGE)) &&
      !held("follow", current)
    )
      await d.replace("range-follow", follow.id, saved.wallet, current, {
        ...follow,
        updatedAt: at,
      });
  }
  await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
}
/** The operation completed and the position stays open: watch again. The
 * services supervisor attaches the jobs on its next cycle. */
async function resume(saved: ManualPause, op: Operation, d: Dependencies) {
  if (await exitHoldsFollower(saved, op, d)) return;
  if (waiting(saved.operationId, d)) return;
  if (saved.exit) {
    const current = await d.get<PositionExitRule>(
      "position-exit",
      saved.exit.paused.id,
      saved.wallet,
    );
    const arming = saved.exit.before.state === "arming";
    if (same(current, saved.exit.paused))
      await d.replace(
        "position-exit",
        saved.exit.paused.id,
        saved.wallet,
        current,
        {
          ...current!,
          state: arming ? "arming" : "watching",
          pauseKind: undefined,
          message: arming
            ? "Aguardando confirmação do depósito inicial."
            : "Monitorando o PnL da posição para TP/SL.",
          updatedAt: new Date(d.now()).toISOString(),
        },
      );
  }
  // A claim keeps the baseline, unless an earlier plan already changed it.
  const action =
    saved.follow?.changedBy && op.input.action === "claim"
      ? saved.follow.changedBy
      : op.input.action;
  if (saved.follow && !(await followAgain(saved, action, d))) return;
  await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
}
/** The follower watches again, re-baselined from the chain unless `action`
 * kept the liquidity (resumeFollowerAfterManualOperation). False when it
 * stays paused (the owner is told). A read failure throws: retried later
 * with backoff; the TP/SL part was already applied. */
async function followAgain(
  saved: ManualPause,
  action: Operation["input"]["action"],
  d: Dependencies,
) {
  let result: Awaited<ReturnType<Dependencies["resumeFollow"]>>;
  try {
    result = await d.resumeFollow(saved.follow!.paused, action);
  } catch (error) {
    backoff(saved.operationId, d);
    throw error;
  }
  if (result.state !== "kept") return true;
  await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
  warn(saved, ["follow"], result.reason, d);
  await markKept(saved.follow!.paused, d);
  return false;
}
/** Something landed that the automation cannot simply continue from. */
async function keep(saved: ManualPause, reason: string, d: Dependencies) {
  const kinds: ("exit" | "follow")[] = [];
  if (
    saved.exit &&
    same(
      await d.get("position-exit", saved.exit.paused.id, saved.wallet),
      saved.exit.paused,
    )
  )
    kinds.push("exit");
  if (
    saved.follow &&
    same(
      await d.get("range-follow", saved.follow.paused.id, saved.wallet),
      saved.follow.paused,
    )
  )
    kinds.push("follow");
  await d.remove(MANUAL_PAUSE_KIND, saved.operationId, saved.wallet, saved);
  if (kinds.length) warn(saved, kinds, reason, d);
  if (kinds.includes("follow")) await markKept(saved.follow!.paused, d);
}
function warn(
  saved: ManualPause,
  kinds: ("exit" | "follow")[],
  reason: string,
  d: Dependencies,
) {
  const subject =
    kinds.length === 2
      ? "TP/SL e Acompanhar continuam pausados"
      : kinds[0] === "exit"
        ? "TP/SL continua pausado"
        : "Acompanhar continua pausado";
  try {
    d.notify({
      type: "automation-paused",
      level: "warning",
      wallet: saved.wallet,
      pool: saved.pool,
      position: saved.position,
      title: `${subject}: ${reason.replace(/\.$/, "")}`.slice(0, 160),
      subject: `${saved.position}:${saved.operationId}`,
    });
  } catch (error) {
    logSwallowed("manual-automation-pause:warn", error);
    /* best effort */
  }
}
