"use client";
import { uiText } from "@/lib/i18n";
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GridFour, X } from "@phosphor-icons/react";
import {
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  autoGridStrategy,
} from "@/lib/auto-grid-policy";
import {
  autoGridActivationChoiceProblem,
  autoGridActivationFirstMove,
  autoGridActivationLines,
  autoGridActivationSettings,
  type AutoGridActivationDraft,
  type AutoGridActivationExpected,
  type AutoGridActivationPreview,
} from "@/lib/auto-grid-activation";
import type { Position } from "@/lib/types";
import { AutoGridRuleFields } from "./auto-grid-opening";
import { Modal } from "./modal";

/** Where the dialog of "Ativar Auto Grid" is: the engine reading the position
 * (nothing is stored or sent), its preview with the choice, or why there is
 * no preview (in the engine's words). */
export type AutoGridActivationState =
  | { phase: "loading" }
  | { phase: "ready"; preview: AutoGridActivationPreview }
  | { phase: "error"; message: string };

/** The dialog goes to the end of <body>: the page behind it is inert while
 * it is open, and the card sits inside that page. */
const inBody = (node: ReactNode) =>
  typeof document === "undefined" ? node : createPortal(node, document.body);

/** "Ativar Auto Grid" of a position that has none, where its automations
 * are (card and drawer): the button, or the reason it cannot be one shown
 * in its place (autoGridActivationBlocked). The button opens the preview;
 * only the dialog's "Ativar" asks the engine to switch it on, with the range
 * the preview showed. */
export function AutoGridActivation({
  position,
  blocked,
  busy,
  onPreview,
  onActivate,
}: {
  position: Position;
  /** Why this position cannot become an Auto Grid (said instead). */
  blocked?: string;
  busy: boolean;
  /** The engine's preview with the defaults of the range (a read only). */
  onPreview: () => Promise<AutoGridActivationPreview>;
  /** "Ativar" confirmed, with what the preview showed for this choice (its
   * range, the side of the price, the first move, its time: the engine
   * refuses it when the price changed it): the refusal's text, or nothing
   * when it went on. */
  onActivate: (
    choice: AutoGridActivationDraft,
    expected: AutoGridActivationExpected,
  ) => Promise<string | undefined>;
}) {
  const [dialog, setDialog] = useState<AutoGridActivationState | null>(null);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  // Drops a preview that arrives after the dialog was closed or reopened.
  const attempt = useRef(0);
  async function open() {
    const mine = ++attempt.current;
    setRefused(undefined);
    setDialog({ phase: "loading" });
    try {
      const preview = await onPreview();
      if (attempt.current === mine) setDialog({ phase: "ready", preview });
    } catch (e) {
      if (attempt.current === mine)
        setDialog({
          phase: "error",
          message:
            e instanceof Error
              ? e.message
              : "Não foi possível ler a posição para a prévia do Auto Grid.",
        });
    }
  }
  function close() {
    attempt.current++;
    setDialog(null);
    setRefused(undefined);
  }
  async function confirm(
    preview: AutoGridActivationPreview,
    choice: AutoGridActivationDraft,
  ) {
    if (sending) return;
    setSending(true);
    setRefused(undefined);
    try {
      const error = await onActivate(choice, {
        minBin: preview.minBin,
        maxBin: preview.maxBin,
        side: preview.side,
        // For the choice as edited (the rebuild % decides it above the top).
        firstMove: autoGridActivationFirstMove(preview, choice),
        at: preview.at,
      });
      if (error) setRefused(error);
      else close();
    } finally {
      setSending(false);
    }
  }
  return (
    <div className="auto-grid-activation">
      <button
        type="button"
        className="button small action-violet"
        disabled={busy || !!blocked}
        title={uiText(
          blocked ??
            "Liga o Auto Grid nesta posição como ela está: mostra tudo antes, e ativar não envia nenhuma transação.",
        )}
        onClick={() => void open()}
      >
        <GridFour size={16} aria-hidden="true" /> {uiText("Ativar Auto Grid")}
      </button>
      {blocked && (
        <small className="follow-limits-summary" role="note">
          {uiText(blocked)}
        </small>
      )}
      {dialog &&
        inBody(
          <AutoGridActivationDialog
            name={position.pool.name}
            state={dialog}
            busy={sending}
            failure={refused}
            onConfirm={(preview, choice) => void confirm(preview, choice)}
            onRetry={() => void open()}
            onClose={close}
          />,
        )}
    </div>
  );
}

