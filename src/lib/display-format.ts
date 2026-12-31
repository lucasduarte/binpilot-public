import { uiLocale } from "./i18n";

/**
 * Numbers always render with a dot decimal and comma thousands
 * ("2,792.23", "0.27 SOL", "-26.85%"), even though the UI copy is pt-BR.
 * Dates and times keep "pt-BR"; route only NUMBER formatting through here.
 */
export const NUMBER_LOCALE = "en-US";
const numberFormats = new Map<string, Intl.NumberFormat>();
export function numberFormat(options: Intl.NumberFormatOptions = {}) {
  const key = JSON.stringify(options);
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(NUMBER_LOCALE, options);
    numberFormats.set(key, format);
  }
  return format;
}
export function formatNumber(
  value: number | bigint,
  options?: Intl.NumberFormatOptions,
) {
  return numberFormat(options).format(value);
}
/** The sign of a figure already written without one (`text`): the panel's
 * minus (U+2212) or "+", and none for a value that rounds to zero ("0%",
 * never "−0%"). */
export const signOf = (value: number, text: string) =>
  /[1-9]/.test(text) ? (value < 0 ? "−" : "+") : "";
/** "+12.3%" / "−4%" / "0%", up to `digits` decimals. */
export function signedPercentText(value: number, digits: number) {
  const text = formatNumber(Math.abs(value), {
    maximumFractionDigits: digits,
  });
  return `${signOf(value, text)}${text}%`;
}
/** "$2,792.23" / "−$3.00": dot decimals, "$" prefix, the panel's minus
 * sign (U+2212, as compactUsd); a value that rounds to zero has no sign. */
export function formatUsd(value: number, maximumFractionDigits = 2) {
  const text = formatNumber(Math.abs(value), {
    minimumFractionDigits: Math.min(2, maximumFractionDigits),
    maximumFractionDigits,
  });
  return `${value < 0 && /[1-9]/.test(text) ? "−" : ""}$${text}`;
}

// Compact scale suffixes attached to the number: "311.5K", "6.89M", "1.2B".
export function compactNumber(value: number, maxDigits = 2) {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const [divisor, suffix] =
    abs >= 1e9
      ? ([1e9, "B"] as const)
      : abs >= 1e6
        ? ([1e6, "M"] as const)
        : abs >= 1e3
          ? ([1e3, "K"] as const)
          : ([1, ""] as const);
  const scaled = value / divisor;
  // Three integer digits leave room for one decimal: "311.5K", "6.89M".
  const digits = Math.min(maxDigits, suffix && Math.abs(scaled) >= 100 ? 1 : 2);
  const text = formatNumber(scaled, { maximumFractionDigits: digits });
  return `${text}${suffix}`;
}
export function compactUsd(value?: number) {
  return value === undefined || !Number.isFinite(value)
    ? "—"
    : `${value < 0 ? "−" : ""}$${compactNumber(Math.abs(value))}`;
}
/** "25/12" of an ISO day ("2026-12-25"); "12/25" in English. */
export const dayAndMonth = (day: string) =>
  uiLocale() === "en-US"
    ? `${day.slice(5, 7)}/${day.slice(8, 10)}`
    : `${day.slice(8, 10)}/${day.slice(5, 7)}`;
/** Annualized/ratio percentages: one decimal, K/M/B suffixes when large. */
export function compactPercent(value?: number, signed = false) {
  if (value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const text =
    abs >= 1000
      ? compactNumber(abs)
      : formatNumber(abs, { maximumFractionDigits: abs >= 100 ? 0 : 1 });
  // What rounds to zero has no side: "0%", never "−0%".
  if (text === "0") return "0%";
  const sign = value < 0 ? "−" : signed && value > 0 ? "+" : "";
  return `${sign}${text}%`;
}
/** Short elapsed time: "25 min", "3 h 12 min", "2 d 4 h". */
export function shortDuration(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 0)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}
