import { releaseOpeningKeptToken } from "./auto-grid-guard";
import { FEES_ABOVE_KIND } from "./fees-above";
import { feesAboveId } from "./fees-above-policy";
import { network } from "./meteora";
import { nothingSigned, openingNotDeposited } from "./opening-reanchor";
import { openingRunning } from "./opening-runs";
import { recoveryJobActive } from "./operation-state";
import { detachPositionExit } from "./position-exit";
import { positionExitId } from "./position-exit-access";
import { detachRangeFollower } from "./range-follow";
import { appendAudit, get, operationsForPositions, removeExact } from "./store";
import type {
  FeesAboveRule,
  Operation,
  PositionExitRule,
  RangeFollowRule,
} from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The automations armed with an opening whose position was never created.
 *
 * The follower, the TP/SL and "taxas ao sair por cima" asked for in the
 * review are armed before the first broadcast, on the position account the
 * plan reserved. When that opening is closed with nothing of it on chain
 * (refused by the price and planned again, or given up), those records
 * point at an address that never existed: they are removed, not paused (a
 * pause reads "pausado por você", and the owner paused nothing). The
 * opening planned again arms its own, on its own position.
 *
 * Only what this very opening armed and nothing else has touched since: a
 * record that changed is left as it is (`false`), for the caller to deal
 * with as before. Nothing is signed or sent here.
 *
 * An Auto Grid opening also put its token on the 🔒 list before
 * its first send: on each of these ways out, once it removed the opening's
 * follower itself, the token leaves the list again if this opening is the
 * one that added it and no live Auto Grid holds it
 * (auto-grid-guard.ts releaseOpeningKeptToken). A follower that is already
 * gone was removed by another way out (which decided) or ended by its owner
 * (endAutoGrid: his end decides for the token). */

/** Nothing of this opening can exist on chain, and it is closed: never
 * signed, or its first step (the one that creates the position) failed for
 * good with no other step sent. */
export const openingNeverCreated = (op: Operation) =>
  op.input.action === "open" &&
  !!op.input.position &&
  !!op.cancelledAt &&
  !op.previousAttempts?.length &&
  (nothingSigned(op) ||
    openingNotDeposited({ ...op, cancelledAt: undefined, status: "failed" }));

/** "Taxas ao sair por cima" armed by this opening before the rule recorded
 * who armed it (`openingOperation`): the same proof, read from what is left.
 *
 * A rule exists for an address only because an opening reserved that address
 * and asked for the rule, or because the owner switched it on the card of a
 * position, and a card needs the position on chain. This address was never
 * created (the caller proved it) and `sole` says no other operation of the
 * wallet ever named it, so no card of it ever existed: the rule is this
 * opening's. And it is as it was armed: on, at rest, with no trace of
 * anything it did or was told, and not older than the plan. */
export const legacyOpeningFeesAbove = (
  op: Operation,
  rule: FeesAboveRule,
  /** Every operation of the wallet that names this address is `op`. */
  sole: boolean,
) =>
  sole &&
  op.input.feesAbove === true &&
  rule.openingOperation === undefined &&
  rule.position === op.input.position &&
  rule.pool === op.input.pool &&
  rule.network === op.network &&
  rule.enabled === true &&
  rule.state === "watching" &&
  !rule.pendingOperation &&
  !rule.saleOperation &&
  !rule.collecting &&
  !rule.waitSince &&
  !rule.feesSeen &&
  !rule.collectedAt &&
  !rule.failures &&
  !rule.keepListUnreadable &&
  !rule.last &&
  !rule.endedAt &&
  Number.isFinite(Date.parse(op.createdAt)) &&
  Date.parse(rule.movesSince) >= Date.parse(op.createdAt);

/** The token this opening put on the 🔒 list, out of it while `proof`
 * holds. A failure is logged and leaves the token kept (never sold). */
