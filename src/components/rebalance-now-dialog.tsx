"use client";
import { uiText } from "@/lib/i18n";
import { ArrowsClockwise, X } from "@phosphor-icons/react";
import {
  rebalanceNowMaxDriftBins,
  rebalancePreviewLines,
  type RebalancePreview,
} from "@/lib/rebalance-now";
import { BeforeAfterChart } from "./before-after-chart";
import { Modal } from "./modal";

/** Where the dialog of "Rebalancear agora" is: reading the position and
 * simulating (nothing is sent), the preview to confirm, or why there is no
 * preview (the engine's refusal, in the words it gave). */
export type RebalanceDialogState =
  | { phase: "loading" }
  | { phase: "ready"; preview: RebalancePreview }
  | { phase: "error"; message: string };

/** The confirmation of "Rebalancear agora" (Auto Grid): what the
 * rebalance changes, computed from the bins the engine just read, and a
 * button that only sends what this preview shows. The confirm is disabled
 * while the request runs, and the dialog cannot be closed under it. */
export function RebalanceNowDialog({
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
  state: RebalanceDialogState;
  /** The confirmed request is being sent. */
  busy: boolean;
  /** The panel's hidden-values mode: percentages, no amounts. */
  hidden: boolean;
  /** Why the confirmed request was refused, when it was. */
  failure?: string;
  onConfirm: (preview: RebalancePreview) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const preview = state.phase === "ready" ? state.preview : undefined;
  return (
    <Modal
      className="rebalance-now-dialog"
      labelledBy="rebalance-now-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {name}
            {preview ? uiText(` · ${preview.symbolX}`) : ""}
          </span>
          <h2 id="rebalance-now-title">
            <ArrowsClockwise size={25} aria-hidden="true" />{" "}
            {uiText("Rebalancear agora")}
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
            "Lendo a posição e simulando o rebalanceamento no preço de agora. Nada é enviado nem assinado nesta etapa.",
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
            {uiText(
              "Confira o que muda. Nada foi enviado: só o botão abaixo envia, e o preço é conferido de novo antes (se andar mais de",
            )}{" "}
            {uiText(rebalanceNowMaxDriftBins(preview.binStep))}{" "}
            {rebalanceNowMaxDriftBins(preview.binStep) === 1
              ? uiText("bin")
              : uiText("bins")}{" "}
            {uiText(
              "desde esta prévia, nada sai e você vê a prévia de novo). Um pedido vale um envio: se a rede recusar porque o preço andou, nada é repetido sozinho.",
            )}
          </p>
          {preview.drawing && (
            <BeforeAfterChart
              drawing={preview.drawing}
              quote={preview.quote ?? "SOL"}
              token={preview.symbolX}
              before="Agora"
              after="Depois"
              label={`A liquidez de cada bin agora e depois do rebalanceamento, do preço mais baixo ao mais alto. ${preview.symbolX} e ${preview.quote ?? "SOL"}.`}
            />
          )}
          <ul className="rebalance-now-lines">
            {rebalancePreviewLines(preview, { hideAmounts: hidden }).map(
              (line) => (
                <li key={line}>{uiText(line)}</li>
              ),
            )}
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
            className="button small action-violet"
            disabled={busy || !preview}
            onClick={() => preview && onConfirm(preview)}
          >
            {busy ? uiText("Enviando…") : uiText("Rebalancear")}
          </button>
        )}
      </div>
    </Modal>
  );
}
