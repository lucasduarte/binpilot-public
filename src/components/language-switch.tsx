"use client";

import { useEffect, useSyncExternalStore } from "react";
import { DEFAULT_LANGUAGE } from "@/lib/i18n/default";
import {
  currentLanguage,
  parseLanguage,
  setLanguage,
  type Language,
} from "@/lib/i18n";

const key = "binpilot-community:language";
const listeners = new Set<() => void>();
function subscribe(update: () => void) {
  listeners.add(update);
  return () => {
    listeners.delete(update);
  };
}
const serverLanguage = (): Language => DEFAULT_LANGUAGE;
function apply(value: string | null) {
  const next = parseLanguage(value);
  document.documentElement.lang = next;
  if (next === currentLanguage()) return;
  setLanguage(next);
  for (const update of listeners) update();
}

export function usePanelLanguage() {
  const language = useSyncExternalStore(
    subscribe,
    currentLanguage,
    serverLanguage,
  );
  useEffect(() => {
    let saved = null;
    try {
      saved = localStorage.getItem(key);
    } catch {
      /* Private browsing. */
    }
    apply(saved);
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) apply(event.newValue);
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return language;
}

export function LanguageSwitch({ expanded = false }: { expanded?: boolean }) {
  const language = useSyncExternalStore(
    subscribe,
    currentLanguage,
    serverLanguage,
  );
  const label = language === "en" ? "Language" : "Idioma";
  return (
    <label
      className={expanded ? "language-picker expanded" : "language-picker"}
      title={label}
    >
      <svg
        aria-hidden
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      >
        <circle cx="10" cy="10" r="8" />
        <ellipse cx="10" cy="10" rx="3.4" ry="8" />
        <path d="M2 10h16" />
      </svg>
      {expanded && <span>{label}</span>}
      <select
        aria-label={label}
        value={language}
        onChange={({ target }) => {
          apply(target.value);
          try {
            localStorage.setItem(key, target.value);
          } catch {
            /* Keep this session. */
          }
        }}
      >
        <option value="en" lang="en">
          {expanded ? "English" : "EN"}
        </option>
        <option value="pt-BR" lang="pt-BR">
          {expanded ? "Português (Brasil)" : "PT"}
        </option>
      </select>
    </label>
  );
}
