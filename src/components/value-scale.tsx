"use client";
import { uiText } from "@/lib/i18n";
import { useSyncExternalStore } from "react";
import type { ValueScale } from "@/lib/market-cap-scale";

const KEY = "binpilot-community.value-scale";
const DEFAULT: ValueScale = "mc";
const changed = "binpilot-value-scale-change";
let fallback: ValueScale | undefined;
function snapshot(): ValueScale {
  try {
    const value = window.localStorage.getItem(KEY);
    if (value === "mc" || value === "usd") return value;
  } catch {}
  return fallback ?? DEFAULT;
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key === KEY) callback();
  };
  window.addEventListener(changed, callback);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, callback);
    window.removeEventListener("storage", storage);
  };
}
export function useValueScale() {
  const scale = useSyncExternalStore(subscribe, snapshot, () => DEFAULT);
  const setScale = (value: ValueScale) => {
    fallback = value;
    try {
      window.localStorage.setItem(KEY, value);
    } catch {}
    window.dispatchEvent(new Event(changed));
  };
  return [scale, setScale] as const;
}
/** "MC | US$": the scale of the range and the token's value on the cards. */
export function ValueScaleSwitch() {
  const [scale, setScale] = useValueScale();
  return (
    <span
      className="segmented value-scale-switch"
      role="group"
      aria-label={uiText("Faixa e valor em market cap ou em preço US$")}
    >
      {(
        [
          ["mc", "MC", "Faixa e valor em market cap"],
          ["usd", "US$", "Faixa e valor no preço do token em US$"],
        ] as const
      ).map(([value, text, title]) => (
        <button
          key={value}
          type="button"
          className={scale === value ? "active" : ""}
          aria-pressed={scale === value}
          title={uiText(title)}
          onClick={() => setScale(value)}
        >
          {uiText(text)}
        </button>
      ))}
    </span>
  );
}