const releaseKept = (
  id: string,
  wallet: string,
  proof: (op: Operation) => boolean,
) =>
  releaseOpeningKeptToken(id, wallet, proof).catch(
    (error) => (logSwallowed("opening-discard:releaseKept", error), undefined),
  );

type Discarded = {
  /** Gone (removed now, or there was none): nothing is left to pause. */
  follow: boolean;
  tpsl: boolean;
  feesAbove: boolean;
};
const ATTEMPTS = 4;

async function discard<T>(
  kind: string,
  id: string,
  wallet: string,
  detach: () => void,
  /** This opening's own record, untouched since it was armed. */
  own: (rule: T) => boolean,
) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const rule = await get<T>(kind, id, wallet);
    if (!rule) return "none" as const;
    if (!own(rule)) return "kept" as const;
    // Its job first: a tick in flight then finds no record to write.
    detach();
    if (await removeExact(kind, id, wallet, rule)) return "removed" as const;
  }
  return "kept" as const;
}

/** The follower an opening armed before its first broadcast
 * (vault-commands.ts), removed when that execution stopped with nothing
 * signed: nothing of it can land, and executing the same review again arms
 * it again. Only this opening's own record, untouched since it was armed;
 * the operation is read again here. */
export async function discardUnsignedOpeningFollower(
  id: string,
  wallet: string,
) {
  const op = await get<Operation>("operation", id, wallet);
  if (
    !op ||
    op.input.action !== "open" ||
    !op.input.followRange ||
    !op.input.position ||
    !nothingSigned(op)
  )
    return false;
  const key = `${wallet}:${op.input.position}`;
  const found = await discard<RangeFollowRule>(
    "range-follow",
    key,
    wallet,
    () => detachRangeFollower(key),
    (rule) =>
      rule.openingOperation === op.id &&
      rule.state === "arming" &&
      !rule.pendingOperation &&
      !rule.endedAt &&
      !rule.moves &&
      rule.amountY === "0",
  );
  // Only once it removed the follower: one that stays (it changed) still
  // holds the token, and the way out that removes it later decides; one
  // already gone was another way out's or its owner's to decide. An
  // execution of it started here meanwhile keeps it too.
  if (found === "removed")
    await releaseKept(
      op.id,
      wallet,
      (current) => nothingSigned(current) && !openingRunning(current.id),
    );
  return found === "removed";
}

/** An opening that will never be sent: nothing of it (nor of an earlier
 * attempt) was ever signed or sent, and it was cancelled, or its review
 * expired with no execution of it running in this process. That is what a
 * process stopping without an error leaves (an engine stop, a crash or a
 * reload while the Auto Grid's token was kept, the batch prepared or
 * simulated): the follower armed before its send would wait for it for
 * ever. Any signature, of any attempt, and it is not this; nor a plan any
 * step of which went further than "ready" (refused, confirmed); nor one
 * whose recovery is running, or has a job here: the start after a restart
 * may be resuming it right now (recovery-restart.ts), and renewing it is
 * signing it again. */
export const openingAbandoned = (
  op: Operation,
  now = Date.now(),
  active: (id: string) => boolean = recoveryJobActive,
) =>
  op.input.action === "open" &&
  op.recovery?.state !== "running" &&
  !active(op.id) &&
  op.steps.length > 0 &&
  op.steps.every((step) => step.status === "ready") &&
  nothingSigned(op) &&
  (!!op.cancelledAt ||
    (Date.parse(op.expiresAt) < now && !openingRunning(op.id)));

/** The follower armed with an opening that was abandoned (openingAbandoned)
 * is removed, as after an execution that stopped with nothing signed: only
 * this opening's own record, untouched since it was armed, and only while no
 * execution of it started here meanwhile. Executing the same review again
 * arms it again. The operation is read again here. */
