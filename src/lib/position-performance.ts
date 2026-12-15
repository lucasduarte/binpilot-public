import Decimal from "decimal.js";
import type {
  PnlDecomposition,
  PositionFeeApr24h,
  PositionFeeEarned24h,
  PositionFeeApr,
  PositionPerformance,
  PositionTotalApr,
  PositionTotalEarned24h,
} from "./types";

/** Shorter windows annualize noise (one claim in ten minutes ≠ a yearly rate). */
export const APR_MIN_AGE_MS = 60 * 60_000;
const YEAR_MS = 365 * 24 * 60 * 60_000;
export const APR_24H_WINDOW_MS = 24 * 60 * 60_000;

/** Cumulative fee income (claimed + pending) recorded at one moment, with
 * the position's capital integral at that reading (feeApr's capitalArea). */
export type FeeIncomeSample = {
  at: number;
  usd: number;
  sol?: number;
  capitalArea?: PositionFeeApr["capitalArea"];
  /** Whole PnL (fees + price/IL) at that reading: decomposition.totalSol in
   * the SOL world, totalUsd in the dollar world. Absent on samples taken
   * before it was recorded. */
  totalUsd?: number;
  totalSol?: number;
};
type WindowInput = Pick<
  PositionFeeApr,
  "incomeUsd" | "incomeSol" | "capitalUsd" | "capitalSol" | "capitalArea"
>;

/** The average capital between a sample and now: the difference of their
 * capital integrals over the slots between them, the window's own
 * time-weighted capital (a recent addition or withdrawal counts only for the
 * part of the window it was there). A sample recorded without it, or a
 * position with no time-weighted capital, keeps the whole-life average. */
function windowCapital(
  base: FeeIncomeSample,
  current: WindowInput,
  unit: "usd" | "sol",
) {
  const whole = unit === "usd" ? current.capitalUsd : current.capitalSol;
  const from = base.capitalArea,
    to = current.capitalArea;
  const before = from?.[unit],
    after = to?.[unit];
  if (
    !from ||
    !to ||
    !finite(before) ||
    !finite(after) ||
    !(to.slot > from.slot)
  )
    return whole;
  const average = (after - before) / (to.slot - from.slot);
  return average > 0 ? average : undefined;
}

/** Fee APR over the last 24 h: income gained since the oldest sample inside
 * the window, over the window's own average capital (windowCapital),
 * annualized by the real elapsed span. Fewer than 24 h of samples use what
 * exists (at least APR_MIN_AGE_MS); a negative delta (data glitch, price drop
 * on pending fees) gives no number for that currency. Never invents a value. */
export function feeApr24h(
  samples: FeeIncomeSample[],
  now: number,
  current: WindowInput,
): PositionFeeApr24h {
  const none = (reason: string): PositionFeeApr24h => ({
    status: "unavailable",
    reason,
  });
  if (!finite(now) || !finite(current.incomeUsd))
    return none("Sem taxas avaliadas agora para calcular o APR de 24 h.");
  const from = now - APR_24H_WINDOW_MS;
  const base = samples
    .filter((s) => finite(s.at) && s.at >= from && s.at <= now && finite(s.usd))
    .sort((a, b) => a.at - b.at)[0];
  if (!base)
    return none("Ainda sem registros de taxas nas últimas 24 h desta posição.");
  const span = now - base.at;
  if (!(span >= APR_MIN_AGE_MS))
    return none(
      "Menos de 1 h de registros de taxas: o APR de 24 h ainda seria instável.",
    );
  const annualize = (
    income?: number,
    before?: number,
    capital?: number,
  ): number | undefined => {
    if (!finite(income) || !finite(before) || !finite(capital)) return;
    const delta = income - before;
    if (delta < 0 || !(capital > 0)) return;
    return (delta / capital) * (YEAR_MS / span) * 100;
  };
  const usd = annualize(
      current.incomeUsd,
      base.usd,
      windowCapital(base, current, "usd"),
    ),
    sol = annualize(
      current.incomeSol,
      base.sol,
      windowCapital(base, current, "sol"),
    );
  if (usd === undefined && sol === undefined)
    return none(
      "Taxas recuadas no período ou capital indisponível: sem base para o APR de 24 h.",
    );
  const hours = Math.round(span / 3_600_000);
  return {
    status: "ready",
    usd,
    sol,
    spanMs: span,
    reason:
      span < APR_24H_WINDOW_MS - 10 * 60_000
        ? `Últimas ${hours} h (menos de 24 h de registros), anualizado.`
        : undefined,
  };
}

