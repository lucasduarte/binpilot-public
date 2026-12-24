import { formatNumber, formatUsd } from "./display-format";

export type CardCurrency = "sol" | "usd";

/** Two decimals, the panel's minus sign (U+2212); "0" when it rounds to 0. */
export function cardNumber(value?: number) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const text = formatNumber(Math.abs(value), { maximumFractionDigits: 2 });
  return value < 0 && text !== "0" ? `−${text}` : text;
}

/** Panel SOL amounts: 2 decimals from 1 SOL, 4 below, "<0.0001" for dust;
 * `signed` adds "+" to gains. */
export function cardSol(value: number | undefined, signed = false) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const sign = value < 0 ? "−" : signed && value > 0 ? "+" : "";
  if (abs > 0 && abs < 0.0001) return `${sign}<0.0001 SOL`;
  const text = formatNumber(abs, { maximumFractionDigits: abs >= 1 ? 2 : 4 });
  return `${text === "0" ? "" : sign}${text} SOL`;
}

/** A SOL amount in a preview or a sentence ("12.3", never "12.3000" or
 * nine raw decimals): up to 4 decimals, the dot decimal, the panel's minus,
 * "<0.0001" for dust. No unit: the caller writes "SOL". */
export function solFigure(value: number | string | undefined) {
  const n = Number(value);
  if (value === undefined || value === "" || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const sign = n < 0 ? "−" : "";
  if (abs > 0 && abs < 0.0001) return `${sign}<0.0001`;
  const text = formatNumber(abs, { maximumFractionDigits: 4 });
  return text === "0" ? "0" : `${sign}${text}`;
}

export function cardAmount(
  value: number | undefined,
  currency: CardCurrency,
  signed = false,
) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const sign = signed && value > 0 ? "+" : "";
  if (value !== 0 && Math.abs(value) < 0.01) {
    const prefix = value < 0 ? "−" : sign;
    return currency === "usd" ? `${prefix}$<0.01` : `${prefix}<0.01 SOL`;
  }
  return currency === "usd"
    ? sign + formatUsd(value)
    : `${sign}${cardNumber(value)} SOL`;
}

/** A price in US$: cents from $1 up ("$70.56", "$1,154.59"),
 * four digits below ("$0.7763", "$0.0123"), and from $0.01 down the leading
 * zeros counted in subscript ("$0.0₅6253"). The one form of a dollar price,
 * in the panel and in the bot. */
export function usdPrice(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const text =
    abs >= 1
      ? formatNumber(abs, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })
      : cardPrice(abs);
  return `${value < 0 ? "−" : ""}$${text}`;
}

// Two decimals from 1 up, four significant digits below ("0.0123", never
// "0.01"), with the leading decimal zeros counted in subscript from 0.01
// down, and the dot decimal: 0.0₄5117.
export function cardPrice(value: number) {
  const abs = Math.abs(value);
  if (!Number.isFinite(value) || value === 0 || abs >= 1)
    return cardNumber(value);
  if (abs >= 0.01) {
    const text = formatNumber(Number(abs.toPrecision(4)), {
      maximumFractionDigits: 6,
    });
    return value < 0 ? `−${text}` : text;
  }
  const [mantissa, exponent] = Math.abs(value).toExponential(3).split("e");
  const zeros = -Number(exponent) - 1;
  if (zeros < 2) return cardNumber(Number(value.toPrecision(4)));
  const subscript = String(zeros).replace(
    /\d/g,
    (digit) => "₀₁₂₃₄₅₆₇₈₉"[Number(digit)],
  );
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  return `${value < 0 ? "−" : ""}0.0${subscript}${digits}`;
}
