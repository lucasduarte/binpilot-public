import Decimal from "decimal.js";
import { quoteSaleOutput } from "./jupiter";
import { jupiterUsage } from "./jupiter-budget";
import { quoteHistory, logSwallowed } from "./diagnostic-log";
import { estimatedTipLamports } from "./transaction-delivery";
import { ownerKeepMints } from "./owner-keep-list";
import { keepDecision } from "./kept-tokens";
import {
  REALIZABLE_BUCKET_BUSY,
  createRealizableBudget,
  exitCostMeasure,
  exitCostSummary,
  exitNetworkFeeLamports,
  exitSalePlan,
  realizableBucketFits,
  type ExitCostSummary,
  type QuotePurpose,
  type RealizableGap,
  type RealizableAccount,
  type RealizableBudget,
} from "./realizable-pnl";
import type { ExitCostMeasure, ExitTriggerConfig, Position } from "./types";

/** Measures the exit cost of one position reading with sale quotes from
 * Jupiter (see realizable-pnl.ts for when the monitor asks and why).
 *
 * `review` is the user looking at the TP/SL screen: one quote per opening
 * of the screen, outside the monitor's per-minute budget. Every other
 * purpose is the TP/SL monitor: it goes through the budget. Both use the
 * origin "realizable-pnl", which the Jupiter gate defers while a protective
 * exit is selling, both leave the share of the bucket kept for the
 * protective sales alone (the quote that confirms an exit already built
 * too: other positions' confirmations must not crowd out a sale), and
 * both answer within seconds or not at all (the screen then says the cost
 * is unavailable). Never throws: without a measure the monitor uses the
 * reference PnL.
 *
 * A token on the wallet's "🔒 Não vender" list is not quoted: the exit
 * leaves it in the wallet, so it is worth its reference price and costs
 * nothing to leave (the measure counts it as "sold" at exactly that value,
 * which keeps every reader of the measure on one sum). A list that cannot
 * be read gives no measure, as it gives no exit (owner-keep-list.ts): the
 * cost is never stated as if nothing were marked. */
export const EXIT_COST_KEEP_LIST_UNREADABLE =
  "Não consegui ler a lista 🔒 Não vender: sem ela não dá para saber o que seria vendido, então o valor realizável não foi medido.";
export type ExitCostPurpose = QuotePurpose | "review";
export type ExitCostOutcome =
  | { measure: ExitCostMeasure; ms: number }
  | {
      unavailable: string;
      ms: number;
      code?: RealizableGap;
      /** Asked and not answered within the wait (the quote's own timeout):
       * the TP/SL quote log records it apart from other failures. */
      timedOut?: boolean;
    };
export type ExitCostRequest = {
  position: Position;
  config: Pick<ExitTriggerConfig, "slippageBps" | "priorityFeeLamports">;
  purpose: ExitCostPurpose;
  /** The second quote of a protective limit the first one crossed
   * (realizable-pnl.ts: it waits for no turn). */
  pair?: boolean;
  /** A confirmation asked inside the backoff of a take profit's build
   * ("wait") or on the reading that ends it ("due"): realizable-pnl.ts,
   * the second is not refused for the first. */
  retry?: "wait" | "due";
  /** The rule asking, for the Jupiter and quote records. */
  rule?: string;
  /** The wallet whose "🔒 Não vender" list says what the exit would not
   * sell. Absent: nothing is kept. */
  wallet?: string;
};
export type ExitCostIo = {
  quote: typeof quoteSaleOutput;
  now: () => number;
  account: (now: number) => RealizableAccount;
  tip: () => number;
  budget: RealizableBudget;
  record: (event: string, fields: Record<string, unknown>) => void;
  /** The wallet's "🔒 Não vender" list as it is now; throws when it cannot
   * be read. */
  keepMints: (wallet: string) => Promise<readonly string[]>;
};
/** Monitor quotes answer fast or not at all: the reading they belong to
 * ages while they wait, and a stop loss must not stall behind one. */
export const EXIT_COST_QUOTE_TIMEOUT_MS = 3_000;
/** The TP/SL screen waits no longer than this for its quote. */
export const EXIT_COST_REVIEW_TIMEOUT_MS = 3_000;

