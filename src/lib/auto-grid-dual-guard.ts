import { RefusalError } from "./refusal";
import {
  dualDailyBudgetProblem,
  dualRuleId,
  type AutoGridDualRule,
} from "./auto-grid-dual-policy";
import { getDualRule, replaceDualRule } from "./auto-grid-dual-store";
import { notify } from "./notify";
import { operationNeverSigned } from "./operation-state";
import {
  assertAutoGridDualEnabled,
  autoGridDualEnabled,
} from "./auto-grid-dual-flag";
import { engineVaultGrant } from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { assertUsdcWorldEnabled, usdcWorldState } from "./usdc-flag";
import type { Operation, OperationInput } from "./types";

/** What the shared planner (execution.ts) asks of the Auto Grid dual. All of
 * it is here, in the dual's own module; execution.ts only calls it. */

export const DUAL_OWNS_RANGE =
  "Posição em Auto Grid dual: o próprio Auto Grid dual move a faixa e redistribui. Encerre-o antes de mexer na faixa manualmente.";
export const DUAL_LINK_REFUSAL =
  "Esta operação não pertence a um Auto Grid dual ativo desta posição. Nada foi alterado.";

/** The Auto Grid dual of this position, unless it ended. A paused one still
 * owns the position's range: only ending it lets go. */
export async function dualRuleOf(wallet: string, position: string) {
  const rule = await getDualRule(wallet, dualRuleId(wallet, position));
  return rule && !rule.endedAt ? rule : null;
}

/** Refuses a manual move or redistribution of a dual position's range (the
 * rule's own operations carry `autoGridDual`). Withdrawing, claiming and
 * closing stay the owner's, as with every position. */
export async function assertAutoGridDualAllows(
  input: OperationInput,
  wallet: string,
) {
  if (input.autoGridDual || !input.position) return;
  // A block of the dual's own rebalance in blocks: allowed as the dual's
  // rebalance is, only while its plan is the rule's own episode.
  if (input.reshapeBlock?.dualRule !== undefined) {
    await assertDualBlockLink(input, wallet);
    return;
  }
  if (input.action !== "reshape" && input.action !== "reposition") return;
  if (await dualRuleOf(wallet, input.position))
    throw new Error(DUAL_OWNS_RANGE);
}

/** A block of the dual's own rebalance in blocks (reshape-episode.ts builds
 * it with `reshapeBlock.dualRule`): the dual is switched on, the rule is live
 * for this position, and the block's plan operation is the rule's own
 * rebalance in blocks (its `autoGridDual`, same rule, position and pool, the
 * same episode, not cancelled) that the rule still holds (`blocksEpisode` or
 * its pending operation). A manual reshape never carries the mark (no public
 * schema accepts `reshapeBlock`), and one that did with another plan is
 * refused. */
export async function assertDualBlockLink(
  input: OperationInput,
  wallet: string,
) {
  const block = input.reshapeBlock;
  if (!block?.dualRule || input.action !== "reshape" || !input.position)
    throw new RefusalError("limit", DUAL_LINK_REFUSAL);
  const rule = await dualRuleOf(wallet, input.position);
  const { get } = await import("./store");
  const plan = await get<Operation>("operation", block.operation, wallet);
  const dual = plan?.input.autoGridDual;
  const ownPlan =
    !!plan &&
    !plan.cancelledAt &&
    plan.wallet === wallet &&
    dual?.kind === "rebalance" &&
    dual.ruleId === block.dualRule &&
    plan.input.position === input.position &&
    (input.pool === undefined || plan.input.pool === input.pool) &&
    plan.reshapeEpisode?.id === block.episode;
  // The owner ended the dual with this plan stopped in the middle: the plan
  // is his now, and his "Retomar o resto" finishes it (what its blocks
  // handed to the wallet never stays there). Nothing of the dual gates it.
  if (!rule) {
    if (!ownPlan) throw new RefusalError("limit", DUAL_LINK_REFUSAL);
    return undefined;
  }
  assertAutoGridDualEnabled();
  if (
    !ownPlan ||
    rule.id !== block.dualRule ||
    !plan ||
    plan.cancelledAt ||
    plan.wallet !== wallet ||
    dual?.kind !== "rebalance" ||
    dual.ruleId !== rule.id ||
    plan.input.position !== input.position ||
    (input.pool !== undefined && plan.input.pool !== input.pool) ||
    plan.input.pool !== rule.pool ||
    plan.reshapeEpisode?.id !== block.episode ||
    (rule.blocksEpisode?.operation !== plan.id &&
      rule.pendingOperation !== plan.id)
  )
    throw new RefusalError("limit", DUAL_LINK_REFUSAL);
  return rule;
}

