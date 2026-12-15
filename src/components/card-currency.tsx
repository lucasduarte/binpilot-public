"use client";
import { uiText } from "@/lib/i18n";
import { useSyncExternalStore } from "react";
import type { CardCurrency } from "@/lib/card-format";

const key = "binpilot-community.card-currency";
const changed = "binpilot-card-currency-change";
let fallback: CardCurrency = "usd";
function snapshot(): CardCurrency {
  try {
    const value = window.localStorage.getItem(key);
    if (value === "sol" || value === "usd") return value;
  } catch {}
  return fallback;
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) callback();
  };
  window.addEventListener(changed, callback);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, callback);
    window.removeEventListener("storage", storage);
  };
}
export function useCardCurrency() {
  const currency = useSyncExternalStore(
    subscribe,
    snapshot,
    () => "usd" as CardCurrency,
  );
  const setCurrency = (value: CardCurrency) => {
    fallback = value;
    try {
      window.localStorage.setItem(key, value);
    } catch {}
    window.dispatchEvent(new Event(changed));
  };
  return [currency, setCurrency] as const;
}
/** The one "Moeda" of the panel, in the header. A dollar-world card is always
 * in US$: this choice never converts it, and its chip says so. */
export function CardCurrencySwitch() {
  const [currency, setCurrency] = useCardCurrency();
  return (
    <div
      className="segmented card-currency-switch"
      role="group"
      aria-label={uiText("Moeda dos valores")}
    >
      {(["sol", "usd"] as const).map((value) => (
        <button
          key={value}
          type="button"
          className={currency === value ? "active" : ""}
          aria-pressed={currency === value}
          onClick={() => setCurrency(value)}
        >
          {value.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