export function feeEarned24h(
  samples: FeeIncomeSample[],
  now: number,
  current: WindowInput,
): PositionFeeEarned24h {
  const none = (reason: string): PositionFeeEarned24h => ({
    status: "unavailable",
    reason,
  });
  if (!finite(now) || !finite(current.incomeUsd))
    return none("Sem taxas avaliadas agora para calcular o ganho de 24 h.");
  const from = now - APR_24H_WINDOW_MS;
  const base = samples
    .filter((s) => finite(s.at) && s.at >= from && s.at <= now && finite(s.usd))
    .sort((a, b) => a.at - b.at)[0];
  if (!base)
    return none("Ainda sem registros de taxas nas últimas 24 h desta posição.");
  const span = now - base.at;
  if (!(span >= APR_MIN_AGE_MS))
    return none(
      "Menos de 1 h de registros de taxas: o ganho de 24 h ainda seria instável.",
    );
  const gain = (income?: number, before?: number): number | undefined => {
    if (!finite(income) || !finite(before)) return;
    const delta = income - before;
    return delta < 0 ? undefined : delta;
  };
  const pct = (delta?: number, capital?: number): number | undefined =>
    delta === undefined || !finite(capital) || !(capital > 0)
      ? undefined
      : (delta / capital) * 100;
  const incomeUsd = gain(current.incomeUsd, base.usd),
    incomeSol = gain(current.incomeSol, base.sol);
  const usd = pct(incomeUsd, windowCapital(base, current, "usd")),
    sol = pct(incomeSol, windowCapital(base, current, "sol"));
  if (usd === undefined && sol === undefined)
    return none(
      "Taxas recuadas no período ou capital indisponível: sem base para o ganho de 24 h.",
    );
  const hours = Math.round(span / 3_600_000);
  return {
    status: "ready",
    usd,
    sol,
    incomeUsd,
    incomeSol,
    spanMs: span,
    reason:
      span < APR_24H_WINDOW_MS - 10 * 60_000
        ? `Últimas ${hours} h (menos de 24 h de registros).`
        : undefined,
  };
}

/** APR of the whole result: (fees + price/IL) ÷ the fee APR's average
 * capital × year ÷ age. The SOL world gives SOL only and the dollar world
 * US$ only (see PositionTotalApr). Without the fee APR's capital or age, or
 * without the PnL in that currency, no number, only the reason. */
/** The price part of the result swings far more than the fees: annualized
 * from a few hours it reads as thousands of percent. */
export const TOTAL_APR_MIN_DAYS = 1;
export function totalApr(
  fee: PositionFeeApr,
  split: PnlDecomposition,
  dollar: boolean,
): PositionTotalApr {
  const none = (reason: string): PositionTotalApr => ({
    status: "unavailable",
    reason,
  });
  if (fee.status === "unavailable")
    return none(fee.reason || "Sem base para o APR total.");
  const days = fee.days;
  const total = dollar ? split.totalUsd : split.totalSol;
  const capital = dollar ? fee.capitalUsd : fee.capitalSol;
  if (!finite(total))
    return none(
      split.reason || "PnL total ainda indisponível para o APR total.",
    );
  if (!finite(capital) || !(capital > 0) || !finite(days) || !(days > 0))
    return none(
      `Sem capital médio em ${dollar ? "US$" : "SOL"} para o APR total.`,
    );
  if (days < TOTAL_APR_MIN_DAYS)
    return none(
      "Posição com menos de 1 dia: o resultado de preço ainda oscila demais para anualizar.",
    );
  const value = (total / capital) * (365 / days) * 100;
  return {
    status: fee.status === "estimated" ? "estimated" : "ready",
    ...(dollar ? { usd: value } : { sol: value }),
    ...(fee.status === "estimated" && fee.reason ? { reason: fee.reason } : {}),
  };
}

/** How much the whole result moved in the last 24 h: total PnL now − at the
 * oldest sample inside the window that recorded it, over the window's own
 * average capital (as feeEarned24h). Not annualized; may be negative. */
