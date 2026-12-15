import { dualRuleFromOpening } from "./auto-grid-dual-follower";
import { dualRuleOf } from "./auto-grid-dual-guard";
import {
  DUAL_RULE_KIND,
  getDualRule,
  removeDualRule,
} from "./auto-grid-dual-store";
import { put } from "./store";
import type { Operation } from "./types";

/** The follower is armed on the plan, before the opening's first broadcast
 * (vault-commands.ts executeVaultOperation), like every follower: a process
 * that dies between the send and its return never leaves a position opened
 * without the automation it asked for. Armed on the reviewed plan it waits
 * for the opening to land ("arming"). Idempotent. */
export async function armOpeningDual(op: Operation) {
  if (op.input.autoGridDual?.kind !== "open") return;
  const rule = dualRuleFromOpening(op, new Date().toISOString());
  if (!rule) return;
  if (await getDualRule(op.wallet, rule.id)) return;
  await put(DUAL_RULE_KIND, rule.id, op.wallet, rule);
}

/** The opening stopped before anything was signed, with nothing else running
 * it: the rule armed for it would wait for ever. */
export async function discardUnsignedOpeningDual(op: Operation) {
  if (op.input.autoGridDual?.kind !== "open" || !op.input.position) return;
  const rule = await dualRuleOf(op.wallet, op.input.position);
  if (rule?.state === "arming" && rule.openingOperation === op.id)
    await removeDualRule(rule);
}
