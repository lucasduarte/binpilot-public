"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useRef, type ReactNode } from "react";
import { catchError, type ErrorInfo } from "next/error";
import { ArrowClockwise, Warning, X } from "@phosphor-icons/react";

type FallbackProps = {
  /** What could not be drawn, as the title says it ("esta posição"). */
  what: string;
  /** The position's pool and address: the block stays identifiable. */
  name?: string;
  address?: string;
  /** Where it sits: a card of the grid, the table's drawer, the wizard's
   * dialog (which also offers to close it), or a block inside a card. */
  variant?: "card" | "drawer" | "dialog" | "block";
  onClose?: () => void;
  /** The data the block draws (a position's last read): a new value tries
   * it again by itself, as "Tentar de novo" does. */
  resetKey?: string | number;
};

/** Tries the block again once its data changed since it failed (the next
 * read may have fixed what broke it). */
function ResetWhenChanged({
  value,
  reset,
}: {
  value: string | number;
  reset: () => void;
}) {
  const failedOn = useRef(value);
  useEffect(() => {
    if (failedOn.current !== value) reset();
  }, [value, reset]);
  return null;
}

/** What a block of the panel (a position card, a part of one, the table's
 * drawer, the opening wizard) shows when it throws while drawing, instead of
 * the whole page going blank with the exit controls of every other position:
 * what failed, which position it is, and a way to try again or reload. */
export function PanelErrorFallback(
  { what, name, address, variant = "card", onClose, resetKey }: FallbackProps,
  { error, reset }: Pick<ErrorInfo, "error" | "reset">,
) {
  const detail =
    error instanceof Error ? error.message : String(error ?? "erro");
  const body = (
    <div className="panel-error-body" role="alert">
      <Warning size={20} weight="duotone" aria-hidden="true" />
      <div className="panel-error-text">
        <strong>
          {uiText("Não foi possível desenhar")} {uiText(what)}.
        </strong>
        {(name || address) && (
          <span>
            {name}
            {name && address ? " · " : ""}
            {address && (
              <span className="mono" title={address}>
                {address.slice(0, 5)}…{address.slice(-5)}
              </span>
            )}
          </span>
        )}
        <span>
          {variant === "block"
            ? uiText("O resto desta posição continua funcionando.")
            : uiText("O resto do painel continua funcionando.")}
        </span>
        <details>
          <summary>{uiText("Detalhe técnico")}</summary>
          <code>{detail}</code>
        </details>
      </div>
      <div className="panel-error-actions">
        {/* reset, not retry: these blocks are client components, and
            retry() would also refetch the page's server payload. */}
        <button type="button" className="button small" onClick={reset}>
          <ArrowClockwise size={15} aria-hidden="true" />{" "}
          {uiText("Tentar de novo")}
        </button>
        <button
          type="button"
          className="button small"
          onClick={() => window.location.reload()}
        >
          {uiText("Recarregar a página")}
        </button>
        {onClose && (
          <button type="button" className="button small" onClick={onClose}>
            <X size={15} aria-hidden="true" /> {uiText("Fechar")}
          </button>
        )}
      </div>
      {resetKey !== undefined && (
        <ResetWhenChanged value={resetKey} reset={reset} />
      )}
    </div>
  );
  if (variant === "card")
    return (
      <article
        className="position-card panel-error"
        aria-label={uiText(`Posição ${name ?? ""} ${address ?? ""}`.trim())}
      >
        {uiText(body)}
      </article>
    );
  if (variant === "dialog")
    return (
      <section
        className="dialog panel-error panel-error-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={uiText("Assistente com erro")}
        onClick={(event) => event.stopPropagation()}
      >
        {uiText(body)}
      </section>
    );
  return (
    <div className={`panel-error panel-error-${variant}`}>{uiText(body)}</div>
  );
}

/** The boundary around one block of the panel (Next's catchError): a throw
 * while drawing it shows PanelErrorFallback in its place, the rest of the
 * page keeps working. Only errors of the components inside are caught. */
export const PanelErrorBoundary = catchError(PanelErrorFallback);

/** A part of a position (in its card or its drawer) in its own boundary:
 * one that throws while drawing (the chart, the band, an automation)
 * leaves the rest working, its exit buttons (never inside one) included. */
export function PanelBlock({
  what,
  resetKey,
  children,
}: {
  what: string;
  resetKey: string;
  children: ReactNode;
}) {
  return (
    <PanelErrorBoundary what={what} variant="block" resetKey={resetKey}>
      {children}
    </PanelErrorBoundary>
  );
}

/** A dialog's backdrop whose content sits in its own boundary (the opening
 * wizard): a part that fails to draw leaves a dialog that says so and
 * closes, never a blank page. Same element as the plain backdrop. */
export function GuardedBackdrop({
  className,
  onClose,
  what,
  children,
}: {
  className: string;
  onClose: () => void;
  what: string;
  children: ReactNode;
}) {
  return (
    <div className={className} onClick={onClose}>
      <PanelErrorBoundary what={what} variant="dialog" onClose={onClose}>
        {children}
      </PanelErrorBoundary>
    </div>
  );
}