export function totalEarned24h(
  samples: FeeIncomeSample[],
  now: number,
  current: WindowInput & { totalUsd?: number; totalSol?: number },
): PositionTotalEarned24h {
  const none = (reason: string): PositionTotalEarned24h => ({
    status: "unavailable",
    reason,
  });
  if (!finite(now) || (!finite(current.totalUsd) && !finite(current.totalSol)))
    return none("PnL total indisponível agora para o rendimento de 24 h.");
  const from = now - APR_24H_WINDOW_MS;
  const base = samples
    .filter(
      (s) =>
        finite(s.at) &&
        s.at >= from &&
        s.at <= now &&
        (finite(s.totalUsd) || finite(s.totalSol)),
    )
    .sort((a, b) => a.at - b.at)[0];
  if (!base)
    return none(
      "Ainda sem registros do PnL nas últimas 24 h: o rendimento aparece depois de 1 h de leituras.",
    );
  const span = now - base.at;
  if (!(span >= APR_MIN_AGE_MS))
    return none(
      "Menos de 1 h de registros do PnL: o rendimento de 24 h ainda seria instável.",
    );
  const delta = (a?: number, b?: number) =>
    finite(a) && finite(b) ? a - b : undefined;
  const pct = (gain?: number, capital?: number) =>
    gain === undefined || !finite(capital) || !(capital > 0)
      ? undefined
      : (gain / capital) * 100;
  const gainUsd = delta(current.totalUsd, base.totalUsd),
    gainSol = delta(current.totalSol, base.totalSol);
  const usd = pct(gainUsd, windowCapital(base, current, "usd")),
    sol = pct(gainSol, windowCapital(base, current, "sol"));
  if (usd === undefined && sol === undefined)
    return none("Capital indisponível: sem base para o rendimento de 24 h.");
  const hours = Math.round(span / 3_600_000);
  return {
    status: "ready",
    usd,
    sol,
    gainUsd,
    gainSol,
    spanMs: span,
    reason:
      span < APR_24H_WINDOW_MS - 10 * 60_000
        ? `Últimas ${hours} h (menos de 24 h de registros).`
        : undefined,
  };
}

/** One add/remove used to weight capital over time (historical USD value,
 * and SOL value at the SOL price of its own receipt when there is one). */
export type CapitalFlow = {
  kind: "add" | "remove";
  slot: number;
  usd: string | number;
  sol?: string | number;
  order?: number;
};

export type FeeAprInput = {
  /** Fees/rewards already claimed, at their historical value. */
  claimedUsd?: number;
  claimedSol?: number;
  /** Pending fees + rewards valued now (USD). */
  pendingUsd?: number;
  solPriceUsd?: number;
  /** External capital basis (internal redistributions excluded). */
  depositsUsd?: number;
  depositsSol?: number;
  withdrawalsUsd?: number;
  withdrawalsSol?: number;
  /** External add/remove events; internal redistributions already removed. */
  flows?: CapitalFlow[];
  snapshotSlot?: number;
  openedAtMs?: number;
  observedAtMs?: number;
  unavailableReason?: string;
};

const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);
const unavailable = (reason: string): PositionFeeApr => ({
  status: "unavailable",
  reason,
});

/** Average capital, weighting each external add/remove by the slots it was
 * deployed. Slots advance near-linearly in time, so the slot share equals the
 * time share between the first funding and the snapshot. A flow without a
 * value in `unit` leaves no average. */
export function timeWeightedCapital(
  flows: CapitalFlow[],
  snapshotSlot: number,
  unit: "usd" | "sol" = "usd",
): { average: number; constant: boolean; slots: number } | undefined {
  const sorted = flows
    .filter((f) => Number.isSafeInteger(f.slot) && f.slot >= 0)
    .map((f, index) => ({ ...f, index }))
    .sort(
      (a, b) =>
        a.slot - b.slot ||
        (a.order ?? a.index) - (b.order ?? b.index) ||
        a.index - b.index,
    );
  const first = sorted.find((f) => f.kind === "add");
  if (!first || !(snapshotSlot > first.slot)) return undefined;
  let capital = new Decimal(0),
    area = new Decimal(0),
    previous = first.slot;
  for (const flow of sorted) {
    if (flow.slot < first.slot) continue;
    const raw = flow[unit];
    if (raw === undefined) return undefined;
    const amount = new Decimal(raw);
    if (!amount.isFinite() || amount.isNegative()) return undefined;
    if (flow.slot > snapshotSlot) return undefined;
    area = area.plus(capital.mul(flow.slot - previous));
    previous = flow.slot;
    capital = Decimal.max(
      0,
      flow.kind === "add" ? capital.plus(amount) : capital.minus(amount),
    );
  }
  area = area.plus(capital.mul(snapshotSlot - previous));
  const average = area.div(snapshotSlot - first.slot);
  return {
    average: average.toNumber(),
    constant: sorted.every((f) => f.kind === "add" && f.slot === first.slot),
    /** The slots it was weighted over (first funding to snapshot). */
    slots: snapshotSlot - first.slot,
  };
}

