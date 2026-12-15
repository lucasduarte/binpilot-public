"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { FloppyDisk } from "@phosphor-icons/react";
import {
  ENTRY_TPSL_NOTE,
  entryAmountText,
  entryLine,
  typedEntry,
  type EntrySuggestion,
  entryFieldText,
} from "@/lib/position-entry";
import type { EntryCurrency, Position } from "@/lib/types";
import { useDrawerEditing } from "./position-drawer";

export type EntryChange = { amount: string; currency: EntryCurrency } | null;

/** "Entrada" of one position (position-entry.ts): the money the owner says
 * he really put in. Closed, it says what is set; opened, it edits it (US$ or
 * SOL), offers the bot's suggestion when there is one, and clears it. The
 * PnL of every screen then counts from it; TP/SL keeps the calculated base. */
export function PositionEntryControl({
  position,
  busy,
  disabled,
  hidden,
  onSave,
  loadSuggestion,
}: {
  position: Pick<Position, "address" | "entry" | "quote">;
  busy: boolean;
  disabled?: boolean;
  hidden?: boolean;
  onSave: (change: EntryChange) => void;
  loadSuggestion: () => Promise<EntrySuggestion | undefined>;
}) {
  const entry = position.entry;
  const savedText = entry ? entryFieldText(entry.amount) : "";
  const savedCurrency: EntryCurrency = entry?.currency ?? "usd";
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(savedText);
  const [currency, setCurrency] = useState<EntryCurrency>(savedCurrency);
  const [suggestion, setSuggestion] = useState<EntrySuggestion>();
  useEffect(() => setText(savedText), [savedText]);
  useEffect(() => setCurrency(savedCurrency), [savedCurrency]);
  useDrawerEditing(text !== savedText || currency !== savedCurrency);
  useEffect(() => {
    if (!open) return;
    let live = true;
    loadSuggestion().then(
      (value) => live && setSuggestion(value),
      () => live && setSuggestion(undefined),
    );
    return () => {
      live = false;
    };
    // One read per opening of this position's control.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, position.address]);
  // Parsed here; the API takes only the canonical amount (typedEntry).
  const read = typedEntry(text, currency);
  const amount = read && "amount" in read ? read.amount : undefined;
  const unchanged =
    !!entry &&
    amount !== undefined &&
    Number(amount) === entry.amount &&
    currency === entry.currency;
  const veil = (s: string) => (hidden ? "••••••" : s);
  return (
    <details
      className="position-automation-options position-entry-control"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {uiText("Entrada")}{" "}
        <span>
          {entry
            ? uiText(veil(entryAmountText(entry.amount, entry.currency)))
            : uiText("definir")}
        </span>
      </summary>
      {entry && <small role="status">{uiText(veil(entryLine(entry)))}</small>}
      <small>
        {uiText(
          "Informe quanto você colocou de verdade (ex.: o que tinha antes de comprar o token). O PnL passa a ser Valor agora − Entrada.",
        )}{" "}
        {uiText(ENTRY_TPSL_NOTE)}
      </small>
      {suggestion && (
        <div className="range-follow-actions">
          <small>
            {uiText("Sugestão:")}{" "}
            {uiText(veil(entryAmountText(Number(suggestion.amount), "usd")))} (
            {uiText(veil(suggestion.text))})
          </small>
          <button
            type="button"
            className="button small"
            disabled={busy || disabled}
            onClick={() => {
              setText(entryFieldText(suggestion.amount));
              setCurrency("usd");
            }}
          >
            {uiText("Usar sugestão")}
          </button>
        </div>
      )}
      <div className="range-follow-actions">
        <label>
          {uiText("Valor")}
          <input
            // Privacy mode: the saved value is not shown in the field either.
            type={hidden ? "password" : "text"}
            inputMode="decimal"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="2000"
            disabled={busy || disabled}
            aria-label={uiText("Entrada da posição")}
          />
        </label>
        <label>
          {uiText("Moeda")}
          <select
            value={currency}
            onChange={(event) =>
              setCurrency(event.target.value as EntryCurrency)
            }
            disabled={busy || disabled}
            aria-label={uiText("Moeda da entrada")}
          >
            <option value="usd">{uiText("US$")}</option>
            <option value="sol">{uiText("SOL")}</option>
          </select>
        </label>
        <button
          type="button"
          className="button small save-action"
          aria-busy={busy}
          disabled={busy || disabled || !amount || unchanged}
          onClick={() => amount && onSave({ amount, currency })}
        >
          <FloppyDisk size={16} aria-hidden="true" />{" "}
          {busy ? uiText("Aguarde…") : uiText("Salvar")}
        </button>
        {entry && (
          <button
            type="button"
            className="button small action-amber"
            disabled={busy || disabled}
            onClick={() => onSave(null)}
          >
            {uiText("Limpar")}
          </button>
        )}
      </div>
      {read && "error" in read && (
        <small className="field-error" role="alert">
          {uiText(read.error)}
        </small>
      )}
      {amount && (
        <small role="status">
          {uiText("Será salvo:")}{" "}
          {uiText(veil(entryAmountText(Number(amount), currency)))}
        </small>
      )}
    </details>
  );
}
