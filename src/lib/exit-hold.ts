import { KILL_SWITCH_RULE_MESSAGE } from "./automation-safety";
import {
  EXIT_PAUSED_BY_OWNER,
  EXIT_PAUSED_FOR_MANUAL,
} from "./position-exit-policy";
import type {
  Operation,
  PositionExitPauseKind,
  PositionExitRule,
} from "./types";

/** Who had the last word on the sale of a TP/SL exit (`Operation.exitHold`).
 *
 * The rule cannot say it: it is archived with the closed position, purged
 * after a week, cleared or removed, while the rest of its sale may wait in
 * the wallet for much longer. So the owner's decision is written on the
 * operation, when he takes it, and read from there by the automatic resume
 * (zap-out-auto-resume.ts) and by the broadcast lock
 * (position-exit-access.ts), with or without a rule. */

/** What a rule says when the OWNER paused it, switched it off, or his global
 * pause stopped it (after that pause each rule is resumed by the owner; an
 * automatic trip never pauses a TP/SL: automation-safety). */
export const isOwnerExitPause = (message: string | undefined) =>
  !!message &&
  (message === EXIT_PAUSED_BY_OWNER ||
    message === EXIT_PAUSED_FOR_MANUAL ||
    message === KILL_SWITCH_RULE_MESSAGE ||
    /TP\/SL desativado/.test(message));

/** The kind a pause gets when its writer does not say: the owner's by its
 * message (above), otherwise one to review. */
export const exitPauseKindOf = (
  message: string | undefined,
): PositionExitPauseKind => (isOwnerExitPause(message) ? "owner" : "review");

/** Whether a rule's pause is the owner's: the kind written with it, or (a
 * pause an older release wrote, or an archived rule's) its message. */
export const exitPausedByOwner = (
  rule: Pick<PositionExitRule, "pauseKind" | "message">,
) =>
  rule.pauseKind ? rule.pauseKind === "owner" : isOwnerExitPause(rule.message);

export const exitHeldByOwner = (op: Pick<Operation, "exitHold">) =>
  op.exitHold?.owner === true;

/** Whose pause the rest of an exit is under once its rule is gone (archived
 * or absent). `system` needs a positive proof: the mark on the operation
 * saying so (the system paused it, or the owner resumed it), or, for an
 * exit older than the mark, what its rule said when it was archived. With
 * neither (a rule archived before `messageBeforeEnd` existed, purged,
 * cleared or removed) nobody knows: it waits for the owner. */
export function exitSaleStanding(
  op: Pick<Operation, "exitHold">,
  rule:
    | Pick<PositionExitRule, "endedAt" | "messageBeforeEnd" | "pauseKind">
    | null
    | undefined,
): "owner" | "system" | "unknown" {
  if (op.exitHold) return op.exitHold.owner ? "owner" : "system";
  if (!rule?.endedAt || rule.messageBeforeEnd === undefined) return "unknown";
  return exitPausedByOwner({
    pauseKind: rule.pauseKind,
    message: rule.messageBeforeEnd,
  })
    ? "owner"
    : "system";
}

type HoldStore = {
  get: <T>(kind: string, id: string, wallet?: string) => Promise<T | null>;
  replace: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
    after: T,
  ) => Promise<boolean>;
};
/** Writes the mark on the operation (compare-and-swap, retried: a job may
 * be writing its progress). `byOwner`: the owner himself is acting (a
 * pause, a resume): only that replaces a hold of his. `onlyIfAbsent`: an
 * inference (what an archived rule said), never over a mark already there.
 * Returns the operation as stored, null when it does not exist. Throws when
 * it could not be written. */
export async function markExitHold(
  store: HoldStore,
  id: string,
  wallet: string,
  hold: { owner: boolean; reason: string },
  options: { byOwner?: boolean; onlyIfAbsent?: boolean; now?: number } = {},
) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const op = await store.get<Operation>("operation", id, wallet);
    if (!op) return null;
    const current = op.exitHold;
    const reason = hold.reason.slice(0, 300);
    if (
      (current && options.onlyIfAbsent) ||
      // A pause of the system's never lifts the owner's.
      (current?.owner && !hold.owner && !options.byOwner) ||
      (current?.owner === hold.owner && current.reason === reason)
    )
      return op;
    const after: Operation = {
      ...op,
      exitHold: {
        owner: hold.owner,
        reason,
        at: new Date(options.now ?? Date.now()).toISOString(),
      },
    };
    if (await store.replace("operation", id, wallet, op, after)) return after;
  }
  throw new Error(
    "A operação mudou enquanto a decisão sobre a venda era gravada. Atualize e tente novamente.",
  );
}
