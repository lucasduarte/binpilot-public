import { uiLocale } from "./i18n";
import { countOf } from "./plural";
import Decimal from "decimal.js";
import { z } from "zod";
import { formatNumber } from "./display-format";
import {
  FOLLOW_EXPANDER_MAX_BINS,
  FOLLOW_EXPANDER_MIN_BINS,
  FOLLOW_EXPANDER_STORED_MAX_BINS,
} from "./range-follow-policy";
import { ruleQuote, type Quote } from "./quote";
import { RefusalError } from "./refusal";
import type {
  FollowLimits,
  Operation,
  Position,
  RangeFollowRule,
} from "./types";

const positive = z
  .string()
  .max(40)
  .regex(/^\d+(\.\d+)?$/)
  .refine((s) => new Decimal(s).gt(0));
// The ceiling is what one move can rebalance in one transaction
// (FOLLOW_EXPANDER_MAX_BINS); the width of the range the rule is saved for
// is checked where that range is known (followExpanderWidthError).
const EXPANDER_WIDTH_MESSAGE = `Modo expander: a largura máxima é um número inteiro de ${FOLLOW_EXPANDER_MIN_BINS} a ${FOLLOW_EXPANDER_MAX_BINS} bins (mais que isso não cabe em uma transação).`;
export const followLimitsSchema = z.object({
  maxMoves: z.number().int().min(1).max(100),
  dailyBudgetSol: positive.refine((s) => new Decimal(s).lte(10)),
  durationMinutes: z.number().int().min(5).max(10080),
  maxPriceSol: positive.optional(),
  // Dollar world only (USDC per token); SOL pools keep maxPriceSol.
  maxPriceQuote: positive.optional(),
  // Opt-in guards; absent or 0 keeps the previous behaviour.
  dwellSeconds: z.number().int().min(0).max(3600).optional(),
  maxMovesPerPool24h: z.number().int().min(1).max(100).optional(),
  costGateHours: z.number().finite().positive().max(168).optional(),
  // Modo expander (opt-in): absent keeps the shift of every move.
  expanderMaxBins: z
    .number()
    .int(EXPANDER_WIDTH_MESSAGE)
    .min(FOLLOW_EXPANDER_MIN_BINS, EXPANDER_WIDTH_MESSAGE)
    .max(FOLLOW_EXPANDER_MAX_BINS, EXPANDER_WIDTH_MESSAGE)
    .optional(),
  expanderAtMax: z.enum(["shift", "stop"]).optional(),
});
/** A price ceiling in SOL on a dollar-world rule would be silently ignored
 * (the dollar world reads `maxPriceQuote`, in US$ per token only): refused
 * instead, in pt-BR, so nobody believes a ceiling is protecting the position.
 * SOL rules: a no-op (their limits are exactly as they were). */
export function assertLimitsMatchQuote(
  limits: Pick<FollowLimits, "maxPriceSol"> | undefined,
  quote: Quote,
): void {
  if (quote === "USDC" && limits?.maxPriceSol)
    throw new RefusalError(
      "limit",
      "Nas pools em dólar (USDC) o preço máximo é em dólar por token (maxPriceQuote); um preço máximo em SOL não vale e seria ignorado. Nada foi alterado.",
    );
}
export const defaultFollowLimits: FollowLimits = {
  maxMoves: 10,
  dailyBudgetSol: "0.1",
  durationMinutes: 1440,
};
/** A rule's stored limits handed back as they are (Retomar in the panel,
 * Serviços or the bot; the reopen of "Mover faixa"): an expander maximum
 * saved before the compute bound (FOLLOW_EXPANDER_MAX_BINS; the panel's
 * default was 140) is taken as the bound instead of refused, and `note`
 * says so to the owner. It already widened no further than the bound
 * (followExpander). A value typed now is still judged by followLimitsSchema
 * alone. */
export function storedFollowLimits(limits: FollowLimits): {
  limits: FollowLimits;
  note?: string;
} {
  const max = limits.expanderMaxBins;
  if (
    typeof max !== "number" ||
    !Number.isSafeInteger(max) ||
    max <= FOLLOW_EXPANDER_MAX_BINS ||
    max > FOLLOW_EXPANDER_STORED_MAX_BINS
  )
    return { limits };
  return {
    limits: { ...limits, expanderMaxBins: FOLLOW_EXPANDER_MAX_BINS },
    note: `Modo expander: a largura máxima salva (${max} bins) passa do que um movimento rebalanceia em uma transação; ela fica em ${FOLLOW_EXPANDER_MAX_BINS} bins.`,
  };
}
/** `limits` carry the expander exactly as `stored` has it (the stored
 * rule's own value handed back, not one typed now). */
