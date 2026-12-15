import {
  BLUE_CHIP_CLOSED_SINCE,
  countedClosedPnl,
  inBlueChipEra,
} from "./blue-chip-closed-pnl";
import type { PortfolioTotal } from "./dashboard";
import { percentText } from "./portfolio-pnl-totals";
import {
  filterClosedWorld,
  filterWorld,
  inRangeCard,
  type ClosedWorldCarrier,
  type InRangeCard,
} from "./portfolio-world";
import {
  performanceSummary,
  type PerformanceSummary,
} from "./consolidated-pnl";
import { fmtQuoteAmount } from "./quote";
import type { ClosedPositionPnl, Position } from "./types";

export {
  closedWorldOf,
  filterClosedWorld,
  filterWorld,
  worldOf,
} from "./portfolio-world";
export { sortKeyUsd, sortPositionsByUsd } from "./position-order";

/** The dollar world's counterparts of the SOL portfolio aggregations
 * (portfolio-pnl-totals.ts, blue-chip-closed-pnl.ts): the same rules over the
 * USDC-pool positions ONLY, in US$ ("US$ 1.234,56"). Nothing here reads a SOL
 * figure or sums anything of the SOL world, and nothing in the SOL
 * aggregations reads these. A figure that is missing is "—" and a sum over
 * fewer positions than there are is marked "≥", never counted as zero. Pure:
 * no I/O, no clock. */

const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** "≥ " in front of a lower bound (some position is missing from the sum). */
const bound = (complete: boolean) => (complete ? "" : "≥ ");

/** "US$ 1.234,56"; "—" when unknown; `signed` adds "+" to a gain. World:
 * dollar. */
export function usdText(value: number | undefined, signed = false): string {
  if (!known(value)) return "—";
  const text = fmtQuoteAmount("USDC", value);
  return signed && value > 0 && /[1-9]/.test(text) ? `+${text}` : text;
}

export type DepegNote = { price: number };

/** The farthest-from-US$-1 depeg flag among the positions (`quoteDepeg`, set
 * by the position reading when Jupiter prices USDC more than 0.5% away from
 * US$ 1), else undefined. World: dollar. */
function worstDepeg(positions: readonly Position[]): DepegNote | undefined {
  let worst: DepegNote | undefined;
  for (const p of positions) {
    const price = p.quoteDepeg?.price;
    if (!known(price)) continue;
    if (!worst || Math.abs(price - 1) > Math.abs(worst.price - 1))
      worst = { price };
  }
  return worst;
}

const priceText = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});
/** The warning line of a depegged USDC ("a dollar" is not exactly one). The
 * values stay priced at the real Jupiter price. World: dollar. */
export function depegWarning(depeg: DepegNote): string {
  return `USDC cotada a US$ ${priceText.format(depeg.price)}: os valores em dólar usam esse preço.`;
}

export type PortfolioUsdTotals = {
  /** What the open dollar positions are worth now: liquidity PLUS pending
   * fees, in US$ (a position without a dollar value is not counted; one
   * without fees counts only its liquidity and makes the sum inexact). */
  value: PortfolioTotal;
  /** The liquidity alone. */
  liquidity: PortfolioTotal;
  /** The pending fees alone. */
  fees: PortfolioTotal;
  /** Sum of the positions' own US$ PnL (`pnl.usd`, the real-dollar one), over
   * the `covered` positions that have it; undefined when none does. */
  pnl: number | undefined;
  /** External deposits in US$ (`pnl.depositsUsd`, the base of the PnL) of the
   * covered positions that have one. */
  deposits: number | undefined;
  /** Every covered position has a deposit base: only then `percent` exists. */
  depositsComplete: boolean;
  /** PnL over deposits, in percent; only over a complete base. */
  percent: number | undefined;
  /** Fees already collected (in the wallet), part of the PnL. */
  claimed: number | undefined;
  /** Positions in the PnL sum. */
  covered: number;
  /** Dollar-world positions in the list. */
  total: number;
  /** Set when a position was priced with a depegged USDC. */
  depeg?: DepegNote;
};

/** The dollar world's totals over its open positions. World: dollar only
 * (SOL-world positions in the list are ignored, not even counted in
 * `total`). */
