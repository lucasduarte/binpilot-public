import { uiText } from "@/lib/i18n";
import type { ReactNode } from "react";

/** A long fixed explanation as one line and a "?": the line says the gist,
 * the "?" opens the whole text, word for word (nothing is dropped). */
export function HelpLine({
  line,
  children,
  className,
  hidden,
}: {
  line: ReactNode;
  children: ReactNode;
  className?: string;
  hidden?: boolean;
}) {
  return (
    <details
      className={`help-line${className ? ` ${className}` : ""}`}
      hidden={hidden}
    >
      <summary>
        <span>{uiText(line)}</span>
        <span
          className="help-line-q"
          aria-label={uiText("Explicação completa")}
        >
          ?
        </span>
      </summary>
      <div className="help-line-body">{children}</div>
    </details>
  );
}
