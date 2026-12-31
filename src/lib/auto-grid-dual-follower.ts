import { countOf } from "./plural";
import Decimal from "decimal.js";
import {
  DUAL_ABOVE_SEEN_EVERY_MS,
  DUAL_DAILY_BUDGET_DEFAULT_SOL,
  DUAL_MAX_SIDE_BINS,
  dualAfterMovement,
  dualDecision,
  dualHalfRedoDue,
  dualMarkSide,
  dualRuleId,
  dualSideBins,
  dualStrategyOf,
  type AutoGridDualRule,
  type AutoGridDualSettings,
  type DualSettingsChange,
  type DualShape,
  type DualSide,
} from "./auto-grid-dual-policy";
import {
  DUAL_BUILD_REFUSED_TEXT,
  DUAL_LEFTOVER_TEXT,
  DualAlreadyShaped,
  DualLeftoverTooBig,
  dualAutoMaxFittingTrigger,
  dualSdkAssertion,
  dualAutoBeforeMove,
  dualAutoRebalanceOf,
  dualAutoRebalanceOn,
  dualAutoRebalanceText,
  dualCurrentShape,
  dualDirectionAfter,
  dualOutRedistributionDue,
  dualRebalanceDecision,
  dualRebalanceTriggerText,
} from "./auto-grid-dual-auto-rebalance";
import {
  FOLLOW_REPEAT_FREE,
  FOLLOW_REPEAT_GROW_AFTER_MS,
  FOLLOW_REPEAT_NOTICE_MS,
  FOLLOW_STUCK_MS,
} from "./follow-repeat";
import {
  FOLLOW_REFUSED_STREAK_ALERT,
  GRID_UNLANDED_PAUSE_AT,
  followMoveHoldUntil,
  followRefusedRetryMs,
  gridHalfMark,
  gridUnlandedRun,
} from "./range-follow-policy";
import { amountSlippageError, priceMovedError } from "./opening-reanchor";
import {
  FOLLOW_FEE_ATTEMPTS,
  followBudgetDay,
  followCostReservation,
} from "./range-follow-budget";
import {
  BELOW_MINIMUM,
  BELOW_MINIMUM_RUN_MS,
  classifyFollowFailure,
} from "./follow-failure";
import { newBinArrayRefusal } from "./bin-array-rule";
import { autoGridEpisodeReserveLamports } from "./auto-grid-policy";
import { episodeHasTransit, episodeProgress } from "./block-episode";
import {
  reshapeEpisodeProgressText,
  reshapeEpisodeTransitWords,
} from "./reshape-episode-view";
import { followSettledCostLamports } from "./range-follow-settle";
import {
  operationInFlight,
  operationNeverSigned,
  operationTerminal,
} from "./operation-state";
import { dualOpenedFromOperation } from "./auto-grid-dual-opened";
import { normalizeDualSettings } from "./auto-grid-dual-last-used";
import { PriceMovedDuringBuild } from "./follow-rebalance";
import { SimulationRejected } from "./transaction-rpc";
import { transientRpcFailure } from "./transient-failure";
import type { NotificationEvent } from "./notify";
import type { AuditInput } from "./audit-model";
import { claimedFeesLines } from "./claimed-fees";
import type { Operation, OperationInput } from "./types";