/** Fee APR = (claimed + pending fees/rewards) ÷ average capital × year ÷ age.
 * Missing inputs return no number, only the reason. */
export function feeApr(input: FeeAprInput): PositionFeeApr {
  if (input.unavailableReason) return unavailable(input.unavailableReason);
  if (!finite(input.openedAtMs) || !finite(input.observedAtMs))
    return unavailable(
      "Sem data de abertura confirmada pela Meteora para anualizar as taxas.",
    );
  const age = input.observedAtMs - input.openedAtMs;
  if (!(age >= APR_MIN_AGE_MS))
    return unavailable(
      "Posição com menos de 1 h: o APR anualizado ainda seria instável.",
    );
  if (!finite(input.pendingUsd) || !finite(input.claimedUsd))
    return unavailable(
      "Falta avaliar taxas coletadas ou pendentes com preço confiável.",
    );
  const incomeUsd = input.claimedUsd + input.pendingUsd;
  const incomeSol =
    finite(input.claimedSol) &&
    finite(input.solPriceUsd) &&
    input.solPriceUsd > 0
      ? input.claimedSol + input.pendingUsd / input.solPriceUsd
      : undefined;
  let method: PositionFeeApr["method"],
    capitalUsd: number | undefined,
    capitalSol: number | undefined;
  const weighted =
    input.flows?.length && finite(input.snapshotSlot)
      ? timeWeightedCapital(input.flows, input.snapshotSlot)
      : undefined;
  const weightedSol = weighted
    ? timeWeightedCapital(input.flows!, input.snapshotSlot!, "sol")
    : undefined;
  if (weighted && weighted.average > 0) {
    method = weighted.constant ? "constant" : "time-weighted";
    // A single funding keeps the recorded basis in each currency exactly.
    capitalUsd =
      weighted.constant && finite(input.depositsUsd) && input.depositsUsd > 0
        ? input.depositsUsd
        : weighted.average;
    // Otherwise each flow counts at its own SOL value: the aggregate deposits
    // ratio would price every flow at their average SOL price.
    capitalSol = weighted.constant
      ? finite(input.depositsSol) &&
        input.depositsSol > 0 &&
        finite(input.depositsUsd) &&
        input.depositsUsd > 0
        ? input.depositsSol
        : undefined
      : weightedSol?.average;
  } else {
    method = "net";
    capitalUsd =
      finite(input.depositsUsd) && finite(input.withdrawalsUsd)
        ? input.depositsUsd - input.withdrawalsUsd
        : undefined;
    capitalSol =
      finite(input.depositsSol) && finite(input.withdrawalsSol)
        ? input.depositsSol - input.withdrawalsSol
        : undefined;
  }
  const annualize = (income?: number, capital?: number) =>
    finite(income) && finite(capital) && capital > 0
      ? (income / capital) * (YEAR_MS / age) * 100
      : undefined;
  const usd = annualize(incomeUsd, capitalUsd),
    sol = annualize(incomeSol, capitalSol);
  if (usd === undefined && sol === undefined)
    return unavailable(
      "Capital aplicado indisponível ou já retirado; não há base para o APR.",
    );
  // The capital integral for the 24 h window's own capital, built from the
  // flows alone in every reading: a single funding's average above is the
  // recorded deposit basis (Meteora's SOL value), later ones each flow's own
  // SOL value, and a sample taken before an addition must compare with one
  // taken after it on one basis.
  const area = (
    timed: ReturnType<typeof timeWeightedCapital>,
  ): number | undefined =>
    timed && finite(timed.average) && timed.average > 0
      ? timed.average * timed.slots
      : undefined;
  const capitalArea =
    method !== "net" && weighted
      ? {
          slot: input.snapshotSlot!,
          usd: area(weighted),
          sol: area(weightedSol),
        }
      : undefined;
  return {
    status: method === "net" ? "estimated" : "ready",
    method,
    usd,
    sol,
    incomeUsd,
    incomeSol,
    capitalUsd: finite(capitalUsd) && capitalUsd > 0 ? capitalUsd : undefined,
    capitalSol: finite(capitalSol) && capitalSol > 0 ? capitalSol : undefined,
    ...(capitalArea ? { capitalArea } : {}),
    days: age / 86_400_000,
    reason:
      [
        method === "net" &&
          "Estimado: aportes líquidos de retiradas sobre a idade da posição, sem ponderação no tempo.",
        (usd === undefined || sol === undefined) &&
          `Sem base histórica em ${usd === undefined ? "USD" : "SOL"} para o APR nessa moeda.`,
      ]
        .filter(Boolean)
        .join(" ") || undefined,
  };
}

