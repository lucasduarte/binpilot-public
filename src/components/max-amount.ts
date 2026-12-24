/** The "Máx" of the opening wizard's capital step ("Quanto deseja
 * depositar?"): the largest amount the field may take, as the text to put in
 * it. Pure (no JSX, no I/O): the components and the tests import it.
 *
 * - A token that is not SOL (USDC in the dollar world): the wallet's whole
 *   balance, rounded DOWN to the token's decimals (never up), capped by the
 *   per-opening limit the form validates (`quoteAmountProblem`).
 * - SOL (the SOL world; the dollar world's capital is US$): the wallet's SOL
 *   less what the engine asks for besides the capital before it sends
 *   anything (operation-funding: capital + rent + fees). The rent is the
 *   worst case of the chosen range (`solRentWorstCase`: the position, as
 *   wide as the engine reserves it, every bin array of the range and the
 *   token accounts, all as new), the fees an estimate, plus a small margin;
 *   never negative. The SOL world keeps no reserve: the button's title says
 *   exactly what it leaves out.
 *
 * Unknown balance (loading or unreadable): `unknown`, the button is disabled. */
import Decimal from "decimal.js";
import {
  estimateRent,
  BIN_ARRAY_BYTES,
  BITMAP_BYTES,
} from "../lib/account-rent";

/** Offline estimates for the wizard. SDK fees can lag the chain. The
 * signing path verifies the actual size and RPC rent before sending. */
const POSITION_BYTES = 8120;
export const POSITION_RENT_LAMPORTS = estimateRent(POSITION_BYTES);
export const BIN_ARRAY_RENT_LAMPORTS = estimateRent(BIN_ARRAY_BYTES);
export const BITMAP_EXTENSION_RENT_LAMPORTS = estimateRent(BITMAP_BYTES);
export const TOKEN_ACCOUNT_RENT_LAMPORTS = estimateRent(165);
/** The token accounts an opening may create and the engine counts: the
 * token's and the wrapped SOL's. */
const TOKEN_ACCOUNTS = 2;
/** A wider position adds 112 bytes per bin, without a new account header. */
export const POSITION_EXTRA_BIN_RENT_LAMPORTS =
  estimateRent(POSITION_BYTES + 112) - POSITION_RENT_LAMPORTS;
const BINS_PER_ARRAY = 70;
const BINS_PER_POSITION = 70;
/** The widest position the protocol allows (MAX_BINS_PER_POSITION). */
const MAX_POSITION_BINS = 1400;
/** Bin arrays the pool's own bitmap covers (indexes -512..511): past it
 * the opening also creates the bitmap extension. */
const BITMAP_ARRAYS = 512;
/** Network fees of an opening, priority fees included. */
export const MAX_SOL_FEES_ESTIMATE_SOL = 0.01;
/** Kept on top of the rent and the fees, so a fee that comes out a little
 * above the estimate does not make the opening refused. */
export const MAX_SOL_SAFETY_MARGIN_SOL = 0.01;
export const SOL_DECIMALS = 9;
export const USDC_DECIMALS = 6;

export type MaxAmount =
  | { kind: "unknown" }
  | {
      kind: "ok";
      /** The text for the field (plain decimal, dot, no grouping). */
      amount: string;
      /** True when the per-opening cap was used instead of the balance. */
      capped: boolean;
      /** pt-BR note for the owner when the cap was used. */
      note?: string;
    };

const known = (v: number | string | null | undefined): v is number | string =>
  v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v));

const floor = (d: Decimal, decimals: number) =>
  Decimal.max(0, d).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);

const ptAmount = (d: Decimal) => d.toFixed();

/** A token's whole balance (USDC, or any token that is not SOL), at most
 * `cap` when the form validates one (`undefined` = no limit). */
export function maxTokenAmount(
  balance: number | string | null | undefined,
  decimals: number,
  cap?: number,
  unit = "",
): MaxAmount {
  if (!known(balance)) return { kind: "unknown" };
  const all = floor(new Decimal(balance), decimals);
  if (cap !== undefined && Number.isFinite(cap) && all.gt(cap)) {
    const capped = floor(new Decimal(cap), decimals);
    return {
      kind: "ok",
      amount: capped.toFixed(),
      capped: true,
      note: `Máx limitado ao teto por posição (${unit}${ptAmount(capped)}); o saldo é maior.`,
    };
  }
  return { kind: "ok", amount: all.toFixed(), capped: false };
}

/** The dollar world's US$ (USDC) field: the wallet's USDC, at most the
 * per-position cap (`maxUsd`, the same the field validates). */
export const maxUsdcAmount = (
  balance: number | null | undefined,
  maxUsd?: number,
) => maxTokenAmount(balance, USDC_DECIMALS, maxUsd, "$");

/** A range of bins (inclusive), as the wizard has it. */
export type BinRange = { minBin: number; maxBin: number };
/** Without a valid range yet: a range of up to 70 bins (one bin array or
 * two). */
const DEFAULT_RANGE: BinRange = { minBin: 0, maxBin: BINS_PER_POSITION - 1 };

