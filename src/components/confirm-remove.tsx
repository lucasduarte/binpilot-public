"use client";

import { uiText } from "@/lib/i18n";
/** What removing a saved wallet asks first: a smart one leaves both lists
 * (Smart and Salvas), the others only Salvas. */
export const removeWalletText = (label: string, smart: boolean) =>
  smart
    ? `Remover ${label}? Ela sai de Salvas e de Smart.`
    : `Remover ${label} de Salvas?`;

/** The question in place of the wallet's row ("Sim, remover" / "Voltar"),
 * the answer that keeps it focused first. Nothing is removed before "Sim". */
export function ConfirmRemove({
  text,
  busy,
  onConfirm,
  onCancel,
}: {
  text: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="confirm-remove" role="group" aria-label={uiText(text)}>
      <span>{uiText(text)}</span>
      <button
        type="button"
        className="button small danger"
        disabled={busy}
        onClick={onConfirm}
      >
        {uiText("Sim, remover")}
      </button>
      <button
        type="button"
        className="button small"
        disabled={busy}
        autoFocus
        onClick={onCancel}
      >
        {uiText("Voltar")}
      </button>
    </div>
  );
}