/** The dollar world's guard for a block of the dual's own rebalance in
 * blocks: the world switched on, a reshape with nothing else in it (no swap,
 * no capital, no other automation). Its link to the rule, and the dual's
 * switch while the rule lives, are `assertDualBlockLink`
 * (assertAutoGridDualAllows, every planner): a plan of a dual the owner
 * ended is finished by his Retomar even with the dual switched off. */
export function assertUsdcDualBlockAllowed(
  input: OperationInput,
  source: Readonly<Record<string, string | undefined>> = process.env,
) {
  const ok =
    input.action === "reshape" &&
    !!input.reshapeBlock?.dualRule &&
    !input.autoGridDual &&
    !input.followRange &&
    !input.followRuleId &&
    !input.gridBlock &&
    !input.autoGrid &&
    !input.exitTrigger &&
    !input.exitRuleId &&
    !input.zapOut &&
    !input.feesAbove &&
    !input.manualReposition &&
    input.inputMint === undefined &&
    input.outputMint === undefined &&
    input.swapAmount === undefined &&
    input.amountX === undefined &&
    input.amountY === undefined &&
    input.removeBps === undefined;
  if (!ok)
    throw new RefusalError(
      "limit",
      "Bloco do Auto Grid dual inválido: só a redistribuição na mesma faixa, sem swap e sem capital. Nada foi feito.",
    );
  assertUsdcWorldEnabled(undefined, source);
}

/** An amount of the opening that is a plain decimal and above zero. */
const positiveAmount = (value: string | undefined) =>
  value !== undefined && /^\d+(\.\d+)?$/.test(value) && /[1-9]/.test(value);
/** The opening's capital: each side is a plain non-negative decimal ("0" is a
 * side left empty: a dual of a single token) and at least one is above zero. */
const plainAmounts = (input: OperationInput) =>
  [input.amountX, input.amountY].every(
    (value) => value !== undefined && /^\d+(\.\d+)?$/.test(value),
  );
const dualCapital = (input: OperationInput) =>
  plainAmounts(input) &&
  (positiveAmount(input.amountX) || positiveAmount(input.amountY));
export const DUAL_NO_CAPITAL =
  "O Auto Grid dual precisa de pelo menos um token: as duas quantidades são zero. Um lado pode ficar em 0, os dois não. Nada foi aberto.";

/** An opening of the dual with NO quote token (the token Y, USDC in the dollar
 * world, is 0: a dual of a single token). The dollar world's money checks read
 * the dollars deposited (the USDC, which counts US$ 1) and demand a positive
 * amount; here there is none to count, so they have nothing to judge: the
 * world's switches and the dual's guard still apply. */
export const dualOpensWithoutQuote = (
  input: Pick<OperationInput, "action" | "amountY" | "autoGridDual">,
) =>
  input.autoGridDual?.kind === "open" &&
  input.action === "open" &&
  !/[1-9]/.test(input.amountY ?? "0");

/** The shape of an input that carries `autoGridDual` is one of the three the
 * dual writes, with nothing of the other strategies mixed in. Nothing here
 * reads the rule; `assertDualLink` does. */