export function portfolioUsdTotals(
  allPositions: readonly Position[],
): PortfolioUsdTotals {
  const positions = filterWorld(allPositions, "USDC");
  const total = (pick: (p: Position) => number | undefined): PortfolioTotal => {
    const values = positions.map(pick).filter(known);
    return {
      value:
        !positions.length || values.length
          ? values.reduce((sum, v) => sum + v, 0)
          : undefined,
      covered: values.length,
      complete: values.length === positions.length,
    };
  };
  let sum = 0;
  let valued = 0;
  let exact = true;
  for (const p of positions) {
    if (!known(p.valueUsd)) continue;
    valued++;
    if (known(p.feesUsd)) sum += p.valueUsd + p.feesUsd;
    else {
      sum += p.valueUsd;
      exact = false;
    }
  }
  let pnl = 0;
  let deposits = 0;
  let withDeposits = 0;
  let claimed = 0;
  let covered = 0;
  for (const p of positions) {
    if (p.pnl?.status === "unavailable" || !known(p.pnl?.usd)) continue;
    pnl += p.pnl!.usd!;
    if (known(p.pnl!.depositsUsd) && p.pnl!.depositsUsd > 0) {
      deposits += p.pnl!.depositsUsd;
      withDeposits++;
    }
    if (known(p.accounting?.claimedUsd)) claimed += p.accounting.claimedUsd;
    covered++;
  }
  const depositsComplete = covered > 0 && withDeposits === covered;
  const depeg = worstDepeg(positions);
  return {
    value: {
      value: !positions.length || valued ? sum : undefined,
      covered: valued,
      complete: valued === positions.length && exact,
    },
    liquidity: total((p) => p.valueUsd),
    fees: total((p) => p.feesUsd),
    pnl: covered ? pnl : undefined,
    deposits: withDeposits ? deposits : undefined,
    depositsComplete,
    percent: depositsComplete ? (pnl / deposits) * 100 : undefined,
    claimed: covered ? claimed : undefined,
    covered,
    total: positions.length,
    ...(depeg ? { depeg } : {}),
  };
}

/** True when the dollar strip has something to show: at least one USDC-pool
 * position or one closed USDC record. Otherwise the panel hides the strip.
 * World: dollar. */
export function usdWorldVisible(
  positions: readonly Position[],
  closed: readonly ClosedWorldCarrier[] = [],
): boolean {
  return (
    filterWorld(positions, "USDC").length > 0 ||
    filterClosedWorld(closed, "USDC").length > 0
  );
}

/** Fields every dollar card carries. */
export type UsdCardBase = {
  /** False when the world has nothing for this card (not loaded yet, or no
   * USDC position / closed record): the UI hides the card, and the whole
   * strip when none is visible. */
  visible: boolean;
  /** Depeg warning line (`quoteDepeg`), only when a position carries one;
   * shown beside the figures, never hidden by privacy mode. */
  warning?: string;
};

export type PlacedNowUsdCard = UsdCardBase & {
  /** Main figure: what the open dollar positions are worth now, fees
   * included. */
  value: string;
  /** Short note lines under it; they carry amounts, so privacy mode veils
   * them (see `veilLines`). */
  lines: string[];
  title: string;
  /** False for the loading / empty notes, which carry no amounts. */
  veilLines: boolean;
};

const PLACED_TITLE =
  "Agora: liquidez + taxas pendentes das posições abertas em pools de dólar (USDC), em US$. " +
  "Colocado: aportes externos em US$ (a base do PnL). " +
  "Taxas já coletadas estão na carteira e não entram no valor de agora; o PnL soma as duas coisas. " +
  "Este bloco não soma nada em SOL.";

