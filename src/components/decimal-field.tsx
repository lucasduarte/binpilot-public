"use client";
import type { OpeningRangeMode } from "@/lib/headroom";
import { uiText } from "@/lib/i18n";
import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { decimalAmount } from "@/lib/decimal-input";
import { formatNumber } from "@/lib/display-format";

export type DecimalLimits = { min?: number; max?: number };

/** A typed decimal ("1,5" or "1.5"): empty is unset (`value` undefined),
 * anything else is a number within the limits or an inline message. */
export function decimalFieldValue(
  text: string,
  limits: DecimalLimits = {},
): { value?: number; error?: string } {
  if (!text.trim()) return {};
  let value: number;
  try {
    value = Number(decimalAmount(text));
  } catch {
    return { error: "Número inválido." };
  }
  const limit = (n: number) =>
    formatNumber(n, { maximumFractionDigits: 4, useGrouping: false });
  if (limits.min !== undefined && value < limits.min)
    return { error: `Mínimo ${limit(limits.min)}.` };
  if (limits.max !== undefined && value > limits.max)
    return { error: `Máximo ${limit(limits.max)}.` };
  return { value };
}

/** The range fields a mode uses hold numbers (a field the mode disables,
 * shown as 0, does not count): an invalid one (NaN) blocks the range. */
export const rangePercentsValid = (
  mode: OpeningRangeMode,
  lower: number,
  upper: number,
) =>
  (mode === "ask" || Number.isFinite(lower)) &&
  (mode === "bid" || Number.isFinite(upper));

const plain = (value: number) =>
  Number.isFinite(value)
    ? formatNumber(value, { maximumFractionDigits: 9, useGrouping: false })
    : "";

type InputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type" | "min" | "max"
>;

/** Decimal text input (inputMode decimal, comma or dot) with its inline
 * message; the caller keeps the text and parses it when using it. */
export function DecimalTextInput({
  value,
  onChange,
  min,
  max,
  ...input
}: {
  value: string;
  onChange: (text: string) => void;
} & DecimalLimits &
  InputProps) {
  const { error } = decimalFieldValue(value, { min, max });
  return (
    <>
      <input
        {...input}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {error && (
        <small className="field-error" role="alert">
          {uiText(error)}
        </small>
      )}
    </>
  );
}

/** Same input for a number: an empty field reports `fallback`, an invalid
 * one NaN (the caller blocks on it). Outside changes (chips, presets)
 * replace the text; the value it reported itself never does. */
export function DecimalField({
  value,
  fallback,
  onChange,
  min,
  max,
  ...input
}: {
  value: number;
  fallback: number;
  onChange: (value: number) => void;
} & DecimalLimits &
  InputProps) {
  const [text, setText] = useState(() => plain(value));
  const reported = useRef(value);
  const report = useRef(onChange);
  report.current = onChange;
  useEffect(() => {
    if (Object.is(value, reported.current)) return;
    reported.current = value;
    setText(plain(value));
  }, [value]);
  // An emptied field follows its default (shown as the placeholder).
  const empty = !text.trim();
  useEffect(() => {
    if (!empty || Object.is(reported.current, fallback)) return;
    reported.current = fallback;
    report.current(fallback);
  }, [empty, fallback]);
  return (
    <DecimalTextInput
      {...input}
      min={min}
      max={max}
      placeholder={uiText(input.placeholder ?? plain(fallback))}
      value={text}
      onChange={(next) => {
        setText(next);
        const parsed = decimalFieldValue(next, { min, max });
        const number = parsed.error ? NaN : (parsed.value ?? fallback);
        reported.current = number;
        onChange(number);
      }}
    />
  );
}
