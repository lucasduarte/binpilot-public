"use client";
import { uiText } from "@/lib/i18n";
import { useSyncExternalStore } from "react";
import { ArrowsIn, ArrowsOut } from "@phosphor-icons/react";
import {
  LAYOUT_WIDTH_KEY,
  applyLayoutWidth,
  type LayoutWidth,
} from "@/lib/layout-width";

const changed = "binpilot-layout-width-change";
let fallback: LayoutWidth = "full";

function snapshot(): LayoutWidth {
  try {
    const value = window.localStorage.getItem(LAYOUT_WIDTH_KEY);
    if (value === "narrow" || value === "full") return value;
  } catch {}
  return fallback;
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== LAYOUT_WIDTH_KEY && event.key !== null) return;
    // Another tab changed it: follow it here too.
    applyLayoutWidth(document.documentElement, snapshot());
    callback();
  };
  window.addEventListener(changed, callback);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, callback);
    window.removeEventListener("storage", storage);
  };
}

export function useLayoutWidth() {
  const width = useSyncExternalStore(
    subscribe,
    snapshot,
    () => "full" as LayoutWidth,
  );
  const setWidth = (value: LayoutWidth) => {
    fallback = value;
    try {
      window.localStorage.setItem(LAYOUT_WIDTH_KEY, value);
    } catch {}
    applyLayoutWidth(document.documentElement, value);
    window.dispatchEvent(new Event(changed));
  };
  return [width, setWidth] as const;
}

/** Switches between the whole width and a centered column. `labeled`: a
 * small button with its words (the Exibição menu), else an icon. */
export function LayoutWidthButton({ labeled = false }: { labeled?: boolean }) {
  const [width, setWidth] = useLayoutWidth();
  const narrow = width === "narrow";
  const label = narrow ? "Usar a largura toda" : "Centralizar o painel";
  const icon = narrow ? (
    <ArrowsOut size={labeled ? 14 : 18} aria-hidden={labeled || undefined} />
  ) : (
    <ArrowsIn size={labeled ? 14 : 18} aria-hidden={labeled || undefined} />
  );
  return (
    <button
      type="button"
      className={
        labeled
          ? "button small layout-width-button"
          : "icon-button layout-width-button"
      }
      aria-label={labeled ? undefined : uiText(label)}
      aria-pressed={narrow}
      title={uiText(label)}
      onClick={() => setWidth(narrow ? "full" : "narrow")}
    >
      {icon}
      {labeled && uiText(` ${label}`)}
    </button>
  );
}
