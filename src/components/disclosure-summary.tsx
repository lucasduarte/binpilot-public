import type { ReactNode } from "react";
import { CaretDown } from "@phosphor-icons/react";

/** The title of a <details> that opens a whole block of the screen, drawn as
 * the button it is: its outline, an icon and an arrow that turns when open.
 * (A gray title alone did not look like something to click.) */
export function DisclosureSummary({
  icon,
  children,
}: {
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <summary className="button small disclosure">
      {icon}
      {children}
      <CaretDown className="disclosure-caret" size={13} aria-hidden="true" />
    </summary>
  );
}
