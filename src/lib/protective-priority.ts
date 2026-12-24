import { accountRent, type RentReader } from "./account-rent";
import { list } from "./store";
import { noteRefusal } from "./operation-log";
import type {
  Operation,
  PositionExitRule,
  PositionExitTriggerKind,
  TxStep,
} from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The priority fee of the withdrawal of a protective exit: stop loss,
 * (by percent or by level), trailing take profit and out of range
 * (PROTECTIVE_PRIORITY_KINDS; not the
 * maximum age, which has no urgency, nor the take profit). Off unless the
 * owner sets, in the engine's environment, `PROTECTIVE_PRIORITY_FEE_LAMPORTS`
 * to a whole number of lamports above zero and at most
 * PROTECTIVE_PRIORITY_HARD_MAX_LAMPORTS; off is the withdrawal as it always
 * was.
 *
 * The rule's `priorityFeeLamports` is a TOTAL per transaction, not a price:
 * the price bid is the market estimate, at most that total divided by the
 * compute units. A large withdrawal (~900k CU) under the default 50,000
 * lamports can therefore bid at most ~55,000 µL/CU, whatever the market
 * asks. With this setting, a protective withdrawal (transaction-optimization,
 * optimizeProtective):
 * - may spend up to the setting per transaction (never above
 *   `MAX_PRIORITY_FEE_LAMPORTS`), or up to the rule's own total when that
 *   is higher: the setting never lowers what the rule pays, it can only
 *   raise the ceiling (protective total = the larger of the two);
 * - bids the protective market estimate from its first attempt (the level
 *   the others only reach on a renewal), and never less than the rule's
 *   total, which is the most it could bid before;
 * - only when its own build simulation, priced at that whole total PLUS
 *   what the wallet must keep for every other exit that can run beside it
 *   (protectiveReserveLamports), passes: the wallet then pays all of them
 *   and still executes, in any order. Short of lamports, it bids exactly
 *   what it would have bid without the setting; any other refusal is the
 *   one of before.
 *
 * It is ONE transaction with a better bid: nothing is replaced or sent
 * twice, so the rules of signatures, renewals and receipts are untouched.
 * The sale (the swaps), the atomic Zap Out, take profit, maximum age and
 * manual operations keep the rule's total. */
export const PROTECTIVE_PRIORITY_ENV = "PROTECTIVE_PRIORITY_FEE_LAMPORTS";
export const PROTECTIVE_PRIORITY_HARD_MAX_LAMPORTS = 3_000_000;
export const PROTECTIVE_PRIORITY_KINDS: readonly PositionExitTriggerKind[] = [
  "stop-loss",
  "level-stop-loss",
  "trailing-take-profit",
  "out-of-range",
];
export const protectivePriorityKind = (kind: PositionExitTriggerKind) =>
  PROTECTIVE_PRIORITY_KINDS.includes(kind);

const validCap = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= PROTECTIVE_PRIORITY_HARD_MAX_LAMPORTS;

let warned: string | undefined;
/** The owner's setting in lamports per transaction, at most `maximum`
 * (`MAX_PRIORITY_FEE_LAMPORTS`). Undefined = off: only whole digits above
 * zero and up to the hard maximum turn it on. */
export function protectivePrioritySetting(
  maximum: number,
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.error,
): number | undefined {
  const raw = env[PROTECTIVE_PRIORITY_ENV]?.trim();
  if (!raw || !/^\d{1,16}$/.test(raw)) return undefined;
  const value = Number(raw);
  if (value > PROTECTIVE_PRIORITY_HARD_MAX_LAMPORTS) {
    if (warned !== raw) {
      warned = raw;
      warn(
        `${PROTECTIVE_PRIORITY_ENV}=${raw} acima do máximo de ${PROTECTIVE_PRIORITY_HARD_MAX_LAMPORTS} lamports: ignorado, saídas protetoras usam a priority fee da regra.`,
      );
    }
    return undefined;
  }
  const bounded = Math.min(value, maximum);
  return validCap(bounded) ? bounded : undefined;
}

/** The protective total recorded on the operation when it was built, or
 * undefined when this operation bids as always (not a rule's exit, an
 * atomic Zap Out, nothing recorded, or a total below the rule's own). At
 * the rule's total it is protective all the same: the bid is that whole
 * total (the floor and the ceiling are the same number), never the
 * ordinary market estimate under it. */
