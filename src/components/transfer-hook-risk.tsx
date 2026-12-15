"use client";
import { uiText } from "@/lib/i18n";
import { Warning, X } from "@phosphor-icons/react";
import {
  HOOK_RISK_SUMMARY,
  HOOK_RISK_TEXT,
  HOOK_RISK_TITLE,
} from "@/lib/transfer-hook-allowlist";
import { Modal } from "./modal";

/** The warning of a token whose issuer could switch on a transfer hook
 * (transfer-hook-allowlist.ts), as one block of plain lines. */
export function TransferHookRiskText({ symbols }: { symbols: string[] }) {
  return (
    <>
      <p>
        <strong>{uiText(symbols.join(", "))}</strong>
      </p>
      {HOOK_RISK_TEXT.map((line) => (
        <p key={line}>{uiText(line)}</p>
      ))}
    </>
  );
}

/** Deposit review: the warning stays on the page (amber), with the button
 * that reads it again until the owner acknowledged it. Never sends. */
export function TransferHookRiskNotice({
  symbols,
  acknowledged,
  onRead,
}: {
  symbols: string[];
  acknowledged: boolean;
  onRead: () => void;
}) {
  if (!symbols.length) return null;
  return (
    <div className="notice amber" role="alert">
      <Warning size={20} aria-hidden="true" />
      <span>
        {uiText(
          `${HOOK_RISK_TITLE} · ${symbols.join(", ")}: ${HOOK_RISK_SUMMARY}.`,
        )}
      </span>
      <button type="button" onClick={onRead}>
        {acknowledged ? uiText("Ler de novo") : uiText("Ler o aviso")}
      </button>
    </div>
  );
}

/** The acknowledgement before a deposit is sent: "Entendi o risco" is the
 * only way to enable "Revisar". It is kept for this review only. */
export function TransferHookRiskDialog({
  symbols,
  onAccept,
  onClose,
}: {
  symbols: string[];
  onAccept: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      className="rebalance-now-dialog"
      backdropClassName="hook-risk-backdrop"
      labelledBy="transfer-hook-risk-title"
      onClose={onClose}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{uiText("Antes de enviar")}</span>
          <h2 id="transfer-hook-risk-title">
            <Warning size={25} aria-hidden="true" /> {uiText(HOOK_RISK_TITLE)}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      <TransferHookRiskText symbols={symbols} />
      <div className="rebalance-now-actions">
        <button
          type="button"
          className="button small"
          data-autofocus
          onClick={onClose}
        >
          {uiText("Cancelar")}
        </button>
        <button
          type="button"
          className="button small action-violet"
          onClick={onAccept}
        >
          {uiText("Entendi o risco")}
        </button>
      </div>
    </Modal>
  );
}
