import Decimal from "decimal.js";
import { SOL } from "./tokens";
import { toAtomic } from "./math";
import {
  jupiterOptionalFits,
  jupiterOptionalPerMinute,
  jupiterQuotaText,
  jupiterWindowMs,
} from "./jupiter-quota";
import type { QuoteLogEntry } from "./quote-log";
import type {
  ExitCostMeasure,
  ExitTriggerConfig,
  PnlBasis,
  Position,
} from "./types";

export type { ExitCostMeasure, PnlBasis };


/** A quote may judge a trigger for this long after it answered. */
export const REALIZABLE_QUOTE_MAX_AGE_MS = 10_000;
/** Distance (percentage points) from the estimate to a trigger under which
 * every reading is quoted. */
export const REALIZABLE_NEAR_POINTS = 2;
/** Near a trigger, one quote per position at most this often. */
export const REALIZABLE_NEAR_INTERVAL_MS = 8_000;
export const REALIZABLE_REFRESH_MS = 4 * 60_000;
export const REALIZABLE_COST_MAX_AGE_MS = 5 * 60_000;
/** After a quote that failed, routine quotes (seed, refresh) wait this long. */
export const REALIZABLE_FAILURE_BACKOFF_MS = 30_000;
/** After a quote that failed or was refused as implausible, every quote of
 * the position that is not a confirmation waits: 8 s after the first, then
 * double after each one in a row, up to this. One success ends it. */
export const REALIZABLE_FAILURE_BACKOFF_MAX_MS = 2 * 60_000;
export const realizableFailureBackoffMs = (failures: number) =>
  failures > 0
    ? Math.min(
        REALIZABLE_FAILURE_BACKOFF_MAX_MS,
        REALIZABLE_NEAR_INTERVAL_MS * 2 ** Math.min(failures - 1, 10),
      )
    : 0;
/** One confirmation quote per position at most this often. */
export const REALIZABLE_CONFIRM_INTERVAL_MS = 15_000;
/** Past this wait between the turns of one position near a trigger, the
 * review warns that the quota does not cover every rule. */
export const REALIZABLE_SLOW_TURN_MS = 60_000;
/** Share of the account's Jupiter rate these quotes may use in a minute (a
 * third: 20 of the 60 requests per minute of the free plan), never more
 * than the bucket leaves open to optional lookups in that time
 * (jupiter-quota.ts: 12 a minute when the bucket is 10 requests per 10 s). */
export const REALIZABLE_QUOTA_SHARE = 1 / 3;
/** Part of that share open to routine quotes (near, seed, refresh); the rest
 * is kept for crossed triggers. */
export const REALIZABLE_ROUTINE_SHARE = 0.7;
/** Besides the cap of the minute, a quote needs room in the bucket at the
 * instant it is asked, and that room is relative to the bucket Jupiter
 * reports (jupiterOptionalFloor): after a routine quote the protective
 * share plus a tenth of the rest must still be free (14 of 60: it asks
 * with 15 left, as before; 8 of 10); after the quote of a crossed trigger
 * or of a confirmation, the protective share (9 of 60: it asks with 10
 * left; 8 of 10). A confirmation never takes from
 * that share (the confirmations of many positions in the window before a
 * sale would be in the bucket when it starts), but in the cap only other
 * confirmations stand in its way.
 *
 * Quotes granted this recently may not have reached the account's meter
 * yet (it moves when Jupiter answers): they come off what is left, unless
 * the account already counts its unanswered requests (`inFlight`). */
export const REALIZABLE_IN_FLIGHT_MS = 5_000;
/** A position refused a quote keeps its place in the queue for this long:
 * with the cap nearly used, the one quoted longest ago goes first. */
export const REALIZABLE_QUEUE_WAIT_MS = 20_000;
/** A trigger seen by the realizable value alone and not confirmed by the
 * next reading: another exit is built for such a trigger only after this
 * wait, doubled each time it repeats (the count restarts after
 * REALIZABLE_UNCONFIRMED_RESET_MS without one). */
export const REALIZABLE_UNCONFIRMED_BASE_MS = 30_000;
export const REALIZABLE_UNCONFIRMED_MAX_MS = 5 * 60_000;
export const REALIZABLE_UNCONFIRMED_RESET_MS = 10 * 60_000;
export const realizableRetryDelayMs = (count: number) =>
  Math.min(
    REALIZABLE_UNCONFIRMED_MAX_MS,
    REALIZABLE_UNCONFIRMED_BASE_MS * 2 ** Math.min(Math.max(count, 1) - 1, 10),
  );
/** A sale cannot plausibly cost more than this multiple of what the rule
 * accepts for it (its price-impact limit plus the pool fee), nor is a cost
 * under REALIZABLE_MIN_COST_CEILING of the token value ever refused. */
export const REALIZABLE_COST_SLACK = 2;
export const REALIZABLE_MIN_COST_CEILING = 0.1;
/** Protection by the realizable value alone (the reference has not crossed)
 * believes a quote only up to this multiple of the rule's price-impact
 * limit plus the pool fee, with no minimum: past it only the reference
 * protects and the owner is told. */
export const REALIZABLE_PROTECTIVE_COST_SLACK = 1;
/** Protection by the realizable value alone needs the limit crossed by two
 * quoted readings this far apart: closer, the second proves nothing (same
 * source, same instant); farther, they are two separate events. */
export const REALIZABLE_PERSIST_MIN_MS = 15_000;
export const REALIZABLE_PERSIST_MAX_MS = 30_000;
/** Protection by the realizable value seen crossed (by a quote, or by the
 * estimate between quotes) and left this long without the pair of quotes
 * that fires it is told to the owner, then at most this often. Three
 * minutes: six windows of a pair went by, so it is the quota or the quotes
 * that fail, not one unlucky reading. */
