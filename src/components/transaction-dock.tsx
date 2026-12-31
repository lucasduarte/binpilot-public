"use client";
import { ageSpan } from "@/lib/data-age";
import { useNow } from "./use-now";
import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";

import { CompactOperationTiming } from "./compact-operation-timing";
import { useCallback, useState, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowSquareOut,
  CaretDown,
  CaretUp,
  CheckCircle,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { useExclusivePanel } from "./floating-monitors";
import type { Operation, TokenTransferTax } from "@/lib/types";
import { reshapeBlocksSeparate } from "@/lib/reshape-episode-view";
import {
  executionFeedback,
  executionStepLabel,
  type ExecutionActivity,
} from "@/lib/execution-feedback";
import { operationErrorMessage, zapConvertedText } from "@/lib/operation-view";
import { isComputeLimitError } from "@/lib/compute-limit";
import {
  isSlippageFailure,
  slippageRetryBlockReason,
  MAX_RETRY_SLIPPAGE_BPS,
} from "@/lib/slippage-retry-policy";

import {
  veiledNoticeLabel,
  type TransactionNotice,
} from "@/lib/transaction-notices";
export type { TransactionNotice } from "@/lib/transaction-notices";

/** " · há 3 min", from the first whole minute on (no ticking seconds). */
function ElapsedSince({ at }: { at: number }) {
  const now = useNow();
  return now - at >= 60_000 ? (
    <span>{uiText(` · há ${ageSpan(now - at)}`)}</span>
  ) : null;
}

export function TransactionDockCard({
  notice,
  operation,
  activity,
  connectionError,
  silentSince,
  onDetails,
  onDismiss,
  onRetrySlippage,
  onRetryBuild,
  onRetryBlocks,
  reshapeTokens,
  retryDisabled,
  compact = false,
  hidden = false,
}: {
  compact?: boolean;
  /** Privacy mode: the amounts in the label are veiled. */
  hidden?: boolean;
  notice: TransactionNotice;
  operation?: Operation;
  activity?: ExecutionActivity | null;
  connectionError?: boolean;
  /** Since when nobody answers about this operation (ms). */
  silentSince?: number;
  onDetails: () => void;
  onDismiss: () => void;
  onRetrySlippage?: (bps: number) => void;
  onRetryBuild?: () => void;
  /** Rebuild a full-range reshape in block mode (explicit user choice). */
  onRetryBlocks?: () => void;
  /** The pair of the reshape's position (pool.x, pool.y): block mode is one
   * ramp only when neither carries a transfer fee setting
   * (reshapeBlocksSeparate). Absent (the position not in the list): not
   * confirmed, as the panel's selector reads it. */
  reshapeTokens?: readonly {
    transferTax?: Pick<TokenTransferTax, "status">;
  }[];
  retryDisabled?: boolean;
}) {
  const [slippageChoice, setSlippageChoice] = useState<number>();
  const view = executionFeedback(operation, activity?.phase);
  const running = view.running;
  const tone = notice.error && !running ? "warning" : view.tone;
  const stepIndex =
    operation?.steps.findIndex((s) => s.status !== "confirmed") ?? -1;
  const step = operation?.steps[stepIndex];
  const signedStep = step?.signature
    ? step
    : operation?.steps.filter((s) => s.signature).at(-1);
  const message = notice.error || step?.error;
  const slippageFailure = operation && isSlippageFailure(operation, message);
  const retryReason = operation && slippageRetryBlockReason(operation);
  const currentSlippage = operation?.input.slippageBps || 0;
  const reshapeRefresh = operation?.input.action === "reshape";
  const nextSlippage = Math.min(
    MAX_RETRY_SLIPPAGE_BPS,
    slippageChoice && slippageChoice > currentSlippage
      ? slippageChoice
      : currentSlippage + 50,
  );
  const percent = (bps: number) =>
    `${formatNumber(bps / 100, { maximumFractionDigits: 2 })}%`;
  // A settled, verified operation folds to a single line with its links.
  const folded = compact && !running && tone === "success" && !message;
  const label = hidden ? veiledNoticeLabel(notice.label) : notice.label;
  return (
    <section
      className={`transaction-dock-card is-${tone}${folded ? " is-folded" : ""}`}
      aria-label={uiText(`Transação: ${label}`)}
    >
      <header>
        {running ? (
          <ArrowClockwise className="monitor-spinning" size={21} />
        ) : tone === "success" ? (
          <CheckCircle size={21} />
        ) : (
          <WarningCircle size={21} />
        )}
        <div>
          <strong role="status">
            {notice.error && !running
              ? uiText("Não foi possível executar")
              : uiText(view.title)}
          </strong>
          <span className="transaction-dock-label" title={uiText(label)}>
            {uiText(label)}
          </span>
        </div>
        {!running && (
          <button
            type="button"
            className="icon-button"
            aria-label={uiText("Fechar acompanhamento")}
            onClick={onDismiss}
          >
            <X size={17} />
          </button>
        )}
      </header>
      {folded ? null : view.total > 0 ? (
        <>
          <div className="transaction-dock-count">
            {uiText(view.done)}/{view.total} {uiText("confirmadas")}
            {running && operation && (
              <ElapsedSince at={Date.parse(operation.createdAt)} />
            )}
          </div>
          <progress
            aria-label={uiText("Transações confirmadas")}
            value={view.done}
            max={view.total}
          />
        </>
      ) : running ? (
        <div
          className="execution-live-indeterminate"
          role="progressbar"
          aria-label={uiText("Preparando transação")}
        />
      ) : null}
      {!folded && (!notice.error || running) && (
        <p className="transaction-dock-detail" role="status">
          {!activity && step && operation
            ? uiText(executionStepLabel(step, stepIndex, operation))
            : uiText(view.detail)}
        </p>
      )}
      {!folded && operation?.zapOut && (
        <p className="transaction-dock-detail">
          {uiText(zapConvertedText(operation))}
        </p>
      )}
      {message && (
        <p className="transaction-dock-error" role="alert">
          {uiText(
            operationErrorMessage(
              message,
              operation?.input.action ?? notice.retryInput?.action,
            ),
          )}
        </p>
      )}
      {connectionError || (running && silentSince !== undefined) ? (
        <p className="transaction-dock-detail" role="status">
          {uiText(
            "Reconectando ao servidor. A transação pode continuar na rede.",
          )}
          {silentSince !== undefined && <ElapsedSince at={silentSince} />}
        </p>
      ) : null}
      {slippageFailure && !running && onRetrySlippage && (
        <div className="transaction-dock-slippage">
          {!reshapeRefresh && (
            <label>
              {uiText("Slippage:")} {percent(currentSlippage)} →{" "}
              {percent(nextSlippage)}
              {!retryReason && (
                <input
                  type="range"
                  aria-label={uiText("Nova slippage")}
                  min={currentSlippage + 1}
                  max={MAX_RETRY_SLIPPAGE_BPS}
                  step={1}
                  value={nextSlippage}
                  disabled={retryDisabled}
                  onChange={(event) =>
                    setSlippageChoice(Number(event.target.value))
                  }
                />
              )}
            </label>
          )}
          {retryReason ? (
            <p>{uiText(retryReason)}</p>
          ) : (
            <>
              {!reshapeRefresh && (
                <div className="transaction-dock-slippage-options">
                  {[50, 100, 200, 300, 500]
                    .filter((bps) => bps > currentSlippage)
                    .map((bps) => (
                      <button
                        type="button"
                        key={bps}
                        aria-pressed={nextSlippage === bps}
                        disabled={retryDisabled}
                        onClick={() => setSlippageChoice(bps)}
                      >
                        {percent(bps)}
                      </button>
                    ))}
                </div>
              )}
              {!reshapeRefresh && (
                <p>
                  {uiText("Maior tolerância permite executar com preço pior.")}
                </p>
              )}
              <button
                type="button"
                className="primary"
                disabled={retryDisabled || !operation?.reviewHash}
                onClick={() =>
                  onRetrySlippage(
                    reshapeRefresh ? currentSlippage : nextSlippage,
                  )
                }
              >
                {reshapeRefresh
                  ? uiText("Recalcular e reenviar")
                  : uiText(`Aumentar para ${percent(nextSlippage)} e reenviar`)}
              </button>
            </>
          )}
        </div>
      )}
      {!operation &&
        !notice.operationId &&
        notice.retryInput?.action === "reshape" &&
        notice.retryInput.reshapeMode !== "blocks" &&
        notice.error &&
        isComputeLimitError(notice.error) &&
        !running &&
        onRetryBlocks && (
          // Recalculating the same full-range plan would hit the same limit.
          <div className="transaction-dock-slippage">
            <p>
              {reshapeBlocksSeparate(reshapeTokens ?? [{}])
                ? uiText(
                    "A faixa inteira não cabe em uma transação. Por blocos, com taxa de transferência num dos tokens (ou não confirmada), sai em blocos de até 35 bins, cada um com a sua rampa: o resultado difere da faixa inteira.",
                  )
                : uiText(
                    "A faixa inteira não cabe em uma transação. Por blocos, uma rampa só sai em várias transações, um bloco depois do outro.",
                  )}
            </p>
            <button
              type="button"
              className="primary"
              disabled={retryDisabled}
              onClick={onRetryBlocks}
            >
              {uiText("Redistribuir por blocos")}
            </button>
          </div>
        )}
      {!operation &&
        !notice.operationId &&
        notice.retryInput?.action === "reshape" &&
        notice.error &&
        !(
          notice.retryInput.reshapeMode !== "blocks" &&
          isComputeLimitError(notice.error) &&
          onRetryBlocks
        ) &&
        !running &&
        onRetryBuild && (
          <div className="transaction-dock-slippage">
            <button
              type="button"
              className="primary"
              disabled={retryDisabled}
              onClick={onRetryBuild}
            >
              {uiText("Recalcular e tentar novamente")}
            </button>
          </div>
        )}
      {operation && !folded && <CompactOperationTiming operation={operation} />}
      {operation && (
        <footer>
          <button type="button" className="text-button" onClick={onDetails}>
            {uiText("Ver detalhes")}
          </button>
          {signedStep?.signature && (
            <a
              href={`https://solscan.io/tx/${signedStep.signature}${operation.network === "devnet" ? "?cluster=devnet" : ""}`}
              target="_blank"
              rel="noreferrer"
            >
              {uiText("Ver na rede")} <ArrowSquareOut size={14} />
            </a>
          )}
        </footer>
      )}
    </section>
  );
}

export interface TransactionTrayItem {
  notice: TransactionNotice;
  operation?: Operation;
  activity?: ExecutionActivity | null;
}

/** Presentation-only summary of what the tray is tracking. */
export function transactionTraySummary(items: TransactionTrayItem[]) {
  let running = 0,
    attention = 0,
    settled = 0,
    done = 0,
    total = 0;
  const settledKeys: string[] = [];
  for (const { notice, operation, activity } of items) {
    const view = executionFeedback(operation, activity?.phase);
    const tone = notice.error && !view.running ? "warning" : view.tone;
    if (view.running) {
      running++;
      done += view.done;
      total += view.total;
    } else if (tone === "warning") attention++;
    else if (tone === "success") {
      settled++;
      settledKeys.push(notice.key);
    }
  }
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  const label = running
    ? plural(running, "operação em andamento", "operações em andamento")
    : attention
      ? plural(
          attention,
          "operação requer atenção",
          "operações requerem atenção",
        )
      : settled
        ? plural(settled, "operação concluída", "operações concluídas")
        : plural(items.length, "operação aguardando", "operações aguardando");
  const extra = [
    running && attention
      ? plural(attention, "requer atenção", "requerem atenção")
      : "",
    (running || attention) && settled
      ? plural(settled, "concluída", "concluídas")
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  // Phones show the count without the noun so the pill never truncates.
  const shortLabel = running
    ? `${running} em andamento`
    : attention
      ? plural(attention, "requer atenção", "requerem atenção")
      : settled
        ? plural(settled, "concluída", "concluídas")
        : `${items.length} aguardando`;
  const tone: "active" | "warning" | "success" = running
    ? "active"
    : attention
      ? "warning"
      : "success";
  return {
    label,
    shortLabel,
    extra,
    tone,
    running,
    attention,
    settled,
    settledKeys,
    done,
    total,
  };
}

/**
 * Collapsed by default to a single pill so it never covers the page; the
 * expanded panel scrolls internally and folds settled operations.
 */
export function TransactionTray({
  items,
  renderCard,
  onDismissSettled,
}: {
  items: TransactionTrayItem[];
  renderCard: (item: TransactionTrayItem, compact: boolean) => ReactNode;
  onDismissSettled: (keys: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useExclusivePanel("transactions", open, close);
  const summary = transactionTraySummary(items);
  const Icon =
    summary.tone === "active"
      ? ArrowClockwise
      : summary.tone === "warning"
        ? WarningCircle
        : CheckCircle;
  return (
    <aside
      className={`transaction-dock monitor-tray is-${summary.tone}${open ? " is-open" : ""}`}
      aria-label={uiText("Transações em acompanhamento")}
    >
      <button
        type="button"
        className="monitor-pill"
        aria-expanded={open}
        aria-controls={open ? "transaction-tray-panel" : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon
          size={16}
          className={summary.tone === "active" ? "monitor-spinning" : undefined}
          aria-hidden="true"
        />
        <span className="monitor-pill-text">
          <strong role="status">
            <span className="monitor-label-long">{uiText(summary.label)}</span>
            <span className="monitor-label-short" aria-hidden="true">
              {uiText(summary.shortLabel)}
            </span>
          </strong>
          {(summary.total > 0 || summary.extra) && (
            <small>
              {uiText(
                [
                  summary.total > 0
                    ? `${summary.done}/${summary.total} confirmadas`
                    : "",
                  summary.extra,
                ]
                  .filter(Boolean)
                  .join(" · "),
              )}
            </small>
          )}
        </span>
        {open ? (
          <CaretDown size={14} aria-hidden="true" />
        ) : (
          <CaretUp size={14} aria-hidden="true" />
        )}
        {summary.total > 0 && (
          <i
            className="monitor-pill-progress"
            style={{ width: `${(summary.done / summary.total) * 100}%` }}
            aria-hidden="true"
          />
        )}
      </button>
      {open && (
        <div
          className="monitor-panel"
          id="transaction-tray-panel"
          role="region"
          aria-label={uiText("Operações em acompanhamento")}
        >
          <header className="monitor-panel-head">
            <strong>{uiText("Operações")}</strong>
            <span className="count">{uiText(items.length)}</span>
            {summary.settled > 0 && (
              <button
                type="button"
                className="text-button"
                onClick={() => onDismissSettled(summary.settledKeys)}
              >
                {uiText("Limpar concluídas")}
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label={uiText("Recolher operações")}
              onClick={close}
            >
              <X size={16} />
            </button>
          </header>
          <div className="monitor-panel-body">
            {items.map((item) => (
              <div key={item.notice.key}>{uiText(renderCard(item, true))}</div>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
}
