"use client";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

const PANEL_EVENT = "binpilot-community:monitor-panel";

/** Keep persistent cards below navigation, including its wrapped mobile rows. */
export function FloatingMonitors({ children }: { children: ReactNode }) {
  const [top, setTop] = useState(100);
  useEffect(() => {
    const header = document.querySelector(".topbar");
    if (!header) return;
    const measure = () =>
      setTop(Math.ceil(header.getBoundingClientRect().height) + 12);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className="floating-monitors"
      style={{ "--monitor-top": `${top}px` } as CSSProperties}
    >
      {children}
    </div>
  );
}

/**
 * The monitor tray shows one panel at a time: opening one collapses the
 * others, and Escape closes the open one. Pure presentation state.
 */
export function useExclusivePanel(
  id: string,
  open: boolean,
  close: () => void,
) {
  useEffect(() => {
    const onOther = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) close();
    };
    window.addEventListener(PANEL_EVENT, onOther);
    return () => window.removeEventListener(PANEL_EVENT, onOther);
  }, [id, close]);
  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent(PANEL_EVENT, { detail: id }));
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id, open, close]);
}