export const REALIZABLE_PAIR_NOTICE_MS = 3 * 60_000;
export const REALIZABLE_PAIR_REPEAT_MS = 60 * 60_000;
/** The realizable trailing peak rises only with two quotes in a row (the
 * lower one counts), taken at most this far apart. */
export const REALIZABLE_PEAK_PAIR_MAX_MS = 2 * 60_000;
/** A take profit the reference reached, left this long without a valid
 * realizable value, is told to the owner, then at most this often. */
export const REALIZABLE_TP_HELD_NOTICE_MS = 5 * 60_000;
export const REALIZABLE_TP_HELD_REPEAT_MS = 60 * 60_000;
/** A stop loss at or under the exit cost fires by the realizable value as
 * soon as the position opens. Unless the owner confirmed that stop, the
 * realizable value does not fire it for this long after the rule starts
 * watching (the reference always does). */
export const REALIZABLE_STOP_BIRTH_GRACE_MS = 10 * 60_000;
export const REALIZABLE_STOP_COST_MARGIN_POINTS = 1;
/** The owner hears about a protection limit ignored for its cost at most
 * this often per position. */
export const REALIZABLE_PROTECTION_NOTICE_MS = 60 * 60_000;
/** The minute the cap is counted in (the fairness between positions); the
 * bucket's own window only decides whether a quote fits right now. */
const WINDOW_MS = 60_000;
/** What a reading that asked for no quote says about its realizable value. */
export const REALIZABLE_NO_QUOTE = "Sem cotação de venda desta leitura.";

export type QuotePurpose = "confirm" | "crossed" | "near" | "seed" | "refresh";
/** Why a reading has no realizable value, for the notices: no quote came,
 * the quote was refused as implausible, the quota (the account's or these
 * quotes' own) had no room, or a protective exit was selling. */
export type RealizableGap =
  | "no-quote"
  | "implausible"
  | "quota"
  | "protective-sale";

export type SaleToken = {
  mint: string;
  decimals: number;
  amountAtomic: string;
  /** Value at the reference price, in SOL. */
  referenceSol: number;
};
export type SalePlan = {
  tokens: SaleToken[];
  /** Reference value of everything that would be sold, in SOL. */
  referenceSol: number;
  solUsd: number;
  /** Identity of the reading: position, snapshot and exact amounts. */
  key: string;
};

/** What leaving the position now would sell: every balance that is not SOL
 * (liquidity, fees owned by the wallet, rewards), merged by mint, with its
 * value at the reference price of the same reading. Undefined when a price
 * or an amount is missing: no realizable value can be stated then. */
export function exitSalePlan(position: Position): SalePlan | undefined {
  try {
    const prices = position.accounting?.prices || [];
    const priceOf = (mint: string) => {
      const matches = prices.filter((price) => price.mint === mint);
      const usd = matches[0]?.usd;
      return matches.length === 1 &&
        typeof usd === "number" &&
        Number.isFinite(usd) &&
        usd > 0
        ? usd
        : undefined;
    };
    const solUsd = priceOf(SOL);
    if (solUsd === undefined) return undefined;
    const owned = position.feesOwnedByWallet !== false;
    const rows = [
      {
        mint: position.pool.x.mint,
        decimals: position.pool.x.decimals,
        amount: position.amountX,
      },
      {
        mint: position.pool.y.mint,
        decimals: position.pool.y.decimals,
        amount: position.amountY,
      },
      {
        mint: position.pool.x.mint,
        decimals: position.pool.x.decimals,
        amount: owned ? position.feeX : "0",
      },
      {
        mint: position.pool.y.mint,
        decimals: position.pool.y.decimals,
        amount: owned ? position.feeY : "0",
      },
      ...(position.rewards || []),
    ];
    const merged = new Map<string, { decimals: number; atomic: bigint }>();
    for (const row of rows) {
      const amount = new Decimal(row.amount);
      if (!amount.isFinite() || amount.isNegative() || !row.mint)
        return undefined;
      if (row.mint === SOL || amount.isZero()) continue;
      const atomic = BigInt(toAtomic(amount.toFixed(), row.decimals));
      const previous = merged.get(row.mint);
      if (previous && previous.decimals !== row.decimals) return undefined;
      merged.set(row.mint, {
        decimals: row.decimals,
        atomic: (previous?.atomic ?? 0n) + atomic,
      });
    }
    const tokens: SaleToken[] = [];
    let reference = new Decimal(0);
    for (const [mint, row] of merged) {
      if (row.atomic <= 0n) continue;
      const usd = priceOf(mint);
      if (usd === undefined) return undefined;
      const value = new Decimal(row.atomic.toString())
        .div(new Decimal(10).pow(row.decimals))
        .mul(usd)
        .div(solUsd);
      reference = reference.plus(value);
      tokens.push({
        mint,
        decimals: row.decimals,
        amountAtomic: row.atomic.toString(),
        referenceSol: value.toNumber(),
      });
    }
    tokens.sort((a, b) => a.mint.localeCompare(b.mint));
    return {
      tokens,
      referenceSol: reference.toNumber(),
      solUsd,
      key: [
        position.address,
        position.snapshotSlot ?? "",
        ...tokens.map((token) => `${token.mint}:${token.amountAtomic}`),
      ].join("|"),
    };
  } catch {
    return undefined;
  }
}

/** Network cost of leaving, in lamports, with the values the rule already
 * authorizes: one withdrawal transaction per 70 bins (fee, priority fee
 * ceiling and tip) and one sale per token (fee and priority fee ceiling). */
export function exitNetworkFeeLamports(
  position: Pick<Position, "minBin" | "maxBin">,
  sales: number,
  priorityFeeLamports: number,
  tipLamports = 0,
) {
  const bins =
    Number.isSafeInteger(position.minBin) &&
    Number.isSafeInteger(position.maxBin) &&
    position.maxBin >= position.minBin
      ? position.maxBin - position.minBin + 1
      : 1;
  const priority = Math.max(0, priorityFeeLamports || 0);
  const withdrawals = Math.max(1, Math.ceil(bins / 70));
  return (
    withdrawals * (5000 + priority + Math.max(0, tipLamports || 0)) +
    Math.max(0, sales) * (5000 + priority)
  );
}

