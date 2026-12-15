import type { ManualPause } from "./manual-automation-pause";
import { EXIT_FOLLOW_PAUSE_KEPT, isExitFollowPause } from "./range-follow";
import { AutomationPausedError } from "./automation-safety";
import { logSwallowed } from "./diagnostic-log";
import type { PositionExitRule, RangeFollowRule } from "./types";
import type { FollowPause, Job } from "./position-exit-types";
import {
  MANUAL_PAUSE_KIND,
  FOLLOW_PAUSE_MAX_AGE_MS,
} from "./position-exit-texts";
import { sameRecord } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** The follower a TP/SL trigger paused (position-exit.ts): whose pause it
 * took over, giving it back when no exit came of the trigger, taking up the
 * rule's record of it after a restart, and telling the owner it stayed
 * paused. */

export function createExitFollow(service: ExitService) {
  const { d, stamp, emit, update } = service;
  /** The record of the operation whose pause of the follower the trigger
   * has just taken over, read before its settlement drops it. */
  async function followPauseOwner(
    before: RangeFollowRule | null,
    paused: RangeFollowRule | null,
  ) {
    if (before?.state !== "paused" || !paused || sameRecord(before, paused))
      return undefined;
    try {
      return (await d.list<ManualPause>(MANUAL_PAUSE_KIND, before.wallet)).find(
        (saved) =>
          saved.position === before.position &&
          !!saved.follow &&
          sameRecord(saved.follow.paused, before),
      );
    } catch (error) {
      logSwallowed("position-exit:followPauseOwner", error);
      return undefined;
    }
  }
  /** No exit came of the trigger: the follower it paused goes back to what
   * it would be without it, only while the rule is still exactly the pause
   * the trigger wrote, and never with an exit committed.
   * - It was watching with nothing pending: watching again (the services
   *   cycle attaches its job). It is the paused record with its state and
   *   message put back, never the record read before the pause: what the
   *   follower wrote in between is kept.
   * - It was already paused for an operation (a review, the claim of
   *   "taxas ao sair por cima"): that pause again, byte for byte, with the
   *   operation's record, so its settlement gives the follower back as it
   *   always did (manual-automation-pause).
   * - Neither is possible: it stays paused and, with `warn`, the owner is
   *   told, once.
   * The pause is the job's memory and, for a restart between the trigger
   * and this, the rule's own record of it (syncFollowPause). */
  async function restoreFollow(
    rule: PositionExitRule,
    job: Job,
    pause: FollowPause,
    warn = true,
  ) {
    const { before, paused, owner } = pause;
    const done = (restored: boolean) => {
      if (job.followPause === pause) job.followPause = undefined;
      return restored;
    };
    // The trigger wrote nothing: no follower, or a pause that is not its own.
    if (!before || paused?.state !== "paused" || sameRecord(before, paused))
      return done(false);
    // This job knows the pause and deals with it here: it is not also
    // looked for as one left with no record (tellKeptFollower).
    job.followKeptChecked = true;
    let reason: string;
    // What is true of the position and its TP/SL when the notice is sent.
    let standing = "A posição continua aberta e o TP/SL voltou a observar.";
    try {
      // Judged at the moment of giving back, on what is stored now, never
      // on the record alone: a pause of the rule drops that record, but the
      // global pause only does so by pausing the rule, and a rule it failed
      // to pause (automation-safety pauseRules only logs it) still carries
      // one. Under the global pause, or with the TP/SL no longer watching
      // (the owner paused or switched it off, an exit is linked), nothing
      // is handed back: the follower stays paused and the owner is told.
      let held: "kill-switch" | "rule-paused" | undefined;
      try {
        await d.allowed?.(rule.wallet);
        // An automatic trip leaves the TP/SL armed, never the follower.
        if (await d.followHeld?.(rule.wallet)) held = "kill-switch";
      } catch (error) {
        if (!(error instanceof AutomationPausedError)) throw error;
        held = "kill-switch";
      }
      const current = held
        ? null
        : await d.get<PositionExitRule>("position-exit", rule.id, rule.wallet);
      if (
        !held &&
        (current?.state !== "watching" ||
          current.endedAt ||
          current.pendingOperation)
      )
        held = "rule-paused";
      if (held) {
        standing =
          held === "kill-switch"
            ? "A posição continua aberta e a pausa global das automações está ativa."
            : "A posição continua aberta e o TP/SL não está observando (pausado, desligado ou com uma saída vinculada).";
        const told = await tellFollowKept(current ?? rule, held);
        // Undefined: the follower could not be read or written; kept, and
        // judged again at the next evaluation that sees no trigger.
        if (told === undefined) return false;
        if (told) return done(false);
        // Not told there (a move of its own was in flight when the trigger
        // paused it): said below, while it is still exactly that pause.
        reason =
          held === "kill-switch"
            ? "a pausa global das automações está ativa"
            : "o TP/SL foi pausado ou desligado";
      } else if (before.pendingOperation || paused.pendingOperation)
        reason = "ele tinha uma movimentação em andamento";
      else if (before.state === "watching")
        return done(
          await d.replace("range-follow", before.id, before.wallet, paused, {
            ...paused,
            state: before.state,
            message: before.message,
            pausedBy: before.pausedBy,
            updatedAt: stamp(),
          }),
        );
      else if (before.state === "paused" && owner?.follow) {
        if (
          !(await d.replace(
            "range-follow",
            before.id,
            before.wallet,
            paused,
            before,
          ))
        )
          return done(false);
        // Its settlement may have dropped the record meanwhile (the
        // follower was not its pause then): written back, follower part
        // only, so the next services cycle settles it.
        if (
          !(await d.get<ManualPause>(
            MANUAL_PAUSE_KIND,
            owner.operationId,
            owner.wallet,
          ))
        ) {
          const saved = structuredClone(owner);
          delete saved.exit;
          await d.create(
            MANUAL_PAUSE_KIND,
            owner.operationId,
            owner.wallet,
            saved,
          );
        }
        return done(true);
      } else
        reason =
          before.state === "paused"
            ? "a operação que já o pausava não tem mais registro"
            : "ele estava no meio de uma movimentação";
      // Someone changed it since (the owner, an operation): theirs now.
      if (
        !sameRecord(
          await d.get<RangeFollowRule>(
            "range-follow",
            before.id,
            before.wallet,
          ),
          paused,
        )
      )
        return done(false);
    } catch (error) {
      logSwallowed("position-exit:restoreFollow", error);
      // A store failure: kept, and tried again at the next evaluation that
      // sees no trigger.
      return false;
    }
    if (!warn) return false;
    emit({
      type: "automation-paused",
      level: "warning",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      title: "Acompanhar continua pausado: gatilho do TP/SL não confirmado",
      details: [
        `O gatilho do TP/SL pausou o acompanhamento desta posição e não virou saída. Não foi possível devolvê-lo ao que era: ${reason}.`,
        `${standing} O acompanhamento só volta quando você o religar.`,
      ],
      subject: `${rule.position}:follow-kept:${d.now()}`,
    });
    return done(false);
  }
  /** A follower pause to give back that this job does not know of: the
   * rule records it with the trigger (`rule.followPause`), because the
   * job's memory did not outlive a restart between the trigger and the next
   * reading, and the follower then stayed paused for good, in silence. A
   * new job takes the record up once; it is given back, or told, by the
   * first reading that shows no trigger, as always (restoreFollow, which
   * acts only while the follower is still exactly the pause the trigger
   * wrote, and never with an exit linked).
   *
   * The record is only for the reading right after the trigger. It does
   * not outlive a pause of the rule, an edit of it or an exit (`update`,
   * `pause`, `configure`), and one older than FOLLOW_PAUSE_MAX_AGE_MS is
   * not taken up: the follower then stays paused and the owner is told.
   * It is dropped once the job no longer holds it. */
  async function syncFollowPause(rule: PositionExitRule, job: Job) {
    if (job.followLoaded) {
      if (!rule.followPause || job.followPause) return rule;
      return (await update(rule, { followPause: undefined })) ?? rule;
    }
    job.followLoaded = true;
    const mark = rule.followPause;
    if (job.followPause || !mark) return rule;
    const at = Date.parse(mark.at || "");
    if (
      Number.isFinite(at) &&
      at <= d.now() &&
      d.now() - at <= FOLLOW_PAUSE_MAX_AGE_MS
    ) {
      job.followPause = {
        before: mark.before,
        paused: mark.paused,
        owner: mark.owner as ManualPause | undefined,
      };
      return rule;
    }
    const dropped = await update(rule, { followPause: undefined });
    if (dropped) {
      job.followKeptChecked = true;
      await tellFollowKept(dropped, "expired");
    }
    return dropped ?? rule;
  }
  /** A follower that still shows the trigger's own pause (range-follow
   * isExitFollowPause) and will not be given back: the owner is told, once
   * (the follower stops showing that pause), and how to switch it on again.
   * Nothing is resumed here. True when it was told. */
  async function tellFollowKept(
    rule: PositionExitRule,
    cause:
      | "no-record"
      | "rule-paused"
      | "rule-edited"
      | "expired"
      | "kill-switch",
  ) {
    try {
      const follower = await d.get<RangeFollowRule>(
        "range-follow",
        `${rule.wallet}:${rule.position}`,
        rule.wallet,
      );
      if (
        !follower ||
        !isExitFollowPause(follower) ||
        follower.pendingOperation ||
        !(await d.replace(
          "range-follow",
          follower.id,
          follower.wallet,
          follower,
          {
            ...follower,
            message: EXIT_FOLLOW_PAUSE_KEPT,
            pausedBy: undefined,
            updatedAt: stamp(),
          },
        ))
      )
        return false;
      const minutes = FOLLOW_PAUSE_MAX_AGE_MS / 60_000;
      emit({
        type: "automation-paused",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: "Acompanhar continua pausado pelo TP/SL",
        details: [
          {
            "no-record":
              "O acompanhamento desta posição foi pausado por um gatilho do TP/SL. O TP/SL voltou a observar, sem saída em andamento, e não há registro do que devolver (o engine reiniciou depois do gatilho, ou a saída foi interrompida): ele não foi religado sozinho.",
            "rule-paused":
              "Um gatilho do TP/SL pausou o acompanhamento desta posição e, antes de virar saída, o TP/SL foi pausado ou desligado. Uma automação que move fundos não volta sozinha depois disso: o acompanhamento não será religado quando o TP/SL voltar.",
            "rule-edited":
              "Um gatilho do TP/SL pausou o acompanhamento desta posição e, antes de virar saída, a regra do TP/SL foi alterada. O acompanhamento não foi religado sozinho.",
            "kill-switch":
              "Um gatilho do TP/SL pausou o acompanhamento desta posição e não virou saída, mas a pausa global das automações está ativa. Com ela ligada nenhuma automação volta sozinha: o acompanhamento não foi religado, e não será quando a pausa global for desligada.",
            expired: `Um gatilho do TP/SL pausou o acompanhamento desta posição há mais de ${minutes} min e não virou saída. Ele só é devolvido sozinho na leitura logo depois do gatilho; passado esse tempo (o engine ficou parado), não foi religado.`,
          }[cause],
          "A posição continua aberta. Para religar: abra a posição e ligue o Acompanhar de novo; ele não volta sozinho.",
        ],
        subject: `${rule.position}:follow-kept:${d.now()}`,
      });
      return true;
    } catch (error) {
      logSwallowed("position-exit:tellFollowKept", error);
      return undefined;
    }
  }
  /** The same for a follower found paused by a trigger while the rule
   * watches with nothing linked and no record of a pause to give back: left
   * by a version that did not record it, or by an exit that was committed
   * and then abandoned (that pause is never given back). Looked at once per
   * job, on a reading without a trigger. */
  async function tellKeptFollower(rule: PositionExitRule, job: Job) {
    if (job.followKeptChecked || job.followPause || rule.followPause) return;
    job.followKeptChecked = true;
    if ((await tellFollowKept(rule, "no-record")) === undefined)
      job.followKeptChecked = false;
  }
  return {
    followPauseOwner,
    restoreFollow,
    syncFollowPause,
    tellFollowKept,
    tellKeptFollower,
  };
}
