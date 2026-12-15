import type { ReactNode } from "react";
import { Warning } from "@phosphor-icons/react";

/** A short warning beside a field or a line: the panel's warning icon, not
 * the "⚠️" emoji (texts shared with Telegram keep it; `stripWarnEmoji`
 * takes it off here). */
export function WarnNote({
  children,
  role = "note",
  className,
}: {
  children: ReactNode;
  role?: "note" | "alert" | "status";
  className?: string;
}) {
  return (
    <small
      className={`warn-note${className ? ` ${className}` : ""}`}
      role={role}
    >
      <Warning size={14} weight="fill" aria-hidden="true" />
      <span>{children}</span>
    </small>
  );
}

/** A text written for Telegram, without its leading "⚠️". */
export const stripWarnEmoji = (text: string) => text.replace(/^⚠️\s*/, "");