/** The exit cost of one reading from the quoted output of each token. */
export function exitCostMeasure(
  plan: SalePlan,
  outputsLamports: Record<string, string>,
  feeLamports: number,
  quotedAt: number,
): ExitCostMeasure | undefined {
  try {
    let quoted = 0n;
    for (const token of plan.tokens) {
      const output = outputsLamports[token.mint];
      if (!/^\d+$/.test(output ?? "")) return undefined;
      quoted += BigInt(output);
    }
    const quotedSol = new Decimal(quoted.toString()).div(1e9);
    const feesSol = new Decimal(Math.max(0, feeLamports)).div(1e9);
    const reference = new Decimal(plan.referenceSol);
    const sale = reference.minus(quotedSol);
    const measure: ExitCostMeasure = {
      key: plan.key,
      quotedAt,
      referenceSol: reference.toNumber(),
      quotedSol: quotedSol.toNumber(),
      feesSol: feesSol.toNumber(),
      costSol: sale.plus(feesSol).toNumber(),
      rate: reference.gt(0) ? sale.div(reference).toNumber() : 0,
      requests: plan.tokens.length,
    };
    return Object.values(measure).every(
      (value) => typeof value === "string" || Number.isFinite(value),
    )
      ? measure
      : undefined;
  } catch {
    return undefined;
  }
}

/** Highest sale cost, as a share of the token value at the reference price,
 * that a quote may state and still be believed: REALIZABLE_COST_SLACK times
 * the rule's price-impact limit plus the pool fee, at least
 * REALIZABLE_MIN_COST_CEILING. Past it the quote is a bad route, a stale
 * reference or a pool the rule would refuse to sell into; either way it does
 * not move a trigger. */