export async function discardAbandonedOpeningFollower(
  id: string,
  wallet: string,
) {
  const op = await get<Operation>("operation", id, wallet);
  if (
    !op ||
    !op.input.followRange ||
    !op.input.position ||
    !openingAbandoned(op)
  )
    return false;
  const key = `${wallet}:${op.input.position}`;
  const removed =
    (await discard<RangeFollowRule>(
      "range-follow",
      key,
      wallet,
      () => detachRangeFollower(key),
      (rule) =>
        rule.openingOperation === op.id &&
        rule.state === "arming" &&
        !rule.pendingOperation &&
        !rule.endedAt &&
        !rule.moves &&
        rule.amountY === "0" &&
        !openingRunning(op.id) &&
        !recoveryJobActive(op.id),
    )) === "removed";
  if (removed) {
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      operation: op.id,
      position: op.input.position,
      message: op.cancelledAt
        ? "Abertura cancelada sem nada assinado: acompanhamento armado com ela removido."
        : "Abertura não enviada e revisão expirada: acompanhamento armado com ela removido.",
      data: { grid: !!op.input.autoGrid },
    }).catch(() => undefined);
    // Only once its follower is gone: kept, an execution of it may be
    // starting, and its tick asks again.
    await releaseKept(
      op.id,
      wallet,
      (current) => openingAbandoned(current) && !openingRunning(current.id),
    );
  }
  return removed;
}

/** Remove them. The operation is read again here: the caller's copy is not
 * the proof. */
export async function discardOpeningRules(
  id: string,
  wallet: string,
): Promise<Discarded> {
  const kept: Discarded = { follow: false, tpsl: false, feesAbove: false };
  const op = await get<Operation>("operation", id, wallet);
  if (!op || !openingNeverCreated(op)) return kept;
  const position = op.input.position!;
  // Read only for the opening that asked for the rule. Unreadable: not
  // proven, and a rule without its opening on record stays.
  const sole = op.input.feesAbove
    ? await operationsForPositions(wallet, [position])
        .then(
          (named) =>
            named.some((other) => other.id === op.id) &&
            named.every((other) => other.id === op.id),
        )
        .catch(
          (error) => (
            logSwallowed("opening-discard:discardOpeningRules", error),
            false
          ),
        )
    : false;
  const found = {
    follow: await discard<RangeFollowRule>(
      "range-follow",
      `${wallet}:${position}`,
      wallet,
      () => detachRangeFollower(`${wallet}:${position}`),
      (rule) =>
        rule.openingOperation === op.id &&
        !rule.pendingOperation &&
        !rule.endedAt &&
        !rule.moves &&
        rule.amountY === "0" &&
        ["arming", "paused"].includes(rule.state),
    ),
    tpsl: await discard<PositionExitRule>(
      "position-exit",
      positionExitId(network, wallet, position),
      wallet,
      () => detachPositionExit(positionExitId(network, wallet, position)),
      (rule) =>
        rule.openingOperation === op.id &&
        !rule.pendingOperation &&
        !rule.trigger &&
        !rule.endedAt &&
        ["arming", "paused", "disabled"].includes(rule.state),
    ),
    feesAbove: await discard<FeesAboveRule>(
      FEES_ABOVE_KIND,
      feesAboveId(wallet, position),
      wallet,
      () => undefined,
      (rule) =>
        (rule.openingOperation === op.id &&
          rule.state === "watching" &&
          !rule.pendingOperation &&
          !rule.saleOperation) ||
        legacyOpeningFeesAbove(op, rule, sole),
    ),
  };
  if (Object.values(found).includes("removed"))
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      operation: op.id,
      position,
      message:
        "Abertura não criou a posição: automações pedidas com ela removidas.",
      data: { ...found },
    }).catch(() => undefined);
  // Only once it removed the follower: kept (it changed), it still holds
  // the token and is paused instead (telegram-bot.ts), and its end decides;
  // already gone, another way out or its owner decided.
  if (found.follow === "removed")
    await releaseKept(
      op.id,
      wallet,
      (current) => openingNeverCreated(current) && !openingRunning(current.id),
    );
  return {
    follow: found.follow !== "kept",
    tpsl: found.tpsl !== "kept",
    feesAbove: found.feesAbove !== "kept",
  };
}
