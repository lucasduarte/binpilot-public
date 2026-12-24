import { episodeHasTransit } from "./block-episode";
import {
  RESHAPE_EPISODE_BLOCK_OUT_TEXT,
  reshapeEpisodeBlockOut,
  reshapeEpisodeProgressText,
  reshapeEpisodeTransitWords,
} from "./reshape-episode-view";
import { logSwallowed } from "./diagnostic-log";
import { isFeesAboveClaim, sentAndLive } from "./fees-above-policy";
import { failedUnconfirmed } from "./operation-state";
import type { Operation, PositionExitRule, RangeFollowRule } from "./types";
import {
  FEE_CLAIM_IN_FLIGHT,
  EXIT_WAITS_CANCELLED,
  EXIT_WAITS_PENDING,
} from "./position-exit-texts";
import { finished, settlementFingerprint } from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** What the TP/SL monitor (position-exit.ts) waits for before it acts: the
 * signatures of an operation settled or lapsed, and the operations of the
 * position that hold an evaluation (conflict). */

export function createExitSettle(service: ExitService) {
  const { d, emit, positionOperations, zapChildren } = service;
  const resolved = new Map<string, string>();
  /** Operations proven unable to land by `lapsed` only (conflict), by the
   * same fingerprint: that proof never changes for identical content. */
  const lapsedProofs = new Map<string, string>();
  async function settle(op: Operation) {
    // Settled proofs never change; skip RPC once this exact content resolved.
    const fingerprint = settlementFingerprint(op);
    if (resolved.get(op.id) === fingerprint) return;
    await d.resolve(op);
    resolved.delete(op.id);
    resolved.set(op.id, fingerprint);
    while (resolved.size > 1000) resolved.delete(resolved.keys().next().value!);
  }
  /** Every signature of the exit and of its sales is settled (proven
   * confirmed, failed or expired): throws while one may still land. */
  async function settleExit(wallet: string, op: Operation) {
    await settle(op);
    for (const child of await zapChildren(wallet, op.id)) await settle(child);
  }
  /** `triggered`: the exit is about to be executed (a trigger was confirmed),
   * not merely watched. */
  async function conflict(rule: PositionExitRule, triggered = false) {
    const follow = await d.get<RangeFollowRule>(
      "range-follow",
      `${rule.wallet}:${rule.position}`,
      rule.wallet,
    );
    if (follow && ["arming", "moving"].includes(follow.state))
      return "TP/SL aguarda o acompanhamento concluir a movimentação atual.";
    // This position's operations only: every tick runs this check.
    const every = (await positionOperations(rule.wallet, rule.position)).filter(
      (op) =>
        op.network === rule.network && op.input.position === rule.position,
    );
    // The claim of "taxas ao sair por cima" (or the withdrawal of a step of
    // the TP em escada) never delays a protection for longer than the ONE
    // transaction it may have in flight. A claim only collects fees, and a
    // step's withdrawal only takes part of the liquidity out to be sold:
    // landing before or after the exit harms neither (the close collects
    // and withdraws whatever is still in the position, and the exit sells
    // only what its own receipts prove arrived). So it is judged apart from
    // the rules below. While the rule only watches, it holds nothing (the
    // PnL is evaluated as after any claim). Once a trigger is confirmed the
    // claim is cancelled, so no further transaction of it is ever sent (its
    // rule sells what did confirm, fees-above.ts), and the exit waits only
    // while a transaction of it that was already SENT may still land: bytes
    // signed and never sent, an expired or incomplete claim hold nothing.
    // Worst case: that transaction's blockhash expiring at finalized
    // commitment (150 blocks, some 32 s, plus finality) plus this
    // monitor's next read (up to 10 s); a transaction that lands ends the
    // wait at the next read.
    // The deposit that reinvests what such a claim brought is judged the
    // same way: it only puts fees back into the same range, and once it is
    // cancelled nothing more of it is sent, so the exit waits only while a
    // transaction of it already SENT may still land (none lands after the
    // exit starts). What it did not put back stays in the wallet, and its
    // rule says so (fees-above.ts).
    const feeClaims = every.filter((op) => isFeesAboveClaim(op));
    const relevant = every.filter((op) => !isFeesAboveClaim(op));
    // A reshape in blocks of the position, stopped (its TP/SL watching
    // again) or running: the exit wins. Once a trigger is confirmed it is
    // cancelled first, so no block of it is sent again, and what of it is in
    // the wallet stays there (the exit sells only what its own receipts
    // prove arrived), told to the owner. A running one's job tells its own
    // end. Its plan signs nothing itself: its blocks, operations of their
    // own, are judged below like any other.
    for (const [index, op] of (triggered ? relevant : []).entries()) {
      const episode = op.reshapeEpisode;
      if (
        !episode ||
        op.cancelledAt ||
        (episode.state !== "paused" && episode.state !== "running")
      )
        continue;
      const cancelled = await d
        .cancel(op.id, rule.wallet)
        .catch((error) => logSwallowed("position-exit:conflict#5", error));
      if (!cancelled) continue;
      relevant[index] = cancelled;
      if (episode.state === "paused" && cancelled.cancelledAt)
        emit({
          type: "operation-attention",
          level: "warning",
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          title:
            `${`Redistribuir ${String(op.details.name || "")}`.trim()}: cancelada pela saída do TP/SL`.slice(
              0,
              160,
            ),
          details: [
            `O TP/SL disparou com a redistribuição em blocos parada (${reshapeEpisodeProgressText(episode)}): a saída vem primeiro, e os blocos que faltam não serão enviados.`,
            episodeHasTransit(episode)
              ? `Fica na carteira, fora da posição e da venda da saída: ${reshapeEpisodeTransitWords(cancelled)}.`
              : "Nada dela ficou na carteira.",
            ...(reshapeEpisodeBlockOut(cancelled)
              ? [RESHAPE_EPISODE_BLOCK_OUT_TEXT]
              : []),
          ],
          subject: `${op.id}:ended`,
        });
    }
    for (let op of triggered ? feeClaims : []) {
      if (finished(op, d.recoveryActive)) continue;
      if (!op.cancelledAt)
        try {
          op = await d.cancel(op.id, rule.wallet);
        } catch (error) {
          logSwallowed("position-exit:conflict#1", error);
          /* completed meanwhile: read below */
        }
      if (!sentAndLive(op)) continue;
      // Read its sent transaction again: confirmed, failed or expired ends
      // the wait at once.
      let current = op;
      try {
        current = await d.reconcile(op);
      } catch (error) {
        logSwallowed("position-exit:conflict#2", error);
        /* still unknown: wait */
      }
      if (sentAndLive(current)) return FEE_CLAIM_IN_FLIGHT;
    }
    // Cancellation prevents future app sends; signed bytes may still land.
    // Include prior attempts and linked swaps before permitting another intent.
    for (const op of relevant.filter((candidate) => !!candidate.cancelledAt))
      if (!(await cannotLand(rule.wallet, op))) return EXIT_WAITS_CANCELLED;
    for (const op of relevant) {
      if (
        op.cancelledAt ||
        finished(op, d.recoveryActive) ||
        ![...op.steps, ...(op.previousAttempts || [])].some(
          (step) => !!step.signature || !!step.submittedAt,
        )
      )
        continue;
      // A failure before anything of it confirmed, that nothing renews
      // (position-command `settled`): once none of its signatures can land
      // it holds the position no more than a cancelled one. Failed and
      // never cancelled, nothing else would ever end the wait (a manual
      // operation made before the TP/SL existed). Its recovery recorded as
      // running is not "nothing renews": right after a restart its job is
      // not registered yet (resumeInterruptedRecoveries).
      if (
        failedUnconfirmed(op) &&
        !d.recoveryActive(op.id) &&
        op.recovery?.state !== "running" &&
        (await cannotLand(rule.wallet, op))
      )
        continue;
      return EXIT_WAITS_PENDING;
    }
    return undefined;
  }
  /** Nothing signed of `op`, nor of its conversions, can land any more. The
   * strongest proof first: every signature settled (`settle`). When that
   * cannot be had (a provider whose history no longer reaches a step, a
   * receipt that never comes: waiting changes nothing), every blockhash
   * expired at the finalized height (`lapsed`): whether such a step landed
   * is then unknown, and the reading of the position shows it. False while
   * a signature may still land, or nothing could be proven. */
  async function cannotLand(wallet: string, op: Operation) {
    for (const each of [op, ...(await zapChildren(wallet, op.id))]) {
      const fingerprint = settlementFingerprint(each);
      if (lapsedProofs.get(each.id) === fingerprint) continue;
      let proven = false;
      try {
        await settle(each);
        proven = true;
      } catch (error) {
        logSwallowed("position-exit:conflict#3", error);
      }
      if (proven) continue;
      if (!d.lapsed) return false;
      try {
        await d.lapsed(each);
        proven = true;
      } catch (error) {
        logSwallowed("position-exit:conflict#4", error);
      }
      if (!proven) return false;
      lapsedProofs.delete(each.id);
      lapsedProofs.set(each.id, fingerprint);
      while (lapsedProofs.size > 1000)
        lapsedProofs.delete(lapsedProofs.keys().next().value!);
    }
    return true;
  }
  return {
    settle,
    settleExit,
    conflict,
  };
}