export type DualRead = {
  /** The position is proven gone (closed or not found at a final read). */
  missing: boolean;
  activeId: number;
  binStep: number;
  minBin: number;
  maxBin: number;
  amountX: string;
  amountY: string;
};
export type DualDeps = {
  now: () => number;
  /** The Auto Grid dual switch (auto-grid-dual-flag.ts). */
  enabled: () => boolean;
  /** The global pause / kill switch of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** Why the rule's world forbids it to act now (a dollar-world rule with the
   * dollar world switched off), or undefined (optional). */
  worldRefusal?: (rule: AutoGridDualRule) => string | undefined;
  /** The engine is stopping: nothing new is launched (optional). */
  stopping?: () => boolean;
  unlocked: (wallet: string, grant: string) => boolean;
  read: (rule: AutoGridDualRule) => Promise<DualRead>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** Another operation (not the rule's own) is working on the position
   * (`dualOperationHoldsPosition` over the position's operations). */
  busy: (rule: AutoGridDualRule) => Promise<boolean>;
  /** Plans (builds, simulates and stores) an operation: createOperation. */
  create: (input: OperationInput, wallet: string) => Promise<Operation>;
  /** Signs and sends a planned one: executeStoredOperation. */
  execute: (op: Operation, grant: string) => Promise<unknown>;
  /** Cancels a plan that was never signed. */
  cancel: (op: Operation) => Promise<void>;
  /** Compare-and-swap of the rule; null when it changed meanwhile. */
  save: (
    before: AutoGridDualRule,
    patch: Partial<AutoGridDualRule>,
  ) => Promise<AutoGridDualRule | null>;
  remove: (rule: AutoGridDualRule) => Promise<void>;
  notify: (event: NotificationEvent) => void;
  /** The real cost of a finished operation (lamports), when proven
   * (`dualSettledCostLamports`). */
  settledCost?: (op: Operation) => bigint | undefined;
  /** The rule's newest SIGNED operation (moves and rebalances; a plan never
   * signed is skipped), to take back a half an earlier version let go of
   * (optional). */
  lastOperation?: (rule: AutoGridDualRule) => Promise<Operation | undefined>;
  /** The opening operation of a rule that lost its link to it (the mark of
   * the opening is recovered from it once; optional). */
  openingOf?: (rule: AutoGridDualRule) => Promise<Operation | undefined>;
  /** A line of the trail of the follower's own decisions (optional). */
  trace?: (message: string, data?: Record<string, unknown>) => void;
  /** An entry of the audit log (appendAudit; optional). */
  audit?: (entry: AuditInput) => Promise<void> | void;
  /** A milestone of the operations log (noteMark; optional). */
  mark?: (
    mark: string,
    fields: Record<string, unknown>,
    op?: Operation,
  ) => void;
};
/** Who asked for a "Rebalancear agora" (the history's and the logs' names). */
export type DualRebalanceActor = "manual_panel" | "manual_bot";

const stamp = (d: DualDeps) => new Date(d.now()).toISOString();
const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];

/** Another operation of the position still holds it: one that is executing,
 * whose recovery runs, or with a signature that can still land. The rule's
 * own pending operation is not "another", nor its opening WHILE IT ARMS on
 * it: a rule back to watching with its opening still sending (resumed before
 * the opening it paused on, or paused during the arming and resumed) would
 * move the position under deposits still going to the old bins. An operation that
 * ended PARTIAL (one side of a rebalance in two sides landed, the other was
 * refused) with nothing in flight holds nothing: nothing of it can land any
 * more, and counting it as busy forever would leave the other half unfinished,
 * every attempt silently held. */
export function dualOperationHoldsPosition(
  op: Operation,
  rule: Pick<
    AutoGridDualRule,
    "network" | "position" | "pendingOperation" | "openingOperation" | "state"
  >,
) {
  if (op.network !== rule.network) return false;
  if (op.input.position !== undefined && op.input.position !== rule.position)
    return false;
  if (
    op.id === rule.pendingOperation ||
    (op.id === rule.openingOperation && rule.state === "arming")
  )
    return false;
  if (op.cancelledAt || operationTerminal(op)) return false;
  return (
    op.status === "executing" ||
    op.recovery?.state === "running" ||
    operationInFlight(op)
  );
}

/** Nothing of the operation can land any more: terminal, or ended partial
 * or failed with nothing in flight (no signature that can still land, no
 * recovery running). */
export function dualOperationSettled(op: Operation) {
  if (operationTerminal(op)) return true;
  return (
    (op.status === "partial" || op.status === "failed") &&
    op.recovery?.state !== "running" &&
    !operationInFlight(op)
  );
}

/** A signed step of the operation left for the chain: sent (once or more),
 * found failed there, or with a ledger event. A step signed and refused by
 * the simulation of its bytes never left. */
const stepBroadcast = (op: Operation, step: Operation["steps"][number]) =>
  !!step.submittedAt ||
  !!step.lastBroadcastAt ||
  !!step.broadcastAttempts ||
  !!step.failureFinalizedAt ||
  (op.events || []).some((e) => e.signature === step.signature);

/** A transaction of the operation reached the chain and paid its fees:
 * confirmed, or sent and failed there (the Auto Grid's `sendLanded`). What
 * counts in the brake of paid sends that do not land. */
export const dualSendPaid = (op: Operation) =>
  [...op.steps, ...(op.previousAttempts ?? [])].some(
    (step) =>
      !!step.signature &&
      (step.status === "confirmed" ||
        (step.status === "failed" && stepBroadcast(op, step))),
  );

export function dualSettledCostLamports(op: Operation): bigint | undefined {
  // A rebalance in blocks: its plan holds no transaction (the blocks are
  // operations of their own, some replaced when one did not land), so its
  // reservation stays at the worst case for the day.
  if (op.reshapeEpisode) return undefined;
  if (!dualOperationSettled(op)) return undefined;
  const unsent = (step: Operation["steps"][number]) =>
    !!step.signature && step.status === "failed" && !stepBroadcast(op, step);
  const strip = (step: Operation["steps"][number]) =>
    unsent(step) ? { ...step, signature: undefined } : step;
  return followSettledCostLamports({
    ...op,
    status: op.status === "partial" && !op.cancelledAt ? "failed" : op.status,
    steps: op.steps.map(strip),
    ...(op.previousAttempts
      ? { previousAttempts: op.previousAttempts.map(strip) }
      : {}),
  });
}

export function dualAbandonedHalf(
  rule: Pick<
    AutoGridDualRule,
    | "id"
    | "pendingOperation"
    | "lastMoveAt"
    | "lastAuto"
    | "halfRebalance"
    | "settings"
    | "currentShape"
  >,
  op: Operation | undefined,
) {
  if (!op || rule.halfRebalance || op.id === rule.pendingOperation)
    return false;
  const dual = op.input.autoGridDual;
  if (
    dual?.kind !== "rebalance" ||
    dual.ruleId !== rule.id ||
    dual.auto !== true ||
    dual.now === true ||
    dual.outOfBand !== undefined ||
    !dualSameShape(dual.shape, dualCurrentShape(rule)) ||
    op.input.reshapeMode !== "sides" ||
    op.cancelledAt ||
    op.status === "completed" ||
    !dualOperationSettled(op)
  )
    return false;
  const liquidity = op.steps.filter(
    (s) => s.reshapeBlock?.kind === "liquidity",
  );
  if (
    !liquidity.some((s) => s.status === "confirmed") ||
    liquidity.every((s) => s.status === "confirmed")
  )
    return false;
  // Nothing moved or was found in the shape after it.
  const created = Date.parse(op.createdAt);
  const after = (at: string | undefined) => {
    const t = Date.parse(at || "");
    return Number.isFinite(t) && t >= created;
  };
  return (
    Number.isFinite(created) &&
    !after(rule.lastMoveAt) &&
    !after(rule.lastAuto?.at)
  );
}

/** Failures that are not the price: the Auto Grid's backoff (retryFailure:
 * 10 s doubling, to 120 s), never a pause; the owner is told at most once
 * every DUAL_FAILURE_NOTICE_MS. */
export const DUAL_FAILURE_BACKOFF_MAX_MS = 120_000;
export const dualFailureDelayMs = (failures: number) =>
  Math.min(
    DUAL_FAILURE_BACKOFF_MAX_MS,
    10_000 * 2 ** Math.min(Math.max(0, failures - 1), 4),
  );
export const DUAL_FAILURE_NOTICE_MS = 10 * 60_000;
/** The same move refused this many times in a row by the size or the compute
 * limit of one transaction pauses the rule (the Auto Grid's
 * FOLLOW_TOO_LARGE_PAUSE_AT); the refusals before it are confirmed quietly,
 * DUAL_TOO_LARGE_RETRY_MS apart. */
export const DUAL_TOO_LARGE_PAUSE_AT = 3;
export const DUAL_TOO_LARGE_RETRY_MS = 60_000;
/** A linked plan that was never sent is released after this long. */
const STALE_PLAN_MS = 120_000;
/** Said once the half rebalance is whole (the landing that finished it). */
export const DUAL_HALF_COMPLETED =
  "O rebalanceamento que tinha ficado pela metade está completo: a posição toda está no formato.";
/** The words of a rule finishing a half rebalance whose last attempt did not
 * go (the price, a failure): it goes on by itself. */
export const DUAL_HALF_FINISHING =
  "Terminando o rebalanceamento que ficou pela metade";
/** The words of a rule one side of whose automatic rebalance landed alone
 * (its half notice is said only for them, once per episode:
 * auto-grid-dual-alerts.ts). */
export const DUAL_HALF_LANDED =
  "Um lado do rebalanceamento entrou e o outro não";

/** Said with a pause that keeps a half rebalance for the owner's Retomar. */
export const DUAL_HALF_ON_RESUME =
  "Há um rebalanceamento feito pela metade nesta posição: ao retomar, ele termina no preço de então.";
/** Said with the daily budget's pause of a rule finishing a half. */
export const DUAL_HALF_ON_NEXT_DAY =
  "Há um rebalanceamento feito pela metade nesta posição: na virada do dia (meia-noite de Brasília) retomo sozinho para terminá-lo e sigo vigiando, se a pausa global estiver desligada.";

/** The global pause found when the rule would act: the Auto Grid's
 * KILL_SWITCH_RULE_MESSAGE (automation-safety.ts; a test keeps them equal, the
 * module is not imported: it loads the store). */
export const DUAL_PAUSED_BY_PAUSE =
  "Pausado pela pausa global das automações. Desative a pausa e retome esta automação quando quiser.";
export const DUAL_BUDGET_EXHAUSTED =
  "Orçamento diário do Auto Grid dual insuficiente para taxas e criação de contas. Aumente o orçamento diário em Ajustar, no card da posição no painel (funciona com o dual pausado), e retome; ou retome amanhã.";
/** The owner's "Rebalancear agora" the daily budget does not cover: only
 * refused, nothing is paused (no "retome"). */
export const DUAL_BUDGET_SHORT_NOW =
  "Orçamento diário do Auto Grid dual insuficiente para este rebalanceamento: nada foi enviado. Aumente o orçamento diário em Ajustar, no card da posição no painel, ou espere a virada do dia (meia-noite de Brasília).";
export const DUAL_OPENING_WAIT =
  "Aguardando a confirmação de todo o depósito inicial.";
/** A dollar-world rule with the dollar world switched off: the planner would
 * refuse every plan, so the rule is paused when it would act (the Auto
 * Grid's USDC_FOLLOW_OFF_REASON, in the dual's words). */
export const DUAL_USDC_WORLD_OFF =
  "Pools em dólar (USDC) desligadas: o Auto Grid dual desta posição ficou pausado e nada foi enviado. Ligue as pools em dólar nas configurações e retome.";
export const dualWorldRefusal = (
  rule: Pick<AutoGridDualRule, "quote">,
  usdcWorldOn: boolean,
) => (rule.quote === "USDC" && !usdcWorldOn ? DUAL_USDC_WORLD_OFF : undefined);
/** What a watching rule says. With the pool's bin step (a read at hand) and
 * the automatic rebalance ON it also says WHERE the next rebalance fires, as
 * the Auto Grid's "rebalanceia no bin X (−a%) na queda ou no bin Y (+b%) na
 * alta" (the chart's own bins: `dualRebalanceTriggerFor`). */
export const dualWatchingMessage = (
  rule: Pick<
    AutoGridDualRule,
    "minBin" | "maxBin" | "settings" | "referenceBin" | "lastDirection"
  >,
  binStep?: number,
) => {
  const where = dualRebalanceTriggerText(rule, rule.settings, binStep);
  return `Vigiando a faixa de ${rule.minBin} a ${rule.maxBin}. ${
    rule.settings.up.follow ? "Acompanha para cima" : "Para cima desligado"
  } · ${rule.settings.down.follow ? "acompanha para baixo" : "para baixo desligado"}.${
    // A rule stored before the automatic rebalance existed says nothing of it.
    rule.settings.autoRebalance
      ? ` ${dualAutoRebalanceText(rule.settings)}${where ? `: ${where}` : ""}.`
      : ""
  }`;
};
/** A plain watching message (any of its versions): a newer one, with the
 * trigger bins of now, may replace it without losing anything. */
const isWatchingMessage = (message: string | undefined) =>
  !message || message.startsWith("Vigiando a faixa de ");

// ---------------------------------------------------------------------------
// The owner's "Ajustar" and "Pausar"
// ---------------------------------------------------------------------------

export const dualSameShape = (a: DualShape, b: DualShape) =>
  a.kind === b.kind &&
  (a.kind !== "mix" ||
    a.bidaskPercent === (b as { bidaskPercent: number }).bidaskPercent);
/** What the owner's "Pausar" writes. */
export const DUAL_OWNER_PAUSED = "Pausado pelo dono. A posição fica como está.";

/** The fields of `next` that differ from `base`: what "Ajustar" keeps of a
 * change asked while an operation is in flight (a hysteresis turned off is
 * kept as 0: a missing key could not say it). */
export function dualSettingsChanged(
  base: AutoGridDualSettings,
  next: AutoGridDualSettings,
): Partial<AutoGridDualSettings> {
  const keys = new Set([...Object.keys(base), ...Object.keys(next)]) as Set<
    keyof AutoGridDualSettings
  >;
  const changed: Record<string, unknown> = {};
  for (const key of keys)
    if (JSON.stringify(base[key]) !== JSON.stringify(next[key]))
      changed[key] = next[key] ?? (key === "hysteresisBins" ? 0 : undefined);
  return changed as Partial<AutoGridDualSettings>;
}

/** What "Ajustar" writes for `change` on the rule as it is now, or undefined
 * when nothing changes. Each change clears only what it touches: a change of
 * what moves the band (widths, directions, triggers, out the top,
 * hysteresis) clears its marks and clock and rearms the redistribution out
 * of the band; the automatic rebalance turned off, or another current shape,
 * lets go of a half rebalance; a hysteresis turned off drops the direction
 * it kept; the automatic rebalance's switch or trigger and the budget alone
 * touch nothing else. Changing the opening's shape alone brings the current
 * one with it. The reference of the triggers is kept (the Auto Grid keeps
 * its lastBin). A watching rule's message is brought up to date; a paused one
 * keeps why. `budgetOnly`: only the daily budget changed. */
export function dualSettingsPatch(
  rule: AutoGridDualRule,
  change: DualSettingsChange,
  binStep?: number,
): { patch: Partial<AutoGridDualRule>; budgetOnly: boolean } | undefined {
  const was = rule.settings;
  // Only what the owner changed, over the settings as they are now (a
  // direction he switched since stays as he left it).
  const merged = normalizeDualSettings({ ...was, ...change.settings }) ?? was;
  const currentShape =
    change.currentShape ??
    (!dualSameShape(merged.shape, was.shape) ? merged.shape : undefined);
  const budget = change.dailyBudgetSol ?? rule.dailyBudgetSol;
  const sameSide = (a: AutoGridDualRule["settings"]["up"], b: typeof a) =>
    a.follow === b.follow && a.triggerPercent === b.triggerPercent;
  const bandChanged =
    merged.abovePercent !== was.abovePercent ||
    merged.belowPercent !== was.belowPercent ||
    !sameSide(merged.up, was.up) ||
    !sameSide(merged.down, was.down) ||
    merged.rebuildAbovePercent !== was.rebuildAbovePercent ||
    merged.rebuildAboveMinutes !== was.rebuildAboveMinutes ||
    (merged.hysteresisBins ?? 0) !== (was.hysteresisBins ?? 0);
  const autoWas = dualAutoRebalanceOf(was),
    autoNow = dualAutoRebalanceOf(merged);
  const autoChanged =
    autoWas.enabled !== autoNow.enabled ||
    autoWas.triggerPercent !== autoNow.triggerPercent ||
    (was.autoRebalance === undefined) !== (merged.autoRebalance === undefined);
  const otherCurrent =
    !!currentShape && !dualSameShape(currentShape, dualCurrentShape(rule));
  const shapeChanged = !dualSameShape(merged.shape, was.shape) || otherCurrent;
  const budgetChanged = !new Decimal(budget).eq(rule.dailyBudgetSol);
  if (!bandChanged && !autoChanged && !shapeChanged && !budgetChanged)
    return undefined;
  const direction = merged.hysteresisBins ? {} : { lastDirection: undefined };
  return {
    budgetOnly: !bandChanged && !autoChanged && !shapeChanged,
    patch: {
      settings: merged,
      ...(currentShape ? { currentShape } : {}),
      ...(budgetChanged ? { dailyBudgetSol: budget } : {}),
      ...direction,
      // What moves the band changed: its marks and clock start over, and
      // the one redistribution out of the band is rearmed (the Auto Grid's
      // belowFloorDone).
      ...(bandChanged
        ? {
            mark: undefined,
            outRedistributed: undefined,
            aboveSince: undefined,
          }
        : {}),
      // A half rebalance is the automatic rebalance's, in the current shape:
      // turned off, or another shape, lets go of it.
      ...(!autoNow.enabled || otherCurrent ? { halfRebalance: undefined } : {}),
      message:
        rule.state === "watching"
          ? dualWatchingMessage(
              { ...rule, settings: merged, ...direction },
              binStep,
            )
          : rule.message,
    },
  };
}

/** What a request kept for when the operation settles does to a pending
 * half: "pause" (Pausar), "let-go" (the automatic rebalance OFF or another
 * current shape), or nothing. */
export function dualRequestedHalf(
  rule: AutoGridDualRule,
): "pause" | "let-go" | undefined {
  if (rule.requested?.pause) return "pause";
  const patch =
    rule.requested?.settings &&
    dualSettingsPatch(rule, rule.requested.settings)?.patch;
  return patch && "halfRebalance" in patch ? "let-go" : undefined;
}

/** What the owner asked while an operation was in flight (`requested`), as
 * the rule as it is now takes it: Ajustar's change (dualSettingsPatch) and
 * "Pausar" (a rule paused meanwhile keeps why), the request cleared. */
export function dualRequestedPatch(
  rule: AutoGridDualRule,
): Partial<AutoGridDualRule> {
  const request = rule.requested;
  const change = request?.settings
    ? dualSettingsPatch(rule, request.settings)?.patch
    : undefined;
  // A mark the owner's switch wrote after the request (a direction ON with
  // the price already out: "wait for the next real movement") is his later
  // word: a change of the band asked before never clears it.
  const markLater =
    !!rule.mark &&
    !!request &&
    Date.parse(rule.mark.at) >= Date.parse(request.at);
  const { mark: _mark, ...kept } = change ?? {};
  void _mark;
  const pause = !!request?.pause && rule.state !== "paused";
  return {
    ...(markLater ? kept : change),
    requested: undefined,
    ...(pause
      ? {
          state: "paused" as const,
          pendingOperation: undefined,
          pendingKind: undefined,
          retryAfter: undefined,
          message: DUAL_OWNER_PAUSED,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// The rule of an opening
// ---------------------------------------------------------------------------

/** The side an opening leaves empty: "x" when no token X was given, "y" when
 * no token Y; undefined with both (or neither readable). */
export function dualEmptySideOf(
  input: Pick<OperationInput, "amountX" | "amountY">,
): "x" | "y" | undefined {
  const zero = (v: unknown) => {
    if (v === undefined || v === null || v === "") return true;
    const n = Number(v);
    return Number.isFinite(n) && n === 0;
  };
  const x = zero(input.amountX),
    y = zero(input.amountY);
  return x === y ? undefined : x ? "x" : "y";
}

/** The rule an Auto Grid dual opening arms, before its first broadcast: the
 * opening's band, settings and daily budget (the default when it gave none),
 * "arming" until the whole deposit landed. */
export function dualRuleFromOpening(
  op: Pick<
    Operation,
    "id" | "wallet" | "network" | "input" | "details" | "quote"
  >,
  at: string,
): AutoGridDualRule | undefined {
  const dual = op.input.autoGridDual;
  if (
    dual?.kind !== "open" ||
    op.input.action !== "open" ||
    !op.input.position ||
    !op.input.pool ||
    op.input.minBin === undefined ||
    op.input.maxBin === undefined
  )
    return undefined;
  const active = Number(op.details.activeId);
  return {
    id: dualRuleId(op.wallet, op.input.position),
    ...((op.quote ?? op.input.quote) === "USDC"
      ? { quote: "USDC" as const }
      : {}),
    network: op.network,
    wallet: op.wallet,
    pool: op.input.pool,
    position: op.input.position,
    mintX: String(op.details.tokenX ?? ""),
    mintY: String(op.details.tokenY ?? ""),
    settings: dual.settings,
    currentShape: dual.settings.shape,
    // The fixed mark of the opening: where the position was entered.
    ...dualOpenedFromOperation(op, at),
    ...(dualEmptySideOf(op.input)
      ? { openedEmptySide: dualEmptySideOf(op.input) }
      : {}),
    state: "arming",
    minBin: op.input.minBin,
    maxBin: op.input.maxBin,
    referenceBin: Number.isSafeInteger(active) ? active : op.input.maxBin,
    openingOperation: op.id,
    moves: 0,
    rebalances: 0,
    dailyBudgetSol: dual.dailyBudgetSol ?? DUAL_DAILY_BUDGET_DEFAULT_SOL,
    priorityFeeLamports: op.input.priorityFeeLamports,
    slippageBps: op.input.slippageBps,
    // No half of an earlier version to take back (adoptAbandonedHalf).
    halfAdoptChecked: true,
    message: DUAL_OPENING_WAIT,
    createdAt: at,
    updatedAt: at,
  };
}

// ---------------------------------------------------------------------------
// The daily budget
// ---------------------------------------------------------------------------

/** The worst-case cost of `op` reserved for today, or an error when it does
 * not fit the day's budget (lamports of SOL: fees, tips, rent). */
export function dualReserveBudget(
  rule: Pick<AutoGridDualRule, "budgetReservations" | "dailyBudgetSol">,
  op: Operation,
  now: number,
): NonNullable<AutoGridDualRule["budgetReservations"]> {
  const day = followBudgetDay(now);
  const reservations = rule.budgetReservations || [];
  if (reservations.some((r) => r.operationId === op.id && r.day === day))
    return reservations;
  return dualReserveAmount(rule, op.id, dualCostReservation(op), now);
}

/** A reservation of `amount` under `operationId` for today, or an error when
 * it does not fit the day's budget. */
function dualReserveAmount(
  rule: Pick<AutoGridDualRule, "budgetReservations" | "dailyBudgetSol">,
  operationId: string,
  amount: bigint,
  now: number,
): NonNullable<AutoGridDualRule["budgetReservations"]> {
  const day = followBudgetDay(now);
  const reservations = rule.budgetReservations || [];
  if (reservations.some((r) => r.operationId === operationId && r.day === day))
    return reservations;
  const used = reservations
    .filter((r) => r.day === day)
    .reduce((n, r) => n + BigInt(r.lamports), 0n);
  const cap = BigInt(
    new Decimal(rule.dailyBudgetSol).mul(1e9).floor().toFixed(0),
  );
  if (used + amount > cap) throw new Error(DUAL_BUDGET_EXHAUSTED);
  return [
    ...reservations.filter((r) => r.day === day),
    { operationId, day, lamports: amount.toString() },
  ];
}

/** Blocks of a rebalance in blocks still to send (its plan's blocks that are
 * not done nor skipped; every block of it before it started). */
export const dualBlocksLeft = (
  op: Pick<Operation, "reshapeEpisode" | "details">,
) => {
  const episode = op.reshapeEpisode;
  if (!episode) return 0;
  const left = episode.steps.filter(
    (s) => s.state === "todo" || s.state === "sent",
  ).length;
  return Math.max(1, left || Number(op.details.reshapeBlockCount) || 1);
};
/** The worst case of an operation of the dual (lamports): one transaction's
 * (followCostReservation), or, for a rebalance in blocks (its plan holds no
 * transaction; each block is an operation of its own), the Auto Grid's
 * reserve of an episode: every block left and one more round of them
 * (autoGridEpisodeReserveLamports). The same band takes no new account. */
export function dualCostReservation(op: Operation): bigint {
  if (!op.reshapeEpisode) return followCostReservation(op);
  return autoGridEpisodeReserveLamports(
    dualBlocksLeft(op),
    op.input.priorityFeeLamports,
    Math.max(op.delivery?.tipLamports || 0, op.delivery?.tipCapLamports || 0),
  );
}

const solText = (lamports: bigint | number) =>
  `${new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(4, Decimal.ROUND_UP).toFixed()} SOL`;
/** What the daily budget lacked for this operation and what to do (the Auto
 * Grid's budgetShortLines, in the dual's words): the reservation, the rent in
 * it, what was used today of the cap. Never throws (empty when the numbers
 * cannot be read). */
export function dualBudgetShortLines(
  rule: Pick<AutoGridDualRule, "budgetReservations" | "dailyBudgetSol">,
  op: Operation,
  now: number,
): string[] {
  try {
    const needed = dualCostReservation(op);
    const day = followBudgetDay(now);
    const used = (rule.budgetReservations || [])
      .filter((r) => r.day === day)
      .reduce((n, r) => n + BigInt(r.lamports), 0n);
    const cap = BigInt(
      new Decimal(rule.dailyBudgetSol).mul(1e9).floor().toFixed(0),
    );
    const lamports = (sol: unknown) => {
      const value = new Decimal(String(sol ?? 0));
      return value.isFinite() && value.gt(0)
        ? BigInt(value.mul(1e9).ceil().toFixed(0))
        : 0n;
    };
    const rent = lamports(op.details.rentEstimateSol);
    const arrays = Number(op.details.binArrayCount);
    const parts =
      rent > 0n
        ? [
            Number.isSafeInteger(arrays) && arrays > 0
              ? `${solText(rent)} de aluguel de ${countOf(arrays, "bin array novo", "bin arrays novos")} (contas da pool que a faixa ocupa pela primeira vez)`
              : `${solText(rent)} de aluguel de contas novas da pool que a faixa ocupa pela primeira vez`,
          ]
        : [];
    const what =
      op.input.action === "reposition"
        ? "movimento"
        : op.reshapeEpisode
          ? `rebalanceamento em ${dualBlocksLeft(op)} blocos`
          : "rebalanceamento";
    return [
      `Este ${what} reserva até ${solText(needed)}${parts.length ? `, dos quais ${parts.join(" e ")}` : ""}; o resto são as taxas de rede de até ${FOLLOW_FEE_ATTEMPTS} tentativas. Hoje já foram usados ${solText(used)} de ${solText(cap)}.`,
      "Nada foi assinado nem enviado: a posição está como estava.",
      `Para seguir: aumente o orçamento diário em Ajustar, no card da posição no painel (funciona com o dual pausado; hoje é de ${solText(cap)}, precisaria de pelo menos ${solText(used + needed)}), e retome; ou espere a virada do dia (meia-noite de Brasília) e retome o Auto Grid dual.`,
    ];
  } catch {
    return [];
  }
}

async function settleBudget(rule: AutoGridDualRule, d: DualDeps) {
  const reservations = rule.budgetReservations;
  if (!reservations?.length || !d.settledCost) return reservations;
  let changed = false;
  const settled = await Promise.all(
    reservations.map(async (reservation) => {
      const op = await d
        .getOperation(reservation.operationId, rule.wallet)
        .catch(() => null);
      const cost = op ? d.settledCost!(op) : undefined;
      if (cost === undefined || cost.toString() === reservation.lamports)
        return reservation;
      changed = true;
      return { ...reservation, lamports: cost.toString() };
    }),
  );
  return changed ? settled : reservations;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** It goes on by itself: a step of the movement on Telegram, over its
 * message and without sound (range-follow-notices.ts). */
const RETRIES_ALONE = { move: "step", quiet: true } as const;

function event(
  rule: AutoGridDualRule,
  type: "follow-moved" | "follow-failed" | "follow-stopped",
  title: string,
  details: string[],
  options: {
    level?: "info" | "warning" | "error";
    subject?: string;
    signature?: string;
  } & Pick<NotificationEvent, "headline" | "move" | "quiet"> = {},
): NotificationEvent {
  return {
    ...(options.headline ? { headline: options.headline } : {}),
    ...(options.move ? { move: options.move } : {}),
    ...(options.quiet ? { quiet: true } : {}),
    type,
    wallet: rule.wallet,
    pool: rule.pool,
    position: rule.position,
    level: options.level ?? (type === "follow-moved" ? "info" : "warning"),
    title,
    details,
    ...(options.signature ? { signature: options.signature } : {}),
    subject: options.subject ?? `${rule.position}:dual`,
  };
}

/** The follower refused or failed in a way that waits for the next look (no
 * state change but the backoff and the counters). */
function priceRefused(error: unknown) {
  if (error instanceof PriceMovedDuringBuild) return true;
  if (!(error instanceof SimulationRejected)) return false;
  // By the program's own answer first, then by the words it came with.
  const texts = [error.message, JSON.stringify(error.err ?? null)];
  return texts.some((t) => priceMovedError(t) || amountSlippageError(t));
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

/** One look at one rule. Never throws for a condition the follower handles
 * (it writes the rule instead); a thrown error is a bug or the store. */
export async function tickDualRule(
  rule: AutoGridDualRule,
  grant: string,
  d: DualDeps,
): Promise<void> {
  if (rule.endedAt || rule.state === "ended") return;
  // Off = nothing happens: no read, no build, no signature. Only a rule left
  // moving is looked at, in the operations store alone, so one whose
  // operation can no longer land does not lock the owner out (paused).
  if (!d.enabled()) {
    if (rule.state === "moving") await releaseWhileOff(rule, d);
    return;
  }
  // What the owner asked while an operation was in flight (Pausar,
  // Ajustar) is applied once it settled, before anything else: nothing new
  // is built in between, and nothing of it needs the vault.
  if (rule.requested && rule.state !== "moving" && rule.state !== "arming") {
    const saved = await d.save(rule, dualRequestedPatch(rule));
    d.trace?.("requested-applied", {
      rule: rule.id,
      pause: !!rule.requested.pause,
      settings: !!rule.requested.settings,
      saved: !!saved,
    });
    return;
  }
  if (!d.unlocked(rule.wallet, grant)) return;
  if (rule.openedBin === undefined) {
    const filled = await backfillOpened(rule, d);
    if (filled) rule = filled;
  }
  // A paused rule moves nothing; only a position that was closed meanwhile
  // (the owner's exit paused the rule first) ends it, looked at once a minute.
  if (rule.state === "paused") return pausedLook(rule, d);
  // No backoff holds a look: a watching rule is read during it (the price
  // going back under the trigger ends the episode: `calm`) and only its sends
  // wait (`act`); an opening or an operation in flight is settled as soon as
  // it lands, whatever wait an earlier episode left.
  if (rule.state === "arming") return settleArming(rule, d);
  if (rule.state === "moving") return settlePending(rule, grant, d);
  return watch(rule, grant, d);
}

/** A rule opened before the fixed mark existed: it is recovered ONCE per
 * process from the saved opening operation (`openingOf`); where the operation
 * does not say, the mark stays absent (nothing is invented). Idempotent: a
 * rule that has it is never touched, and the store keeps it fixed. */
const openedTried = new WeakMap<DualDeps, Set<string>>();
async function backfillOpened(rule: AutoGridDualRule, d: DualDeps) {
  if (!d.openingOf) return undefined;
  let tried = openedTried.get(d);
  if (!tried) openedTried.set(d, (tried = new Set()));
  if (tried.has(rule.id)) return undefined;
  if (tried.size > 500) tried.clear();
  tried.add(rule.id);
  try {
    const op = await d.openingOf(rule);
    const opened = op ? dualOpenedFromOperation(op) : undefined;
    if (!opened) return undefined;
    return (await d.save(rule, opened)) ?? undefined;
  } catch (error) {
    tried.delete(rule.id);
    d.trace?.("opened-backfill-failed", {
      rule: rule.id,
      message: text(error),
    });
    return undefined;
  }
}

const PAUSED_LOOK_MS = 60_000;
const pausedLooksOf = new WeakMap<DualDeps, Map<string, number>>();
async function pausedLook(rule: AutoGridDualRule, d: DualDeps) {
  let pausedLooks = pausedLooksOf.get(d);
  if (!pausedLooks) pausedLooksOf.set(d, (pausedLooks = new Map()));
  const last = pausedLooks.get(rule.id);
  if (last !== undefined && d.now() - last < PAUSED_LOOK_MS) return;
  if (pausedLooks.size > 200) pausedLooks.clear();
  pausedLooks.set(rule.id, d.now());
  let read: DualRead;
  try {
    read = await d.read(rule);
  } catch {
    return;
  }
  if (read.missing) {
    await endRule(rule, d, "A posição foi encerrada.");
    return;
  }
  await resumeHalf(rule, d, read);
}

/** A pause that keeps a half rebalance for the owner's Retomar says so. */
const keepingHalf = (rule: AutoGridDualRule, message: string) =>
  dualHalfStillOn(rule) ? `${message} ${DUAL_HALF_ON_RESUME}` : message;

/** A rule paused by the daily budget while a rebalance of it is half done
 * goes back by itself once the day of the budget turned (the owner's rule: a
 * half is never left for hours). If the global pause is on then (or the
 * rule's world is off), the pause becomes that one's, told once: only the
 * owner's Retomar lifts it, also after the global pause is switched off.
 * Any other pause waits for the owner's
 * "Retomar": his own, a move that does not fit, the dollar world, the brake
 * of paid sends, an exit of his during the pause (it rewrites the message:
 * auto-grid-dual-guard.ts) and the global pause, whose switching off never
 * resumes a rule (the kill switch's contract, automation-safety.ts). The
 * half redo itself is the watching rule's (its next look). */
async function resumeHalf(rule: AutoGridDualRule, d: DualDeps, read: DualRead) {
  // A rebalance in blocks stopped in the middle goes on the same way.
  const blocks = !!rule.blocksEpisode;
  if (
    !(dualHalfStillOn(rule) || blocks) ||
    rule.message !== DUAL_BUDGET_EXHAUSTED
  )
    return;
  if (followBudgetDay(d.now()) === followBudgetDay(Date.parse(rule.updatedAt)))
    return;
  // The half is said once: in the global pause's message, or as a line of
  // the world's notice (its own message is long already).
  if (await d.paused(rule.wallet)) {
    await pauseRule(rule, d, keepingHalf(rule, DUAL_PAUSED_BY_PAUSE));
    return;
  }
  const world = d.worldRefusal?.(rule);
  if (world) {
    await pauseRule(rule, d, world, { details: [DUAL_HALF_ON_RESUME] });
    return;
  }
  const saved = await d.save(rule, {
    state: "watching",
    minBin: read.minBin,
    maxBin: read.maxBin,
    pendingOperation: undefined,
    pendingKind: undefined,
    retryAfter: undefined,
    message: blocks
      ? "O dia do orçamento virou: retomei sozinho para terminar o rebalanceamento em blocos."
      : `${DUAL_HALF_LANDED}. O dia do orçamento virou: retomei sozinho para completar o rebalanceamento.`,
  });
  d.trace?.("half-resumed", {
    rule: rule.id,
    blocker: "budget",
    saved: !!saved,
  });
  if (saved)
    d.notify(
      event(
        saved,
        "follow-failed",
        "Auto Grid dual retomado para completar o rebalanceamento",
        [
          blocks
            ? "O dia do orçamento virou e havia um rebalanceamento em blocos parado no meio nesta posição."
            : "O dia do orçamento virou e havia um rebalanceamento feito pela metade nesta posição.",
          "Retomei o Auto Grid dual sozinho: ele termina o que falta no preço de agora e segue vigiando.",
        ],
        {
          level: "info",
          subject: `${rule.position}:dual-half-resumed:${rule.updatedAt}`,
        },
      ),
    );
}

/** What became of a rule's pending operation, from the operations store
 * alone (never the chain): "gone" when it can no longer land (missing,
 * cancelled, failed or partial with no recovery running, or a plan never
 * signed, which is cancelled here first: nothing must send it), "landed"
 * when it completed, "live" when it may still land or cannot be read. */
export async function dualPendingFate(
  rule: Pick<AutoGridDualRule, "pendingOperation" | "wallet">,
  d: Pick<DualDeps, "getOperation" | "cancel">,
): Promise<"gone" | "landed" | "live"> {
  const op = rule.pendingOperation
    ? await d
        .getOperation(rule.pendingOperation, rule.wallet)
        .catch(() => undefined)
    : null;
  if (op === undefined) return "live";
  if (!op || op.cancelledAt || op.status === "cancelled") return "gone";
  if (op.status === "completed") return "landed";
  if (
    (op.status === "failed" || op.status === "partial") &&
    op.recovery?.state !== "running"
  )
    return "gone";
  if (op.status !== "review" || !operationNeverSigned(op)) return "live";
  await d.cancel(op).catch(() => undefined);
  const after = await d.getOperation(op.id, rule.wallet).catch(() => undefined);
  return after && (after.cancelledAt || after.status === "cancelled")
    ? "gone"
    : "live";
}

export const DUAL_OFF_RELEASED =
  "O Auto Grid dual foi desligado com um movimento em andamento, que não vai mais sair: a regra ficou pausada e nada mais foi enviado. Confira em Operações; para seguir, ligue o dual e retome, ou encerre.";
/** The dual switched OFF with a rule moving: nothing can send its operation
 * any more (canDualBroadcast) and nothing is read from the chain. One that
 * can no longer land pauses the rule, quietly (the owner switched it off);
 * one that landed or may still land waits for the dual's next look once it
 * is ON. */
async function releaseWhileOff(rule: AutoGridDualRule, d: DualDeps) {
  if ((await dualPendingFate(rule, d)) !== "gone") return;
  await pauseRule(rule, d, DUAL_OFF_RELEASED, { notify: false });
}

async function endRule(rule: AutoGridDualRule, d: DualDeps, message: string) {
  await d.save(rule, {
    state: "ended",
    endedAt: stamp(d),
    pendingOperation: undefined,
    pendingKind: undefined,
    message,
  });
}

/** An entry of the audit log about the rule (the Auto Grid's appendAudit
 * calls). Never throws, never waits. */
export function dualAudit(
  d: Pick<DualDeps, "audit">,
  rule: Pick<AutoGridDualRule, "wallet" | "position">,
  level: AuditInput["level"],
  message: string,
  data: Record<string, unknown> = {},
  operation?: string,
) {
  try {
    void Promise.resolve(
      d.audit?.({
        wallet: rule.wallet,
        category: "automation",
        level,
        position: rule.position,
        ...(operation ? { operation } : {}),
        message,
        data,
      }),
    ).catch(() => undefined);
  } catch {
    /* the audit never stops the follower */
  }
}

async function pauseRule(
  rule: AutoGridDualRule,
  d: DualDeps,
  message: string,
  options: {
    notify?: boolean;
    /** More lines of the owner's notice after the message (the numbers). */
    details?: string[];
    /** Written with the pause (the rule leaves "moving"...). */
    extra?: Partial<AutoGridDualRule>;
  } = {},
) {
  // A pause ends the run of refusals of a half it keeps (halfRefused).
  const half =
    options.extra && "halfRebalance" in options.extra
      ? options.extra.halfRebalance
      : rule.halfRebalance;
  const saved = await d.save(rule, {
    ...options.extra,
    ...(half?.buildRefusedSince ? { halfRebalance: halfWithoutRun(half) } : {}),
    state: "paused",
    pendingOperation: undefined,
    pendingKind: undefined,
    message,
    retryAfter: undefined,
  });
  d.trace?.("paused", { rule: rule.id, message, saved: !!saved });
  // The pause is its own notice; a resume starts a new episode.
  if (saved) warned(d).delete(rule.id);
  if (saved)
    dualAudit(d, rule, "warning", `Auto Grid dual pausado: ${message}`, {
      reason: "automatic-pause",
      details: options.details,
      minBin: rule.minBin,
      maxBin: rule.maxBin,
    });
  if (saved && options.notify !== false)
    d.notify(
      event(
        rule,
        "follow-stopped",
        "Auto Grid dual pausado",
        [message, ...(options.details ?? [])],
        { level: "warning" },
      ),
    );
  return saved;
}

/** A refused simulation in the owner's words (the Auto Grid's plainRefusal):
 * the program's error stays in the operations log. */
const SIMULATION_REFUSED = "Simulação recusada antes da assinatura";
const plainRefusal = (reason: string) =>
  !reason.startsWith(SIMULATION_REFUSED)
    ? reason
    : /"Custom"\s*:\s*600[34]\b/.test(reason)
      ? "O preço mudou no envio. Nada foi assinado."
      : "A rede recusou a simulação. Nada foi assinado.";
/** When each rule last told the owner of a failure (in memory, as the Auto
 * Grid's job): at most one notice every DUAL_FAILURE_NOTICE_MS. */
const failureNoticesOf = new WeakMap<
  DualDeps,
  Map<string, { at: number; since: number; rangAt?: number }>
>();
/** The rules whose owner was WARNED in this episode that something did not go
 * (a failure told, a send refused by the price told with "vou tentar de
 * novo", the price-run notice): only they hear "não há mais o que mover" when
 * it ends (the Auto Grid's `failed || raced.noticed`). In memory, as the Auto
 * Grid's job. */
const warnedOf = new WeakMap<DualDeps, Set<string>>();
const warned = (d: DualDeps) => {
  let set = warnedOf.get(d);
  if (!set) warnedOf.set(d, (set = new Set()));
  if (set.size > 500) set.clear();
  return set;
};
/** The spacing of the failure notices of an episode: the first
 * FOLLOW_REPEAT_FREE failures at most every DUAL_FAILURE_NOTICE_MS, a failure
 * that keeps repeating after them at most every FOLLOW_REPEAT_NOTICE_MS (6 h,
 * the Auto Grid's repeated refusals). */
export const dualFailureNoticeSpacingMs = (failures: number) =>
  failures > FOLLOW_REPEAT_FREE
    ? FOLLOW_REPEAT_NOTICE_MS
    : DUAL_FAILURE_NOTICE_MS;

/** A failure that is not the price (the Auto Grid's retryFailure): counted,
 * backed off (10 s doubling to 120 s), never a pause; the rule keeps trying
 * and the owner hears of it at most every 10 minutes. The first ones are a
 * step of the movement, without sound; one that stands (the wallet short of
 * SOL, or FOLLOW_REPEAT_GROW_AFTER_MS of failures in a row) may be waiting
 * for the owner: it is told at once, and rings, never twice within
 * FOLLOW_STUCK_MS (the price in and out of the trigger starts another run of
 * failures each time). */
async function failure(
  rule: AutoGridDualRule,
  d: DualDeps,
  error: unknown,
  /** Written with the counters (the rule leaves "moving", the budget...). */
  extra: Partial<AutoGridDualRule> = {},
  /** The least wait (a send that paid: the spacing of its run). */
  atLeastMs = 0,
) {
  const failures = (rule.failures ?? 0) + 1;
  const reason = text(error) || "Erro desconhecido.";
  const delay = Math.max(dualFailureDelayMs(failures), atLeastMs);
  const seconds = Math.round(delay / 1000);
  d.trace?.("failure", { rule: rule.id, failures, delay, message: reason });
  const saved = await d.save(rule, {
    ...extra,
    failures,
    retryAfter: d.now() + delay,
    message: `Auto Grid dual ativo: ${reason} Nova verificação automática em ${seconds} s; não precisa retomar manualmente.`,
  });
  if (!saved) return saved;
  dualAudit(
    d,
    rule,
    "warning",
    "Auto Grid dual: falha ao mover ou rebalancear.",
    {
      error: reason,
      failures,
      retryInMs: delay,
    },
  );
  let notices = failureNoticesOf.get(d);
  if (!notices) failureNoticesOf.set(d, (notices = new Map()));
  const last = notices.get(rule.id);
  const since = failures > 1 ? (last?.since ?? d.now()) : d.now();
  const stands =
    failures > FOLLOW_REPEAT_FREE &&
    (classifyFollowFailure(error)?.kind === "sol-short" ||
      d.now() - since >= FOLLOW_REPEAT_GROW_AFTER_MS);
  const rangAt = last?.rangAt;
  const mayRing = rangAt === undefined || d.now() - rangAt >= FOLLOW_STUCK_MS;
  const rangNow = rangAt !== undefined && rangAt >= since;
  if (last) notices.set(rule.id, { ...last, since });
  if (
    last === undefined ||
    d.now() - last.at >= dualFailureNoticeSpacingMs(failures) ||
    (stands && !rangNow && mayRing)
  ) {
    notices.set(rule.id, {
      at: d.now(),
      since,
      rangAt: stands ? d.now() : rangAt,
    });
    warned(d).add(rule.id);
    if (notices.size > 200) notices.delete(notices.keys().next().value!);
    const refused =
      reason.startsWith(SIMULATION_REFUSED) ||
      error instanceof SimulationRejected;
    d.notify(
      event(
        saved,
        "follow-failed",
        stands
          ? "Auto Grid dual: sigo sem conseguir mover"
          : refused
            ? "Auto Grid dual: o movimento não saiu"
            : "Auto Grid dual: conferindo de novo",
        [
          plainRefusal(reason),
          `Vou tentar de novo sozinho em ${seconds} s (${failures} ${failures === 1 ? "falha" : "falhas seguidas"}). O Auto Grid dual segue ativo; não precisa retomar.`,
        ],
        {
          level: "warning",
          subject: `${rule.position}:dual-retry:${Math.floor(d.now() / DUAL_FAILURE_NOTICE_MS)}`,
          ...(stands ? { move: "end" as const } : RETRIES_ALONE),
        },
      ),
    );
  }
  return saved;
}

/** An attempt to finish a half refused before it reached the chain (its
 * plan, or the simulation of its bytes, signed or not) by a refusal that
 * comes back at the same price, for this long in a row with at least
 * DUAL_HALF_STUCK_AT refusals, lets go of the half: a preset that needs more
 * units than a side has, a side too small to redistribute, an amount the
 * simulation refuses (6003) again and again at the same active bin are not
 * built for hours (a refusal by the price at another bin is the market
 * moving: never counted, the half is finished when it lets it), and the
 * triggers inside the band act again (the next move or rebalance that lands
 * makes the position whole). The window the half had before the current rules. The RPC
 * failing is not a refusal of the plan: it neither counts nor ends the run.
 * A send that reached the chain (the brake of paid sends counts it), a
 * pause, the owner's Retomar and the price out of the band end it. ("Already
 * in the shape", the leftover and a side too large have their own ways.) */
export const DUAL_HALF_STUCK_MS = 30 * 60_000;
export const DUAL_HALF_STUCK_AT = 3;
/** The half without its run of refusals (a new run starts at the next). */
export const halfWithoutRun = (
  half: NonNullable<AutoGridDualRule["halfRebalance"]>,
) => ({
  since: half.since,
  tries: half.tries,
});
/** One more refusal of an attempt to finish a half before it reached the
 * chain (`signed`: its bytes were signed, a try of the half): retried as a
 * refusal by the price (`price`, built at `bin`) or a failure, with their
 * spacing and notices, or the half let go of once its run lasted
 * DUAL_HALF_STUCK_MS, told once. */
async function halfRefused(
  rule: AutoGridDualRule,
  d: DualDeps,
  error: unknown,
  extra: Partial<AutoGridDualRule>,
  how: { price: boolean; signed?: Operation; bin?: number },
) {
  const half = rule.halfRebalance;
  const tries = half && how.signed ? { tries: half.tries + 1 } : {};
  const retry = (next: Partial<AutoGridDualRule>) =>
    how.price
      ? priceRace(rule, d, next, how.signed, true)
      : failure(rule, d, error, next);
  if (!half) return retry(extra);
  // The RPC failing: retried with the failure's backoff, the run untouched.
  if (!how.price && transientRpcFailure(error))
    return retry({ ...extra, halfRebalance: { ...half, ...tries } });
  // A refusal by the price at another active bin than the last one is the
  // market moving (a race): retried, never counted (the half is finished
  // once the price lets it); only one that repeats at the same bin is.
  const bin =
    how.bin !== undefined && Number.isSafeInteger(how.bin)
      ? how.bin
      : undefined;
  if (how.price && (bin === undefined || half.priceRefusedBin !== bin))
    return retry({
      ...extra,
      halfRebalance: {
        ...half,
        ...tries,
        ...(bin !== undefined ? { priceRefusedBin: bin } : {}),
      },
    });
  const since = half.buildRefusedSince ?? stamp(d);
  const refusals = (half.buildRefusals ?? 0) + 1;
  const lasted = d.now() - Date.parse(since);
  if (!(refusals >= DUAL_HALF_STUCK_AT && lasted >= DUAL_HALF_STUCK_MS))
    return retry({
      ...extra,
      halfRebalance: {
        ...half,
        ...tries,
        buildRefusedSince: since,
        buildRefusals: refusals,
      },
    });
  const reason = text(error) || "Erro desconhecido.";
  const minutes = Math.round(lasted / 60_000);
  const saved = await d.save(rule, {
    ...extra,
    halfRebalance: undefined,
    failures: undefined,
    refusedAt: undefined,
    refusedSends: undefined,
    retryAfter: undefined,
    message: `Auto Grid dual ativo: soltei o rebalanceamento que ficou pela metade, porque o que falta foi recusado antes do envio por ${minutes} min (nada foi pago por isso): ${plainRefusal(reason)} O próximo gatilho refaz a posição inteira.`,
  });
  d.trace?.("half-released", {
    rule: rule.id,
    reason: how.price ? "price-refused" : "build-refused",
    refusals,
    since,
    message: reason,
    saved: !!saved,
  });
  if (!saved) return saved;
  dualAudit(
    d,
    rule,
    "warning",
    "Auto Grid dual: rebalanceamento pela metade solto, o que falta foi recusado antes do envio.",
    { error: reason, refusals, since, tries: half.tries },
  );
  warned(d).delete(rule.id);
  d.notify(
    event(
      saved,
      "follow-failed",
      "Auto Grid dual: soltei o rebalanceamento pela metade",
      [
        plainRefusal(reason),
        `Tentei terminar por ${minutes} min (${refusals} vezes) e a montagem ou a simulação recusou todas as vezes, antes do envio: nada foi enviado nem pago por isso.`,
        "A liquidez está toda na pool, mas pela metade. O próximo gatilho (rebalanceamento ou movimento da faixa) refaz a posição inteira; ou use Rebalancear agora. O Auto Grid dual segue ativo.",
      ],
      {
        level: "warning",
        subject: `${rule.position}:dual-half-let-go:${half.since}`,
      },
    ),
  );
  return saved;
}

/** A send, or a build, refused by the price: nothing was signed or only the
 * network fee was paid. Retried at 5, 10 and 20 s, then growing
 * (followRefusedRetryMs), by the hold of the rule. A SIGNED send that was
 * refused (`sent`) paid its fees: the owner is told of each one, with how
 * many in a row and when it tries again (the Auto Grid's notice); the owner's
 * own "Rebalancear agora" and the one redistribution out of the band are not
 * repeated. An attempt to finish a half is told when it reached the chain
 * (it paid); refused before, it is retried quietly, its streak told once. */
async function priceRace(
  rule: AutoGridDualRule,
  d: DualDeps,
  extra: Partial<AutoGridDualRule> = {},
  sent?: Operation,
  /** A build or a send of the finishing of a half refused before it was
   * signed (no operation to tell it). */
  finishHalf = false,
) {
  const refusedSends = (rule.refusedSends ?? 0) + 1;
  const dual = sent?.input.autoGridDual;
  const manual = dual?.kind === "rebalance" && dual.now === true;
  const outside = dual?.kind === "rebalance" && dual.outOfBand !== undefined;
  const retryS = Math.round(followRefusedRetryMs(refusedSends) / 1000);
  // Finishing a half rebalance: each attempt is retried until it is whole,
  // and the owner already heard that it is half (he hears again when it is
  // complete): an attempt refused before it reached the chain is said only
  // in the rule's message and the trail; one refused ON chain paid its fees
  // and is told, as any other.
  const finishing =
    !manual &&
    !outside &&
    (finishHalf || (dual?.kind === "rebalance" && dual.finishHalf === true));
  const onChain = !!sent && dualSendPaid(sent);
  const saved = await d.save(rule, {
    refusedAt: stamp(d),
    refusedSends,
    message: manual
      ? "O preço andou mais que a tolerância durante o envio do seu Rebalancear agora e a rede o recusou; nada foi movido. Não repito o seu pedido sozinho: peça de novo para ver a prévia no preço de agora."
      : outside
        ? "O preço andou mais que a tolerância durante o envio da redistribuição fora da faixa e a rede a recusou; nada foi movido. Não repito: ela sai uma vez e só um movimento real a rearma."
        : finishing
          ? `${DUAL_HALF_FINISHING}: o preço andou mais que a tolerância (${refusedSends} ${refusedSends === 1 ? "vez" : "seguidas"}). A liquidez está toda na pool; refaço no preço de agora em ${retryS} s, até completar.`
          : `O preço andou mais que a tolerância antes da transação entrar (${refusedSends} ${refusedSends === 1 ? "vez" : "seguidas"}). Nada foi movido; tento de novo sozinho em ${retryS} s.`,
    ...extra,
  });
  d.trace?.("price-refused", {
    rule: rule.id,
    refusedSends,
    retryInMs: followRefusedRetryMs(refusedSends),
    sent: !!sent,
    ...(sent ? { operation: sent.id } : {}),
    ...(finishing ? { finishHalf: true } : {}),
  });
  if (finishing && !onChain) {
    // Refused before the send (this one paid nothing): quiet, but a streak
    // is told once, with how many of its tries did reach the chain (the run
    // of paid sends, which this unpaid one ends no earlier than a landing).
    if (saved && refusedSends === FOLLOW_REFUSED_STREAK_ALERT) {
      const paid = Math.min(saved.unlandedRun?.count ?? 0, refusedSends - 1);
      d.notify(
        event(
          rule,
          "follow-failed",
          "Auto Grid dual: preço andando rápido",
          [
            paid
              ? `${refusedSends} tentativas seguidas de terminar o rebalanceamento pela metade não entraram por causa do preço: ${paid} ${paid === 1 ? "chegou à rede e pagou" : "chegaram à rede e pagaram"} a taxa, as outras foram recusadas antes do envio. A liquidez está toda na pool, mas pela metade.`
              : `${refusedSends} tentativas seguidas de terminar o rebalanceamento pela metade foram recusadas pelo preço antes do envio (nada foi pago). A liquidez está toda na pool, mas pela metade.`,
            `Sigo tentando, com espaço cada vez maior; se for recusado no mesmo preço por ${DUAL_HALF_STUCK_MS / 60_000} min, solto a metade e aviso. Pause o Auto Grid dual se preferir parar.`,
          ],
          { level: "warning", subject: `${rule.position}:dual-race` },
        ),
      );
    }
    return saved;
  }
  if (saved && sent && !manual && !outside && !finishing)
    warned(d).add(rule.id);
  if (saved && !sent && refusedSends === FOLLOW_REFUSED_STREAK_ALERT)
    warned(d).add(rule.id);
  const setupPaid = !!sent?.steps.some((s) => s.status === "confirmed");
  if (saved && sent)
    d.notify(
      event(
        rule,
        "follow-failed",
        manual
          ? "Auto Grid dual: Rebalancear agora, o preço andou durante o envio"
          : outside
            ? "Auto Grid dual: o preço andou durante o envio da redistribuição fora da faixa"
            : finishing
              ? "Auto Grid dual: o preço andou ao terminar o rebalanceamento pela metade"
              : "Auto Grid dual: o preço andou durante o envio, vou tentar de novo",
        [
          "O preço andou mais que a tolerância enquanto a transação era enviada, e a rede a recusou.",
          finishing
            ? `A liquidez está toda na pool, mas o rebalanceamento segue pela metade; ${setupPaid ? "foram pagas as taxas de rede e a preparação das contas de token, que já fica feita para a próxima tentativa" : "só as taxas de rede foram pagas"}.`
            : setupPaid
              ? "A faixa e a liquidez ficaram como estavam; foram pagas as taxas de rede e a preparação das contas de token, que já fica feita para a próxima tentativa."
              : "A faixa e a liquidez ficaram como estavam; só as taxas de rede foram pagas.",
          manual
            ? "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Peça de novo para ver a prévia no preço de agora. O Auto Grid dual segue ativo."
            : outside
              ? "Era a redistribuição automática fora da faixa: ela sai uma vez e não repito esta. Volta a valer depois de um movimento real (faixa movida ou rebalanceamento). O Auto Grid dual segue ativo."
              : finishing
                ? `Tento terminar sozinho em ${retryS} s, no preço de então (${refusedSends} ${refusedSends === 1 ? "envio recusado" : "envios recusados seguidos"}). O Auto Grid dual segue ativo.`
                : `Tento de novo sozinho em ${retryS} s, se o preço ainda pedir (${refusedSends} ${refusedSends === 1 ? "envio recusado" : "envios recusados seguidos"}). O Auto Grid dual segue ativo.`,
          ...(refusedSends >= FOLLOW_REFUSED_STREAK_ALERT
            ? [
                manual
                  ? `Já são ${refusedSends} envios recusados seguidos: o preço anda mais rápido que o envio. Se preferir parar de pagar taxas por isso, pause o Auto Grid dual no card da posição.`
                  : `Já são ${refusedSends} envios recusados seguidos: o preço anda mais rápido que o envio. Com ${GRID_UNLANDED_PAUSE_AT} envios pagos seguidos sem entrar (ou 1 hora), o Auto Grid dual pausa sozinho; para parar antes, pause-o no card da posição.`,
              ]
            : []),
        ],
        {
          level: "warning",
          subject: `${rule.position}:dual-refused:${sent.id}`,
          // As the Auto Grid's: only what it does not repeat by itself, or
          // a long streak, rings.
          ...(manual || outside || refusedSends >= FOLLOW_REFUSED_STREAK_ALERT
            ? { move: "end" as const }
            : RETRIES_ALONE),
          signature: [...sent.steps].reverse().find((s) => s.signature)
            ?.signature,
        },
      ),
    );
  else if (saved && refusedSends === FOLLOW_REFUSED_STREAK_ALERT)
    d.notify(
      event(
        rule,
        "follow-failed",
        "Auto Grid dual: preço andando rápido",
        [
          `${refusedSends} tentativas seguidas recusadas pelo preço. Segue tentando, com espaço cada vez maior; pause o Auto Grid dual se preferir parar.`,
        ],
        { level: "warning", subject: `${rule.position}:dual-race` },
      ),
    );
  return saved;
}

/** The run of paid sends that did not land with this one (the Auto Grid's
 * `gridUnlandedRun`), when it reached the chain; else undefined. */
function unlandedRunWith(
  rule: AutoGridDualRule,
  d: DualDeps,
  op: Operation,
  half: boolean,
) {
  return dualSendPaid(op)
    ? gridUnlandedRun(rule.unlandedRun, d.now(), half)
    : undefined;
}
/** The run as the rule keeps it (without the decision). */
const unlandedRunOf = ({
  brake: _brake,
  ...run
}: ReturnType<typeof gridUnlandedRun>): NonNullable<
  AutoGridDualRule["unlandedRun"]
> => (void _brake, run);
/** The brake of the paid sends that do not land (gridUnlandedRun): the rule
 * PAUSES with one notice, saying what happened and how to go on. A half
 * rebalance stays the follower's: the owner's Retomar finishes it. */
async function unlandedPause(
  rule: AutoGridDualRule,
  d: DualDeps,
  run: ReturnType<typeof gridUnlandedRun>,
  extra: Partial<AutoGridDualRule>,
) {
  const half = !!(extra.halfRebalance ?? rule.halfRebalance);
  const minutes = Math.round(
    (Date.parse(run.last) - Date.parse(run.since)) / 60_000,
  );
  const span =
    minutes < 1
      ? "menos de 1 min"
      : minutes < 120
        ? `${minutes} min`
        : `${Math.round(minutes / 60)} h`;
  d.trace?.("unlanded-sends-pause", {
    rule: rule.id,
    count: run.count,
    since: run.since,
    half,
  });
  return pauseRule(
    rule,
    d,
    half
      ? `Pausado: ${run.count} envios pagos seguidos sem completar o rebalanceamento, que ficou pela metade (a liquidez está toda na pool). Retome no card da posição para terminar.`
      : `Pausado: ${run.count} envios pagos seguidos foram recusados ou falharam, sem nenhum entrar. A posição está como estava. Retome no card da posição quando o preço acalmar.`,
    {
      extra: { ...extra, unlandedRun: unlandedRunOf(run) },
      details: [
        `Foram ${run.count} envios seguidos em ${span}, e cada um pagou a taxa de rede. Pausei para não seguir pagando por isso.`,
        half
          ? "Ao retomar, termino o rebalanceamento que ficou pela metade, no preço de então."
          : "Ao retomar, sigo vigiando a faixa como antes.",
      ],
    },
  );
}

const tooLargeLimit = (cause: "size" | "compute") =>
  cause === "size"
    ? "passa do tamanho máximo de 1232 bytes"
    : "passa do limite de computação de 1.4 milhão de unidades";
const belowMinimum = (error: unknown) =>
  classifyFollowFailure(error)?.kind === "below-minimum";
/** The move or the automatic rebalance did not fit one transaction, or left
 * a bin under Meteora's minimum liquidity (the Auto Grid's
 * tooLargeRefused): confirmed quietly a minute later, and the third
 * refusal in a row pauses the rule with what to do. */
async function tooLarge(
  rule: AutoGridDualRule,
  d: DualDeps,
  error: unknown,
  what: Launch,
  read: Partial<Pick<DualRead, "binStep">>,
  extra: Partial<AutoGridDualRule> = {},
) {
  const classified = classifyFollowFailure(error);
  const minimum = classified?.kind === "below-minimum";
  const run = minimum
    ? d.now() - (rule.belowMinimumAt ?? 0) <= BELOW_MINIMUM_RUN_MS
    : rule.belowMinimumAt === undefined;
  const refusals = (run ? (rule.tooLargeRefusals ?? 0) : 0) + 1;
  const width = rule.maxBin - rule.minBin + 1;
  const name = what.kind === "move" ? "O movimento" : "O rebalanceamento";
  if (minimum) {
    d.trace?.("below-minimum", { rule: rule.id, refusals });
    if (refusals < DUAL_TOO_LARGE_PAUSE_AT)
      return d.save(rule, {
        ...extra,
        tooLargeRefusals: refusals,
        belowMinimumAt: d.now(),
        retryAfter: d.now() + DUAL_TOO_LARGE_RETRY_MS,
        message: `${name} foi recusado: ${BELOW_MINIMUM}. Nada foi enviado e a posição está como estava. Confiro de novo em 1 minuto; se for recusado de novo, o Auto Grid dual pausa e diz o que fazer.`,
      });
    return pauseRule(
      rule,
      d,
      `${name} foi recusado ${refusals} vezes em poucos minutos: ${BELOW_MINIMUM}. Auto Grid dual pausado; nada foi enviado e a posição está como estava.`,
      {
        extra: { ...extra, tooLargeRefusals: undefined },
        details: [
          `Acontece quando o valor da posição é pouco para os ${width} bins da faixa.`,
          "Para seguir: adicione liquidez à posição e retome, ou feche a posição e abra de novo com menos bins.",
        ],
      },
    );
  }
  const cause = classified?.kind === "too-large" ? classified.cause : "size";
  const limit = tooLargeLimit(cause);
  d.trace?.("too-large", { rule: rule.id, refusals, cause });
  if (refusals < DUAL_TOO_LARGE_PAUSE_AT)
    return d.save(rule, {
      ...extra,
      tooLargeRefusals: refusals,
      belowMinimumAt: undefined,
      retryAfter: d.now() + DUAL_TOO_LARGE_RETRY_MS,
      message: `${name} não cabe em uma transação da Solana (${limit}). Nada foi enviado e a posição está como estava. Confiro de novo em 1 minuto; se não couber de novo, o Auto Grid dual pausa e diz o que fazer.`,
    });
  if (what.kind === "move")
    return pauseRule(
      rule,
      d,
      `O movimento não cabe em uma transação da Solana: a faixa de ${width} bins ${limit}, ${refusals} vezes seguidas. Auto Grid dual pausado; nada foi enviado e a posição está como estava.`,
      {
        extra: { ...extra, tooLargeRefusals: undefined },
        details: [
          "A largura é o que faz o movimento grande: ele retira de todos os bins da faixa e deposita em outros tantos. Na mesma largura, não cabe em nenhuma tentativa.",
          `Para seguir: feche a posição e abra uma faixa mais estreita (com o acompanhamento ligado a faixa inteira cabe até ${DUAL_MAX_SIDE_BINS} bins), ou desligue o acompanhamento e use só o Rebalancear agora.`,
        ],
      },
    );
  const max =
    read.binStep === undefined
      ? undefined
      : dualAutoMaxFittingTrigger(rule, read.binStep);
  return pauseRule(
    rule,
    d,
    `O rebalanceamento automático não cabe em uma transação da Solana com o preço neste ponto da faixa de ${width} bins (${limit}), ${refusals} vezes seguidas. Auto Grid dual pausado; nada foi enviado e a posição está como estava.`,
    {
      extra: { ...extra, tooLargeRefusals: undefined },
      details: [
        `Cada lado do rebalanceamento cabe numa transação de até ${DUAL_MAX_SIDE_BINS} bins. ${max !== undefined ? `O maior gatilho que cabe nos dois sentidos nesta faixa é ${String(max)}%.` : "Nenhum gatilho cabe nos dois sentidos nesta faixa."}`,
        max !== undefined
          ? "Para seguir: diminua o gatilho do rebalanceamento automático no Ajustar e retome, ou feche a posição e abra uma faixa mais estreita."
          : "Para seguir: feche a posição e abra uma faixa mais estreita, ou desligue o rebalanceamento automático e retome.",
      ],
    },
  );
}

/** The one redistribution out of the band did not go (the daily budget, the
 * shape, its size, a failure of its build): this exit counts as handled, the
 * rule keeps running and is never paused for it (the Auto Grid's below-floor
 * redistribution); only a real movement rearms it. */
async function outOfBandSkipped(
  rule: AutoGridDualRule,
  d: DualDeps,
  side: DualSide,
  reason: string,
  extra: Partial<AutoGridDualRule> = {},
  notify = true,
) {
  const where = side === "down" ? "abaixo" : "acima";
  const saved = await d.save(rule, {
    ...extra,
    outRedistributed: dualMarkSide(rule, side, stamp(d)),
    message: `Auto Grid dual: preço ${where} da faixa, acompanhar desse lado desligado. ${reason} A redistribuição na mesma faixa não foi feita (nada enviado); só um movimento real a rearma.`,
  });
  d.trace?.("out-of-band-skipped", { rule: rule.id, side, reason });
  if (saved && notify)
    d.notify(
      event(
        rule,
        "follow-failed",
        "Auto Grid dual: redistribuição fora da faixa não feita",
        [
          reason,
          "Nada foi assinado nem enviado e a regra segue ativa. Volta a valer depois de um movimento real (faixa movida ou rebalanceamento) e de uma nova saída da faixa.",
        ],
        {
          level: "info",
          subject: `${rule.position}:dual-out:${rule.minBin}:${side}`,
        },
      ),
    );
  return saved;
}

/** The automatic rebalance was built and the position is already in the
 * shape: nothing is sent and it counts as handled. The reference becomes the
 * price now (as after a rebalance that landed), so it does not look again
 * until the price has walked another trigger from here; the marks are not
 * cleared (nothing moved). */
async function alreadyShaped(
  rule: AutoGridDualRule,
  d: DualDeps,
  activeId: number,
  reason: string,
  extra: Partial<AutoGridDualRule> = {},
) {
  const inside = activeId >= rule.minBin && activeId <= rule.maxBin;
  const direction = inside
    ? dualDirectionAfter(
        rule.settings,
        rule.referenceBin,
        activeId,
        rule.lastDirection,
      )
    : undefined;
  const saved = await d.save(rule, {
    ...extra,
    ...(inside ? { referenceBin: activeId } : {}),
    ...(direction ? { lastDirection: direction } : {}),
    refusedAt: undefined,
    refusedSends: undefined,
    retryAfter: undefined,
    failures: undefined,
    tooLargeRefusals: undefined,
    lastAuto: {
      at: stamp(d),
      bin: activeId,
      ref: inside ? activeId : rule.referenceBin,
      outcome: "already-shaped",
    },
    message: `Rebalanceamento automático: ${reason}`,
  });
  // The finishing of a half found the position whole already: the owner, who
  // heard it was half, hears it is complete (once).
  if (saved && rule.halfRebalance && !saved.halfRebalance) {
    d.trace?.("half-completed", {
      rule: rule.id,
      tries: rule.halfRebalance.tries,
      since: rule.halfRebalance.since,
      by: "already-shaped",
    });
    d.notify(
      event(
        saved,
        "follow-failed",
        "Auto Grid dual: rebalanceamento completo",
        [DUAL_HALF_COMPLETED, "Nada mais foi enviado: não faltava nada."],
        {
          level: "info",
          subject: `${rule.position}:dual-half-done:${rule.halfRebalance.since}`,
          move: "end",
        },
      ),
    );
  }
  return saved;
}

/** Why an automatic rebalance is DEFERRED (nothing is signed, the rule is not
 * paused and no failure is counted: it is not what repeats at any price):
 * - "leftover": the shape would leave more than 0.1% of a token outside the
 *   position (Curve does), or the SDK could not build it.
 * It looks again after the wait, when the price is somewhere else. The owner
 * is told ONCE per episode: a new episode is a new reference (a rebalance or a
 * move landed, or the position was found in the shape), and its subject says
 * which, so the notifier's per-subject cooldown and 24 h dedupe let it pass.
 * (The daily budget and a side too large for one transaction are no longer
 * deferrals: they pause the rule with the numbers, as the Auto Grid's.) */
export const DUAL_AUTO_LEFTOVER_RETRY_MS = 10 * 60_000;
const DEFERRALS = {
  leftover: {
    retryMs: DUAL_AUTO_LEFTOVER_RETRY_MS,
    level: "warning" as const,
    title: "Auto Grid dual: rebalanceamento automático adiado pela forma",
    reason: (_rule: AutoGridDualRule, message?: string) =>
      message ?? DUAL_LEFTOVER_TEXT,
    detail: () =>
      "Nada foi enviado e a regra segue ativa. Mude a forma atual para Bid-Ask, Spot ou Bid-Ask + Spot (Ajustar) para o automático voltar a rebalancear.",
  },
};
async function deferAuto(
  kind: keyof typeof DEFERRALS,
  rule: AutoGridDualRule,
  d: DualDeps,
  activeId: number,
  options: {
    extra?: Partial<AutoGridDualRule>;
    message?: string;
  } = {},
) {
  const how = DEFERRALS[kind];
  const episode = !(
    rule.lastAuto?.outcome === kind && rule.lastAuto.ref === rule.referenceBin
  );
  const reason = how.reason(rule, options.message);
  const saved = await d.save(rule, {
    ...options.extra,
    retryAfter: d.now() + how.retryMs,
    lastAuto: {
      at: stamp(d),
      bin: activeId,
      ref: rule.referenceBin,
      outcome: kind,
    },
    message: `Rebalanceamento automático adiado: ${reason} A regra segue ativa e tenta de novo em ${how.retryMs / 60_000} min.`,
  });
  if (saved && episode)
    d.notify(
      event(rule, "follow-failed", how.title, [reason, how.detail()], {
        level: how.level,
        subject: `${rule.position}:dual-auto-${kind}:${rule.referenceBin}`,
      }),
    );
  return saved;
}
/** The move or the rebalance does not fit one transaction. */
const isTooLarge = (error: unknown) =>
  classifyFollowFailure(error)?.kind === "too-large";
/** The shape left too much dust out, or the SDK could not build it. */
const autoLeftover = (what: Launch, error: unknown) =>
  what.kind === "rebalance" &&
  what.auto === true &&
  (error instanceof DualLeftoverTooBig || dualSdkAssertion(error));
const leftoverWords = (error: unknown) =>
  error instanceof DualLeftoverTooBig ? error.message : DUAL_BUILD_REFUSED_TEXT;

async function settleArming(rule: AutoGridDualRule, d: DualDeps) {
  const op = rule.openingOperation
    ? await d.getOperation(rule.openingOperation, rule.wallet)
    : null;
  if (!op) {
    // The opening was never stored (or was purged): nothing landed.
    let read: DualRead | undefined;
    try {
      read = await d.read(rule);
    } catch {
      return;
    }
    if (read.missing) await d.remove(rule);
    return;
  }
  if (op.status === "completed") {
    let read: DualRead;
    try {
      read = await d.read(rule);
    } catch {
      return;
    }
    if (read.missing) return; // a lagging node: the next look decides
    const bins = dualSideBins(rule.settings, read.binStep);
    // The band was drawn around the active bin: the Y side ends at it.
    const reference = bins.ok
      ? read.minBin + bins.belowBins - 1
      : rule.referenceBin;
    await d.save(rule, {
      state: "watching",
      minBin: read.minBin,
      maxBin: read.maxBin,
      referenceBin: reference,
      openingOperation: undefined,
      message: dualWatchingMessage(
        {
          ...rule,
          minBin: read.minBin,
          maxBin: read.maxBin,
          referenceBin: reference,
        },
        read.binStep,
      ),
    });
    return;
  }
  const final =
    op.cancelledAt || op.status === "cancelled" || op.status === "failed";
  if (!final) return; // review / executing / partial in recovery: wait
  if (operationNeverSigned(op)) {
    // Nothing reached the chain: the rule goes with the opening.
    await d.remove(rule);
    return;
  }
  if (op.steps.some((s) => s.status === "confirmed")) {
    // Part of the deposit landed: no automation is armed on it. A wide band
    // opened in sequence (dualOpeningSequential) stops at a transaction of
    // the sequence: what is missing is the rest of the band, not a side.
    const landed = op.steps.filter((s) => s.status === "confirmed").length;
    await pauseRule(
      rule,
      d,
      op.details.parallelOpening === false
        ? `A abertura do Auto Grid dual parou no meio da sequência (${landed} de ${op.steps.length} transações entraram): parte da faixa não foi depositada. Retomar a abertura em Operações continua o depósito do resto, na ordem; o Auto Grid dual ficou pausado. Depois retome o dual (ou encerre-o); sacar e fechar continuam livres.`
        : "A abertura do Auto Grid dual entrou só em parte (um dos lados não foi depositado). Confira em Operações; o Auto Grid dual ficou pausado. Retome para ele seguir com o que entrou (o lado que faltou fica vazio até o preço andar) ou encerre o dual; sacar e fechar continuam livres.",
    );
    return;
  }
  // Signed and nothing confirmed: it may still land late. Left alone; the
  // recovery of the operation settles it and the next look sees it.
}

async function settlePending(
  rule: AutoGridDualRule,
  grant: string,
  d: DualDeps,
) {
  void grant;
  const op = rule.pendingOperation
    ? await d.getOperation(rule.pendingOperation, rule.wallet)
    : null;
  const back = {
    state: "watching" as const,
    pendingOperation: undefined,
    pendingKind: undefined,
    // A rebalance in blocks that landed, was cancelled or never started is
    // over (a stop of it keeps it: blocksStopped).
    ...(rule.blocksEpisode ? { blocksEpisode: undefined } : {}),
  };
  if (!op) {
    await d.save(rule, { ...back, message: dualWatchingMessage(rule) });
    return;
  }
  const settled = await settleBudget(rule, d);
  const budget =
    settled !== rule.budgetReservations ? { budgetReservations: settled } : {};
  // A rebalance in blocks stopped in the middle (its caps, a restart, the
  // price moving under every build): resumed by the follower, never left
  // with a block's share in the wallet.
  if (
    op.reshapeEpisode?.state === "paused" &&
    !op.cancelledAt &&
    op.status !== "completed"
  ) {
    await blocksStopped(rule, d, op, budget);
    return;
  }
  if (op.status === "completed") {
    let read: DualRead;
    try {
      read = await d.read(rule);
    } catch {
      return;
    }
    if (read.missing) return;
    const kind = rule.pendingKind ?? "move";
    const dual = op.input.autoGridDual;
    const bins = dualSideBins(rule.settings, read.binStep);
    const built = Number(op.details.activeId);
    const inBand =
      Number.isSafeInteger(built) &&
      built >= read.minBin &&
      built <= read.maxBin;
    const reference =
      kind === "move" && bins.ok
        ? read.minBin + bins.belowBins - 1
        : inBand
          ? built
          : rule.referenceBin;
    const moved = kind === "move";
    const direction = dual?.kind === "move" ? dual.direction : undefined;
    const rebalance = dual?.kind === "rebalance" ? dual : undefined;
    // The owner's "Rebalancear agora" in another shape makes it the current one.
    const manualShape = rebalance?.now === true ? rebalance.shape : undefined;
    const auto = rebalance?.auto === true;
    // The one redistribution out of the band keeps its own mark (the price
    // coming back in and out does not clear it; a real movement does).
    const outside = rebalance?.outOfBand !== undefined;
    const rebalanceDirection =
      !moved && (rule.settings.hysteresisBins ?? 0) > 0
        ? dualDirectionAfter(
            rule.settings,
            rule.referenceBin,
            reference,
            rule.lastDirection,
          )
        : undefined;
    const saved = await d.save(rule, {
      ...back,
      ...budget,
      ...dualAfterMovement(),
      ...(outside ? { outRedistributed: rule.outRedistributed } : {}),
      minBin: read.minBin,
      maxBin: read.maxBin,
      referenceBin: reference,
      moves: rule.moves + (moved ? 1 : 0),
      rebalances: rule.rebalances + (moved ? 0 : 1),
      lastMoveAt: stamp(d),
      failures: undefined,
      // A band moved is a new band: the hysteresis starts over from it (the
      // Auto Grid clears its direction at a rebuild of the range).
      ...(moved ? { lastDirection: undefined } : {}),
      ...(rebalanceDirection ? { lastDirection: rebalanceDirection } : {}),
      ...(manualShape ? { currentShape: manualShape } : {}),
      ...(auto
        ? {
            autoRebalances: (rule.autoRebalances ?? 0) + 1,
            lastAuto: {
              at: stamp(d),
              bin: inBand
                ? reference
                : Number.isSafeInteger(built)
                  ? built
                  : reference,
              ref: reference,
              outcome: "sent" as const,
            },
          }
        : {}),
      message: dualWatchingMessage(
        {
          ...rule,
          minBin: read.minBin,
          maxBin: read.maxBin,
          referenceBin: reference,
          lastDirection: moved
            ? undefined
            : (rebalanceDirection ?? rule.lastDirection),
        },
        read.binStep,
      ),
    });
    if (!saved) return;
    if (rule.halfRebalance)
      d.trace?.("half-completed", {
        rule: rule.id,
        operation: op.id,
        tries: rule.halfRebalance.tries,
        since: rule.halfRebalance.since,
        by: kind,
      });
    // A real movement ends any episode the owner was warned of.
    warned(d).delete(rule.id);
    if (rebalance?.now === true)
      d.mark?.(
        "rebalance-now-landed",
        {
          reason: "rebalance-now",
          strategy: "auto-grid-dual",
          ...(inBand
            ? { referenceBin: { from: rule.referenceBin, to: reference } }
            : { outOfBand: true, referenceBin: { unchanged: reference } }),
          rebalances: saved.rebalances,
        },
        op,
      );
    else if (outside)
      d.mark?.(
        "out-of-band-redistribution-landed",
        {
          reason: "out-of-band",
          strategy: "auto-grid-dual",
          side: rebalance!.outOfBand,
          referenceBin: { unchanged: reference },
          rebalances: saved.rebalances,
        },
        op,
      );
    d.notify(
      event(
        rule,
        "follow-moved",
        moved
          ? `Auto Grid dual: faixa movida ${direction === "up" ? "para cima" : "para baixo"}`
          : auto
            ? "Auto Grid dual: posição rebalanceada automaticamente"
            : "Auto Grid dual: posição rebalanceada",
        [
          `Faixa: bins ${read.minBin} a ${read.maxBin}.`,
          outside
            ? "Preço fora da faixa: mesma faixa, só o que a posição tinha redistribuído, sem swap, uma vez (só um movimento real rearma)."
            : "Sem swap: só o que a posição tinha foi redistribuído.",
          ...(op.reshapeEpisode ? dualBlocksLandedLines(op) : []),
          ...(rule.halfRebalance ? [DUAL_HALF_COMPLETED] : []),
          ...claimedFeesLines(op),
        ],
        {
          signature: op.steps.find(
            (s) => s.signature && s.status === "confirmed",
          )?.signature,
          subject: `${rule.position}:${saved.moves}:${saved.rebalances}`,
        },
      ),
    );
    return;
  }
  const final =
    op.cancelledAt ||
    op.status === "cancelled" ||
    op.status === "failed" ||
    op.status === "partial";
  if (!final) {
    // A plan linked and never sent (the process died between the link and the
    // send, or the send never started) that is stale or expired is released:
    // never signed, so nothing can land. A plan being sent right now is
    // younger than the window.
    if (
      op.status === "review" &&
      dualNeverStarted(op) &&
      (d.now() - Date.parse(rule.updatedAt) > STALE_PLAN_MS ||
        Date.parse(op.expiresAt) <= d.now())
    ) {
      await d.cancel(op).catch(() => undefined);
      await d.save(rule, {
        ...back,
        ...budget,
        message: dualWatchingMessage(rule),
      });
      return;
    }
    // In flight: the recovery of the operation lands or fails it.
    if (budget.budgetReservations) await d.save(rule, budget);
    return;
  }
  // A signature that can still land: wait for the recovery to settle it.
  if (
    op.status !== "cancelled" &&
    !op.cancelledAt &&
    op.recovery?.state === "running"
  )
    return;
  // Only a rebalance cut in two sides lands half of itself: one side's
  // liquidity transaction confirmed (the Auto Grid's `oneSide`). A step that
  // only prepared accounts (a whole-band rebalance whose setup went in a
  // transaction of its own, or a side's setup) moved no liquidity: nothing
  // was rebalanced, and it is a race or a failure like any other.
  const liquidityLanded =
    op.input.reshapeMode === "sides" &&
    op.steps.some(
      (s) => s.status === "confirmed" && s.reshapeBlock?.kind === "liquidity",
    );
  const refusedByPrice = op.steps.some(
    (s) =>
      s.status === "failed" &&
      (priceMovedError(s.error) || amountSlippageError(s.error)),
  );
  const dualInput = op.input.autoGridDual;
  const manual = dualInput?.kind === "rebalance" && dualInput.now === true;
  // An attempt to finish a half is one more try of that very half, whatever
  // the clock: its count never starts over at the end of the window (each
  // attempt paid fees); only a new half starts a new count.
  const sameHalf =
    dualInput?.kind === "rebalance" &&
    dualInput.finishHalf === true &&
    rule.halfRebalance
      ? {
          since: rule.halfRebalance.since,
          tries: rule.halfRebalance.tries + 1,
        }
      : undefined;
  if (rule.pendingKind === "rebalance" && liquidityLanded && manual) {
    // The owner's "Rebalancear agora" landed one side only: the liquidity is
    // all in the pool, half rebalanced in the shape he asked for. It is NOT
    // redone behind his back at a price he never saw (the Auto Grid's rule):
    // he is told to ask again. It counts in the run of paid sends that did
    // not land, but never brakes it. An automatic half that was pending is
    // the owner's now (he rebalanced the position himself): the follower
    // never redoes it behind him, so "não repito" stays true.
    const run = unlandedRunWith(rule, d, op, true);
    const saved = await d.save(rule, {
      ...back,
      ...budget,
      ...(run ? { unlandedRun: unlandedRunOf(run) } : {}),
      halfRebalance: undefined,
      currentShape: dualInput.shape,
      lastMoveAt: stamp(d),
      message:
        "Um lado do rebalanceamento entrou e o outro não; a liquidez está toda na pool. Não repito o seu pedido sozinho: peça Rebalancear agora de novo para refazer o que falta.",
    });
    if (saved)
      d.notify(
        event(
          rule,
          "follow-failed",
          "Auto Grid dual: Rebalancear agora feito pela metade",
          [
            `O rebalanceamento foi feito em duas transações (um lado de cada token): um lado entrou e o outro ${refusedByPrice ? "foi recusado porque o preço andou além da tolerância" : "não entrou"}.`,
            "A liquidez está toda na pool, sem nada parado na carteira; só as taxas de rede da transação que não entrou foram pagas.",
            "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Para terminar o rebalanceamento, peça de novo e veja a prévia no preço de agora. O Auto Grid dual segue ativo.",
          ],
          {
            level: "warning",
            subject: `${rule.position}:dual-half-now:${op.id}`,
            signature: op.steps.find(
              (s) => s.signature && s.status === "confirmed",
            )?.signature,
          },
        ),
      );
    return;
  }
  if (rule.pendingKind === "rebalance" && liquidityLanded) {
    // One side of the follower's own rebalance landed, the other did not: the
    // liquidity is all in the pool, only half rebalanced. The follower
    // finishes what is missing. `tries` is a count only (each attempt paid
    // fees; the trail and the panel say how many): it never stops the redo.
    // Each such attempt paid and did not complete: the next one waits the
    // spacing of a refused send (5, 10, 20 s, then growing to 5 min) and the
    // run of paid sends that did not land brakes it (one notice, the half
    // kept for the owner's Retomar).
    const half = sameHalf ?? gridHalfMark(rule.halfRebalance, d.now());
    const refusedSends = (rule.refusedSends ?? 0) + 1;
    const retryMs = followRefusedRetryMs(refusedSends);
    const run = unlandedRunWith(rule, d, op, true);
    const settled = {
      ...back,
      ...budget,
      halfRebalance: half,
      refusedAt: stamp(d),
      refusedSends,
      retryAfter: d.now() + retryMs,
      ...(run ? { unlandedRun: unlandedRunOf(run) } : {}),
    };
    if (run?.brake) {
      await unlandedPause(rule, d, run, settled);
      return;
    }
    const saved = await d.save(rule, {
      ...settled,
      message: `${DUAL_HALF_LANDED} (${half.tries}ª vez). Refaço o lado que falta sozinho em ${Math.round(retryMs / 1000)} s, até completar.`,
    });
    d.trace?.("half-landed", {
      rule: rule.id,
      operation: op.id,
      tries: half.tries,
      since: half.since,
      refusedByPrice,
      retryInMs: retryMs,
      unlanded: run?.count,
      saved: !!saved,
    });
    // The first half is told once (auto-grid-dual-alerts.ts). An attempt to
    // finish it that landed one side again is told when its other side was
    // refused ON chain (it paid for nothing), and once when the run reaches
    // FOLLOW_REFUSED_STREAK_ALERT; else only the rule's message says it.
    const onChain = op.steps.find(
      (s) => s.status === "failed" && !!s.signature && stepBroadcast(op, s),
    );
    const priceOnChain =
      !!onChain &&
      (priceMovedError(onChain.error) || amountSlippageError(onChain.error));
    // A Pausar or an Ajustar kept for now: the next look applies it.
    const asked = dualRequestedHalf(rule);
    if (
      saved &&
      rule.halfRebalance &&
      (onChain || run?.count === FOLLOW_REFUSED_STREAK_ALERT)
    )
      d.notify(
        event(
          rule,
          "follow-failed",
          "Auto Grid dual: o rebalanceamento segue pela metade",
          [
            priceOnChain
              ? "Um lado entrou de novo e o outro foi recusado na rede porque o preço andou além da tolerância; as taxas de rede foram pagas."
              : onChain
                ? "Um lado entrou de novo e o outro falhou na rede; as taxas de rede foram pagas."
                : `Já são ${run!.count} tentativas pagas seguidas e o rebalanceamento segue pela metade: o preço anda mais rápido que o envio.`,
            "A liquidez está toda na pool, sem nada parado na carteira.",
            asked === "pause"
              ? "Você pediu para pausar: pauso agora e termino o que falta quando você retomar."
              : asked === "let-go"
                ? "Como você pediu no Ajustar, não termino o que falta sozinho: o próximo gatilho refaz a posição inteira."
                : `Refaço o que falta sozinho em ${Math.round(retryMs / 1000)} s. Com ${GRID_UNLANDED_PAUSE_AT} envios pagos seguidos sem completar (ou 1 hora), o Auto Grid dual pausa sozinho; para parar antes, pause-o no card da posição.`,
          ],
          {
            level: "warning",
            subject: `${rule.position}:dual-half-try:${op.id}`,
            ...(asked || (run?.count ?? 0) >= FOLLOW_REFUSED_STREAK_ALERT
              ? {}
              : RETRIES_ALONE),
            signature: op.steps.find(
              (s) => s.signature && s.status === "confirmed",
            )?.signature,
          },
        ),
      );
    return;
  }
  // The follower's own attempt to finish a half rebalance that did not land
  // after it was signed is one more try of that half; one that reached the
  // chain also ends the run of refusals before the send (halfRefused).
  const finishTry =
    sameHalf && !manual && !operationNeverSigned(op)
      ? { halfRebalance: sameHalf }
      : {};
  // A send that reached the chain and landed nothing counts in the run of
  // paid sends that did not land; the engine's own (never the owner's
  // request) pause the rule at the brake.
  const run = unlandedRunWith(rule, d, op, !!rule.halfRebalance);
  const unlanded = run ? { unlandedRun: unlandedRunOf(run) } : {};
  const failed = new Error(
    op.steps.find((s) => s.error)?.error ||
      op.recovery?.message ||
      `a operação terminou ${op.status}`,
  );
  // An attempt to finish a half signed and refused before it was sent (the
  // simulation of its bytes): one more refusal of its run, never paid.
  const unsentTry = !run && !!finishTry.halfRebalance;
  if (refusedByPrice) {
    if (run?.brake && !manual) {
      await unlandedPause(rule, d, run, {
        ...back,
        ...budget,
        ...finishTry,
        refusedAt: stamp(d),
        refusedSends: (rule.refusedSends ?? 0) + 1,
      });
      return;
    }
    if (unsentTry) {
      await halfRefused(
        rule,
        d,
        failed,
        { ...back, ...budget },
        { price: true, signed: op, bin: Number(op.details.activeId) },
      );
      return;
    }
    await priceRace(
      rule,
      d,
      { ...back, ...budget, ...finishTry, ...unlanded },
      op,
    );
    return;
  }
  if (operationNeverSigned(op)) {
    // Released: planned, never signed (a refusal before the send).
    await d.save(rule, {
      ...back,
      ...budget,
      message: dualWatchingMessage(rule),
    });
    return;
  }
  if (manual) {
    // The owner's "Rebalancear agora" failed after it was signed: it is NOT
    // retried behind his back (the Auto Grid's rule), so it is never said
    // that it will be.
    await manualFailed(
      rule,
      d,
      failed,
      { ...back, ...budget, ...unlanded },
      op,
    );
    return;
  }
  if (run?.brake) {
    await unlandedPause(rule, d, run, {
      ...back,
      ...budget,
      ...finishTry,
      failures: (rule.failures ?? 0) + 1,
    });
    return;
  }
  if (unsentTry) {
    await halfRefused(
      rule,
      d,
      failed,
      { ...back, ...budget },
      { price: false, signed: op },
    );
    return;
  }
  // A send that paid and failed waits at least the spacing of a refused
  // send for its run, as one the price refused (never less than the
  // failure's backoff).
  await failure(
    rule,
    d,
    failed,
    { ...back, ...budget, ...finishTry, ...unlanded },
    run ? followRefusedRetryMs(run.count) : 0,
  );
}

// ---------------------------------------------------------------------------
// A rebalance in blocks (a band, or a side of it, wider than one transaction)
// ---------------------------------------------------------------------------

/** Stops of a rebalance in blocks the follower resumes by itself in a row
 * (each with the episode's own caps: 4 plans, 2K + 4 paid sends, 1 hour)
 * before the rule pauses: the brake of a rebalance that keeps stopping. The
 * owner's Retomar starts the count over and goes on with it. */
export const DUAL_BLOCKS_RESUME_PAUSE_AT = 3;
/** The wait before the follower resumes a stopped rebalance in blocks: 10 s,
 * 30 s, 60 s (then 60 s). */
export const dualBlocksResumeMs = (resumes: number) =>
  [10_000, 30_000, 60_000][Math.min(resumes, 2)];

/** "Na carteira até o fim: 0,5 HYPE (não é vendido nem varrido)." or "". */
const blocksTransitLine = (op: Operation) =>
  op.reshapeEpisode && episodeHasTransit(op.reshapeEpisode)
    ? ` Na carteira, devolvido pelos blocos que entraram: ${reshapeEpisodeTransitWords(op)}; não é vendido nem varrido.`
    : "";

/** The lines of a rebalance in blocks that landed: how many blocks, and
 * what stayed in the wallet (the rounding the profile cannot place and, if
 * the price moved in the middle, the share of the bins it crossed). */
export function dualBlocksLandedLines(op: Operation): string[] {
  const episode = op.reshapeEpisode;
  if (!episode) return [];
  const { total } = episodeProgress(episode);
  return [
    `Em ${total} ${total === 1 ? "bloco" : "blocos"} (uma rampa só na faixa inteira, um bloco por transação).`,
    episodeHasTransit(episode)
      ? `Voltou para a carteira: ${reshapeEpisodeTransitWords(op)} (arredondamento e, se o preço andou no meio, a parte dos bins que ele cruzou).`
      : "Nada ficou na carteira.",
  ];
}

/** The plan operation of a rebalance in blocks stopped in the middle: the
 * rule watches again with it kept (`blocksEpisode`), and its next look
 * resumes it after a short wait (driveBlocks). */
async function blocksStopped(
  rule: AutoGridDualRule,
  d: DualDeps,
  op: Operation,
  budget: Partial<AutoGridDualRule>,
) {
  const resumes = rule.blocksEpisode?.resumes ?? 0;
  const wait = dualBlocksResumeMs(resumes);
  const why = (op.reshapeEpisode?.message ?? "")
    .replace(/^Parada: /, "")
    .replace(/ Retomar o resto.*$/, "")
    .split(" (")[0];
  const saved = await d.save(rule, {
    state: "watching",
    pendingOperation: undefined,
    pendingKind: undefined,
    ...budget,
    blocksEpisode: { operation: op.id, resumes },
    retryAfter: d.now() + wait,
    message: `Rebalanceamento em blocos parado no meio (${reshapeEpisodeProgressText(op.reshapeEpisode!)}${why ? `: ${why}` : ""}). Retomo sozinho em ${Math.round(wait / 1000)} s.${blocksTransitLine(op)}`,
  });
  d.trace?.("blocks-stopped", {
    rule: rule.id,
    operation: op.id,
    resumes,
    retryInMs: wait,
    reason: why,
    saved: !!saved,
  });
}

/** The rule's rebalance in blocks that is not over comes first, before
 * anything else of the rule: landed, cancelled or never started lets go of
 * it; one its job is sending is linked again; one stopped is resumed (the
 * plan operation executed again: a new allowance of its caps, at the price
 * of now), with what every automatic send respects (the engine stopping,
 * the wait, the global pause and the rule's world, the daily budget) and
 * the brake of DUAL_BLOCKS_RESUME_PAUSE_AT resumes in a row, which pauses
 * the rule saying what is in the wallet. */
async function driveBlocks(rule: AutoGridDualRule, grant: string, d: DualDeps) {
  const kept = rule.blocksEpisode!;
  const op = await d
    .getOperation(kept.operation, rule.wallet)
    .catch(() => undefined);
  if (op === undefined) return;
  const episode = op?.reshapeEpisode;
  if (
    !op ||
    !episode ||
    op.cancelledAt ||
    op.status === "cancelled" ||
    op.status === "completed" ||
    episode.state === "done"
  ) {
    await d.save(rule, {
      blocksEpisode: undefined,
      message: dualWatchingMessage(rule),
    });
    return;
  }
  if (episode.state === "review") {
    await d.cancel(op).catch(() => undefined);
    await d.save(rule, {
      blocksEpisode: undefined,
      message: dualWatchingMessage(rule),
    });
    return;
  }
  if (episode.state === "running") {
    await d.save(rule, {
      state: "moving",
      pendingOperation: op.id,
      pendingKind: "rebalance",
    });
    return;
  }
  // Stopped.
  if (d.stopping?.()) return;
  if (rule.retryAfter !== undefined && d.now() < rule.retryAfter) return;
  const transit = blocksTransitLine(op);
  if (kept.resumes >= DUAL_BLOCKS_RESUME_PAUSE_AT) {
    await pauseRule(
      rule,
      d,
      `O rebalanceamento em blocos parou ${kept.resumes + 1} vezes seguidas sem terminar (${reshapeEpisodeProgressText(episode)}): pausei o Auto Grid dual para não gastar mais taxas.${transit} Retomar o Auto Grid dual continua os blocos que faltam.`,
      { extra: { blocksEpisode: kept } },
    );
    return;
  }
  if (await d.paused(rule.wallet)) {
    await pauseRule(rule, d, `${DUAL_PAUSED_BY_PAUSE}${transit}`, {
      extra: { blocksEpisode: kept },
    });
    return;
  }
  const world = d.worldRefusal?.(rule);
  if (world) {
    await pauseRule(rule, d, `${world}${transit}`, {
      extra: { blocksEpisode: kept },
    });
    return;
  }
  let reservations: AutoGridDualRule["budgetReservations"];
  try {
    reservations = dualReserveAmount(
      { ...rule, budgetReservations: await settleBudget(rule, d) },
      `${op.id}:resume:${kept.resumes + 1}`,
      dualCostReservation(op),
      d.now(),
    );
  } catch (error) {
    await pauseRule(rule, d, text(error), {
      extra: { blocksEpisode: kept },
      details: [
        `O rebalanceamento em blocos parou no meio (${reshapeEpisodeProgressText(episode)}) e retomá-lo reserva até ${solText(dualCostReservation(op))}.${transit}`,
        "Retome o Auto Grid dual depois da virada do dia (ele retoma sozinho então) ou aumente o orçamento em Ajustar.",
      ],
    });
    return;
  }
  const linked = await d.save(rule, {
    state: "moving",
    pendingOperation: op.id,
    pendingKind: "rebalance",
    budgetReservations: reservations,
    blocksEpisode: { operation: op.id, resumes: kept.resumes + 1 },
    retryAfter: undefined,
    message: `Retomando o rebalanceamento em blocos (${reshapeEpisodeProgressText(episode)}), sem swap.${transit}`,
  });
  if (!linked) return;
  d.trace?.("blocks-resumed", {
    rule: rule.id,
    operation: op.id,
    resumes: kept.resumes + 1,
  });
  try {
    await d.execute(op, grant);
  } catch (error) {
    // Not resumed (the vault, the position held by another operation...):
    // still stopped, tried again after the backoff.
    const fresh = await d.getOperation(op.id, rule.wallet).catch(() => null);
    if (fresh?.reshapeEpisode?.state === "running") return;
    await failure(linked, d, error, {
      state: "watching",
      pendingOperation: undefined,
      pendingKind: undefined,
      blocksEpisode: kept,
    });
  }
}

/** The owner's "Rebalancear agora" was signed and did not land (not the
 * price: `priceRace` says that one): no failure counted, nothing redone by
 * itself; the owner is told to ask again. A short wait keeps the automatic
 * sends from going out on its heels. */
async function manualFailed(
  rule: AutoGridDualRule,
  d: DualDeps,
  error: unknown,
  extra: Partial<AutoGridDualRule>,
  op: Operation,
) {
  const reason = text(error) || "Erro desconhecido.";
  const saved = await d.save(rule, {
    ...extra,
    retryAfter: d.now() + dualFailureDelayMs(1),
    message: `O seu Rebalancear agora não entrou: ${plainRefusal(reason)} Não repito o seu pedido sozinho: peça Rebalancear agora de novo para ver a prévia no preço de agora.`,
  });
  if (!saved) return saved;
  dualAudit(
    d,
    rule,
    "warning",
    "Auto Grid dual: Rebalancear agora não entrou.",
    { error: reason, actor: "owner" },
    op.id,
  );
  d.notify(
    event(
      rule,
      "follow-failed",
      "Auto Grid dual: Rebalancear agora não entrou",
      [
        plainRefusal(reason),
        "Era o seu pedido de Rebalancear agora: não repito sozinho num preço que você não viu. Peça Rebalancear agora de novo para ver a prévia no preço de agora. O Auto Grid dual segue ativo.",
      ],
      {
        level: "warning",
        subject: `${rule.position}:dual-now-failed:${op.id}`,
        signature: [...op.steps].reverse().find((s) => s.signature)?.signature,
      },
    ),
  );
  return saved;
}

/** Nothing to do any more (the price back under the triggers, inside the
 * band): an episode of failures, refusals or a too-large move ends, and the
 * last word on the rule is not left as a failure (the Auto Grid's). The owner
 * who was told of a failure or a refused send hears that there is nothing
 * left to move. */
async function calm(rule: AutoGridDualRule, d: DualDeps, binStep?: number) {
  // Only an owner WARNED in this episode (a failure or a refused send told
  // with "vou tentar de novo", the price-run notice) hears that it ended: a
  // refusal that was never told, or one answered already ("não repito"), is
  // not followed by a notice out of nowhere.
  const told = warned(d).has(rule.id);
  if (
    !rule.failures &&
    !rule.refusedSends &&
    !rule.tooLargeRefusals &&
    rule.retryAfter === undefined &&
    rule.refusedAt === undefined
  ) {
    // Nothing to end: a plain watching message is brought up to date with
    // where the next automatic rebalance fires (it moves with the reference).
    if (rule.state === "watching" && binStep !== undefined) {
      const next = dualWatchingMessage(rule, binStep);
      if (isWatchingMessage(rule.message) && next !== rule.message)
        await d.save(rule, { message: next });
    }
    return;
  }
  const saved = await d.save(rule, {
    failures: undefined,
    refusedSends: undefined,
    refusedAt: undefined,
    retryAfter: undefined,
    tooLargeRefusals: undefined,
    message: dualWatchingMessage(rule, binStep),
  });
  if (saved) warned(d).delete(rule.id);
  d.trace?.("calm", { rule: rule.id, told, saved: !!saved });
  if (saved && told)
    d.notify(
      event(
        rule,
        "follow-failed",
        "Auto Grid dual: não há mais o que mover",
        [
          rule.failures
            ? "O preço recuou e ficou abaixo do gatilho; o movimento que tinha falhado não é mais necessário."
            : "O preço recuou e ficou abaixo do gatilho; não há mais o que mover.",
          "Segue vigiando. Não precisa fazer nada.",
        ],
        {
          level: "info",
          subject: `${rule.position}:dual-unneeded`,
          move: "end",
        },
      ),
    );
}

/** The budget of a watching rule settled at most this often (each pass reads
 * the operations of its reservations). */
const IDLE_SETTLE_MS = 5 * 60_000;
const idleSettledOf = new WeakMap<DualDeps, Map<string, number>>();
async function settleIdle(
  rule: AutoGridDualRule,
  d: DualDeps,
): Promise<AutoGridDualRule> {
  if (!rule.budgetReservations?.length || !d.settledCost) return rule;
  let map = idleSettledOf.get(d);
  if (!map) idleSettledOf.set(d, (map = new Map()));
  const last = map.get(rule.id);
  if (last !== undefined && d.now() - last < IDLE_SETTLE_MS) return rule;
  if (map.size > 500) map.clear();
  map.set(rule.id, d.now());
  const settled = await settleBudget(rule, d);
  if (settled === rule.budgetReservations) return rule;
  const saved = await d.save(rule, { budgetReservations: settled });
  d.trace?.("budget-settled", { rule: rule.id, saved: !!saved });
  return saved ?? rule;
}

async function adoptAbandonedHalf(
  rule: AutoGridDualRule,
  d: DualDeps,
): Promise<AutoGridDualRule> {
  if (!d.lastOperation || rule.halfAdoptChecked) return rule;
  let op: Operation | undefined;
  if (!rule.halfRebalance && dualAutoRebalanceOn(rule.settings))
    try {
      op = await d.lastOperation(rule);
    } catch {
      return rule; // looked at again on the next look
    }
  const adopt = dualAbandonedHalf(rule, op);
  const saved = await d.save(rule, {
    halfAdoptChecked: true,
    ...(adopt
      ? {
          halfRebalance: { since: op!.createdAt, tries: 1 },
          message: `${DUAL_HALF_LANDED}. Retomei sozinho para completar o rebalanceamento.`,
        }
      : {}),
  });
  if (adopt)
    d.trace?.("half-adopted", {
      rule: rule.id,
      operation: op!.id,
      since: op!.createdAt,
      saved: !!saved,
    });
  return saved ?? rule;
}

/** The last wait each rule was told in the trail (in memory). */
const heldOfMap = new WeakMap<DualDeps, Map<string, string>>();
const heldOf = (d: DualDeps) => {
  let map = heldOfMap.get(d);
  if (!map) heldOfMap.set(d, (map = new Map()));
  if (map.size > 500) map.clear();
  return map;
};
function heldTrace(
  rule: AutoGridDualRule,
  d: DualDeps,
  what: Launch,
  reason: string,
  until?: number,
) {
  const kind =
    what.kind === "move"
      ? `move-${what.direction}`
      : what.finishHalf
        ? "finish-half"
        : "rebalance";
  const key = `${reason}:${kind}`;
  const map = heldOf(d);
  if (map.get(rule.id) === key) return;
  map.set(rule.id, key);
  d.trace?.("held", {
    rule: rule.id,
    reason,
    kind,
    ...(until !== undefined ? { until: new Date(until).toISOString() } : {}),
    ...(rule.halfRebalance ? { halfTries: rule.halfRebalance.tries } : {}),
  });
}

/** Launch, with what every automatic send of the rule respects: the engine
 * not stopping, the hold after a transaction, the backoff of a failure,
 * another operation on the position and, last, the global pause and the
 * rule's world, which PAUSE the rule (the Auto Grid's
 * KILL_SWITCH_RULE_MESSAGE and pauseForWorld) instead of silently waiting or
 * building a plan the planner refuses at every look. */
async function act(
  rule: AutoGridDualRule,
  grant: string,
  d: DualDeps,
  read: DualRead,
  what: Launch,
  now: number,
) {
  // Every wait is said in the trail (once per reason and rule, not at each
  // look): a send that never goes out is never silent again.
  const held = (reason: string, until?: number) =>
    heldTrace(rule, d, what, reason, until);
  if (d.stopping?.()) return held("stopping");
  const hold = followMoveHoldUntil(rule);
  if (hold !== undefined && now < hold) return held("hold", hold);
  if (rule.retryAfter !== undefined && now < rule.retryAfter)
    return held("retry-after", rule.retryAfter);
  if (await d.busy(rule)) return held("busy");
  heldOf(d).delete(rule.id);
  if (await d.paused(rule.wallet)) {
    // Switching the global pause off never resumes the rule: the owner's
    // Retomar does, and a half kept through the pause is finished then.
    await pauseRule(rule, d, keepingHalf(rule, DUAL_PAUSED_BY_PAUSE));
    return;
  }
  const world = d.worldRefusal?.(rule);
  if (world) {
    await pauseRule(rule, d, world);
    return;
  }
  await launch(rule, grant, d, read, what);
}

async function watch(rule: AutoGridDualRule, grant: string, d: DualDeps) {
  const now = d.now();
  let read: DualRead;
  try {
    read = await d.read(rule);
  } catch (error) {
    // The RPC failing is not the rule's failure: looks again soon.
    d.trace?.("read-failed", { rule: rule.id, message: text(error) });
    return;
  }
  if (read.missing) {
    await endRule(rule, d, "A posição foi encerrada.");
    return;
  }
  if (read.minBin !== rule.minBin || read.maxBin !== rule.maxBin) {
    // The bounds changed outside the dual (an owner's action on the position):
    // the next look decides on the band as it is.
    await d.save(rule, {
      minBin: read.minBin,
      maxBin: read.maxBin,
      mark: undefined,
      message: dualWatchingMessage(
        {
          ...rule,
          minBin: read.minBin,
          maxBin: read.maxBin,
        },
        read.binStep,
      ),
    });
    return;
  }
  const binStep = read.binStep;
  // The reservations of operations that ended meanwhile go to their real
  // cost (a partial one too), now and then even with nothing to send.
  rule = await settleIdle(rule, d);
  // A rebalance in blocks that is not over comes before anything else.
  if (rule.blocksEpisode) {
    await driveBlocks(rule, grant, d);
    return;
  }
  // A half an earlier version let go of is taken back, at the rule's first
  // look by this version only.
  rule = await adoptAbandonedHalf(rule, d);
  if (
    dualAutoRebalanceOn(rule.settings) &&
    dualHalfRedoDue(rule, read.activeId)
  ) {
    await act(
      rule,
      grant,
      d,
      read,
      {
        kind: "rebalance",
        shape: dualCurrentShape(rule),
        finishHalf: true,
        auto: true,
      },
      now,
    );
    return;
  }
  // The automatic rebalance turned OFF lets go of a half (the owner's
  // choice); no tries give it up (only a plan refused for
  // DUAL_HALF_STUCK_MS: halfRefused). With the price out of the band it
  // waits for it to come back (or for the move or the one redistribution
  // out of the band, whose landing makes the position whole).
  // Not due (the price out of the band): its run of refusals ends.
  if (rule.halfRebalance?.buildRefusedSince && dualHalfStillOn(rule)) {
    const cleared = await d.save(rule, {
      halfRebalance: halfWithoutRun(rule.halfRebalance),
    });
    if (!cleared) return;
    rule = cleared;
  }
  if (rule.halfRebalance && !dualHalfStillOn(rule)) {
    const saved = await d.save(rule, { halfRebalance: undefined });
    d.trace?.("half-released", {
      rule: rule.id,
      reason: "auto-rebalance-off",
      saved: !!saved,
    });
    return;
  }
  let decision: ReturnType<typeof dualDecision>;
  try {
    decision = dualDecision(rule, rule.settings, read.activeId, binStep, now);
  } catch (error) {
    // The settings no longer draw a band in this pool (its bin limits).
    await pauseRule(rule, d, text(error));
    return;
  }
  // The automatic rebalance, inside the band (outside it the move acts, or
  // nothing). When the band's own early trigger is also reached and is the
  // nearer one, the move goes first.
  const auto = dualRebalanceDecision(
    rule,
    rule.settings,
    read.activeId,
    binStep,
  );
  if (
    auto.kind === "rebalance" &&
    (decision.kind !== "move" || dualAutoBeforeMove(rule.settings, decision))
  ) {
    await act(
      rule,
      grant,
      d,
      read,
      {
        kind: "rebalance",
        shape: dualCurrentShape(rule),
        auto: true,
      },
      now,
    );
    return;
  }
  if (decision.kind === "above") {
    // The clock, and that the price was seen above now (at most once a
    // minute): the minutes count only time somebody watched.
    if (
      rule.aboveSince !== decision.since ||
      rule.aboveSeenAt === undefined ||
      now - rule.aboveSeenAt >= DUAL_ABOVE_SEEN_EVERY_MS
    )
      await d.save(rule, { aboveSince: decision.since, aboveSeenAt: now });
    return;
  }
  if (decision.kind === "wait") {
    // Out of the band on a side whose direction is OFF, with the automatic
    // rebalance ON: the position is redistributed ONCE in the same band, with
    // what it holds;
    // only a real movement rearms it.
    const out = dualOutRedistributionDue(rule, read);
    if (decision.why === "off" && out) {
      await act(
        rule,
        grant,
        d,
        read,
        {
          kind: "rebalance",
          shape: dualCurrentShape(rule),
          auto: true,
          outOfBand: out,
        },
        now,
      );
      return;
    }
    if (rule.aboveSince !== undefined && read.activeId <= rule.maxBin) {
      const cleared = await d.save(rule, { aboveSince: undefined });
      if (!cleared) return;
      rule = cleared;
    }
    await calm(rule, d, binStep);
    return;
  }
  // A move by the minutes' clock that is not sent yet (act waits: the hold
  // after a transaction, the backoff of a failure, another operation on the
  // position) is still the price seen above: the sighting is kept fresh, or
  // a wait longer than DUAL_ABOVE_BLIND_MS would itself start the clock
  // over and cost the owner the whole minutes again.
  if (
    decision.reason === "time" &&
    (rule.aboveSeenAt === undefined ||
      now - rule.aboveSeenAt >= DUAL_ABOVE_SEEN_EVERY_MS)
  ) {
    const seen = await d.save(rule, { aboveSeenAt: now });
    if (!seen) return;
    rule = seen;
  }
  await act(
    rule,
    grant,
    d,
    read,
    {
      kind: "move",
      direction: decision.direction,
    },
    now,
  );
}

/** The half rebalance is still the follower's to finish: while the
 * automatic rebalance is ON, however many tries or minutes it took (the price
 * may be out of the band meanwhile: it waits for it to come back). */
export function dualHalfStillOn(
  rule: Pick<AutoGridDualRule, "halfRebalance" | "settings">,
) {
  return !!rule.halfRebalance && dualAutoRebalanceOn(rule.settings);
}

export type Launch =
  | { kind: "move"; direction: DualSide }
  | {
      kind: "rebalance";
      shape: DualShape;
      now?: true;
      at?: number;
      finishHalf?: true;
      /** The follower's own automatic rebalance: a position already in the
       * shape is not sent. */
      auto?: true;
      /** With `auto`: the one redistribution out of the band, this side. */
      outOfBand?: DualSide;
      /** With `now`: who asked (the audit and the operations log). */
      actor?: DualRebalanceActor;
    };

/** The operation input of a move or a rebalance of this rule. */
export function dualOperationInput(
  rule: Pick<
    AutoGridDualRule,
    | "id"
    | "pool"
    | "position"
    | "minBin"
    | "maxBin"
    | "settings"
    | "slippageBps"
    | "priorityFeeLamports"
  >,
  what: Launch,
  mode: DualRebalanceMode = "full",
): OperationInput {
  const base = {
    pool: rule.pool,
    position: rule.position,
    slippageBps: rule.slippageBps,
    priorityFeeLamports: rule.priorityFeeLamports,
  };
  if (what.kind === "move")
    return {
      action: "reposition",
      ...base,
      strategy: dualStrategyOf(rule.settings.shape),
      autoGridDual: {
        kind: "move",
        ruleId: rule.id,
        direction: what.direction,
      },
    };
  return {
    action: "reshape",
    ...base,
    strategy: dualStrategyOf(what.shape),
    reshapeMode: mode,
    minBin: rule.minBin,
    maxBin: rule.maxBin,
    autoGridDual: {
      kind: "rebalance",
      ruleId: rule.id,
      shape: what.shape,
      ...(what.now ? { now: true as const } : {}),
      ...(what.at !== undefined ? { at: what.at } : {}),
      ...(what.finishHalf ? { finishHalf: true as const } : {}),
      ...(what.auto ? { auto: true as const } : {}),
      ...(what.auto && what.outOfBand ? { outOfBand: what.outOfBand } : {}),
    },
  };
}

export type DualRebalanceMode = "full" | "sides" | "blocks";
/** Nothing of the operation was signed nor started: a rebalance in blocks
 * whose episode never ran (its plan has no transaction of its own), any
 * other one never signed. */
export const dualNeverStarted = (op: Operation) =>
  operationNeverSigned(op) &&
  (!op.reshapeEpisode || op.reshapeEpisode.state === "review");
/** The first mode of a rebalance: the whole band in one transaction; cut at
 * the active bin into its two sides (one transaction each) when the band is
 * wider than one transaction holds and each side fits one; otherwise in
 * blocks (the price out of a wide band, or a side wider than one
 * transaction): one profile over the whole band, block after block
 * (reshape-blocks.ts, reshape-episode.ts), the same no-swap rebalance. */
export function dualRebalanceMode(
  rule: Pick<AutoGridDualRule, "minBin" | "maxBin">,
  activeId: number,
): DualRebalanceMode {
  const width = rule.maxBin - rule.minBin + 1;
  if (width <= DUAL_MAX_SIDE_BINS) return "full";
  if (activeId < rule.minBin || activeId > rule.maxBin) return "blocks";
  return dualSidesFit(rule, activeId) ? "sides" : "blocks";
}
/** Both sides of the band cut at the active bin fit one transaction each. */
const dualSidesFit = (
  rule: Pick<AutoGridDualRule, "minBin" | "maxBin">,
  activeId: number,
) =>
  activeId >= rule.minBin &&
  activeId <= rule.maxBin &&
  rule.maxBin - activeId + 1 <= DUAL_MAX_SIDE_BINS &&
  activeId - rule.minBin <= DUAL_MAX_SIDE_BINS;

/** Plans (builds and simulates) the operation of a move or a rebalance. A
 * rebalance that the compute limit of one transaction refuses is planned
 * again in the next mode: the whole band cut at the active bin into its two
 * sides (price inside, each side fitting one), else in blocks. */
export async function planDualOperation(
  rule: AutoGridDualRule,
  what: Launch,
  read: Pick<DualRead, "activeId">,
  create: (input: OperationInput) => Promise<Operation>,
): Promise<Operation> {
  if (what.kind !== "rebalance")
    return create(dualOperationInput(rule, what, "full"));
  const wide = rule.maxBin - rule.minBin + 1 > DUAL_MAX_SIDE_BINS;
  const inside = read.activeId >= rule.minBin && read.activeId <= rule.maxBin;
  let mode = dualRebalanceMode(rule, read.activeId);
  for (;;)
    try {
      return await create(dualOperationInput(rule, what, mode));
    } catch (error) {
      if (classifyFollowFailure(error)?.kind !== "too-large") throw error;
      // A band of one transaction keeps its way (the two sides, then the
      // refusal of `tooLarge`); only a wide one goes on to blocks.
      if (
        mode === "full" &&
        inside &&
        (!wide || dualSidesFit(rule, read.activeId))
      )
        mode = "sides";
      else if (wide && mode !== "blocks") mode = "blocks";
      else throw error;
    }
}

/** Builds, reserves, links and sends one operation of the rule. The rule goes
 * "moving" with the plan linked BEFORE anything is signed (a pause or a cancel
 * can then block the send); a plan the compare-and-swap loses is cancelled.
 * The owner's "Rebalancear agora" (`now`) that does not go is only refused:
 * the rule is left as it was (no pause, no failure counted). */
export async function launch(
  rule: AutoGridDualRule,
  grant: string,
  d: DualDeps,
  read: Pick<DualRead, "activeId"> & Partial<Pick<DualRead, "binStep">>,
  what: Launch,
): Promise<{ ok: true; operation: string } | { ok: false; message: string }> {
  const wallet = rule.wallet;
  const manual = what.kind === "rebalance" && what.now === true;
  const outside = what.kind === "rebalance" ? what.outOfBand : undefined;
  // The finishing of a half that would change nothing (already in the shape)
  // or that the shape cannot do (the leftover) is let go: retrying it would
  // only build the same refusal again.
  const finishing = what.kind === "rebalance" && what.finishHalf === true;
  const halfDone: Partial<AutoGridDualRule> = finishing
    ? { halfRebalance: undefined }
    : {};
  let op: Operation;
  try {
    op = await planDualOperation(rule, what, read, (input) =>
      d.create(input, wallet),
    );
  } catch (error) {
    const message = text(error);
    if (manual) return { ok: false, message };
    if (priceRefused(error)) {
      if (finishing)
        await halfRefused(
          rule,
          d,
          error,
          {},
          { price: true, bin: read.activeId },
        );
      else await priceRace(rule, d);
      return { ok: false, message };
    }
    if (error instanceof DualAlreadyShaped) {
      await alreadyShaped(rule, d, read.activeId, error.message, {
        ...halfDone,
        ...(outside
          ? { outRedistributed: dualMarkSide(rule, outside, stamp(d)) }
          : {}),
      });
      return { ok: false, message: error.message };
    }
    if (outside) {
      // One attempt, whatever stopped it (never a pause nor a retry loop).
      await outOfBandSkipped(
        rule,
        d,
        outside,
        autoLeftover(what, error) ? leftoverWords(error) : message,
      );
      return { ok: false, message };
    }
    // The owner's rule: the new range needs a bin array (or the bitmap
    // extension) that does not exist, and the bot never creates one. The
    // same on every build until someone else creates it: paused once with
    // the reason, never retried in a loop.
    if (newBinArrayRefusal(error)) {
      await pauseRule(
        rule,
        d,
        `${message} Auto Grid dual pausado; nada foi enviado e a posição está como estava.`,
        {
          extra: halfDone,
          details: [
            "Essa parte passa a existir quando outra pessoa a criar, em geral ao pôr liquidez ali. Retome quando quiser: a trava confere de novo.",
          ],
        },
      );
      return { ok: false, message };
    }
    if (isTooLarge(error)) {
      await tooLarge(rule, d, error, what, read);
      return { ok: false, message };
    }
    if (autoLeftover(what, error)) {
      await deferAuto("leftover", rule, d, read.activeId, {
        extra: halfDone,
        message: leftoverWords(error),
      });
      return { ok: false, message };
    }
    if (finishing) await halfRefused(rule, d, error, {}, { price: false });
    else if (belowMinimum(error) && !rule.halfRebalance)
      await tooLarge(rule, d, error, what, read);
    else await failure(rule, d, error);
    return { ok: false, message };
  }
  let reservations: AutoGridDualRule["budgetReservations"];
  let settled = rule.budgetReservations;
  try {
    settled = await settleBudget(rule, d);
    reservations = dualReserveBudget(
      { ...rule, budgetReservations: settled },
      op,
      d.now(),
    );
  } catch (error) {
    await d.cancel(op).catch(() => undefined);
    const message = text(error);
    const lines =
      message === DUAL_BUDGET_EXHAUSTED
        ? dualBudgetShortLines(
            { ...rule, budgetReservations: settled },
            op,
            d.now(),
          )
        : [];
    if (manual)
      return {
        ok: false,
        message: [
          message === DUAL_BUDGET_EXHAUSTED ? DUAL_BUDGET_SHORT_NOW : message,
          ...lines.slice(0, 1),
        ].join(" "),
      };
    if (outside) {
      // An extra the owner never asked for: not made, never a pause.
      await outOfBandSkipped(rule, d, outside, message);
      return { ok: false, message };
    }
    // The follower's own move or rebalance: the owner's limit, so the rule
    // stays paused until the day turns (the Auto Grid's), told with the
    // numbers. A half it was finishing resumes by itself then (resumeHalf).
    await pauseRule(rule, d, message, {
      details: [
        ...lines,
        ...(message === DUAL_BUDGET_EXHAUSTED && dualHalfStillOn(rule)
          ? [DUAL_HALF_ON_NEXT_DAY]
          : []),
      ],
    });
    return { ok: false, message };
  }
  const linked = await d.save(rule, {
    state: "moving",
    pendingOperation: op.id,
    pendingKind: what.kind === "move" ? "move" : "rebalance",
    budgetReservations: reservations,
    // The one redistribution out of the band is marked with the link: a
    // failure, a refusal or a release never builds another one until a real
    // movement (the Auto Grid's belowFloorDone).
    ...(outside
      ? { outRedistributed: dualMarkSide(rule, outside, stamp(d)) }
      : {}),
    // A rebalance in blocks is the rule's until it ends: a stop of it is
    // resumed, never left with a block's share in the wallet.
    ...(op.reshapeEpisode
      ? { blocksEpisode: { operation: op.id, resumes: 0 } }
      : {}),
    message: `${
      what.kind === "move"
        ? "Movendo a faixa em uma transação atômica."
        : outside
          ? "Preço fora da faixa: redistribuindo na mesma faixa, sem swap, uma vez."
          : what.auto === true
            ? "Rebalanceamento automático na mesma faixa, sem swap."
            : "Rebalanceando a posição na mesma faixa a pedido seu."
    }${
      op.reshapeEpisode
        ? ` Em ${dualBlocksLeft(op)} blocos (uma rampa só na faixa inteira, um bloco por transação, um depois do outro).`
        : ""
    } Aguardando confirmação.`,
  });
  if (!linked) {
    await d.cancel(op).catch(() => undefined);
    return {
      ok: false,
      message: "A regra mudou enquanto o plano era montado.",
    };
  }
  d.trace?.("launch", {
    rule: rule.id,
    operation: op.id,
    kind: what.kind,
    ...(what.kind === "rebalance"
      ? {
          auto: what.auto === true,
          now: manual,
          finishHalf: what.finishHalf === true,
          outOfBand: outside,
        }
      : { direction: what.direction }),
    activeBin: read.activeId,
  });
  if (manual) noteRebalanceNow(rule, d, read, op, what);
  try {
    await d.execute(op, grant);
  } catch (error) {
    // Refused before the send (the simulation of the exact bytes, the
    // signing policy): nothing was signed. The plan is released, the rule
    // watches again; the price outrunning the build is the quick retry.
    const fresh = (await d.getOperation(op.id, wallet).catch(() => null)) ?? op;
    if (dualNeverStarted(fresh)) {
      await d.cancel(fresh).catch(() => undefined);
      const back: Partial<AutoGridDualRule> = {
        state: "watching",
        pendingOperation: undefined,
        pendingKind: undefined,
        ...(op.reshapeEpisode ? { blocksEpisode: undefined } : {}),
      };
      if (manual)
        await d.save(linked, {
          ...back,
          message: dualWatchingMessage(linked),
        });
      else if (error instanceof DualAlreadyShaped)
        await alreadyShaped(linked, d, read.activeId, error.message, {
          ...back,
          ...halfDone,
        });
      else if (priceRefused(error))
        if (finishing)
          await halfRefused(linked, d, error, back, {
            price: true,
            bin: Number(op.details.activeId),
          });
        else await priceRace(linked, d, back);
      else if (outside)
        await outOfBandSkipped(
          linked,
          d,
          outside,
          autoLeftover(what, error) ? leftoverWords(error) : text(error),
          back,
        );
      else if (isTooLarge(error))
        await tooLarge(linked, d, error, what, read, back);
      else if (autoLeftover(what, error))
        await deferAuto("leftover", linked, d, read.activeId, {
          extra: { ...back, ...halfDone },
          message: leftoverWords(error),
        });
      else if (finishing)
        await halfRefused(linked, d, error, back, { price: false });
      else if (belowMinimum(error) && !linked.halfRebalance)
        await tooLarge(linked, d, error, what, read, back);
      else await failure(linked, d, error, back);
    }
    // Signed, or may be: left linked; the next look settles it.
    return { ok: false, message: text(error) };
  }
  return { ok: true, operation: op.id };
}

/** The operations log and the audit of an owner's "Rebalancear agora": who
 * asked, the preview he confirmed, the reference bin before → after (the Auto
 * Grid's noteRebalanceNow). Never throws. */
function noteRebalanceNow(
  rule: AutoGridDualRule,
  d: DualDeps,
  read: Pick<DualRead, "activeId"> & Partial<Pick<DualRead, "binStep">>,
  op: Operation,
  what: Extract<Launch, { kind: "rebalance" }>,
) {
  try {
    const actor = what.actor ?? "manual_panel";
    const inside = read.activeId >= rule.minBin && read.activeId <= rule.maxBin;
    const fields = {
      actor,
      reason: "rebalance-now",
      strategy: "auto-grid-dual",
      activeBin: read.activeId,
      ...(inside
        ? { referenceBin: { from: rule.referenceBin, to: read.activeId } }
        : {
            outOfBand: true,
            referenceBin: { unchanged: rule.referenceBin },
          }),
      triggerAsked:
        read.binStep !== undefined &&
        dualRebalanceDecision(rule, rule.settings, read.activeId, read.binStep)
          .kind === "rebalance",
      previewActive: what.at,
      shape: what.shape,
    };
    d.mark?.("rebalance-now", fields, op);
    void Promise.resolve(
      d.audit?.({
        wallet: rule.wallet,
        category: "automation",
        level: "info",
        position: rule.position,
        operation: op.id,
        message: `Auto Grid dual: rebalancear agora, pedido por você ${actor === "manual_bot" ? "no Telegram" : "no painel"} (${inside ? `bin de referência ${rule.referenceBin} → ${read.activeId}` : `preço fora da faixa; bin de referência continua em ${rule.referenceBin}`}).`,
        data: fields,
      }),
    ).catch(() => undefined);
  } catch {
    /* the logs never stop the owner's request */
  }
}
