/** tick, first phase: load the rule and arm it on its ended opening. */
import { get } from "./store";
import { network } from "./meteora";
import { assertVaultUnlocked } from "./server-wallet";
import { followQuoteRefusal } from "./range-follow-access";
import type { RangeFollowRule } from "./types";
import {
  abandonedOpeningRemoved,
  armOnEndedOpening,
} from "./range-follow-activate";
import { detach, observe, pauseForWorld } from "./range-follow";
import { type FollowRead, active, jobs } from "./range-follow-state";
import { waitForVault } from "./range-follow-tick-helpers";
import type { TickContext } from "./range-follow-tick-context";

/** The rule this evaluation acts on: loaded, its vault and its world
 * checked, and an opening it waits on armed. Undefined: the evaluation ends. */
export async function loadRule(
  ctx: TickContext,
): Promise<{ chain: FollowRead | undefined } | undefined> {
  const { id, job, woken, trace } = ctx;
  let rule = ctx.rule;
  try {
    rule = await get<RangeFollowRule>("range-follow", id);
    if (jobs.get(id) !== job) return;
    if (!rule || (rule.network && rule.network !== network) || !active(rule)) {
      trace.outcome = "detached";
      detach(id);
      return;
    }
    Object.assign(trace, {
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      state: rule.state,
    });
    try {
      assertVaultUnlocked(job.grant, rule.wallet);
    } catch {
      await waitForVault(id, job, rule);
      return;
    }
    // The rule's world, before anything is read or built: a stored quote that
    // its mints contradict, or a dollar-world rule while that world is off,
    // pauses it (it never acts), once; the pause detaches the job, so nothing
    // loops and the notice is the usual single one.
    const worldRefusal = followQuoteRefusal(rule);
    if (worldRefusal) {
      trace.outcome =
        worldRefusal.kind === "off" ? "usdc-world-off" : "quote-mismatch";
      trace.reason = worldRefusal.reason;
      await pauseForWorld(rule, worldRefusal);
      return;
    }
    observe(rule, job);
    let chain: FollowRead | undefined;
    if (rule.state === "arming" && (await abandonedOpeningRemoved(rule))) {
      trace.outcome = "abandoned-opening-removed";
      return;
    }
    if (rule.state === "arming") {
      const armed = await armOnEndedOpening(rule, job, woken, trace);
      if (armed === null) return;
      if (armed) ({ rule, chain } = armed);
    }
    return { chain };
  } finally {
    ctx.rule = rule;
  }
}