export function assertDualInputShape(input: OperationInput) {
  const dual = input.autoGridDual;
  if (!dual) return;
  const common =
    !input.followRange &&
    !input.followRuleId &&
    !input.autoGrid &&
    !input.exitTrigger &&
    !input.exitRuleId &&
    !input.zapOut &&
    !input.feesAbove &&
    !input.manualReposition &&
    input.inputMint === undefined &&
    input.outputMint === undefined &&
    input.swapAmount === undefined &&
    input.removeBps === undefined &&
    input.rebalanceNow === undefined &&
    input.belowFloorExit === undefined &&
    input.finishHalf === undefined;
  const ok =
    common &&
    (dual.kind === "open"
      ? input.action === "open" &&
        dualCapital(input) &&
        (dual.dailyBudgetSol === undefined ||
          !dualDailyBudgetProblem(dual.dailyBudgetSol))
      : dual.kind === "move"
        ? input.action === "reposition" &&
          input.amountX === undefined &&
          input.amountY === undefined
        : input.action === "reshape" &&
          input.amountX === undefined &&
          input.amountY === undefined);
  if (
    !ok &&
    common &&
    dual.kind === "open" &&
    input.action === "open" &&
    plainAmounts(input)
  )
    throw new RefusalError("limit", DUAL_NO_CAPITAL);
  if (!ok)
    throw new RefusalError(
      "limit",
      "Operação do Auto Grid dual inválida: sem swap, sem outro acompanhamento e sem capital fora dos dois lados. Nada foi feito.",
    );
}

/** The rule an operation of the dual (a move or a rebalance) belongs to: live,
 * of this position and pool, and watching, or moving with exactly this plan
 * pending (the rebuild before signing). */
export async function assertDualLink(
  input: OperationInput,
  wallet: string,
  pool: string,
  refreshOf?: string,
): Promise<AutoGridDualRule> {
  const dual = input.autoGridDual;
  if (!dual || dual.kind === "open")
    throw new RefusalError("limit", DUAL_LINK_REFUSAL);
  const rule = await getDualRule(wallet, dual.ruleId);
  const linked =
    rule?.state === "watching" ||
    (rule?.state === "moving" &&
      !!refreshOf &&
      rule.pendingOperation === refreshOf);
  if (
    !rule ||
    rule.endedAt ||
    !linked ||
    rule.position !== input.position ||
    rule.pool !== pool
  )
    throw new RefusalError("limit", DUAL_LINK_REFUSAL);
  return rule;
}

/** The dollar world's guard (auto-grid-guard.ts assertUsdcInputAllowed) for an
 * input of the dual: the world must be ON and the dual too (its own switch),
 * and the input is one of the dual's own shapes. The dollar world's other
 * switches (Auto Grid's `grid`, its strategies, its token-X-zero rule) are the
 * Auto Grid's and do not apply: the dual deposits both tokens. */
export function assertUsdcDualAllowed(
  input: OperationInput,
  source: Readonly<Record<string, string | undefined>> = process.env,
) {
  assertDualInputShape(input);
  assertUsdcWorldEnabled(undefined, source);
  assertAutoGridDualEnabled(source);
}

/** The send gate of the dual's own move or rebalance (range-follow-access.ts
 * `canFollowBroadcast`, before every send, rebroadcast and renewal): the dual
 * is switched on, the global pause is off, the rule is live, moving and
 * waiting for exactly this operation on this position and pool, the vault of
 * the wallet is unlocked (the engine's grant) and, for a dollar-world rule,
 * the dollar world is on. Anything else is not sent. The dual's opening is
 * the owner's and is not gated here. */
export async function canDualBroadcast(op: Operation) {
  const dual = op.input.autoGridDual;
  if (!dual || dual.kind === "open") return true;
  if (!autoGridDualEnabled()) return false;
  const rule = await getDualRule(op.wallet, dual.ruleId);
  if (
    !rule ||
    rule.endedAt ||
    rule.state !== "moving" ||
    rule.pendingOperation !== op.id ||
    rule.position !== op.input.position ||
    rule.pool !== op.input.pool ||
    (rule.network && rule.network !== op.network)
  )
    return false;
  const grant = engineVaultGrant();
  if (!grant || grant.wallet !== op.wallet) return false;
  // A dollar-world rule is not sent with the dollar world switched off.
  if (rule.quote === "USDC" && !usdcWorldState().enabled) return false;
  return !(await automationPaused(op.wallet));
}