export type DecompositionInput = {
  /** The PnL in real (historical) dollars: its USD split is used only when
   * there is no SOL split to convert. */
  totalUsd?: number;
  totalSol?: number;
  claimedUsd?: number;
  claimedSol?: number;
  pendingUsd?: number;
  solPriceUsd?: number;
  /** HODL baseline (deposited token amounts at today's prices) and basis. */
  hodlUsd?: number;
  hodlSol?: number;
  depositsUsd?: number;
  depositsSol?: number;
  reason?: string;
};

/** Total = fees/rewards + price/IL. Price/IL is the residual, so the parts
 * always add up to the reported PnL; it splits into the market move of the
 * deposited tokens and impermanent loss only when the HODL baseline exists.
 * In dollars every part is its SOL part at the SOL price now, as the PnL is
 * shown; only without a SOL split is the USD one computed, all of it from
 * historical dollars. Never a residual of a total in one basis minus parts
 * in the other: that would book SOL's own move as impermanent loss. */
export function pnlDecomposition(input: DecompositionInput): PnlDecomposition {
  const part = (unit: "usd" | "sol") => {
    const total = unit === "usd" ? input.totalUsd : input.totalSol;
    const claimed = unit === "usd" ? input.claimedUsd : input.claimedSol;
    const pending =
      unit === "usd"
        ? input.pendingUsd
        : finite(input.pendingUsd) &&
            finite(input.solPriceUsd) &&
            input.solPriceUsd > 0
          ? input.pendingUsd / input.solPriceUsd
          : undefined;
    if (!finite(total) || !finite(claimed) || !finite(pending)) return {};
    const fees = new Decimal(claimed).plus(pending);
    const price = new Decimal(total).minus(fees);
    const hodl = unit === "usd" ? input.hodlUsd : input.hodlSol;
    const basis = unit === "usd" ? input.depositsUsd : input.depositsSol;
    const market =
      finite(hodl) && finite(basis)
        ? new Decimal(hodl).minus(basis)
        : undefined;
    return {
      fees: fees.toNumber(),
      price: price.toNumber(),
      total,
      market: market?.toNumber(),
      impermanent: market ? price.minus(market).toNumber() : undefined,
    };
  };
  const sol = part("sol");
  const solUsd =
    finite(input.solPriceUsd) && input.solPriceUsd > 0
      ? input.solPriceUsd
      : undefined;
  const inUsd = (value: number | undefined) =>
    value === undefined ? undefined : value * solUsd!;
  const usd =
    sol.total !== undefined && solUsd !== undefined
      ? {
          fees: inUsd(sol.fees),
          price: inUsd(sol.price),
          total: inUsd(sol.total),
          market: inUsd(sol.market),
          impermanent: inUsd(sol.impermanent),
        }
      : part("usd");
  const status =
    usd.total !== undefined && sol.total !== undefined
      ? "ready"
      : usd.total === undefined && sol.total === undefined
        ? "unavailable"
        : "partial";
  return {
    status,
    reason:
      status === "ready"
        ? undefined
        : input.reason ||
          "PnL incompleto nesta moeda; a separação entre taxas e preço aguarda o histórico.",
    feesUsd: usd.fees,
    feesSol: sol.fees,
    priceUsd: usd.price,
    priceSol: sol.price,
    totalUsd: usd.total,
    totalSol: sol.total,
    marketUsd: usd.market,
    marketSol: sol.market,
    impermanentUsd: usd.impermanent,
    impermanentSol: sol.impermanent,
  };
}

export const unavailablePerformance = (
  reason: string,
): PositionPerformance => ({
  feeApr: { status: "unavailable", reason },
  decomposition: { status: "unavailable", reason },
});