const runtime = globalThis as unknown as {
  binpilotRealizableBudget?: RealizableBudget;
};
/** The account as the Jupiter gate measures it now. */
export function exitCostAccount(now: number): RealizableAccount {
  const usage = jupiterUsage(now);
  return {
    limit: usage.limit,
    windowMs: usage.windowMs,
    remaining: usage.remaining,
    // The gate counts the unanswered requests itself.
    inFlight: usage.pending,
    protectiveExits: usage.protectiveExits,
  };
}
const defaults = (): ExitCostIo => ({
  quote: quoteSaleOutput,
  now: Date.now,
  account: exitCostAccount,
  tip: estimatedTipLamports,
  budget: (runtime.binpilotRealizableBudget ||= createRealizableBudget()),
  record: (event, fields) => quoteHistory().record(event, fields),
  keepMints: ownerKeepMints,
});
/** Tip assumed per withdrawal transaction; zero when it cannot be read. */
export function exitCostTipLamports(tip: () => number = estimatedTipLamports) {
  try {
    const value = tip();
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export async function measureExitCost(
  request: ExitCostRequest,
  overrides: Partial<ExitCostIo> = {},
): Promise<ExitCostOutcome> {
  const io = { ...defaults(), ...overrides };
  const startedAt = io.now();
  const failed = (
    unavailable: string,
    code?: RealizableGap,
    timedOut?: boolean,
  ): ExitCostOutcome => ({
    unavailable,
    ms: io.now() - startedAt,
    ...(code ? { code } : {}),
    ...(timedOut ? { timedOut: true } : {}),
  });
  const quietly = (event: string, fields: Record<string, unknown>) => {
    try {
      io.record(event, fields);
    } catch {
      /* diagnostics never break a measure */
    }
  };
  try {
    const { position, config, purpose } = request;
    const plan = exitSalePlan(position);
    if (!plan)
      return failed("Sem preço de referência para calcular o custo de saída.");
    // What the exit would leave in the wallet: read before any request.
    let keep = new Set<string>();
    if (request.wallet && plan.tokens.length)
      try {
        // As an exit carries it: SOL and the stables are never kept.
        keep = new Set(keepDecision(await io.keepMints(request.wallet)));
      } catch (error) {
        logSwallowed("exit-cost:measureExitCost#1", error);
        return failed(EXIT_COST_KEEP_LIST_UNREADABLE);
      }
    const selling = plan.tokens.filter((token) => !keep.has(token.mint));
    // A kept token: its reference value, whole, and no request.
    const outputs: Record<string, string> = {};
    for (const token of plan.tokens)
      if (keep.has(token.mint))
        outputs[token.mint] = new Decimal(token.referenceSol)
          .mul(1e9)
          .toFixed(0, Decimal.ROUND_HALF_UP);
    const fees = exitNetworkFeeLamports(
      position,
      selling.length,
      config.priorityFeeLamports,
      exitCostTipLamports(io.tip),
    );
    if (!selling.length) {
      const measure = exitCostMeasure(plan, outputs, fees, io.now());
      return measure
        ? { measure: { ...measure, requests: 0 }, ms: 0 }
        : failed("Custo de saída não pôde ser calculado.");
    }
    const monitor = purpose !== "review";
    if (!monitor) {
      // The screen never competes with a sale or with the last of the quota.
      const account = io.account(startedAt);
      if (account.protectiveExits > 0)
        return failed(
          "Há uma saída de proteção vendendo: cotação adiada.",
          "protective-sale",
        );
      if (
        !realizableBucketFits(
          account,
          true,
          selling.length,
          account.inFlight ?? 0,
        )
      )
        return failed(REALIZABLE_BUCKET_BUSY, "quota");
    }
    if (monitor) {
      const taken = io.budget.take({
        position: position.address,
        purpose,
        requests: selling.length,
        now: startedAt,
        account: io.account(startedAt),
        ...(request.pair ? { pair: true } : {}),
        ...(request.retry ? { retry: request.retry } : {}),
      });
      if (!taken.ok) {
        quietly("quote-skipped", {
          source: "realizable-pnl",
          purpose,
          operation: request.rule,
          position: position.address,
          reason: taken.reason,
        });
        return failed(taken.reason, taken.code);
      }
    }
    const source = monitor ? "realizable-pnl" : "exit-cost-review";
    const quotes = await Promise.all(
      selling.map(async (token) => {
        const quote = await io.quote(
          token.mint,
          token.amountAtomic,
          config.slippageBps,
          config.priorityFeeLamports,
          {
            origin: "realizable-pnl",
            source,
            operation: request.rule,
            timeoutMs: monitor
              ? EXIT_COST_QUOTE_TIMEOUT_MS
              : EXIT_COST_REVIEW_TIMEOUT_MS,
          },
        );
        outputs[token.mint] = quote.expectedOutputAtomic;
        return { token, quote };
      }),
    );
    const quotedAt = io.now();
    const measured = exitCostMeasure(plan, outputs, fees, quotedAt);
    if (!measured) return failed("Cotação de venda incompleta.");
    const measure = { ...measured, requests: selling.length };
    // One line per quote, like every other quote the terminal asks for. No
    // limit is judged here: the verdict says what the quote was used for.
    for (const { token, quote } of quotes)
      quietly("quote", {
        source,
        purpose,
        operation: request.rule,
        position: position.address,
        mint: token.mint,
        amountAtomic: token.amountAtomic,
        expectedOutputAtomic: quote.expectedOutputAtomic,
        priceImpactPercent: quote.priceImpactPercent,
        slippageBps: config.slippageBps,
        referenceSol: token.referenceSol,
        exitCostSol: measure.costSol,
        exitCostRate: measure.rate,
        ms: quotedAt - startedAt,
        verdict: "measured",
      });
    return { measure, ms: quotedAt - startedAt };
  } catch (error) {
    logSwallowed("exit-cost:measureExitCost#2", error);
    return failed(
      error instanceof Error && error.message
        ? error.message
        : "Cotação de venda indisponível.",
      // The Jupiter gate defers these quotes while a protective exit sells,
      // and keeps them out of the share of the bucket kept for the sales.
      error instanceof Error && error.name === "JupiterDeferredError"
        ? "protective-sale"
        : error instanceof Error && error.name === "JupiterQuotaError"
          ? "quota"
          : undefined,
      // AbortSignal.timeout rejects with a "TimeoutError".
      error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError"),
    );
  }
}

/** Counts in the budget of the realizable quotes the Jupiter requests of an
 * exit that was built for a trigger of the realizable value and then not
 * confirmed (one preview quote per token to sell). Never throws. */
export function chargeUnconfirmedExit(
  position: Position,
  overrides: Partial<Pick<ExitCostIo, "budget" | "now">> = {},
) {
  try {
    const requests = exitSalePlan(position)?.tokens.length ?? 0;
    (overrides.budget ?? defaults().budget).charge({
      position: position.address,
      requests,
      now: (overrides.now ?? Date.now)(),
    });
  } catch {
    /* accounting only */
  }
}

/** Keeps room in the budget of the realizable quotes, until `until`, for the
 * second quote of a protective limit this position's quote has just crossed
 * (one request per token the exit would sell). Never throws. */
export function holdExitCostPair(
  position: Position,
  until: number,
  overrides: Partial<Pick<ExitCostIo, "budget" | "now">> = {},
) {
  try {
    const requests = exitSalePlan(position)?.tokens.length ?? 0;
    if (!(requests > 0)) return;
    (overrides.budget ?? defaults().budget).hold({
      position: position.address,
      requests,
      now: (overrides.now ?? Date.now)(),
      until,
    });
  } catch {
    /* a hold is a courtesy: the quote is asked all the same */
  }
}

/** The exit cost the TP/SL screen of the bot shows when it opens: one
 * review quote turned into SOL and PnL points; undefined when the quote did
 * not arrive (the screen says "indisponível"). */
export async function reviewExitCost(
  position: Position,
  limits: Pick<
    ExitTriggerConfig,
    "unit" | "slippageBps" | "priorityFeeLamports"
  >,
  overrides: Partial<ExitCostIo> = {},
  /** The wallet whose "🔒 Não vender" list applies (the vault's). */
  wallet?: string,
): Promise<ExitCostSummary | undefined> {
  const outcome = await measureExitCost(
    {
      position,
      config: limits,
      purpose: "review",
      ...(wallet ? { wallet } : {}),
    },
    overrides,
  );
  return "measure" in outcome
    ? exitCostSummary(
        position,
        limits,
        outcome.measure,
        exitCostTipLamports(overrides.tip),
      )
    : undefined;
}
