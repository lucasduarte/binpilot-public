"use client";
import type { ReactNode } from "react";
import { Warning } from "@phosphor-icons/react";
import { uiText } from "@/lib/i18n";

/** A check that could not be made, with its retry on the same line. */
export function ReadFailedLine({
  children,
  onRetry,
}: {
  children: ReactNode;
  onRetry: () => void;
}) {
  return (
    <p className="read-failed-line" role="status">
      <Warning size={14} weight="fill" aria-hidden="true" />
      <span>{children}</span>
      <button type="button" className="text-button" onClick={onRetry}>
        {uiText("Tentar novamente")}
      </button>
    </p>
  );
}
