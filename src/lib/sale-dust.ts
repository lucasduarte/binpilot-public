/** Dust of a sale: an amount whose sale pays less than sending it costs.
 *
 * A Zap Out (and so every exit that sells through it: the owner's "Fechar e
 * vender", a TP/SL, an Auto Grid exit, "Coletar + vender") judges the token
 * to sell by its fresh Jupiter quote: when the quote pays less than this,
 * the sale is not made and the token is left in the wallet as dust. It is
 * never a reason to retry or to pause: no attempt would ever pay for itself
 * (venda nunca travada: only dust stays, never a real amount). The wallet
 * sweeps keep their own, higher floors (wallet-sweep.ts, dollar-sweep.ts);
 * the owner's explicit sell-token sells any balance, as ever.
 *
 * The floor is the cost of the swap itself, never a price judgement:
 * - SOL world: the base fee (5 000 lamports) plus the priority fee the sale
 *   may pay, and never under 10 000 lamports;
 * - dollar world: US$ 0.01 (10 000 USDC atomic units).
 * With the usual priority fee cap (50 000 lamports) the SOL floor is 55 000
 * lamports, about US$ 0.01 as well. Pure, no I/O. */
import Decimal from "decimal.js";
import type { SaleOutput } from "./sale-output";
import type { Operation } from "./types";

type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];

export const SALE_DUST_MIN_LAMPORTS = 10_000n;
export const SALE_DUST_BASE_FEE_LAMPORTS = 5_000n;
export const SALE_DUST_USDC_ATOMIC = 10_000n;

/** Below this many atomic units of the output, a sale is dust. */
export function saleDustLimitAtomic(
  output: Pick<SaleOutput, "quote">,
  priorityFeeLamports?: number,
): bigint {
  if (output.quote === "USDC") return SALE_DUST_USDC_ATOMIC;
  const priority =
    Number.isSafeInteger(priorityFeeLamports) && priorityFeeLamports! > 0
      ? BigInt(priorityFeeLamports!)
      : 0n;
  const cost = SALE_DUST_BASE_FEE_LAMPORTS + priority;
  return cost > SALE_DUST_MIN_LAMPORTS ? cost : SALE_DUST_MIN_LAMPORTS;
}

/** An amount of the output, as the decimal text a quote carries (plain or in
 * exponential notation, "9.84e-7"), in atomic units (rounded down).
 * Undefined when it cannot be read. */
export function outputAtomic(
  amount: unknown,
  decimals: number,
): bigint | undefined {
  try {
    if (amount === undefined || amount === null || amount === "")
      return undefined;
    const value = new Decimal(String(amount));
    if (!value.isFinite() || value.isNeg()) return undefined;
    return BigInt(
      value
        .mul(new Decimal(10).pow(decimals))
        .toDecimalPlaces(0, Decimal.ROUND_DOWN)
        .toFixed(),
    );
  } catch {
    return undefined;
  }
}

/** No longer in the wallet when its sale was refused for lack of funds
 * (zap-out `outside`, nothing held): done with nothing sold. */
export const goneFromWallet = (token: Pick<ZapToken, "outside">) =>
  token.outside?.held === "0";
/** A token the Zap Out finished without selling it: left in the wallet as
 * dust, or gone from the wallet before its sale. A text never calls it
 * sold or converted. */
export const leftUnsold = (
  token: Pick<ZapToken, "completed" | "dust" | "outside">,
) => !!token.completed && (!!token.dust || goneFromWallet(token));

/** Whether a sale expected to pay `expectedAtomic` of the output is dust.
 * An unreadable amount is never dust. */
export function isSaleDust(
  expectedAtomic: bigint | string | undefined,
  output: Pick<SaleOutput, "quote">,
  priorityFeeLamports?: number,
) {
  if (expectedAtomic === undefined) return false;
  if (typeof expectedAtomic === "string" && !/^\d+$/.test(expectedAtomic))
    return false;
  return (
    BigInt(expectedAtomic) < saleDustLimitAtomic(output, priorityFeeLamports)
  );
}

/** A plain decimal text (never exponential notation) of a number or decimal
 * text: what `toAtomic` accepts. */
export const plainDecimal = (value: unknown) => {
  try {
    const decimal = new Decimal(String(value ?? "0"));
    return decimal.isFinite() ? decimal.toFixed() : String(value);
  } catch {
    return String(value);
  }
};

/** The other valuations may be up to this many times the dust limit and
 * still agree (prices move between the review, the withdrawal and now). */
export const SALE_DUST_AGREE_MULTIPLE = 3n;

/** Dust only when EVERY valuation at hand says so, in atomic units of the
 * output: the fresh quote (`quote`), the approved review's value of this
 * amount (`preview`) and the withdrawal's reference price (`estimate`).
 * The leading one (the quote; without a quote, the preview) must be under
 * the limit, every other one present under SALE_DUST_AGREE_MULTIPLE times
 * it, and at least two must be present: one valuation alone (a transient
 * bad quote, a Price API figure while Jupiter is down) never decides. Any
 * valuation worth more and the sale goes on as ever. Returns the leading
 * value when it is dust, undefined otherwise. */
export function agreedDust(
  values: { quote?: bigint; preview?: bigint; estimate?: bigint },
  output: Pick<SaleOutput, "quote">,
  priorityFeeLamports?: number,
): bigint | undefined {
  const limit = saleDustLimitAtomic(output, priorityFeeLamports);
  const lead = values.quote ?? values.preview;
  if (lead === undefined || lead >= limit) return undefined;
  const others = [values.quote, values.preview, values.estimate].filter(
    (value): value is bigint => value !== undefined,
  );
  if (others.length < 2) return undefined;
  return others.every((value) => value < limit * SALE_DUST_AGREE_MULTIPLE)
    ? lead
    : undefined;
}