export function protectiveCapLamports(
  op: Pick<Operation, "input" | "details">,
): number | undefined {
  const cap = op.details?.protectivePriorityCapLamports;
  if (
    !validCap(cap) ||
    !op.input?.exitRuleId ||
    op.input.action !== "close" ||
    op.details.atomicZap === true ||
    !(cap >= op.input.priorityFeeLamports)
  )
    return undefined;
  return cap;
}

/** The most one transaction of this operation may spend on priority. */
export const approvedPriorityCapLamports = (
  op: Pick<Operation, "input" | "details">,
) => protectiveCapLamports(op) ?? op.input.priorityFeeLamports;

/** What one other exit may take from the wallet besides its priority fee:
 * the token accounts its withdrawal can create (the token, the two rewards,
 * and the temporary wrapped SOL one, which it closes again). The legacy
 * upper bound is used only if the RPC cannot provide current rent. Its receipts only add lamports, and are not counted. */
export const OTHER_EXIT_ALLOWANCE_LAMPORTS = 4 * 2_039_280;
const BASE_FEE_LAMPORTS = 5000;

/** Lamports a protective withdrawal's proof keeps aside for what may be
 * paid while it is in flight, so that every one of them still pays its fee
 * and what it creates, whichever lands first:
 * - this exit's own later steps (their fee, or the rule's, plus the
 *   allowance);
 * - every other exit rule of the wallet on this network that can still
 *   fire or is firing (not completed, not disabled): the larger of its own
 *   total and this protective one, plus the allowance. A rule read from the
 *   store, so an exit not yet persisted is counted by its rule.
 * Reading the rules fails closed: the reserve is then unbounded and the
 * withdrawal bids as it always did. Not covered: other operations of the
 * wallet (openings, moves, sales), exactly as before this setting. */
export async function protectiveReserveLamports(
  op: Pick<Operation, "wallet" | "network" | "input" | "steps">,
  step: Pick<TxStep, "index">,
  total: number,
  rules: (wallet: string) => Promise<PositionExitRule[]> = (wallet) =>
    list<PositionExitRule>("position-exit", wallet),
  reader?: RentReader,
): Promise<number> {
  let reserve = 0;
  let accounts = 0;
  for (const other of op.steps) {
    if (other.index === step.index || other.status === "confirmed") continue;
    const fee = Number.isSafeInteger(other.feeLamports) ? other.feeLamports : 0;
    reserve += Math.max(fee, BASE_FEE_LAMPORTS + op.input.priorityFeeLamports);
    accounts++;
  }
  let stored: PositionExitRule[];
  try {
    stored = await rules(op.wallet);
  } catch (error) {
    logSwallowed("protective-priority:protectiveReserveLamports", error);
    return Number.MAX_SAFE_INTEGER;
  }
  for (const rule of stored) {
    if (
      !rule ||
      rule.id === op.input.exitRuleId ||
      rule.wallet !== op.wallet ||
      rule.network !== op.network ||
      rule.state === "completed" ||
      rule.state === "disabled"
    )
      continue;
    const own = Number(rule.config?.priorityFeeLamports);
    reserve +=
      BASE_FEE_LAMPORTS +
      Math.max(Number.isSafeInteger(own) && own > 0 ? own : 0, total);
    accounts++;
  }
  let allowance = OTHER_EXIT_ALLOWANCE_LAMPORTS;
  if (accounts && reader?.getMinimumBalanceForRentExemption) {
    try {
      // Cover three possible Token-2022 accounts up to the policy size
      // limit and one SPL WSOL account, never price all four as plain SPL.
      const [spl, extended] = await Promise.all([
        accountRent(reader, 165),
        accountRent(reader, 512),
      ]);
      allowance = spl + 3 * Math.max(extended, spl);
    } catch (error) {
      logSwallowed("protective-priority:rent", error);
      return Number.MAX_SAFE_INTEGER;
    }
  }
  return Math.min(reserve + accounts * allowance, Number.MAX_SAFE_INTEGER);
}

const SYSTEM_TRANSFER_SHORT = /Transfer: insufficient lamports \d+, need \d+/;
/** A simulation (or a pre-send one, by its recorded text) refused for
 * lamports: the fee (`InsufficientFundsForFee`), an account's rent
 * (`InsufficientFundsForRent`), or a lamport transfer of the system program
 * inside an instruction (custom error 1, "insufficient lamports" in its
 * log). Nothing else: a program's own error is never taken for it. */