/** The most rent an opening (or an add) of this range may lock, in SOL,
 * counted as the engine reserves it before the first send
 * (operation-funding):
 * - the position's account (opening only; an add only its growth), as
 *   wide as the range plus twice the deposit's tolerance in bins (the
 *   active bin may move that far: `toleranceBins`, activeBinTolerance), at
 *   most 1400 bins, and wider than its first 70 bins at 112 bytes a bin;
 * - every bin array the range touches, at least two as the SDK counts
 *   them, and the bitmap extension past the pool's bitmap;
 * - the token accounts (the token's and the wrapped SOL's);
 * all as if none existed yet. The exact figure (only the accounts that do
 * not exist yet) is the review's. */
export function solRentWorstCase(
  action: "open" | "add",
  range?: BinRange | null,
  toleranceBins = 0,
) {
  const known =
    !!range &&
    Number.isSafeInteger(range.minBin) &&
    Number.isSafeInteger(range.maxBin) &&
    range.maxBin >= range.minBin;
  const { minBin, maxBin } = known ? range : DEFAULT_RANGE;
  const tolerance =
    Number.isSafeInteger(toleranceBins) && toleranceBins > 0
      ? toleranceBins
      : 0;
  const lower = Math.floor(minBin / BINS_PER_ARRAY);
  const upper = Math.max(Math.floor(maxBin / BINS_PER_ARRAY), lower + 1);
  const binArrays = upper - lower + 1;
  const bitmap = lower < -BITMAP_ARRAYS || upper >= BITMAP_ARRAYS;
  const width = maxBin - minBin + 1;
  const positionBins = Math.min(MAX_POSITION_BINS, width + 2 * tolerance);
  // An add pays only for what the existing account (its own width, at
  // least 70 bins) has to grow by.
  const extraBins = Math.max(
    0,
    positionBins -
      (action === "open"
        ? BINS_PER_POSITION
        : Math.max(BINS_PER_POSITION, width)),
  );
  const lamports = new Decimal(binArrays)
    .mul(BIN_ARRAY_RENT_LAMPORTS)
    .plus(bitmap ? BITMAP_EXTENSION_RENT_LAMPORTS : 0)
    .plus(TOKEN_ACCOUNTS * TOKEN_ACCOUNT_RENT_LAMPORTS)
    .plus(action === "open" ? POSITION_RENT_LAMPORTS : 0)
    .plus(new Decimal(extraBins).mul(POSITION_EXTRA_BIN_RENT_LAMPORTS));
  return {
    sol: lamports.div(1e9),
    binArrays,
    bitmap,
    /** Bins the position is reserved for (opening), or grows by (add). */
    positionBins: action === "open" ? positionBins : extraBins,
    tolerance,
    /** False: no valid range yet, the default one was used. */
    known,
  };
}

/** The SOL a deposit may take: wallet SOL − the worst-case rent of this
 * opening (or add) − estimated fees − safety margin, never negative. */
export function maxSolAmount(
  walletSol: number | null | undefined,
  action: "open" | "add" = "open",
  range?: BinRange | null,
  toleranceBins = 0,
): MaxAmount {
  if (!known(walletSol)) return { kind: "unknown" };
  const keep = solRentWorstCase(action, range, toleranceBins)
    .sol.plus(MAX_SOL_FEES_ESTIMATE_SOL)
    .plus(MAX_SOL_SAFETY_MARGIN_SOL);
  return {
    kind: "ok",
    amount: floor(new Decimal(walletSol).minus(keep), SOL_DECIMALS).toFixed(),
    capped: false,
  };
}

/** What the SOL Máx leaves out, for the button's title: exactly what
 * maxSolAmount subtracts. */
export function maxSolTitle(
  action: "open" | "add" = "open",
  range?: BinRange | null,
  toleranceBins = 0,
) {
  const rent = solRentWorstCase(action, range, toleranceBins);
  const n = (v: Decimal | number) => new Decimal(v).toFixed();
  const accounts = [
    action === "open"
      ? `posição de ${rent.positionBins} bins${rent.tolerance ? " (faixa mais a folga da tolerância)" : ""}`
      : rent.positionBins
        ? `${rent.positionBins} bins a mais na posição (folga da tolerância)`
        : "",
    `${rent.binArrays} bin arrays`,
    rent.bitmap ? "extensão do bitmap" : "",
    `${TOKEN_ACCOUNTS} contas de token`,
  ].filter(Boolean);
  const accountsText =
    accounts.length > 1
      ? `${accounts.slice(0, -1).join(", ")} e ${accounts.at(-1)}`
      : accounts[0];
  return `Saldo de SOL menos ~${n(rent.sol.toDecimalPlaces(4, Decimal.ROUND_UP))} SOL de aluguel no pior caso ${rent.known ? "desta faixa" : "de uma faixa de até 70 bins"} (${accountsText} como contas novas), ~${n(MAX_SOL_FEES_ESTIMATE_SOL)} SOL de taxas e ${n(MAX_SOL_SAFETY_MARGIN_SOL)} SOL de margem. É uma estimativa: o custo exato aparece na revisão.`;
}