export function sameFollowExpander(
  limits: Pick<FollowLimits, "expanderMaxBins" | "expanderAtMax">,
  stored: Pick<FollowLimits, "expanderMaxBins" | "expanderAtMax"> | undefined,
) {
  return (
    !!stored &&
    limits.expanderMaxBins !== undefined &&
    limits.expanderMaxBins === stored.expanderMaxBins &&
    (limits.expanderAtMax ?? "shift") === (stored.expanderAtMax ?? "shift")
  );
}
/** What a request that may hand back a stored rule's limits accepts (the
 * range-follow commands): an expander maximum stored before the compute
 * bound passes here, and enableRangeFollower takes it at the bound
 * (storedFollowLimits) only when it is that rule's own value; any other is
 * judged by followLimitsSchema there. */
export const followLimitsRequestSchema = followLimitsSchema.extend({
  expanderMaxBins: z
    .number()
    .int(EXPANDER_WIDTH_MESSAGE)
    .min(FOLLOW_EXPANDER_MIN_BINS, EXPANDER_WIDTH_MESSAGE)
    .max(FOLLOW_EXPANDER_STORED_MAX_BINS, EXPANDER_WIDTH_MESSAGE)
    .optional(),
});
/** The same limits with the expander off (neither of its fields). */
export function withoutFollowExpander(limits: FollowLimits): FollowLimits {
  const { expanderMaxBins: _max, expanderAtMax: _atMax, ...rest } = limits;
  void _max;
  void _atMax;
  return rest;
}
/** The limits of an Auto Grid's follower: only the daily budget applies
 * (followLimitReason ignores the count of moves and the deadline for it);
 * the other two are the schema's maxima, never reached. */
export const AUTO_GRID_FOLLOW_LIMITS: FollowLimits = {
  maxMoves: 100,
  dailyBudgetSol: "0.1",
  durationMinutes: 10080,
};
export function followBudgetDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
/** The price ceiling of a position in its world: `maxPriceSol` (SOL per
 * token) for SOL, `maxPriceQuote` (USDC per token) for the dollar world. Each
 * world reads its own field only, so a ceiling in SOL is never compared with
 * a dollar price. `pricePerToken` is in the quote's units per token; an
 * unknown price never exceeds. */
export function maxPriceExceeded(
  limits: Pick<FollowLimits, "maxPriceSol" | "maxPriceQuote"> | undefined,
  quote: Quote,
  pricePerToken: Decimal.Value | undefined,
): boolean {
  const ceiling =
    quote === "USDC" ? limits?.maxPriceQuote : limits?.maxPriceSol;
  return (
    !!ceiling &&
    pricePerToken !== undefined &&
    new Decimal(pricePerToken).gt(ceiling)
  );
}
/** `priceSol` is the price in the rule's quote per token (the name is
 * historical): SOL, or USDC for a rule of the dollar world (`ruleQuote`). */
export function followLimitReason(
  rule: RangeFollowRule,
  priceSol?: number,
  now = Date.now(),
): string | undefined {
  if (!rule.limits || (!rule.limitExpiresAt && !rule.grid))
    return "Configure os limites antes de retomar o acompanhamento.";
  // An Auto Grid runs until it is ended (decided in its plan): no deadline
  // and no count of moves. Its daily budget and the price limit still hold.
  if (
    !rule.grid &&
    (!Number.isFinite(Date.parse(rule.limitExpiresAt!)) ||
      now >= Date.parse(rule.limitExpiresAt!))
  )
    return "Prazo do acompanhamento encerrado.";
  if (
    !rule.grid &&
    rule.moves - (rule.movesAtActivation || 0) >= rule.limits.maxMoves
  )
    return "Limite de reposicionamentos atingido.";
  if (maxPriceExceeded(rule.limits, ruleQuote(rule), priceSol))
    return "Preço máximo para acompanhar atingido.";
}
// Recovery currently permits three renewals. Reserve all four attempts up front,
// plus account rent, so a timeout can never authorize unbudgeted spending.
export const FOLLOW_FEE_ATTEMPTS = 4;
export function followCostReservation(op: Operation): bigint {
  const rent = new Decimal(String(op.details.rentEstimateSol));
  if (!rent.isFinite() || rent.isNegative())
    throw new Error("Custo de contas do reposicionamento indisponível.");
  const fees = op.steps.reduce(
    (sum, step) =>
      sum +
      BigInt(
        Math.max(step.feeLamports, 5000) +
          op.input.priorityFeeLamports +
          // Renewals may raise a dynamic Jito tip up to its approved cap.
          Math.max(
            op.delivery?.tipLamports || 0,
            op.delivery?.tipCapLamports || 0,
          ),
      ),
    0n,
  );
  return (
    BigInt(rent.mul(1e9).ceil().toFixed(0)) + fees * BigInt(FOLLOW_FEE_ATTEMPTS)
  );
}
export const FOLLOW_BUDGET_EXHAUSTED =
  "Orçamento diário insuficiente para taxas e criação de contas. Revise os limites para retomar.";
