"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import {
  ArrowClockwise,
  ArrowSquareOut,
  CheckCircle,
  Clock,
  WarningCircle,
} from "@phosphor-icons/react";
import type { Operation } from "@/lib/types";
import { countOf } from "@/lib/plural";
import {
  executionFeedback,
  executionStepLabel,
  type ExecutionActivity,
} from "@/lib/execution-feedback";
import { operationErrorMessage, zapConvertedText } from "@/lib/operation-view";

export function ExecutionFeedback({
  operation,
  activity,
  updatedAt,
  connectionError,
}: {
  operation?: Operation | null;
  activity?: ExecutionActivity | null;
  updatedAt?: number;
  connectionError?: boolean;
}) {
  const view = executionFeedback(operation, activity?.phase);
  const [now, setNow] = useState(() => Date.now());
  const panel = useRef<HTMLElement>(null);
  const start =
    activity?.startedAt ||
    Date.parse(operation?.metrics?.startedAt || operation?.createdAt || "");
  useEffect(() => {
    if (!view.running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [view.running]);
  useEffect(() => {
    if (activity)
      panel.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [activity?.operationId, !!activity]);
  const elapsed = Number.isFinite(start)
    ? Math.max(0, Math.floor((now - start) / 1000))
    : 0;
  const time = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  return (
    <section
      ref={panel}
      className={`execution-live is-${view.tone}`}
      aria-label={uiText("Acompanhamento da transação")}
    >
      <div className="execution-live-heading">
        {view.running ? (
          <ArrowClockwise
            size={27}
            className="monitor-spinning"
            aria-hidden="true"
          />
        ) : view.tone === "success" ? (
          <CheckCircle size={27} aria-hidden="true" />
        ) : view.tone === "warning" ? (
          <WarningCircle size={27} aria-hidden="true" />
        ) : (
          <Clock size={27} aria-hidden="true" />
        )}
        <div role="status" aria-live="polite">
          <strong>{uiText(view.title)}</strong>
          <p>{uiText(view.detail)}</p>
        </div>
        {view.running && (
          <span
            className="execution-live-timer"
            aria-label={uiText("Tempo decorrido")}
          >
            <Clock size={15} />
            {uiText(time)}
          </span>
        )}
      </div>
      {view.total > 0 ? (
        <>
          <div className="execution-live-count">
            <span>
              {uiText(
                `${view.done} de ${countOf(
                  view.total,
                  "transação confirmada",
                  "transações confirmadas",
                )}`,
              )}
            </span>
            <small>
              {operation?.network === "devnet"
                ? uiText("Devnet")
                : uiText("Mainnet")}
            </small>
          </div>
          <progress
            max={view.total}
            value={view.done}
            aria-label={uiText("Transações confirmadas")}
          />
        </>
      ) : (
        <div
          className="execution-live-indeterminate"
          role="progressbar"
          aria-label={uiText("Preparando transação")}
        />
      )}
      {!!operation?.steps.length && (
        <ol className="execution-live-steps">
          {operation.steps.map((step, index) => (
            <li
              key={`${operation.id}:${index}`}
              className={step.status === "confirmed" ? "is-confirmed" : ""}
            >
              <span className="execution-live-number">
                {step.status === "confirmed" ? (
                  <CheckCircle size={19} />
                ) : (
                  uiText(index + 1)
                )}
              </span>
              <div>
                <strong>{uiText(step.label)}</strong>
                <span>
                  {uiText(executionStepLabel(step, index, operation))}
                </span>
                {step.error && (
                  <p className="execution-live-error">
                    {uiText(
                      operationErrorMessage(step.error, operation.input.action),
                    )}
                  </p>
                )}
              </div>
              {step.signature && (
                <a
                  href={`https://solscan.io/tx/${step.signature}${operation.network === "devnet" ? "?cluster=devnet" : ""}`}
                  target="_blank"
                  rel="noreferrer"
                  title={uiText("Consultar assinatura no Solscan")}
                  aria-label={uiText(`Ver transação ${index + 1} no Solscan`)}
                >
                  <span>
                    {step.signature.slice(0, 5)}…{step.signature.slice(-5)}
                  </span>
                  <ArrowSquareOut size={17} />
                </a>
              )}
            </li>
          ))}
        </ol>
      )}
      {operation?.zapOut && (
        <p className="execution-live-note">
          {uiText(zapConvertedText(operation))} ·{" "}
          {uiText(operation.zapOut.message)}
        </p>
      )}
      {connectionError ? (
        <p className="execution-live-error" role="status">
          {uiText(
            "Sem atualização do servidor · reconectando. A transação não necessariamente falhou.",
          )}
        </p>
      ) : updatedAt ? (
        <p className="execution-live-note">
          {uiText("Atualizado")}{" "}
          {new Date(updatedAt).toLocaleTimeString(uiLocale())}
        </p>
      ) : null}
    </section>
  );
}
