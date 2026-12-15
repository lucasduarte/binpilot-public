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

// Count the leading decimal zeros in subscript, keeping four significant
// digits, with the dot decimal: 0.0₄5117.
export function cardPrice(value: number) {
  if (!Number.isFinite(value) || value === 0 || Math.abs(value) >= 0.01)
    return cardNumber(value);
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