export function reserveFollowBudget(
  rule: RangeFollowRule,
  op: Operation,
  now = Date.now(),
): RangeFollowRule["budgetReservations"] {
  if (!rule.limits) throw new Error("Configure o orçamento do acompanhamento.");
  const day = followBudgetDay(now);
  const reservations = rule.budgetReservations || [];
  if (reservations.some((r) => r.operationId === op.id && r.day === day))
    return reservations;
  const amount = followCostReservation(op);
  const used = reservations
    .filter((r) => r.day === day)
    .reduce((n, r) => n + BigInt(r.lamports), 0n);
  const cap = BigInt(
    new Decimal(rule.limits.dailyBudgetSol).mul(1e9).floor().toFixed(0),
  );
  if (used + amount > cap) throw new Error(FOLLOW_BUDGET_EXHAUSTED);
  return [
    ...reservations.filter((r) => r.day === day),
    { operationId: op.id, day, lamports: amount.toString() },
  ];
}

export const FOLLOW_CHURN_WINDOW_MS = 24 * 3_600_000;
/** Times of follow moves already attempted on chain for this pool (any
 * position of the wallet) inside the rolling 24 h window. A plan cancelled
 * before any signature never counts. */
export function followChurnMoves(
  operations: Operation[],
  pool: string,
  network: string,
  now = Date.now(),
) {
  return operations
    .filter(
      (op) =>
        op.input.action === "reposition" &&
        !!op.input.followRuleId &&
        op.input.pool === pool &&
        op.network === network &&
        (op.status === "completed" ||
          [...op.steps, ...(op.previousAttempts || [])].some(
            (step) => !!step.signature || !!step.submittedAt,
          )),
    )
    .map((op) => Date.parse(op.createdAt))
    .filter(
      (at) =>
        Number.isFinite(at) && at <= now && now - at < FOLLOW_CHURN_WINDOW_MS,
    )
    .sort((a, b) => a - b);
}
/** Churn cap: deferral (not a pause) until the oldest move leaves the window. */
export function followChurnDecision(
  limits: Pick<FollowLimits, "maxMovesPerPool24h"> | undefined,
  moves: number[],
): { reason?: string; retryAt?: number } {
  const cap = limits?.maxMovesPerPool24h;
  if (!cap || moves.length < cap) return {};
  const retryAt = moves[moves.length - cap] + FOLLOW_CHURN_WINDOW_MS;
  return {
    reason: `Movimento adiado: limite de ${countOf(cap, "movimento", "movimentos")} por pool em 24 h atingido. Nova tentativa a partir de ${new Date(retryAt).toLocaleString(uiLocale(), { timeZone: "America/Sao_Paulo" })}.`,
    retryAt,
  };
}
/** One atomic reposition: base fee per signature, the approved priority
 * budget and the delivery tip, plus any expected swap cost. */
export function estimateFollowMoveCostLamports(input: {
  priorityFeeLamports: number;
  tipLamports: number;
  transactions?: number;
  signatures?: number;
  swapCostLamports?: number;
}) {
  const transactions = BigInt(Math.max(1, input.transactions ?? 1));
  const signatures = BigInt(Math.max(1, input.signatures ?? 1));
  const each =
    5000n * signatures +
    BigInt(Math.max(0, Math.ceil(input.priorityFeeLamports))) +
    BigInt(Math.max(0, Math.ceil(input.tipLamports)));
  return (
    each * transactions +
    BigInt(Math.max(0, Math.ceil(input.swapCostLamports ?? 0)))
  );
}
export type FeePace = { solPerHour?: number; reason?: string };
/** Recent fee pace of a position in SOL per hour: claimed plus pending fees
 * over its age, from the verified position accounting already computed for
 * the PnL. Missing evidence is "unknown", never zero. A followed position
 * sits outside the price, so this is usually ~0; the pool estimate below is
 * the main input of the cost gate. */
