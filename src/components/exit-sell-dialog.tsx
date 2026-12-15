"use client";
import { uiText } from "@/lib/i18n";
import { CurrencyCircleDollar, X } from "@phosphor-icons/react";
import {
  EXIT_SELL_MAX_DRIFT_PERCENT,
  exitSellLockedWarning,
  exitSellDetailLines,
  exitSellSteps,
  type ExitSellPreview,
} from "@/lib/exit-and-sell-model";
import { Modal } from "./modal";

/** Where the dialog of "Fechar e vender" is: reading the position and
 * quoting the sale (nothing is sent), the preview to confirm, or why there
 * is no preview (the engine's refusal, in the words it gave). */
export type ExitSellDialogState =
  | { phase: "loading" }
  | { phase: "ready"; preview: ExitSellPreview }
  | { phase: "error"; message: string };

/** The confirmation of "Fechar e vender" (Auto Grid): the three
 * things that happen, in order, what returns in SOL and the limits of the
 * sale, and a button that only runs what this preview shows. The confirm is
 * disabled while it runs, and the dialog cannot be closed under it. */
export function ExitSellDialog({
  name,
  state,
  busy,
  hidden,
  failure,
  onConfirm,
  onRetry,
  onClose,
}: {
  name: string;
  state: ExitSellDialogState;
  /** The confirmed closing is running. */
  busy: boolean;
  /** The panel's hidden-values mode: percentages, no amounts. */
  hidden: boolean;
  /** Why the confirmed closing was refused, when it was. */
  failure?: string;
  onConfirm: (preview: ExitSellPreview) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const preview = state.phase === "ready" ? state.preview : undefined;
  const lines = preview
    ? exitSellDetailLines(preview, { hideAmounts: hidden })
    : [];
  return (
    <Modal
      className="rebalance-now-dialog exit-sell-dialog"
      labelledBy="exit-sell-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {name}
            {preview ? uiText(` · ${preview.symbolX}`) : ""}
          </span>
          <h2 id="exit-sell-title">
            <CurrencyCircleDollar size={25} aria-hidden="true" />{" "}
            {uiText("Fechar e vender")}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          disabled={busy}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      {state.phase === "loading" && (
        <p className="muted" role="status">
          {uiText(
            "Lendo a posição e cotando a venda no preço de agora. Nada é enviado nem assinado nesta etapa.",
          )}
        </p>
      )}
      {state.phase === "error" && (
        <p className="error-banner" role="alert">
          {uiText(state.message)}
        </p>
      )}
      {preview && (
        <>
          <p className="muted">
            {uiText("Esta é a saída explícita do")} {name}{" "}
            {uiText(
              "com venda: o token é vendido aqui, só por este botão. Nada foi enviado ainda; o preço é conferido de novo antes (se andar mais de",
            )}{" "}
            {uiText(EXIT_SELL_MAX_DRIFT_PERCENT)}
            {uiText("% ou a pool mudar, nada sai e você vê a prévia de novo).")}
          </p>
          <ol className="rebalance-now-lines exit-sell-steps">
            {exitSellSteps(preview).map((line) => (
              <li key={line}>{uiText(line)}</li>
            ))}
          </ol>
          {preview.lockedByOther && (
            <p className="muted">{uiText(exitSellLockedWarning(preview))}</p>
          )}
          <ul className="rebalance-now-lines">
            {lines.map((line) => (
              <li key={line}>{uiText(line)}</li>
            ))}
          </ul>
        </>
      )}
      {failure && (
        <p className="error-banner" role="alert">
          {uiText(failure)}
        </p>
      )}
      <div className="rebalance-now-actions">
        <button
          type="button"
          className="button small"
          data-autofocus
          disabled={busy}
          onClick={onClose}
        >
          {uiText("Cancelar")}
        </button>
        {state.phase === "error" || failure ? (
          <button
            type="button"
            className="button small action-violet"
            disabled={busy}
            onClick={onRetry}
          >
            {uiText("Ver a prévia de novo")}
          </button>
        ) : (
          <button
            type="button"
            className="button small danger"
            disabled={busy || !preview}
            onClick={() => preview && onConfirm(preview)}
          >
            {busy
              ? uiText("Fechando…")
              : preview?.tokenSold === false
                ? uiText("Encerrar sem vender")
                : uiText("Fechar e vender")}
          </button>
        )}
      </div>
    </Modal>
  );
}
