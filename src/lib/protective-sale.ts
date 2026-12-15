import { isFeesAboveSale } from "./fees-above-policy";
import { isProtectiveExit } from "./position-exit-policy";
import {
  PROTECTIVE_IMPACT_FREE_FROM_BPS,
  PROTECTIVE_MAX_SLIPPAGE_BPS,
} from "./sale-ladder";
import { SOL, USDC } from "./tokens";
import type { Operation, PositionExitTriggerKind } from "./types";

export { PROTECTIVE_IMPACT_FREE_FROM_BPS, PROTECTIVE_MAX_SLIPPAGE_BPS };

/** Sale of the tokens a closed position returned, when it must end sold:
 * a protective exit (stop loss and the other defensive triggers), and since
 * the owner's rule "a Zap Out never leaves its token in the wallet" also the
 * take profit and the manual Zap Out. One policy for the three; what differs
 * is only the Jupiter quota: the protective exit quotes with priority and
 * the other two wait for one that is selling (zap-out).
 * Every attempt is bound by a quote taken for that
 * attempt, never by the price of the instant the trigger fired: in a dump
 * that price does not come back. What limits each attempt is its own
 * slippage and price-impact limit, which widen step by step, so a normal
 * market sells on the first steps and only a collapsing one reaches the
 * last, which accepts any price: a token being abandoned is worth more sold
 * badly than kept. */
export const PROTECTIVE_LADDER_BPS = [100, 500, 1500, 3500, 6500, 9900];
/** Between two quotes of one token: the free Jupiter plan allows 60 requests
 * a minute for the whole terminal. */
export const PROTECTIVE_SEND_INTERVAL_MS = 2_500;
/** On the last step: one minute at the normal pace, then ten more at a slow
 * one (liquidity may return), then the tokens stay in the wallet. */
export const PROTECTIVE_LAST_FAST_MS = 60_000;
export const PROTECTIVE_LAST_SLOW_MS = 10 * 60_000;
export const PROTECTIVE_LAST_SLOW_INTERVAL_MS = 15_000;

/** Steps for a rule: its own slippage first, then the standard steps above
 * it, up to the ceiling (always the last step). */
export function protectiveLadder(
  startBps: number,
  ceilingBps: number = PROTECTIVE_MAX_SLIPPAGE_BPS,
) {
  const valid = (value: number) =>
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= PROTECTIVE_MAX_SLIPPAGE_BPS;
  const start = valid(startBps) ? startBps : PROTECTIVE_LADDER_BPS[0];
  const ceiling = Math.max(
    start,
    valid(ceilingBps) ? ceilingBps : PROTECTIVE_MAX_SLIPPAGE_BPS,
  );
  const steps = [
    start,
    ...PROTECTIVE_LADDER_BPS.filter((bps) => bps > start && bps < ceiling),
  ];
  if (steps.at(-1)! < ceiling) steps.push(ceiling);
  return steps;
}

/** Price-impact limit of a step, in bps; undefined = no limit. It starts at
 * the rule's own limit and widens with the slippage: when liquidity is
 * leaving, a fixed limit would bar the sale whatever the slippage. */
export function protectiveImpactLimitBps(
  ruleLimitBps: number,
  slippageBps: number,
  first = false,
) {
  if (slippageBps >= PROTECTIVE_IMPACT_FREE_FROM_BPS) return undefined;
  // The first step is the rule exactly as configured.
  if (first) return ruleLimitBps;
  return Math.min(10_000, Math.max(ruleLimitBps, slippageBps * 2));
}

/** How a failed attempt of a protective sale is read.
 *
 * - `market`: the price refused this step. Only two things say so: our own
 *   limits judging a fresh quote, and the swap program's slippage check on a
 *   transaction. The next step is tried at once.
 * - `fatal`: no step and no waiting fixes it (key, configuration, a
 *   transaction outside the allowlist). The sale stops for review.
 * - `doubtful`: a wider step could plausibly help, without proof that the
 *   price is the reason: a quote that came without its price impact (the
 *   last steps lift that limit), or a pool's own slippage check named in the
 *   simulation logs. Alone it repeats the step; PROTECTIVE_DOUBTFUL_TO_CLIMB
 *   in a row on one step, inside PROTECTIVE_DOUBT_WINDOW_MS, climb.
 * - `transient`: everything else, and that is most things. Nothing was
 *   learned about the price, or no step would change the answer: the
 *   network, a rate limit, a gateway error page, an RPC node behind, a stale
 *   blockhash, SOL missing for the fee or for an account's rent, any other
 *   program error, a quote that does not match what was asked, no route at
 *   all (a wider slippage does not create one), and any text not recognized.
 *   The step is repeated and no number of these climbs.
 *
 * Texts are matched because that is all these layers give. The lists of what
 * climbs are closed on purpose: being held on a step ends in a pause that
 * says why, while a wrong climb signs the last step in a calm market. */