export function realizableCostCeiling(
  config: Pick<ExitTriggerConfig, "maxPriceImpactBps">,
  pool: Pick<Position["pool"], "fee" | "dynamicFee">,
) {
  const share = (value: number | undefined, unit: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value / unit
      : 0;
  return Math.min(
    1,
    Math.max(
      REALIZABLE_MIN_COST_CEILING,
      REALIZABLE_COST_SLACK *
        (share(config.maxPriceImpactBps, 10_000) +
          share(pool.fee, 100) +
          share(pool.dynamicFee, 100)),
    ),
  );
}

/** Highest sale cost a quote may state and still fire a protective trigger
 * the reference has not reached: the rule's price-impact limit plus the
 * pool fee, nothing more. */
export function realizableProtectiveCeiling(
  config: Pick<ExitTriggerConfig, "maxPriceImpactBps">,
  pool: Pick<Position["pool"], "fee" | "dynamicFee">,
) {
  const share = (value: number | undefined, unit: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value / unit
      : 0;
  return Math.min(
    1,
    REALIZABLE_PROTECTIVE_COST_SLACK *
      (share(config.maxPriceImpactBps, 10_000) +
        share(pool.fee, 100) +
        share(pool.dynamicFee, 100)),
  );
}

export function stopBelowExitCost(input: {
  realizablePnl?: boolean;
  stopLossPercent?: number;
  costPercent?: number;
  poolFeePercent?: number;
}): { costPercent: number; measured: boolean } | undefined {
  const { stopLossPercent: stop, costPercent, poolFeePercent } = input;
  if (!input.realizablePnl || stop === undefined || !Number.isFinite(stop))
    return undefined;
  const valid = (value: number | undefined): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (valid(costPercent))
    return stop <= costPercent ? { costPercent, measured: true } : undefined;
  if (!valid(poolFeePercent)) return undefined;
  const estimate = poolFeePercent + REALIZABLE_STOP_COST_MARGIN_POINTS;
  return stop <= estimate
    ? { costPercent: estimate, measured: false }
    : undefined;
}

/** What a take profit waiting for a realizable value does on a rule
 * without a deadline of its own (quote-log.ts), for the notices. */
/** The same when what the take profit waits for is the quota: a deferral
 * of the budget never counts as an unanswered quote (quote-log.ts). */
export const TAKE_PROFIT_QUOTA_WAIT_TEXT =
  "Sem prazo na regra: cotação adiada pela cota da Jupiter não conta como cotação sem resposta, então o take profit segue esperando uma cotação. Ele só dispara pelo preço de referência quando cotações pedidas ficam sem resposta por 1 min (duas tentativas ou mais). Stop loss e trailing seguem valendo pelo preço de referência.";
export const TAKE_PROFIT_NO_DEADLINE_TEXT =
  "Sem prazo na regra: com a cotação de venda sem resposta por 1 min (duas tentativas ou mais), o take profit dispara pelo preço de referência, a menos que um custo de saída medido nos últimos 5 min estime o valor realizável abaixo do alvo. Stop loss e trailing seguem valendo pelo preço de referência.";
/** Why a take profit is waiting, in the words of the notices. */
export const REALIZABLE_GAP_LABEL: Record<RealizableGap, string> = {
  "no-quote": "a cotação de venda não chegou",
  implausible: "a cotação de venda veio fora do plausível",
  quota: "sem vaga na cota de consultas da Jupiter",
  "protective-sale": "há uma venda de proteção em andamento",
};
/** One line for the TP/SL screens about a take profit the reference
 * reached and no valid realizable value lets fire: for how long, the
 * numbers and the reason. Undefined when the rule has no such wait. */
export function takeProfitHeldLine(
  rule: {
    config: Pick<
      ExitTriggerConfig,
      "takeProfitPercent" | "takeProfitFallbackMinutes"
    >;
    takeProfitHeld?: {
      since: string;
      code: RealizableGap;
      referencePercent: number;
    };
    /** Also held for its price (pool-price.ts): the deadline waits too. */
    takeProfitHeldSince?: string;
  },
  now: number,
) {
  const held = rule.takeProfitHeld;
  const since = Date.parse(held?.since || "");
  if (!held || !Number.isFinite(since)) return undefined;
  const signed = (value: number) =>
    `${value < 0 ? "−" : "+"}${Math.abs(value)
      .toFixed(1)
      .replace(/\.0$/, "")}%`;
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  const target = rule.config.takeProfitPercent;
  const deadline = rule.config.takeProfitFallbackMinutes;
  return `Take profit esperando há ${minutes} min: referência ${signed(held.referencePercent)}${target !== undefined ? `, alvo ${signed(target)}` : ""}, sem valor realizável válido (${REALIZABLE_GAP_LABEL[held.code] ?? REALIZABLE_GAP_LABEL["no-quote"]}). ${deadline !== undefined ? `Com ${deadline} min assim ele dispara pelo preço de referência${rule.takeProfitHeldSince ? ", depois que a Jupiter confirmar o preço da pool" : ""}.` : held.code === "quota" || held.code === "protective-sale" ? "Sem prazo na regra: cotação adiada pela cota não conta como cotação sem resposta, então ele segue esperando." : "Sem prazo na regra: com a cotação de venda sem resposta por 1 min (duas tentativas ou mais), ele dispara pelo preço de referência, a menos que um custo medido nos últimos 5 min estime o realizável abaixo do alvo."}`;
}

/** What the monitor knows about the exit cost when it judges a reading. */
export type RealizableInput = {
  /** Sale quote taken for this reading. */
  measure?: ExitCostMeasure;
  /** Clock when the quote is judged. The reading itself is judged at the
   * instant taken before the quote was asked, so the wait for a quote never
   * ages the reading; absent = that same instant. */
  at?: number;
  last?: { at: number; rate: number };
  /** Per-transaction tip assumed in the network cost. */
  tipLamports?: number;
  /** Why this reading came without a quote (recorded with the decision). */
  unavailable?: string;
  unavailableCode?: RealizableGap;
  /** The rule's quote log (quote-log.ts) as it stands after this reading's
   * quote, if one was asked: what the take profit's fallback reads. */
  log?: readonly QuoteLogEntry[];
  /** The monitor's clock when it handed the log over (after the quote): the
   * log is read at this instant, so the quote this very reading asked,
   * later than the instant the reading is judged at, is in it. */
  loggedAt?: number;
};
export type RealizableReading = {
  /** The PnL the reading reports: realizable, estimated or reference. */
  basis: PnlBasis;
  percent: number;
  referencePercent: number;
  /** Set only with a believable quote of this reading (or nothing to sell):
   * the one value besides the reference that may fire a trigger. */
  realizablePercent?: number;
  estimatedPercent?: number;
  /** Exit cost behind `percent`, in SOL and in the rule's unit. */
  exitCostSol?: number;
  exitCostUnit?: number;
  /** Reference minus reported PnL, in percentage points. */
  exitCostPercent?: number;
  /** Why this reading has no realizable value (option on only). */
  fallback?: string;
  /** The quote of this reading was refused as implausible; `fallback` says
   * by how much. */
  implausible?: boolean;
  /** `fallback` in one word, for the notices. */
  gap?: RealizableGap;
  /** When the quote behind `realizablePercent` answered (absent with
   * nothing to sell: the value is exact). */
  quotedAt?: number;
  /** Sale cost of that quote as a share of the token value, and whether it
   * is past what protection by the realizable value alone accepts. */
  saleCostRate?: number;
  beyondProtectiveCeiling?: boolean;
};

const usableRate = (rate: number | undefined): rate is number =>
  typeof rate === "number" && Number.isFinite(rate) && rate <= 1;

/** Which PnL a reading reports and whether it has a realizable value.
 * `profit` and `basisAmount` are the verified reference PnL and deposit
 * basis in the rule's unit; the caller has already checked their freshness. */
export function realizableReading(input: {
  config: Pick<
    ExitTriggerConfig,
    "realizablePnl" | "unit" | "priorityFeeLamports" | "maxPriceImpactBps"
  >;
  position: Position;
  profit: number;
  basisAmount: number;
  referencePercent: number;
  observedAt: number;
  now: number;
  realizable?: RealizableInput;
}): RealizableReading {
  const { referencePercent } = input;
  const at = input.realizable?.at;
  // The quote's own clock: never earlier than the instant of the reading.
  const now =
    typeof at === "number" && Number.isFinite(at) && at > input.now
      ? at
      : input.now;
  const reference = (
    fallback?: string,
    implausible?: boolean,
  ): RealizableReading => ({
    basis: "reference",
    percent: referencePercent,
    referencePercent,
    ...(fallback ? { fallback } : {}),
    ...(implausible ? { implausible } : {}),
    ...(fallback
      ? {
          gap: implausible
            ? ("implausible" as const)
            : (input.realizable?.unavailableCode ?? ("no-quote" as const)),
        }
      : {}),
  });
  if (!input.config.realizablePnl) return reference();
  const plan = exitSalePlan(input.position);
  if (!plan)
    return reference("Sem preço de referência para calcular o custo de saída.");
  const toUnit = (sol: Decimal) =>
    input.config.unit === "usd" ? sol.mul(plan.solUsd) : sol;
  const percentAfter = (costSol: Decimal) =>
    new Decimal(input.profit)
      .minus(toUnit(costSol))
      .div(input.basisAmount)
      .mul(100)
      .toNumber();
  const fees = new Decimal(
    exitNetworkFeeLamports(
      input.position,
      plan.tokens.length,
      input.config.priorityFeeLamports,
      input.realizable?.tipLamports,
    ),
  ).div(1e9);
  const reading = (
    basis: "realizable" | "estimated",
    saleCostSol: Decimal,
    fallback?: string,
    implausible?: boolean,
    quote?: { quotedAt: number; rate: number },
  ): RealizableReading | undefined => {
    // The sale never adds value: a quote above the reference costs nothing.
    const costSol = Decimal.max(0, saleCostSol).plus(fees);
    const percent = percentAfter(costSol);
    if (!Number.isFinite(percent)) return undefined;
    return {
      basis,
      percent,
      referencePercent,
      ...(basis === "realizable"
        ? { realizablePercent: percent }
        : { estimatedPercent: percent }),
      exitCostSol: costSol.toNumber(),
      exitCostUnit: toUnit(costSol).toNumber(),
      exitCostPercent: referencePercent - percent,
      ...(fallback ? { fallback } : {}),
      ...(implausible ? { implausible } : {}),
      ...(fallback
        ? {
            gap: implausible
              ? ("implausible" as const)
              : (input.realizable?.unavailableCode ?? ("no-quote" as const)),
          }
        : {}),
      ...(quote
        ? {
            quotedAt: quote.quotedAt,
            saleCostRate: quote.rate,
            ...(quote.rate >
            realizableProtectiveCeiling(input.config, input.position.pool)
              ? { beyondProtectiveCeiling: true }
              : {}),
          }
        : {}),
    };
  };
  // Nothing to sell: the realizable value needs no quote.
  if (!plan.tokens.length)
    return (
      reading("realizable", new Decimal(0)) ||
      reference("Custo de saída não pôde ser calculado.")
    );
  const measure = input.realizable?.measure;
  let fallback = input.realizable?.unavailable || REALIZABLE_NO_QUOTE;
  let implausible = false;
  if (measure) {
    const age = now - measure.quotedAt;
    const saleCost = new Decimal(plan.referenceSol).minus(measure.quotedSol);
    const ceiling = realizableCostCeiling(input.config, input.position.pool);
    if (measure.key !== plan.key)
      fallback = "A cotação de venda é de outra leitura da posição.";
    else if (
      !Number.isFinite(measure.quotedAt) ||
      measure.quotedAt < input.observedAt ||
      age < 0 ||
      age > REALIZABLE_QUOTE_MAX_AGE_MS
    )
      fallback = "A cotação de venda não é recente.";
    else if (!Number.isFinite(measure.quotedSol) || measure.quotedSol < 0)
      fallback = "A cotação de venda veio inválida.";
    else if (!(plan.referenceSol > 0) || !saleCost.isFinite())
      fallback = "Custo de saída não pôde ser calculado.";
    else if (saleCost.div(plan.referenceSol).gt(ceiling)) {
      implausible = true;
      fallback = `A cotação de venda indica um custo de ${saleCost.div(plan.referenceSol).mul(100).toFixed(1)}% do valor em tokens, acima do teto plausível de ${new Decimal(ceiling).mul(100).toFixed(1)}%: não é usada.`;
    } else {
      const result = reading("realizable", saleCost, undefined, undefined, {
        quotedAt: measure.quotedAt,
        rate: Math.max(0, saleCost.div(plan.referenceSol).toNumber()),
      });
      if (result) return result;
      fallback = "Custo de saída não pôde ser calculado.";
    }
  }
  const last = input.realizable?.last;
  if (
    last &&
    usableRate(last.rate) &&
    Number.isFinite(last.at) &&
    last.at <= now &&
    now - last.at <= REALIZABLE_COST_MAX_AGE_MS
  ) {
    const estimated = reading(
      "estimated",
      new Decimal(plan.referenceSol).mul(last.rate),
      fallback,
      implausible,
    );
    if (estimated) return estimated;
  }
  return reference(fallback, implausible);
}

/** The exit cost of a measure as the review of a TP/SL rule shows it. */
export type ExitCostSummary = {
  costSol: number;
  /** The same cost in PnL percentage points of the rule's basis; undefined
   * while the deposit basis is not verified. */
  costPercent?: number;
  referencePercent?: number;
  realizablePercent?: number;
};
export function exitCostSummary(
  position: Position,
  config: Pick<ExitTriggerConfig, "unit" | "priorityFeeLamports">,
  measure: ExitCostMeasure,
  tipLamports = 0,
): ExitCostSummary | undefined {
  const plan = exitSalePlan(position);
  if (!plan || measure.key !== plan.key) return undefined;
  // As in the monitor: the sale never adds value.
  const costSol =
    Math.max(0, plan.referenceSol - measure.quotedSol) +
    exitNetworkFeeLamports(
      position,
      plan.tokens.length,
      config.priorityFeeLamports,
      tipLamports,
    ) /
      1e9;
  if (!Number.isFinite(costSol)) return undefined;
  const pnl = position.pnl;
  // The PnL the rule measures: real dollars for a rule in USD.
  const profit = config.unit === "usd" ? pnl?.usdHistorical : pnl?.sol;
  const basis = config.unit === "usd" ? pnl?.depositsUsd : pnl?.depositsSol;
  if (
    !pnl ||
    pnl.status === "unavailable" ||
    typeof profit !== "number" ||
    !Number.isFinite(profit) ||
    typeof basis !== "number" ||
    !Number.isFinite(basis) ||
    basis <= 0
  )
    return { costSol };
  const cost = config.unit === "usd" ? costSol * plan.solUsd : costSol;
  return {
    costSol,
    costPercent: (cost / basis) * 100,
    referencePercent: (profit / basis) * 100,
    realizablePercent: ((profit - cost) / basis) * 100,
  };
}

export function realizableNearPoints(exitCostPercent: number | undefined) {
  return Math.max(
    REALIZABLE_NEAR_POINTS,
    exitCostPercent !== undefined && Number.isFinite(exitCostPercent)
      ? Math.abs(exitCostPercent) / 2
      : 0,
  );
}

/** Whether this reading should ask for a sale quote, and for what. The
 * caller asks only for readings a quote can still decide (never one the
 * reference PnL already fired). Distances are percentage points to the
 * nearest trigger the realizable value can reach: take profit, stop loss and
 * the realizable trailing floor (zero or less: reached); Infinity when the
 * rule has no PnL trigger. */
export function planRealizableQuote(input: {
  enabled: boolean;
  /** Tokens the exit would sell (0: nothing to quote). */
  tokens: number;
  /** The reading that confirms a trigger before executing. */
  confirm?: boolean;
  referenceDistance: number;
  estimatedDistance?: number;
  exitCostPercent?: number;
  measuredAt?: number;
  quotedAt?: number;
  failedAt?: number;
  /** Quotes of this position that failed or were refused as implausible in
   * a row, the last one at `failedAt` (absent: one, when `failedAt` is set). */
  failures?: number;
  now: number;
}): { purpose: QuotePurpose } | { skip: string } {
  if (!input.enabled) return { skip: "off" };
  if (input.tokens <= 0) return { skip: "no-tokens" };
  if (input.confirm) return { purpose: "confirm" };
  const { now } = input;
  const since = (at: number | undefined) =>
    at !== undefined && Number.isFinite(at) && at <= now ? now - at : Infinity;
  // A position whose quote keeps failing waits longer each time, whatever
  // the purpose: it must not spend the quotes of the others.
  const failures = input.failures ?? (input.failedAt !== undefined ? 1 : 0);
  const wait = realizableFailureBackoffMs(failures);
  if (
    (input.estimatedDistance !== undefined && input.estimatedDistance <= 0) ||
    (input.estimatedDistance === undefined && input.referenceDistance <= 0)
  )
    // One failure alone never delays a reading about to fire: the wait
    // starts with the second in a row.
    return since(input.failedAt) < realizableFailureBackoffMs(failures - 1)
      ? { skip: "backoff" }
      : { purpose: "crossed" };
  const backoff =
    since(input.failedAt) < Math.max(REALIZABLE_FAILURE_BACKOFF_MS, wait);
  if (
    input.estimatedDistance === undefined ||
    since(input.measuredAt) > REALIZABLE_COST_MAX_AGE_MS
  )
    return backoff ? { skip: "backoff" } : { purpose: "seed" };
  // Near by the estimate, or the reference is past a take profit the
  // estimate has not reached: one quote per interval.
  if (
    input.estimatedDistance <= realizableNearPoints(input.exitCostPercent) ||
    input.referenceDistance <= 0
  )
    return since(input.failedAt) < wait
      ? { skip: "backoff" }
      : Math.min(since(input.quotedAt), since(input.failedAt)) >=
          REALIZABLE_NEAR_INTERVAL_MS
        ? { purpose: "near" }
        : { skip: "recent" };
  if (since(input.measuredAt) >= REALIZABLE_REFRESH_MS)
    return backoff ? { skip: "backoff" } : { purpose: "refresh" };
  return { skip: "far" };
}

export type RealizableAccount = {
  /** Requests the bucket of the Jupiter plan holds per `windowMs` (absent:
   * one minute) and how many are left in it now. */
  limit: number;
  windowMs?: number;
  remaining: number;
  /** Requests sent and not answered yet, when the account counts them
   * itself (they are not in `remaining`). Absent: the budget takes its own
   * quotes of the last REALIZABLE_IN_FLIGHT_MS as unanswered. */
  inFlight?: number;
  /** Protective exits selling now. */
  protectiveExits: number;
};
/** Requests per minute the plan allows, whatever the bucket's window. */
const perMinute = (limit: number, windowMs?: number) =>
  (Math.max(0, limit) * 60_000) / jupiterWindowMs(windowMs);
export const realizableQuotaCap = (limit: number, windowMs?: number) =>
  Math.max(
    1,
    Math.min(
      Math.floor(perMinute(limit, windowMs) * REALIZABLE_QUOTA_SHARE),
      jupiterOptionalPerMinute(limit, windowMs),
    ),
  );
export const realizableRoutineCap = (limit: number, windowMs?: number) =>
  Math.max(
    1,
    Math.floor(realizableQuotaCap(limit, windowMs) * REALIZABLE_ROUTINE_SHARE),
  );
/** Whether the bucket has room, right now, for `requests` of a quote of
 * this kind (see REALIZABLE_IN_FLIGHT_MS for what `inFlight` is). */
export const realizableBucketFits = (
  account: Pick<RealizableAccount, "limit" | "remaining">,
  routine: boolean,
  requests: number,
  inFlight = 0,
) =>
  jupiterOptionalFits(
    { limit: account.limit, remaining: account.remaining - inFlight },
    routine ? "routine" : "urgent",
    requests,
  );
/** What a quote without room in the bucket says. */
export const REALIZABLE_BUCKET_BUSY =
  "Cota da Jupiter em uso agora (o restante fica guardado para as vendas de proteção): cotação adiada.";
/** Near a trigger, how often one position may quote when `contenders`
 * positions share the routine part of the cap. A quote of `requests` tokens
 * takes that many turns: each position gets the same share of requests. */
export const realizableTurnMs = (
  contenders: number,
  limit: number,
  requests = 1,
  windowMs?: number,
) =>
  Math.max(
    REALIZABLE_NEAR_INTERVAL_MS,
    Math.ceil(
      (Math.max(1, contenders) * Math.max(1, requests) * WINDOW_MS) /
        realizableRoutineCap(limit, windowMs),
    ),
  );
/** The same for crossed triggers, which share the whole cap: no wait for a
 * position alone, an equal share of the requests otherwise. */
export const realizableUrgentTurnMs = (
  contenders: number,
  limit: number,
  requests = 1,
  windowMs?: number,
) =>
  contenders <= 1
    ? 0
    : Math.ceil(
        (contenders * Math.max(1, requests) * WINDOW_MS) /
          realizableQuotaCap(limit, windowMs),
      );

/** Worst case of requests per minute these quotes can add to the account:
 * the cap, whatever the number of positions, confirmations included. Below
 * the cap: 60 s / turn for each position near a trigger plus one every
 * REALIZABLE_REFRESH_MS for each one far (crossed triggers and
 * confirmations use what the cap has left). */
export function realizableWorstCasePerMinute(
  positions: { near: number; far: number },
  limit: number,
  tokensPerPosition = 1,
  windowMs?: number,
) {
  const near =
    positions.near > 0
      ? Math.min(
          realizableRoutineCap(limit, windowMs),
          (positions.near * WINDOW_MS * tokensPerPosition) /
            realizableTurnMs(positions.near, limit, 1, windowMs),
        )
      : 0;
  const far =
    (positions.far * tokensPerPosition * WINDOW_MS) / REALIZABLE_REFRESH_MS;
  return Math.min(realizableQuotaCap(limit, windowMs), near + far);
}

/** What switching the option on means for the Jupiter quota, in one
 * sentence for the review: the share these quotes may use, and how often
 * each of `positions` rules is quoted when all are near a trigger at once.
 * Past REALIZABLE_SLOW_TURN_MS between turns the rules wait too long for a
 * quote: the take profit, which needs one, is the one that waits. */
export function realizableLoadNote(
  positions: number,
  limit: number,
  windowMs?: number,
) {
  const count = Math.max(1, Math.floor(positions));
  const turn = realizableTurnMs(count, limit, 1, windowMs);
  const seconds = Math.round(turn / 1000);
  const minute = jupiterWindowMs(windowMs) === WINDOW_MS;
  const base = `Cotações do PnL realizável: até ${realizableQuotaCap(limit, windowMs)} ${minute ? `das ${limit} consultas por minuto da Jupiter` : `por minuto (a Jupiter dá ${jupiterQuotaText(limit, windowMs)}, e parte fica guardada para as vendas de proteção)`}, divididas entre ${count} ${count === 1 ? "posição" : "posições"}; perto do gatilho, uma cotação a cada ~${seconds} s por posição.`;
  return turn > REALIZABLE_SLOW_TURN_MS
    ? `${base} ⚠️ É mais do que a cota comporta: com todas perto do gatilho ao mesmo tempo, parte das leituras fica sem cotação. Cotação adiada por falta de vaga na cota não conta como cotação sem resposta: nesse caso o take profit espera; stop loss e trailing seguem pelo preço de referência.`
    : base;
}

/** Per-minute budget of the realizable quotes, shared by every position of
 * the process. Pure state machine: the caller supplies the clock and the
 * account's quota. A protective exit that is selling refuses everything.
 * Routine quotes and crossed triggers are inside the cap and need room in
 * the bucket (realizableBucketFits; quotes still unanswered come off it):
 * routine quotes stay in their part of the cap, crossed triggers use what
 * the cap has left. A confirmation is counted in the cap, so the others
 * give way to it, but is refused only by the confirmations themselves (as
 * many as the cap in a minute); in the bucket it needs the same room as a
 * crossed trigger and never takes from the protective share. It is held to
 * once every REALIZABLE_CONFIRM_INTERVAL_MS per position.
 *
 * The cap is shared fairly, whatever the purpose: each position that asked
 * in the last minute gets the same share of requests (a quote of two tokens
 * takes two turns), and with the cap nearly used the position quoted
 * longest ago goes first (a crossed trigger only gives way to another
 * crossed trigger). One position whose quotes keep failing, or with two
 * tokens, cannot take the cap from the others.
 *
 * The one exception is the pair of a protective limit (REALIZABLE_PERSIST_*):
 * a first quote that crossed is worth nothing without a second one 15 to
 * 30 s later, and with many positions at their limits the turns alone are
 * longer than that. So the monitor holds room for it (`hold`): until the
 * hold expires the other positions leave those requests in the cap, the
 * second quote (`pair`) waits for no turn and no queue, and once it is
 * granted the same room is kept, for as long again, for the quote of the
 * reading that confirms the exit. A hold grants nothing by itself: the cap
 * and the account's reserve still decide. */
export function createRealizableBudget() {
  const granted: {
    at: number;
    requests: number;
    position: string;
    purpose: QuotePurpose;
    /** Requests counted after the fact (an exit built and not confirmed):
     * inside the cap, not a turn of the position. */
    charged?: boolean;
    /** A confirmation asked inside the backoff of a take profit's build. */
    aside?: boolean;
  }[] = [];
  const asked = new Map<
    string,
    { at: number; requests: number; urgent: boolean }
  >();
  const held = new Map<string, { until: number; requests: number }>();
  const prune = (now: number) => {
    for (const [position, hold] of held)
      if (now >= hold.until) held.delete(position);
    while (granted.length && now - granted[0].at >= WINDOW_MS) granted.shift();
    for (const [position, ask] of asked)
      if (now - ask.at >= WINDOW_MS) asked.delete(position);
  };
  const isRoutine = (purpose: QuotePurpose) =>
    purpose !== "crossed" && purpose !== "confirm";
  const used = (routineOnly = false) =>
    granted.reduce(
      (sum, row) =>
        sum +
        (routineOnly && (row.charged || !isRoutine(row.purpose))
          ? 0
          : row.requests),
      0,
    );
  const refused = (reason: string, code: RealizableGap = "quota") =>
    ({ ok: false, reason, code }) as const;
  return {
    used(now: number) {
      prune(now);
      return used();
    },
    /** Jupiter requests made for this position outside `take` that belong
     * in the cap all the same: the preview of an exit built for a trigger
     * of the realizable value that the confirmation did not confirm. */
    charge(request: { position: string; requests: number; now: number }) {
      prune(request.now);
      if (!(request.requests > 0)) return;
      granted.push({
        at: request.now,
        requests: Math.floor(request.requests),
        position: request.position,
        purpose: "crossed",
        charged: true,
      });
    },
    /** Room kept until `until` for the second quote of a protective limit
     * this position's first quote crossed (and then for its confirmation). */
    hold(request: {
      position: string;
      requests: number;
      now: number;
      until: number;
    }) {
      prune(request.now);
      if (!(request.until > request.now)) return;
      held.set(request.position, {
        // Never past two windows of a pair, whatever the caller's clock.
        until: Math.min(
          request.until,
          request.now + 2 * REALIZABLE_PERSIST_MAX_MS,
        ),
        // The second quote and the confirmation after it.
        // The second quote and the confirmation after it.
        requests: 2 * Math.max(1, Math.floor(request.requests) || 1),
      });
    },
    take(request: {
      position: string;
      purpose: QuotePurpose;
      requests: number;
      now: number;
      account: RealizableAccount;
      /** The second quote of a protective limit the first one crossed. */
      pair?: boolean;
      /** While the build of a take profit backs off the position is read
       * all the same, and one of those readings may confirm a protective
       * trigger ("wait"). The confirmation of the reading that ends the
       * backoff ("due") is not refused for that one: it waits only for the
       * confirmations it would have found with no reading in between.
       * Every other limit stands for both. */
      retry?: "wait" | "due";
    }): { ok: true } | { ok: false; reason: string; code: RealizableGap } {
      const { now, account, purpose, position } = request;
      prune(now);
      const requests = Math.max(1, request.requests);
      const pair = !!request.pair && purpose === "crossed";
      if (account.protectiveExits > 0)
        return refused(
          "Há uma saída de proteção vendendo: cotação adiada.",
          "protective-sale",
        );
      const routine = isRoutine(purpose);
      asked.set(position, { at: now, requests, urgent: !routine });
      const inFlight =
        account.inFlight ??
        granted.reduce(
          (sum, row) =>
            sum +
            (!row.charged && now - row.at < REALIZABLE_IN_FLIGHT_MS
              ? row.requests
              : 0),
          0,
        );
      // Every purpose, confirmations included, leaves the protective
      // share whole: what they put in the bucket stays there for a window.
      if (!realizableBucketFits(account, routine, requests, inFlight))
        return refused(REALIZABLE_BUCKET_BUSY);
      const latest = (of: string, confirm: boolean) =>
        [...granted]
          .reverse()
          .find(
            (row) =>
              row.position === of &&
              !row.charged &&
              (row.purpose === "confirm") === confirm,
          );
      if (purpose === "confirm") {
        const due = request.retry === "due";
        const last = [...granted]
          .reverse()
          .find(
            (row) =>
              row.position === position &&
              !row.charged &&
              row.purpose === "confirm" &&
              !(due && row.aside),
          );
        if (last && now - last.at < REALIZABLE_CONFIRM_INTERVAL_MS)
          return refused(
            "Uma confirmação desta posição já foi cotada há instantes: nova cotação adiada.",
          );
      }
      const cap = realizableQuotaCap(account.limit, account.windowMs);
      const routineCap = realizableRoutineCap(account.limit, account.windowMs);
      // Room held for the pairs of other positions: first quotes leave it
      // alone. A second quote and a confirmation (its exit is already
      // built) give way to no hold.
      const reserved =
        pair || purpose === "confirm"
          ? 0
          : [...held].reduce(
              (sum, [other, hold]) =>
                sum + (other === position ? 0 : hold.requests),
              0,
            );
      // Requests this purpose may still take in the window.
      // Confirmations answer only for themselves: the optional quotes that
      // filled the cap never refuse one (as many confirmations as the cap
      // is the most a crowd of positions confirming at once can ask).
      const room =
        purpose === "confirm"
          ? cap -
            granted.reduce(
              (sum, row) =>
                sum + (row.purpose === "confirm" ? row.requests : 0),
              0,
            )
          : Math.min(
              cap - used(),
              routine ? routineCap - used(true) : Infinity,
            );
      if (requests > room)
        return refused(
          `Teto de ${routine ? routineCap : cap} cotações por minuto do PnL realizável atingido.`,
        );
      const free = room - reserved;
      if (requests > free)
        return refused(
          "Vaga guardada para a segunda cotação de outra posição que cruzou um limite de proteção: ela vai primeiro.",
        );
      if (pair) {
        // The same room, for the reading that confirms the exit.
        held.set(position, {
          until: now + REALIZABLE_PERSIST_MAX_MS,
          requests,
        });
      } else if (purpose === "confirm") held.delete(position);
      else {
        const last = latest(position, false);
        const turn = routine
          ? realizableTurnMs(
              asked.size,
              account.limit,
              requests,
              account.windowMs,
            )
          : realizableUrgentTurnMs(
              asked.size,
              account.limit,
              requests,
              account.windowMs,
            );
        if (last && now - last.at < turn)
          return refused(
            "Outras posições perto do gatilho dividem as cotações.",
          );
        // With no room for both, the one quoted longest ago goes first.
        const mine = last?.at ?? -Infinity;
        for (const [other, ask] of asked) {
          if (other === position || now - ask.at > REALIZABLE_QUEUE_WAIT_MS)
            continue;
          if (!routine && !ask.urgent) continue;
          const theirs = latest(other, false)?.at ?? -Infinity;
          if (theirs >= ask.at || !(theirs < mine)) continue;
          if (free - requests < ask.requests)
            return refused(
              "Outra posição espera há mais tempo por uma cotação: ela vai primeiro.",
            );
        }
      }
      granted.push({
        at: now,
        requests,
        position,
        purpose,
        ...(purpose === "confirm" && request.retry === "wait"
          ? { aside: true }
          : {}),
      });
      return { ok: true };
    },
  };
}
export type RealizableBudget = ReturnType<typeof createRealizableBudget>;