/** The dollar twin of "Colocado × agora". World: dollar only. */
export function placedNowUsdCard(
  positions: readonly Position[],
  loaded: boolean,
  waiting: boolean,
): PlacedNowUsdCard {
  const world = filterWorld(positions, "USDC");
  if (!loaded)
    return {
      visible: false,
      value: "—",
      lines: waiting ? ["Consultando posições…"] : [],
      title: "",
      veilLines: false,
    };
  if (!world.length)
    return {
      visible: false,
      value: "—",
      lines: ["Sem posições em dólar abertas"],
      title: "",
      veilLines: false,
    };
  const totals = portfolioUsdTotals(world);
  const lines: string[] = [];
  if (totals.pnl !== undefined && totals.deposits !== undefined)
    lines.push(
      `colocado ${bound(totals.depositsComplete)}${usdText(totals.deposits)} · taxas já coletadas ${usdText(totals.claimed ?? 0)}`,
    );
  else lines.push("PnL em US$ indisponível");
  if (totals.covered && totals.covered < totals.total)
    lines.push(`PnL de ${totals.covered} de ${totals.total} posições`);
  return {
    visible: true,
    value:
      totals.value.value === undefined
        ? "—"
        : `${bound(totals.value.complete)}${usdText(totals.value.value)}`,
    lines,
    title: PLACED_TITLE,
    veilLines: true,
    ...(totals.depeg ? { warning: depegWarning(totals.depeg) } : {}),
  };
}

export type FeesUsdCard = UsdCardBase & { value: string };

/** The dollar twin of "Taxas a coletar": the pending fees in US$, "—" when
 * unknown, "≥ X" when some position lacks them. World: dollar only. */
export function feesToCollectUsdCard(
  positions: readonly Position[],
  loaded: boolean,
): FeesUsdCard {
  const world = filterWorld(positions, "USDC");
  if (!loaded || !world.length) return { visible: false, value: "—" };
  const totals = portfolioUsdTotals(world);
  const fees = totals.fees;
  return {
    visible: true,
    value:
      fees.value === undefined
        ? "—"
        : `${bound(fees.complete)}${usdText(fees.value)}`,
    ...(totals.depeg ? { warning: depegWarning(totals.depeg) } : {}),
  };
}

export type PnlUsdCard = UsdCardBase & {
  /** Signed US$ PnL of the open dollar positions ("—" when none has it). */
  value: string;
  tone?: "positive" | "negative";
  /** Carries amounts (the percent over the deposits): veiled in privacy mode. */
  amountLine?: string;
  /** Only a count: shown even in privacy mode. */
  countLine: string;
  title: string;
};

const PNL_TITLE =
  "PnL das posições abertas em pools de dólar (USDC), em US$: valor de agora " +
  "mais o que já foi coletado, menos o que foi aportado, nos preços da " +
  "época de cada movimento. O percentual é sobre os US$ aportados. " +
  "Este bloco não soma nada em SOL.";

/** The dollar twin of the open PnL card. World: dollar only. */
export function pnlUsdCard(
  positions: readonly Position[],
  loaded: boolean,
): PnlUsdCard {
  const world = filterWorld(positions, "USDC");
  if (!loaded || !world.length)
    return { visible: false, value: "—", countLine: "", title: PNL_TITLE };
  const totals = portfolioUsdTotals(world);
  return {
    visible: true,
    value: usdText(totals.pnl, true),
    tone:
      totals.pnl === undefined || totals.pnl === 0
        ? undefined
        : totals.pnl < 0
          ? "negative"
          : "positive",
    amountLine:
      totals.pnl === undefined ? undefined : percentText(totals.percent),
    countLine:
      totals.covered === totals.total
        ? `${totals.total} ${totals.total === 1 ? "posição" : "posições"}`
        : `${totals.covered} de ${totals.total} com PnL`,
    title: PNL_TITLE,
    ...(totals.depeg ? { warning: depegWarning(totals.depeg) } : {}),
  };
}

/** A closed record as the dollar card reads it. */
export type ClosedUsdRecord = {
  pnl?: ClosedPositionPnl;
  closedAt?: string;
} & ClosedWorldCarrier;

export function blueChipClosedUsd(
  allClosed: readonly ClosedUsdRecord[],
  since: string = BLUE_CHIP_CLOSED_SINCE,
) {
  const closed = filterClosedWorld(allClosed, "USDC");
  const cutoff = Date.parse(since);
  let usd = 0;
  let deposits = 0;
  let withDeposits = 0;
  let covered = 0;
  let total = 0;
  for (const record of closed) {
    if (!inBlueChipEra(record, cutoff)) continue;
    total++;
    const value = countedClosedPnl(record.pnl, "USDC");
    if (value === undefined || !record.pnl) continue;
    const pnl = record.pnl;
    usd += value;
    if (known(pnl.depositsUsd) && pnl.depositsUsd > 0) {
      deposits += pnl.depositsUsd;
      withDeposits++;
    }
    covered++;
  }
  return {
    usd: covered ? usd : undefined,
    deposits: covered && withDeposits === covered ? deposits : undefined,
    percent:
      covered && withDeposits === covered ? (usd / deposits) * 100 : undefined,
    covered,
    total,
    /** Closed dollar-world records of any era: what makes the strip show. */
    known: closed.length,
  };
}