export type SaleFailure = "market" | "transient" | "fatal" | "doubtful";
export const PROTECTIVE_DOUBTFUL_TO_CLIMB = 3;
export const PROTECTIVE_DOUBT_WINDOW_MS = 60_000;
/** Doubts alone never take the sale past this step: a failure that only
 * may be the market repeats by nature when it is not, and the steps above
 * sign with almost no protection. Those are reached by proof only. */
export const PROTECTIVE_DOUBT_CEILING_BPS = 1500;
export function doubtsMayClimb(ladder: number[], rung: number) {
  const next = ladder[rung + 1];
  return next !== undefined && next <= PROTECTIVE_DOUBT_CEILING_BPS;
}
/** A sale resumed within this long of its last attempt keeps the step it had
 * reached; later than that, the market that refused the lower steps is gone
 * and it starts again from the rule's own step. */
export const PROTECTIVE_RESUME_KEEPS_STEP_MS = 5 * 60_000;
/** Jupiter's own reason for not building a swap follows this prefix. */
export const JUPITER_NO_SWAP_PREFIX = "Jupiter não montou o swap: ";
/** The log lines of a refused simulation that say who refused and why (the
 * rest is the routine "invoke/consumed/success" of every program). */
export function simulationVerdictLogs(logs: string[] | null | undefined) {
  const lines = logs || [];
  const verdict = lines.filter((line) =>
    /Error|failed|panicked|insufficient/i.test(line),
  );
  return (verdict.length ? verdict : lines).slice(-6).join(" ").slice(0, 900);
}
const JUPITER_SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** Written by simulationRefusal right after the error, before any program
 * log line: what the logs say after it cannot stand in for it. */
export const JUPITER_SLIPPAGE_MARK = "Recusa por slippage da Jupiter.";
/** The swap program's own slippage check, read from the whole simulation:
 * the error is 6001, the program names it SlippageToleranceExceeded, and the
 * first program to fail is Jupiter with that code. The bare code is not
 * enough, because 6001 is also the second error of every Anchor program a
 * route reaches by CPI (a pool's InvalidBinId, say) and the outer program
 * repeats the inner one's code; the name alone is not enough either, because
 * any program in the route can write it in a log line. The "Program <id>
 * failed" line is written by the runtime, never by a program. */
export function jupiterRefusedBySlippage(
  err: unknown,
  logs: string[] | null | undefined,
) {
  const lines = logs || [];
  const failed = lines.find((line) => /^Program \w+ failed: /.test(line));
  return (
    hasSlippageCode(JSON.stringify(err ?? null)) &&
    failed ===
      `Program ${JUPITER_SWAP_PROGRAM} failed: custom program error: 0x1771` &&
    lines.some((line) =>
      /^Program log: AnchorError .*Error Code: SlippageToleranceExceeded\. Error Number: 6001\./.test(
        line,
      ),
    )
  );
}
/** "<error JSON>. <mark, when Jupiter's slippage check refused> <log lines>":
 * the text of a refused simulation, judged while every log line is at hand. */
export function simulationRefusal(
  err: unknown,
  logs: string[] | null | undefined,
) {
  const mark = jupiterRefusedBySlippage(err, logs)
    ? `${JUPITER_SLIPPAGE_MARK} `
    : "";
  return `${JSON.stringify(err)}. ${mark}${simulationVerdictLogs(logs)}`;
}
/** The slippage check's name anywhere in the text: a sign, not a proof. */
export function namesSlippageCheck(text: string) {
  return /SlippageToleranceExceeded/i.test(text);
}
/** The bare code, when there is nothing else to read. */
export function hasSlippageCode(text: string) {
  return /"Custom":\s*6001\b/.test(text) || /\b0x1771\b/i.test(text);
}
/** A pool's own slippage check, as its program names it in the logs. */
const POOL_SLIPPAGE_LOG =
  /Exceeded\w*Slippage|SlippageExceeded|exceeds desired slippage|TooLittleOutputReceived|AmountOutBelowMinimum|InsufficientOutputAmount/i;
