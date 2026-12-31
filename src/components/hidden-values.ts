"use client";
import { useSyncExternalStore } from "react";

/** "Ocultar saldos", remembered in this browser: a reload in front of
 * someone must not show them again. */
export const HIDDEN_VALUES_KEY = "binpilot-community-hidden-values";
const changed = "binpilot-hidden-values-change";
let fallback = false;

function snapshot() {
  try {
    return window.localStorage.getItem(HIDDEN_VALUES_KEY) === "1";
  } catch {
    return fallback;
  }
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === HIDDEN_VALUES_KEY || event.key === null) callback();
  };
  window.addEventListener(changed, callback);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, callback);
    window.removeEventListener("storage", storage);
  };
}

export function useHiddenValues() {
  const hidden = useSyncExternalStore(subscribe, snapshot, () => false);
  const setHidden = (next: boolean) => {
    fallback = next;
    try {
      window.localStorage.setItem(HIDDEN_VALUES_KEY, next ? "1" : "0");
    } catch {}
    window.dispatchEvent(new Event(changed));
  };
  return [hidden, setHidden] as const;
}