/** The preview of "Ativar Auto Grid": the range kept (its width and bins),
 * the opening's fields for the trigger and the rebuild, the histerese, what
 * the first look does where the price is, and the refusal when there is one.
 * Nothing in it is an amount of the wallet (the hidden-values mode has
 * nothing to veil). The lines follow the choice as it is edited; "Ativar" is disabled under a
 * refusal and while the request runs (and the dialog cannot be closed then). */
export function AutoGridActivationDialog({
  name,
  state,
  busy,
  failure,
  onConfirm,
  onRetry,
  onClose,
}: {
  name: string;
  state: AutoGridActivationState;
  busy: boolean;
  failure?: string;
  onConfirm: (
    preview: AutoGridActivationPreview,
    choice: AutoGridActivationDraft,
  ) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const preview = state.phase === "ready" ? state.preview : undefined;
  // The owner's choice, from the preview's (the defaults of the range).
  const [edited, setEdited] = useState<AutoGridActivationDraft>();
  const choice = edited ?? preview?.choice;
  const width = preview?.widthPercent;
  const problem =
    preview && choice && width !== undefined
      ? autoGridActivationChoiceProblem(choice, width, preview.binStep)
      : undefined;
  const refusal = problem ?? preview?.refusal;
  const lines =
    preview && choice && width !== undefined
      ? autoGridActivationLines(
          preview,
          choice,
          preview.priorityFeeLamports,
          preview.tipLamports,
        )
      : [];
  const hysteresisValid =
    !!choice &&
    Number.isSafeInteger(choice.hysteresisBins) &&
    choice.hysteresisBins >= 0 &&
    choice.hysteresisBins <= AUTO_GRID_HYSTERESIS_MAX_BINS;
  return (
    <Modal
      className="rebalance-now-dialog auto-grid-activation-dialog"
      labelledBy="auto-grid-activation-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{name}</span>
          <h2 id="auto-grid-activation-title">
            <GridFour size={25} aria-hidden="true" />{" "}
            {uiText("Ativar Auto Grid")}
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
          {uiText("Lendo a posição. Nada é enviado nem assinado nesta etapa.")}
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
              "O Auto Grid passa a cuidar desta posição como ela está: mesma faixa, mesmo endereço. Ativar não envia nenhuma transação; o primeiro movimento é dele, pelas regras abaixo.",
            )}
          </p>
          {choice && width !== undefined && (
            <div className="form-grid auto-grid-fields">
              <AutoGridRuleFields
                value={autoGridActivationSettings(choice, width)}
                onChange={(patch) =>
                  setEdited({
                    ...choice,
                    ...(patch.triggerPercent !== undefined
                      ? { triggerPercent: patch.triggerPercent }
                      : {}),
                    ...(patch.rebuildAbovePercent !== undefined
                      ? { rebuildAbovePercent: patch.rebuildAbovePercent }
                      : {}),
                    ...(patch.rebuildAboveMinutes !== undefined
                      ? { rebuildAboveMinutes: patch.rebuildAboveMinutes }
                      : {}),
                    ...("shape" in patch
                      ? { shape: autoGridStrategy(patch) }
                      : {}),
                  })
                }
                binStep={preview.binStep}
                disabled={busy}
                priorityFeeLamports={preview.priorityFeeLamports}
                tipLamports={preview.tipLamports ?? null}
              />
              <label className="field-label">
                {uiText("Histerese (bins)")}
                <input
                  type="number"
                  min={0}
                  max={AUTO_GRID_HYSTERESIS_MAX_BINS}
                  step={1}
                  aria-invalid={!hysteresisValid}
                  value={choice.hysteresisBins}
                  disabled={busy}
                  onChange={(e) =>
                    setEdited({
                      ...choice,
                      hysteresisBins: Number(e.target.value),
                    })
                  }
                />
                <small>{uiText("0 desliga")}</small>
              </label>
            </div>
          )}
          {lines.length > 0 && (
            <ul className="rebalance-now-lines">
              {lines.map((line) => (
                <li key={line.text}>{uiText(line.text)}</li>
              ))}
            </ul>
          )}
          {refusal && (
            <p className="error-banner" role="alert">
              {uiText(refusal)}
            </p>
          )}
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
            disabled={busy || !preview || !choice || !!refusal}
            onClick={() => preview && choice && onConfirm(preview, choice)}
          >
            {busy ? uiText("Ativando…") : uiText("Ativar")}
          </button>
        )}
      </div>
    </Modal>
  );
}