const FATAL = [
  "Jupiter recusou a chave",
  "Configure a chave Jupiter",
  "Jupiter está disponível somente",
  "Jupiter recusou os parâmetros",
  "Priority fee acima do limite",
  "A cotação não usa a carteira",
  "Informe ",
  "Transação da Jupiter com instrução não autorizada",
  "Transação da Jupiter fora da cotação aprovada",
];
/** "<prefix>: <error JSON>. <program log lines>". */
const REFUSED_IN_SIMULATION = [
  "O swap não passou na simulação",
  "Swap recusado antes do envio",
];
const REFUSED_ON_CHAIN = "Swap recusado na rede";
export function classifySaleFailure(message: string): SaleFailure {
  if (FATAL.some((prefix) => message.startsWith(prefix))) return "fatal";
  if (
    message.startsWith("Impacto de preço acima do limite") ||
    message.startsWith("Saída mínima em SOL abaixo do piso") ||
    message.startsWith("Saída mínima em USDC abaixo do piso")
  )
    return "market";
  // Refused in simulation, or failed on chain and finalized: the program
  // logs come with the error, and they decided before the text was cut
  // (simulationRefusal). Jupiter's own slippage check: the market. Named by
  // a pool or in a loose log line, or the bare code with nothing naming it
  // (no logs at all, say): may be the market. The code under another
  // program's own name (a pool's InvalidBinId is its 6001) is not the
  // market: the same route fails the same way at any slippage.
  const refused = [...REFUSED_IN_SIMULATION, REFUSED_ON_CHAIN].find((prefix) =>
    message.startsWith(prefix),
  );
  if (refused) {
    // "<prefix>[ on which step]: <error JSON>. <logs>"; the error JSON
    // carries no ". ", so the first one after it ends it.
    const error = message.indexOf(": ", refused.length);
    const afterError = message.slice(message.indexOf(". ", error) + 2);
    if (afterError.startsWith(JUPITER_SLIPPAGE_MARK)) return "market";
    if (POOL_SLIPPAGE_LOG.test(message) || namesSlippageCheck(message))
      return "doubtful";
    return hasSlippageCode(message) && !/Error Code: \w+/.test(afterError)
      ? "doubtful"
      : "transient";
  }
  if (message.startsWith("Impacto de preço indisponível")) return "doubtful";
  return "transient";
}

/** A confirmed sale that paid this much less than its quote is reported:
 * with wide slippage that is how a sandwich shows, though a price falling
 * between the quote and the block looks the same from here. */
export const SALE_SHORTFALL_ALERT_BPS = 500;
/** What a confirmed swap paid against what its quote expected, in SOL, from
 * the swap's own receipts (fees, tips and account rent taken out of the
 * balance change). Undefined when the receipts cannot tell. */
export function saleShortfall(
  child: Pick<Operation, "details" | "events" | "steps"> &
    Partial<Pick<Operation, "input" | "quote">>,
) {
  const expected = Number(child.details.outAmount);
  const signatures = new Set(
    child.steps
      .filter((step) => step.status === "confirmed" && step.signature)
      .map((step) => step.signature),
  );
  const receipts = (child.events || []).filter((event) =>
    signatures.has(event.signature),
  );
  if (!(expected > 0) || !receipts.length) return undefined;
  if ((child.quote ?? child.input?.quote) === "USDC") {
    // A sale INTO USDC (the dollar world): the proceeds are the USDC that
    // arrived (token delta), in US$; the fees and rent are SOL and are not
    // part of the figure. Without a USDC row there is nothing to compare.
    let usdc = 0;
    let seen = false;
    for (const event of receipts)
      for (const row of event.tokens || []) {
        if (row.mint !== USDC) continue;
        const delta = Number(row.delta);
        if (!Number.isFinite(delta) || row.decimals !== 6) return undefined;
        usdc += delta / 1e6;
        seen = true;
      }
    if (!seen) return undefined;
    return {
      expectedSol: expected,
      receivedSol: usdc,
      shortfallBps: Math.round(((expected - usdc) / expected) * 10_000),
    };
  }
  let received = 0;
  for (const event of receipts) {
    const delta = Number(event.solDelta);
    // Without verified costs the balance change cannot be told from a fee.
    if (!Number.isFinite(delta) || !event.costsComplete) return undefined;
    received +=
      delta +
      ((event.feeLamports || 0) +
        (event.tipLamports || 0) +
        (event.rentLockedLamports || 0) -
        (event.rentReturnedLamports || 0)) /
        1e9;
    // SOL that arrived (or left) wrapped is part of the proceeds too.
    for (const row of event.tokens || []) {
      if (row.mint !== SOL) continue;
      const wrapped = Number(row.delta);
      if (!Number.isFinite(wrapped) || row.decimals !== 9) return undefined;
      received += wrapped / 1e9;
    }
  }
  if (!Number.isFinite(received)) return undefined;
  return {
    expectedSol: expected,
    receivedSol: received,
    shortfallBps: Math.round(((expected - received) / expected) * 10_000),
  };
}