export function lamportRefusal(
  err: unknown,
  logs?: readonly string[] | null,
): boolean {
  if (err === "InsufficientFundsForFee") return true;
  if (!err || typeof err !== "object") return false;
  if ("InsufficientFundsForRent" in err) return true;
  const instruction = (err as { InstructionError?: unknown }).InstructionError;
  return (
    Array.isArray(instruction) &&
    (instruction[1] as { Custom?: unknown })?.Custom === 1 &&
    !!logs?.some((line) => SYSTEM_TRANSFER_SHORT.test(line))
  );
}
/** The same, from the error text a refused pre-send simulation leaves on
 * its step ("Simulação recusada antes do envio: <err>. <logs>"). */
export function lamportRefusalText(text: string | undefined) {
  if (!text || !text.startsWith("Simulação recusada antes do envio:"))
    return false;
  return (
    /"InsufficientFundsForFee"|"InsufficientFundsForRent"/.test(text) ||
    (/\{"Custom":1\}\]/.test(text) && SYSTEM_TRANSFER_SHORT.test(text))
  );
}
/** A step whose CURRENT budget is protective (every budget rewrites these
 * metrics: ordinaryMetrics) and whose pre-send simulation (the one of
 * before, run when the send comes more than 4 s after the build) was
 * refused for lamports before it ever left: renewed (its signature expires
 * first), and the renewal then bids what the wallet can pay, instead of
 * pausing the exit as a refusal of the program. */
export function protectiveLamportRefusal(
  op: Pick<Operation, "input" | "details">,
  step: Pick<TxStep, "status" | "submittedAt" | "error" | "metrics">,
) {
  return (
    protectiveCapLamports(op) !== undefined &&
    step.metrics?.priorityCapLamports !== undefined &&
    step.status === "failed" &&
    !step.submittedAt &&
    lamportRefusalText(step.error)
  );
}

/** Why a protective withdrawal bid as it always did. */
export type ProtectiveFallback = "reserve-not-covered";
/** How long a wallet that could not cover its reserve is not asked again:
 * meanwhile its protective builds take the ordinary budget at once (one
 * simulation, the latency of before) instead of being refused first. */
export const RESERVE_NOT_COVERED_MS = 60_000;
const reserveShort = new Map<string, number>();
const walletKey = (op: Pick<Operation, "wallet" | "network">) =>
  `${op.network}:${op.wallet}`;
export function reserveNotCovered(
  op: Pick<Operation, "wallet" | "network">,
  now = Date.now(),
) {
  const until = reserveShort.get(walletKey(op));
  if (until === undefined) return false;
  if (until > now) return true;
  reserveShort.delete(walletKey(op));
  return false;
}
/** Remembers it and, once per episode, says so in the operation log. */
export function noteReserveNotCovered(
  op: Pick<Operation, "id" | "wallet" | "network" | "input">,
  step: Pick<TxStep, "index">,
  total: number,
  reserve: number,
  now = Date.now(),
) {
  const episode = !reserveNotCovered(op, now);
  reserveShort.set(walletKey(op), now + RESERVE_NOT_COVERED_MS);
  if (reserveShort.size > 256)
    reserveShort.delete(reserveShort.keys().next().value!);
  if (episode)
    noteRefusal("exit", "protective-reserve-not-covered", {
      operation: op.id,
      rule: op.input.exitRuleId,
      position: op.input.position,
      wallet: op.wallet,
      step: step.index,
      expected: { lamports: total + reserve },
      tolerance: `ordinary budget for ${RESERVE_NOT_COVERED_MS / 1000} s`,
    });
  return episode;
}
/** Tests: forget every remembered wallet. */
export const resetReserveNotCovered = () => reserveShort.clear();
/** Metrics of a step without what describes a protective budget: written
 * by every budget, so they never outlive the one they describe. */
export function ordinaryMetrics<T extends TxStep["metrics"]>(metrics: T): T {
  if (!metrics) return metrics;
  const {
    priorityCapLamports: _cap,
    priorityReserveLamports: _reserve,
    protectiveFallback: _fallback,
    ...rest
  } = metrics;
  void _cap;
  void _reserve;
  void _fallback;
  return rest as T;
}