export function followFeePace(
  position: Pick<Position, "openedAt" | "feesSol" | "accounting">,
  now = Date.now(),
): FeePace {
  const opened = Date.parse(position.openedAt || "");
  const claimed = position.accounting?.claimedSol;
  const pending = position.feesSol;
  if (!Number.isFinite(opened) || opened >= now)
    return { reason: "idade da posição indisponível" };
  if (
    typeof claimed !== "number" ||
    !Number.isFinite(claimed) ||
    typeof pending !== "number" ||
    !Number.isFinite(pending)
  )
    return { reason: "taxas da posição ainda não conferidas" };
  const hours = (now - opened) / 3_600_000;
  return { solPerHour: Math.max(0, claimed + pending) / hours };
}
export function poolFeePace(input: {
  fees24hUsd?: number;
  tvlUsd?: number;
  positionSol?: number;
  /** When known, caps the share at 100% of the pool. */
  positionUsd?: number;
}): FeePace {
  const { fees24hUsd, tvlUsd, positionSol, positionUsd } = input;
  const finite = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n);
  if (!finite(tvlUsd) || tvlUsd <= 0 || !finite(fees24hUsd) || fees24hUsd < 0)
    return { reason: "métricas de taxas da pool indisponíveis" };
  if (!finite(positionSol) || positionSol <= 0)
    return { reason: "valor da posição em SOL indisponível" };
  let solPerHour = (fees24hUsd * positionSol) / (tvlUsd * 24);
  // A position can never earn more than every fee of the pool.
  if (finite(positionUsd) && positionUsd > tvlUsd)
    solPerHour *= tvlUsd / positionUsd;
  return finite(solPerHour)
    ? { solPerHour: Math.max(0, solPerHour) }
    : { reason: "métricas de taxas da pool indisponíveis" };
}
/** Pool estimate, or the position's own pace when that is higher. Unknown
 * only when neither exists (the gate then fails closed). */
export function followFeeEstimate(
  pool: FeePace,
  own: FeePace,
): FeePace & { source?: "pool" | "position" } {
  const p = pool.solPerHour,
    o = own.solPerHour;
  if (p === undefined && o === undefined)
    return {
      reason: [pool.reason, own.reason].filter(Boolean).join("; ") || undefined,
    };
  if (o !== undefined && (p === undefined || o > p))
    return { solPerHour: o, source: "position" };
  return { solPerHour: p, source: "pool" };
}
/** Fee pace in the dollar world: US$ per hour. */
export type FeePaceUsd = { usdPerHour?: number; reason?: string };
const finiteNum = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);
/** `followFeePace` for the dollar world: claimed plus pending fees in US$
 * (`accounting.claimedUsd` + `feesUsd`) over the position's age. Missing
 * evidence is "unknown", never zero. */
export function followFeePaceUsd(
  position: Pick<Position, "openedAt" | "feesUsd" | "accounting">,
  now = Date.now(),
): FeePaceUsd {
  const opened = Date.parse(position.openedAt || "");
  const claimed = position.accounting?.claimedUsd;
  const pending = position.feesUsd;
  if (!Number.isFinite(opened) || opened >= now)
    return { reason: "idade da posição indisponível" };
  if (!finiteNum(claimed) || !finiteNum(pending))
    return { reason: "taxas da posição ainda não conferidas" };
  const hours = (now - opened) / 3_600_000;
  return { usdPerHour: Math.max(0, claimed + pending) / hours };
}
/** `poolFeePace` for the dollar world: 24 h pool fees × the position's share
 * of the pool (position US$ / pool TVL US$), per hour, in US$. Capped at the
 * whole pool. Unknown metrics are "unknown", never zero. */
