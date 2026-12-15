import Decimal from "decimal.js";
import { get, replace } from "./store";
import {
  followLimitReason,
  maxPriceExceeded,
  reserveFollowBudget,
} from "./range-follow-budget";
import {
  assertStoredQuoteMatches,
  fmtQuoteAmount,
  quoteOfPool,
  ruleQuote,
} from "./quote";
import { usdcWorldState, type EnvSource } from "./usdc-flag";
import { settleFollowBudget } from "./range-follow-settle";
import { assertVaultUnlocked } from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { notify, type NotificationEvent } from "./notify";
import {
  autoGridEpisodePauseText,
  autoGridEpisodeTransitText,
  gridName,
  gridNoticeFlags,
} from "./auto-grid-policy";
import { canDualBroadcast } from "./auto-grid-dual-guard";
import type { Operation, RangeFollowRule } from "./types";

export const USDC_FOLLOW_OFF_REASON =
  "Pools em dólar desligadas. Ligue as pools em dólar (USDC) nas configurações e retome o acompanhamento.";
/** The dollar world is on but its Auto Grid switch (phase 2) is off. */
export const USDC_FOLLOW_GRID_OFF_REASON =
  "O Auto Grid das pools em dólar (USDC) está desligado. Ligue-o nas configurações e retome o acompanhamento.";

export type FollowQuoteRefusal = { kind: "mismatch" | "off"; reason: string };
export function followQuoteRefusal(
  rule: Pick<RangeFollowRule, "quote" | "mintX" | "mintY" | "grid">,
  source: EnvSource = process.env,
): FollowQuoteRefusal | undefined {
  try {
    assertStoredQuoteMatches(
      rule.quote,
      quoteOfPool(rule),
      "a regra de acompanhamento",
    );
  } catch (error) {
    return {
      kind: "mismatch",
      reason:
        error instanceof Error
          ? error.message
          : "Moeda inconsistente na regra de acompanhamento. Nada foi alterado.",
    };
  }
  if (ruleQuote(rule) !== "USDC") return undefined;
  const state = usdcWorldState(source);
  if (!state.enabled) return { kind: "off", reason: USDC_FOLLOW_OFF_REASON };
  if (!state.grid || !rule.grid)
    return { kind: "off", reason: USDC_FOLLOW_GRID_OFF_REASON };
  return undefined;
}

const duration = (minutes: number) =>
  minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
/** "encerrado: prazo de 24 h" for a limit stop, from the rule itself. */
export function followStopText(
  rule: RangeFollowRule,
  reason: string,
  priceSol?: number,
  now = Date.now(),
) {
  const limits = rule.limits;
  if (limits && rule.limitExpiresAt) {
    if (!(now < Date.parse(rule.limitExpiresAt)))
      return `encerrado: prazo de ${duration(limits.durationMinutes)}`;
    if (rule.moves - (rule.movesAtActivation || 0) >= limits.maxMoves)
      return `encerrado: limite de ${limits.maxMoves} movimentos`;
    if (ruleQuote(rule) === "USDC") {
      // The dollar world judges its own ceiling, in US$ per token.
      if (maxPriceExceeded(limits, "USDC", priceSol))
        return `encerrado: preço máximo de ${fmtQuoteAmount("USDC", Number(limits.maxPriceQuote))}`;
    } else if (
      limits.maxPriceSol &&
      priceSol !== undefined &&
      new Decimal(priceSol).gt(limits.maxPriceSol)
    )
      return `encerrado: preço máximo de ${limits.maxPriceSol} SOL`;
    if (/^Orçamento/.test(reason))
      return `pausado: orçamento diário de ${limits.dailyBudgetSol} SOL esgotado`;
  }
  // An Auto Grid has no deadline and its budget is fixed: said as what it
  // is, never "revise os limites" (it has no limits to revise).
  if (rule.grid && limits && /^Orçamento/.test(reason))
    return `pausado: orçamento diário de ${limits.dailyBudgetSol} SOL esgotado`;
  return `pausado: ${reason.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase())}`;
}
/** One warning per stop: the pause is a single compare-and-swap, and the
 * subject carries the activation so a later one notifies again. */
export function followStopNotice(
  rule: RangeFollowRule,
  text: string,
  details: string[] = [],
) {
  notify(followStopEvent(rule, text, details));
}
/** That warning, for a caller that hands it to someone else to send. */
export function followStopEvent(
  rule: RangeFollowRule,
  text: string,
  details: string[] = [],
): NotificationEvent {
  return {
    type: "follow-stopped",
    wallet: rule.wallet,
    pool: rule.pool,
    position: rule.position,
    level: "warning",
    title: `Acompanhar ${text}`,
    details,
    subject: `${rule.position}:${text}:${rule.limitExpiresAt ?? ""}`,
    ...gridNoticeFlags(rule.grid),
  };
}

