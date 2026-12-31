"use client";
import { uiText } from "@/lib/i18n";
import { useSyncExternalStore } from "react";
import type { ValueScale } from "@/lib/market-cap-scale";
import { tokenIsInverted } from "@/lib/token-side";
import type { Pool } from "@/lib/types";

const KEY = "binpilot-community.value-scale";
const DEFAULT: ValueScale = "mc";
/** On: the cards read their range in the pair's own price instead (BP in
 * SOL), with no dollar in the way. Kept apart from the choice above on
 * purpose: it is only a way to read. The levels of a TP/SL are typed and
 * saved in market cap or US$, and stay in the last of the two chosen. */
const PAIR_KEY = "binpilot-community.value-scale-pair";
/** What the cards read their range in. */
export type CardScale = ValueScale | "pair";
const changed = "binpilot-value-scale-change";
let fallback: ValueScale | undefined;
let pairFallback = false;
function snapshot(): ValueScale {
  try {
    const value = window.localStorage.getItem(KEY);
    if (value === "mc" || value === "usd") return value;
  } catch {}
  return fallback ?? DEFAULT;
}
function pairSnapshot() {
  try {
    return window.localStorage.getItem(PAIR_KEY) === "1";
  } catch {
    return pairFallback;
  }
}
function subscribe(callback: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key === KEY || event.key === PAIR_KEY)
      callback();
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
/** The scale of the cards' range: the one above, or the pair's price. */
export function useCardScale() {
  const [scale, setScale] = useValueScale();
  const pair = useSyncExternalStore(subscribe, pairSnapshot, () => false);
  const setCardScale = (value: CardScale) => {
    pairFallback = value === "pair";
    try {
      if (value === "pair") window.localStorage.setItem(PAIR_KEY, "1");
      else window.localStorage.removeItem(PAIR_KEY);
    } catch {}
    // Also tells the cards.
    setScale(value === "pair" ? scale : value);
  };
  return [pair ? "pair" : scale, setCardScale] as const;
}
/** "MC | USD | SOL": the scale of the range and the token's value on the
 * cards. The last one is the token's price in what the pool quotes it in. */
export function ValueScaleSwitch({ pool }: { pool: Pick<Pool, "x" | "y"> }) {
  const [scale, setScale] = useCardScale();
  const [token, quote] = tokenIsInverted(pool)
    ? [pool.y.symbol, pool.x.symbol]
    : [pool.x.symbol, pool.y.symbol];
  return (
    <span
      className="segmented value-scale-switch"
      role="group"
      aria-label={uiText(
        "Faixa e valor em market cap, em preço USD ou no preço do par",
      )}
    >
      {(
        [
          ["mc", "MC", "Faixa e valor em market cap"],
          ["usd", "USD", "Faixa e valor no preço do token em USD"],
          ["pair", quote, `Faixa e valor no preço do par, ${token}/${quote}`],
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
          {value === "pair" ? text : uiText(text)}
        </button>
      ))}
    </span>
  );
}