export function poolFeePaceUsd(input: {
  fees24hUsd?: number;
  tvlUsd?: number;
  positionUsd?: number;
}): FeePaceUsd {
  const { fees24hUsd, tvlUsd, positionUsd } = input;
  if (
    !finiteNum(tvlUsd) ||
    tvlUsd <= 0 ||
    !finiteNum(fees24hUsd) ||
    fees24hUsd < 0
  )
    return { reason: "métricas de taxas da pool indisponíveis" };
  if (!finiteNum(positionUsd) || positionUsd <= 0)
    return { reason: "valor da posição em dólar indisponível" };
  // A position can never earn more than every fee of the pool.
  const share = Math.min(positionUsd, tvlUsd) / tvlUsd;
  const usdPerHour = (fees24hUsd * share) / 24;
  return finiteNum(usdPerHour)
    ? { usdPerHour: Math.max(0, usdPerHour) }
    : { reason: "métricas de taxas da pool indisponíveis" };
}
/** `followFeeEstimate` for the dollar world. */
export function followFeeEstimateUsd(
  pool: FeePaceUsd,
  own: FeePaceUsd,
): FeePaceUsd & { source?: "pool" | "position" } {
  const p = pool.usdPerHour,
    o = own.usdPerHour;
  if (p === undefined && o === undefined)
    return {
      reason: [pool.reason, own.reason].filter(Boolean).join("; ") || undefined,
    };
  if (o !== undefined && (p === undefined || o > p))
    return { usdPerHour: o, source: "position" };
  return { usdPerHour: p, source: "pool" };
}
const sol = (value: Decimal.Value) =>
  `${new Decimal(value).toDecimalPlaces(6).toFixed()} SOL`;
/** Cost gate. Fails closed for range-follow moves only: an exit (TP/SL or a
 * manual close) is capital protection and is never refused by cost. */
export function followCostGate(input: {
  action: "move" | "exit";
  costLamports: bigint;
  hours: number | undefined;
  pace: FeePace & { source?: "pool" | "position" };
}): { allowed: boolean; reason?: string } {
  if (input.action === "exit" || !input.hours) return { allowed: true };
  const cost = new Decimal(input.costLamports.toString()).div(1e9);
  const hours = formatNumber(input.hours, { maximumFractionDigits: 1 });
  if (input.pace.solPerHour === undefined)
    return {
      allowed: false,
      reason: `Movimento adiado: custo estimado ${sol(cost)}; ${input.pace.reason || "ritmo de taxas indisponível"} para comparar com ${hours} h de taxas.`,
    };
  const earned = new Decimal(input.pace.solPerHour).mul(input.hours);
  return cost.gt(earned)
    ? {
        allowed: false,
        reason: `Movimento adiado: custo estimado ${sol(cost)} > ${input.pace.source === "position" ? "taxas da posição" : "taxas estimadas da pool para esta posição"} em ${hours} h (${sol(earned)}).`,
      }
    : { allowed: true };
}
const usd = (value: Decimal.Value) =>
  `$${new Decimal(value).toDecimalPlaces(4).toFixed()}`;
/** Cost gate of the dollar world: ONE unit. The move's cost is SOL (network
 * fees, rent, tips) converted at `solUsd` to US$ and compared with the fees
 * the position earns in the same US$ per hour. Fails closed (the move is
 * deferred) when `solUsd` or the pace is unknown. An exit is never refused by
 * cost. */
export function followCostGateUsd(input: {
  action: "move" | "exit";
  costLamports: bigint;
  /** SOL price in US$ now; unknown = undefined. */
  solUsd: number | undefined;
  hours: number | undefined;
  pace: FeePaceUsd & { source?: "pool" | "position" };
}): { allowed: boolean; reason?: string } {
  if (input.action === "exit" || !input.hours) return { allowed: true };
  const hours = formatNumber(input.hours, { maximumFractionDigits: 1 });
  if (!finiteNum(input.solUsd) || input.solUsd <= 0)
    return {
      allowed: false,
      reason: `Movimento adiado: preço do SOL em dólar indisponível para converter o custo estimado e comparar com ${hours} h de taxas.`,
    };
  const cost = new Decimal(input.costLamports.toString())
    .div(1e9)
    .mul(input.solUsd);
  if (input.pace.usdPerHour === undefined)
    return {
      allowed: false,
      reason: `Movimento adiado: custo estimado ${usd(cost)}; ${input.pace.reason || "ritmo de taxas indisponível"} para comparar com ${hours} h de taxas.`,
    };
  const earned = new Decimal(input.pace.usdPerHour).mul(input.hours);
  return cost.gt(earned)
    ? {
        allowed: false,
        reason: `Movimento adiado: custo estimado ${usd(cost)} > ${input.pace.source === "position" ? "taxas da posição" : "taxas estimadas da pool para esta posição"} em ${hours} h (${usd(earned)}).`,
      }
    : { allowed: true };
}
