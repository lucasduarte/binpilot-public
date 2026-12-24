"use client";
import { uiText } from "@/lib/i18n";
import type { KeyboardEvent, ReactNode } from "react";
import type { Quote } from "@/lib/quote";
import {
  tabAfterKey,
  worldAttr,
  type PanelTabId,
  type WorldTabItem,
} from "@/lib/world-panel";

export const worldTabId = (id: PanelTabId) => {
  const [world, kind] = id.split(":");
  return kind
    ? `world-tab-${worldAttr(world as Quote)}-${kind}`
    : `world-tab-${world}`;
};
export const WORLD_PANEL_ID = "world-panel";

/** The switch at the top of the board: "Todas" (every position, with two
 * other tabs or more), one tab per world and type ("SOL · Auto Grid", "SOL ·
 * Auto Grid dual", the Dólar pair, "Manuais") with the
 * number of open positions and, in red on a closed tab, how many are out of
 * their range (a position out of the range is never hidden behind a quiet
 * tab; on the open tab each card already says it). The positions section
 * below is its tabpanel. A
 * single tab is not drawn: there is nothing to switch. Arrow keys move
 * between the tabs (Home / End jump); only the open tab is in the tab order.
 * "Manuais" and "Todas" span both worlds and wear the board's own (SOL)
 * accent. */
export function WorldTabs({
  tabs,
  active,
  onSelect,
}: {
  tabs: readonly WorldTabItem[];
  active: PanelTabId;
  onSelect: (tab: WorldTabItem) => void;
}) {
  if (tabs.length < 2) return null;
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const next = tabAfterKey(tabs, active, event.key);
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    // Focus follows the arrow (the tab only becomes selected on this render).
    const bar = event.currentTarget.parentElement;
    bar?.querySelector<HTMLElement>(`#${worldTabId(next.id)}`)?.focus();
  }
  return (
    <div
      className="world-tabs"
      role="tablist"
      aria-label={uiText("Painel de posições por mundo e tipo")}
    >
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={worldTabId(tab.id)}
            className={`world-tab${selected ? " active" : ""}`}
            data-world={worldAttr(tab.world ?? "SOL")}
            data-kind={tab.kind}
            aria-selected={selected}
            aria-controls={WORLD_PANEL_ID}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(tab)}
            onKeyDown={onKeyDown}
          >
            <span className="world-tab-label">{uiText(tab.label)}</span>
            <span className="world-tab-count">
              {tab.count === undefined ? "—" : tab.count}
            </span>
            {!!tab.outside && !selected && (
              <span
                className="world-tab-outside"
                title={uiText(
                  `${tab.outside} ${tab.outside === 1 ? "posição fora da faixa" : "posições fora da faixa"} nesta aba`,
                )}
              >
                {uiText(tab.outside)} {uiText("fora")}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** A header strip of one world: only the open panel's is drawn, the tabs
 * switch it. Without a second strip the frame is not drawn at all: the strip
 * stays as it always was. */
export function WorldStripFrame({
  world,
  active,
  framed,
  label,
  note,
  children,
}: {
  /** Said beside the title (e.g. "base: entrada", position-entry.ts). */
  note?: string;
  world: Quote;
  active: boolean;
  framed: boolean;
  /** The tab the cards summarize ("SOL · Auto Grid dual",
   * panel-summary.ts summaryLabel): the frame is then always drawn, with
   * this as its title. */
  label?: string;
  children: ReactNode;
}) {
  if (!active) return null;
  if (!framed && !label) return <>{children}</>;
  return (
    <div className="world-strip" data-world={worldAttr(world)}>
      <p className="world-strip-tag" aria-hidden="true">
        {uiText(label ?? (world === "USDC" ? "Dólar · USD" : "SOL"))}
        {note && uiText(` · ${note}`)}
      </p>
      {children}
    </div>
  );
}
