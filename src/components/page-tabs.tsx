"use client";
import { uiText } from "@/lib/i18n";
import Link from "next/link";
import {
  terminalRoutes,
  type TerminalGroup,
  type TerminalTab,
} from "@/lib/terminal-routes";

/** The sub-tabs of a group of the tab bar, under the page heading. Each one is
 * a page with its own URL. A group of one page has none. */
export function PageTabs({
  group,
  active,
  badges = {},
}: {
  group: TerminalGroup;
  active: TerminalTab;
  /** Counts shown on a sub-tab, by page. */
  badges?: Partial<Record<TerminalTab, number>>;
}) {
  if (group.pages.length < 2) return null;
  return (
    <nav className="page-tabs" aria-label={uiText(`Seções de ${group.label}`)}>
      {group.pages.map(({ tab, label }) => (
        <Link
          key={tab}
          href={terminalRoutes[tab]}
          className={tab === active ? "page-tab active" : "page-tab"}
          aria-current={tab === active ? "page" : undefined}
        >
          {uiText(label)}
          {!!badges[tab] && (
            <i aria-label={uiText(`${badges[tab]} movimentos novos`)}>
              {uiText(badges[tab])}
            </i>
          )}
        </Link>
      ))}
    </nav>
  );
}
