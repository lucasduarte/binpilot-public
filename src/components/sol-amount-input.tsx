"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { formatNumber } from "@/lib/display-format";

export const LAMPORTS_PER_SOL = 1_000_000_000;
/** "0.000362" for 362000 lamports: up to 9 decimals, no trailing zeros. */
export const lamportsToSol = (lamports: number) =>
  formatNumber(lamports / LAMPORTS_PER_SOL, {
    maximumFractionDigits: 9,
    useGrouping: false,
  });

/** SOL text input backed by an integer lamport value (what is stored). */
export function SolAmountInput({
  lamports,
  onChange,
  minLamports = 0,
  maxLamports,
  ariaLabel,
}: {
  lamports: number;
  onChange: (lamports: number) => void;
  minLamports?: number;
  maxLamports?: number;
  ariaLabel?: string;
}) {
  const [text, setText] = useState(lamportsToSol(lamports));
  // Follow outside changes (saved settings loaded) without fighting typing.
  useEffect(() => {
    const typed = Math.round(Number(text) * LAMPORTS_PER_SOL);
    if (typed !== lamports) setText(lamportsToSol(lamports));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lamports]);
  return (
    <span className="sol-amount-input">
      <input
        inputMode="decimal"
        aria-label={uiText(ariaLabel)}
        value={text}
        onChange={(e) => {
          const next = e.target.value.replace(",", ".");
          setText(next);
          const value = Number(next);
          // Partial input ("0.", "0.0") is passed as typed; the range is
          // applied when leaving the field, so typing is never overwritten.
          if (next.trim() === "" || !Number.isFinite(value) || value < 0)
            return;
          onChange(Math.round(value * LAMPORTS_PER_SOL));
        }}
        onBlur={() => {
          let clamped = Math.max(minLamports, lamports);
          if (maxLamports !== undefined)
            clamped = Math.min(maxLamports, clamped);
          if (clamped !== lamports) onChange(clamped);
          setText(lamportsToSol(clamped));
        }}
      />
      <span aria-hidden="true">{uiText("SOL")}</span>
    </span>
  );
}