export async function canFollowBroadcast(op: Operation) {
  // The Auto Grid dual's own move or rebalance has its own gate (its rule,
  // the switch, the pause, the vault): auto-grid-dual-guard.ts.
  if (op.input.autoGridDual) return canDualBroadcast(op);
  // An Auto Grid rebalance is a reshape the follower built: gated like its
  // moves (the job, the link, the limits and the budget, before every send).
  const gridRebalance =
    op.input.action === "reshape" && !!op.input.followRuleId;
  if (op.input.action !== "reposition" && !gridRebalance) return true;
  if (
    op.input.manualReposition &&
    !op.input.followRuleId &&
    !op.input.followRange &&
    !op.input.exitRuleId
  )
    return true;
  const id = op.input.followRuleId;
  if (!id) return false;
  const runtime = globalThis as unknown as {
    rangeFollowJobs?: Map<string, { grant: string }>;
  };
  const job = runtime.rangeFollowJobs?.get(id);
  if (!job) return false;
  try {
    assertVaultUnlocked(job.grant, op.wallet);
  } catch {
    return false;
  }
  let rule = await get<RangeFollowRule>("range-follow", id, op.wallet);
  if (runtime.rangeFollowJobs?.get(id) !== job) return false;
  try {
    assertVaultUnlocked(job.grant, op.wallet);
  } catch {
    return false;
  }
  // A block of a wide grid's rebalance (auto-grid-blocks.ts): only while its
  // episode still links this very operation to its step.
  const block = op.input.gridBlock;
  const step = block ? rule?.grid?.episode?.steps[block.step] : undefined;
  const allowed =
    rule?.state === "moving" &&
    (!rule.network || rule.network === op.network) &&
    rule.pendingOperation === op.id &&
    rule.position === op.input.position &&
    rule.pool === op.input.pool &&
    (!gridRebalance || !!rule.grid) &&
    (!block ||
      (rule.grid?.episode?.id === block.episode &&
        step?.state === "sent" &&
        step.operation === op.id));
  if (!allowed || !rule) return false;
  // The global pause is saved before it reaches each rule: a move signed
  // in that window is never sent (unreadable counts as paused).
  if (await automationPaused(op.wallet)) return false;
  // Re-check immediately before every send, including retries across midnight.
  try {
    // The rule's world (stored quote against its mints; the dollar world's
    // switches): a send is never signed against a rule that must not act.
    const worldRefusal = followQuoteRefusal(rule);
    if (worldRefusal) throw new Error(worldRefusal.reason);
    const reason = followLimitReason(rule);
    if (reason) throw new Error(reason);
    const settled = await settleFollowBudget(rule, (operationId) =>
      get<Operation>("operation", operationId, op.wallet),
    );
    const reservations = reserveFollowBudget(
      { ...rule, budgetReservations: settled },
      op,
    );
    if (reservations !== rule.budgetReservations) {
      const next = {
        ...rule,
        budgetReservations: reservations,
        updatedAt: new Date().toISOString(),
      };
      if (!(await replace("range-follow", id, op.wallet, rule, next)))
        return false;
      rule = next;
    }
    return runtime.rangeFollowJobs?.get(id) === job;
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Limite do acompanhamento atingido.";
    // In the middle of a wide grid's rebalance in blocks: the pause says
    // what of it is in the wallet and that Retomar puts it back first.
    const grid = {
      quote: ruleQuote(rule),
      solSide: rule.solSide,
      grid: rule.grid,
    };
    const amounts = autoGridEpisodeTransitText(grid);
    if (
      await replace("range-follow", id, op.wallet, rule, {
        ...rule,
        state: "paused",
        updatedAt: new Date().toISOString(),
        message: `${message}${autoGridEpisodePauseText(grid)}`,
      })
    )
      followStopNotice(
        rule,
        followStopText(rule, message),
        amounts
          ? [
              `Estão na sua carteira, saídos dos blocos que entraram: ${amounts}. Não são vendidos nem varridos; o resto da liquidez está na pool.`,
              `Para terminar: Retomar no controle do ${gridName(rule.grid)}. Ele põe isso de volta na posição antes de qualquer outro rebalanceamento.`,
            ]
          : [],
      );
    return false;
  }
}