export type ClosedUsdCard = UsdCardBase & {
  value: string;
  tone?: "positive" | "negative";
  /** Carries amounts: veiled in privacy mode. */
  amountLine?: string;
  /** Only a count: shown even in privacy mode. */
  countLine: string;
  title: string;
};

const CLOSED_TITLE =
  "Resultado das posições encerradas em pools de USDC com histórico disponível. O percentual usa o total aportado em dólares. O aluguel das contas fica fora da soma.";

/** The dollar twin of "PnL fechadas". `visible` is true while the list has a
 * closed dollar record of any era. World: dollar only. */
export function blueChipClosedUsdCard(
  closed: readonly ClosedUsdRecord[],
  loaded: boolean,
): ClosedUsdCard {
  const sum = blueChipClosedUsd(closed);
  // Not visible, the box still stands in its tab (the six cards of every
  // tab, panel-summary.ts SUMMARY_CARDS) and says why it is empty.
  if (!loaded)
    return {
      visible: false,
      value: "—",
      countLine: "Consultando…",
      title: CLOSED_TITLE,
    };
  if (!sum.known)
    return {
      visible: false,
      value: "—",
      countLine: "Nenhuma fechada ainda",
      title: CLOSED_TITLE,
    };
  if (!sum.total)
    return {
      visible: true,
      value: "—",
      countLine: "Nenhuma fechada ainda",
      title: CLOSED_TITLE,
    };
  if (sum.usd === undefined)
    return {
      visible: true,
      value: "—",
      countLine: `0 de ${sum.total} com PnL`,
      title: CLOSED_TITLE,
    };
  return {
    visible: true,
    value: usdText(sum.usd, true),
    tone: sum.usd === 0 ? undefined : sum.usd < 0 ? "negative" : "positive",
    amountLine: percentText(sum.percent),
    countLine:
      sum.covered < sum.total
        ? `${sum.covered} de ${sum.total} com PnL`
        : `${sum.total} ${sum.total === 1 ? "posição fechada" : "posições fechadas"}`,
    title: CLOSED_TITLE,
  };
}

export type UsdStrip = {
  /** The whole strip: false hides it (no USDC position or closed record). */
  visible: boolean;
  placedNow: PlacedNowUsdCard;
  fees: FeesUsdCard;
  pnl: PnlUsdCard;
  closed: ClosedUsdCard;
  /** "APR de taxas" (and the time in range over 7 days): the same summary
   * as the SOL tabs' card, over these dollar positions (its `usd` side). */
  performance: PerformanceSummary;
  /** "Dentro da faixa" of these dollar positions (the open tab's). */
  inRange: InRangeCard;
  /** Depeg warning of the strip, once, when any card carries it. */
  warning?: string;
};

/** The whole second strip (US$ over USDC positions only) in one call.
 * `closedLoaded`: the closed list is read (the closed card waits for it).
 * World: dollar only. */
export function usdStrip(
  positions: readonly Position[],
  closed: readonly ClosedUsdRecord[],
  loaded: boolean,
  closedLoaded: boolean,
  waiting: boolean,
): UsdStrip {
  const placedNow = placedNowUsdCard(positions, loaded, waiting);
  const fees = feesToCollectUsdCard(positions, loaded);
  const pnl = pnlUsdCard(positions, loaded);
  const closedCard = blueChipClosedUsdCard(closed, loaded && closedLoaded);
  const visible = usdWorldVisible(positions, closed);
  const warning = placedNow.warning ?? fees.warning ?? pnl.warning;
  return {
    visible,
    placedNow,
    fees,
    pnl,
    closed: closedCard,
    performance: performanceSummary([...positions], "USDC"),
    inRange: inRangeCard(positions, "USDC"),
    ...(warning ? { warning } : {}),
  };
}