/** The automatic sale of a protective exit. A sale the user took over for
 * manual review follows the limits approved there instead. */
export function isProtectiveSale(
  op: Pick<Operation, "input" | "details">,
): boolean {
  return (
    op.input.action === "close" &&
    !!op.input.zapOut &&
    !!op.input.exitRuleId &&
    typeof op.details.exitTrigger === "string" &&
    isProtectiveExit(op.details.exitTrigger as PositionExitTriggerKind)
  );
}

/** A sale on the ladder. A protective exit always is; every other Zap Out
 * is from the moment its tokens are sized (zap-out), until an explicit
 * review of the remaining tokens binds them to a minimum again. So is the
 * sale of "taxas ao sair por cima" (sized with its steps when created); the
 * manual "Coletar + vender" keeps its approved minimum. */
export function isLadderSale(
  op: Pick<Operation, "input" | "details" | "zapOut">,
): boolean {
  return (
    isProtectiveSale(op) ||
    ((op.input.action === "close" || isFeesAboveSale(op)) &&
      !!op.input.zapOut &&
      !!op.zapOut?.tokens.some((token) => !!token.ladder?.length))
  );
}

export type ProtectiveStep = {
  index: number;
  slippageBps: number;
  /** undefined = no price-impact limit on this step. */
  maxPriceImpactBps?: number;
  last: boolean;
};
/** Step for the attempt about to be made, after `refusals` steps the market
 * refused. */
export function protectiveStep(
  ladder: number[],
  refusals: number,
  ruleImpactBps: number,
): ProtectiveStep {
  const index = Math.min(Math.max(0, refusals), ladder.length - 1);
  const slippageBps = ladder[index];
  return {
    index,
    slippageBps,
    maxPriceImpactBps: protectiveImpactLimitBps(
      ruleImpactBps,
      slippageBps,
      index === 0,
    ),
    last: index === ladder.length - 1,
  };
}

/** When the next attempt may be made, and whether the sale gave up. */
export function protectivePace(
  step: Pick<ProtectiveStep, "last">,
  state: {
    lastAttemptAt?: number;
    lastStepSince?: number;
    /** Since when attempts fail for reasons that are not the market. */
    stalledSince?: number;
  },
  now: number,
): { wait: number; exhausted: boolean; reason?: "ladder" | "stalled" } {
  const finite = (value?: number) =>
    value !== undefined && Number.isFinite(value) ? value : undefined;
  state = {
    lastAttemptAt: finite(state.lastAttemptAt),
    lastStepSince: finite(state.lastStepSince),
    stalledSince: finite(state.stalledSince),
  };
  // A stamp from the future (clock set back) never delays beyond one slow
  // interval.
  const since = Math.min(state.lastAttemptAt ?? -Infinity, now);
  // The same patience for the last step and for a provider that does not
  // answer: a minute at the normal pace, ten at the slow one.
  const onLast =
    step.last && state.lastStepSince !== undefined
      ? now - state.lastStepSince
      : undefined;
  const stalled =
    state.stalledSince !== undefined ? now - state.stalledSince : undefined;
  const limit = PROTECTIVE_LAST_FAST_MS + PROTECTIVE_LAST_SLOW_MS;
  if (onLast !== undefined && onLast >= limit)
    return { wait: 0, exhausted: true, reason: "ladder" };
  if (stalled !== undefined && stalled >= limit)
    return { wait: 0, exhausted: true, reason: "stalled" };
  const slow =
    (onLast !== undefined && onLast >= PROTECTIVE_LAST_FAST_MS) ||
    (stalled !== undefined && stalled >= PROTECTIVE_LAST_FAST_MS);
  const interval = slow
    ? PROTECTIVE_LAST_SLOW_INTERVAL_MS
    : PROTECTIVE_SEND_INTERVAL_MS;
  return { wait: Math.max(0, since + interval - now), exhausted: false };
}
