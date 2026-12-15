import { exitHeldByOwner, exitSaleStanding } from "./exit-hold";
import { get } from "./store";
import { assertVaultUnlocked } from "./server-wallet";
import type { Operation, PositionExitRule } from "./types";

export const positionExitId = (
  network: string,
  wallet: string,
  position: string,
) => `${network}:${wallet}:${position}`;

export type PositionExitAccessDependencies = {
  get: typeof get;
  assert: (grant: string, wallet: string) => void;
  jobs: Map<string, { grant: string }>;
};

/** The TP/SL rule that owned an exit is gone: archived with its position
 * (rule-closure.ts) or removed. Nothing watches the position any more and
 * no job of the rule will ever drive its operation again. */
export const exitRuleGone = (
  rule: Pick<PositionExitRule, "endedAt"> | null | undefined,
) => !rule || !!rule.endedAt;
/** An exit whose withdrawal is done and proved, with only its conversion to
 * SOL left: it never touches the position again. */
export const exitOnlySells = (op: Operation) =>
  !!op.input.exitRuleId &&
  op.input.action === "close" &&
  !!op.input.zapOut &&
  op.status === "completed" &&
  !op.cancelledAt &&
  op.zapOut?.state !== "completed";

// The rule is checked again at the provider boundary. Stopping a timer alone
// does not revoke recovery jobs or a transaction waiting in the provider queue.
export async function canPositionExitBroadcast(
  operation: Operation,
  dependencies?: PositionExitAccessDependencies,
): Promise<boolean> {
  const runtime = globalThis as unknown as {
    binpilotPositionExitJobs?: Map<string, { grant: string }>;
  };
  const d = dependencies || {
    get,
    assert: assertVaultUnlocked,
    jobs: runtime.binpilotPositionExitJobs || new Map(),
  };
  let op = operation;
  if (op.details.zapParentId) {
    const parent = await d.get<Operation>(
      "operation",
      String(op.details.zapParentId),
      op.wallet,
    );
    if (!parent || parent.network !== op.network || parent.details.zapParentId)
      return false;
    op = parent;
  }
  if (!op.input.position) return !op.input.exitRuleId;
  const id = positionExitId(op.network, op.wallet, op.input.position);
  const rule = await d.get<PositionExitRule>("position-exit", id, op.wallet);
  if (!op.input.exitRuleId) return rule?.state !== "exiting";
  // The owner said stop (exit-hold.ts): nothing of this exit is sent until
  // he resumes it himself, whatever became of its rule.
  if (exitHeldByOwner(op)) return false;
  // The position is closed and its rule was archived or removed with tokens
  // still to sell: the sale goes on without the rule (nothing would ever
  // resume it otherwise), once something proves the pause it is under is
  // not the owner's (the mark on the operation, or what the rule said when
  // it was archived; "▶️ Retomar" pressed by the owner writes that mark).
  // The operation's own locks stay: its cancellation, its approved limits,
  // its sale policy, the proof of every earlier attempt.
  if (
    exitRuleGone(rule) &&
    exitOnlySells(op) &&
    op.input.exitRuleId === id &&
    (!rule || (rule.id === id && rule.wallet === op.wallet))
  )
    return exitSaleStanding(op, rule) === "system";
  const job = d.jobs.get(id);
  if (
    !job ||
    !rule ||
    op.input.exitRuleId !== id ||
    rule.id !== id ||
    rule.wallet !== op.wallet ||
    rule.network !== op.network ||
    rule.position !== op.input.position ||
    rule.pool !== op.input.pool ||
    rule.state !== "exiting" ||
    rule.pendingOperation !== op.id ||
    op.cancelledAt ||
    op.input.action !== "close" ||
    !op.input.zapOut ||
    op.input.slippageBps !== rule.config.slippageBps ||
    op.input.priorityFeeLamports !== rule.config.priorityFeeLamports ||
    op.input.zapMaxPriceImpactBps !== rule.config.maxPriceImpactBps
  )
    return false;
  try {
    d.assert(job.grant, op.wallet);
    return d.jobs.get(id) === job;
  } catch {
    return false;
  }
}