export const DUAL_NO_OTHER_RULE =
  "Posição em Auto Grid dual: TP/SL e taxas ao sair por cima não valem para ela enquanto o dual existir. Encerre o Auto Grid dual antes. Sacar, fechar e vender continuam livres.";
/** The refusal of arming a TP/SL or "taxas ao sair por cima" over a dual
 * position (as the Auto Grid's `noOtherRuleMessage`), or undefined. */
export async function dualNoOtherRule(wallet: string, position: string) {
  return (await dualRuleOf(wallet, position)) ? DUAL_NO_OTHER_RULE : undefined;
}

export const DUAL_EXIT_PAUSED =
  "Pausado porque uma saída desta posição (fechar, sacar, coletar ou vender) foi executada. A posição fica como está; retome ou encerre o dual.";
/** An exit of the owner or of a protection (close, withdraw, collect, Zap
 * Out, "Fechar e vender", exit-position, sell-token, a TP/SL's exit) on a
 * position that runs an Auto Grid dual: it is NEVER held, and the dual does
 * not dispute the position with it: the rule is paused first (nothing moves
 * while the exit runs; a closed position ends the rule at the next look, an
 * exit that leaves the position open leaves it paused for the owner to
 * resume). A rule already paused takes the exit's message, so no pause that
 * lifts by itself (the daily budget's) resumes it afterwards. Called before
 * every execution is reserved (position-command.ts). The dual's own
 * operations and every other action pass untouched. */
export async function pauseDualForExit(
  op: Pick<Operation, "wallet" | "input" | "id">,
) {
  const { input } = op;
  if (
    input.autoGridDual ||
    !input.position ||
    !(
      ["close", "remove", "claim"].includes(input.action) ||
      input.zapOut ||
      input.exitRuleId
    )
  )
    return;
  for (let attempt = 0; attempt < 4; attempt++) {
    const rule = await dualRuleOf(op.wallet, input.position);
    if (!rule) return;
    if (rule.state === "paused") {
      // Already paused (the global pause, the budget, the owner...): the exit
      // is what it waits for now, so nothing resumes it by itself (the
      // budget's pause would at the day's turn): only the owner's Retomar.
      // Said quietly: the owner is making the exit.
      if (rule.message === DUAL_EXIT_PAUSED) return;
      if (
        await replaceDualRule(rule, {
          mark: undefined,
          message: DUAL_EXIT_PAUSED,
        })
      )
        return;
      continue;
    }
    const pending = rule.pendingOperation;
    const saved = await replaceDualRule(rule, {
      state: "paused",
      pendingOperation: undefined,
      pendingKind: undefined,
      mark: undefined,
      message: DUAL_EXIT_PAUSED,
    });
    if (saved) {
      // A move or rebalance of the dual planned and never signed (the process
      // died after the link, or the exit came between the plan and the send)
      // is cancelled: it can no longer be sent (the gate wants the rule
      // moving) and must not sit on the position.
      if (pending) {
        const { get } = await import("./store");
        const stale = await get<Operation>("operation", pending, rule.wallet);
        if (stale && !stale.cancelledAt && operationNeverSigned(stale)) {
          const { cancelOperation } = await import("./operation-recovery");
          await cancelOperation(stale.id, rule.wallet, {
            onlyIf: (current) => operationNeverSigned(current),
          }).catch(() => undefined);
        }
      }
      notify({
        type: "follow-stopped",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        level: "info",
        title: "Auto Grid dual pausado",
        details: [saved.message],
        subject: `${rule.position}:dual-exit`,
      });
      return;
    }
  }
}
