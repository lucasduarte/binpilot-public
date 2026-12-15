"use client";
import { uiText } from "@/lib/i18n";
import { Star } from "@phosphor-icons/react";

/** The ★ that adds a token to the scanner's watchlist (or takes it out). */
export function WatchStar({
  mint,
  symbol,
  watched,
  onToggle,
  full = false,
}: {
  mint: string;
  symbol: string;
  watched: boolean;
  onToggle?: (mint: string) => void;
  /** The watchlist holds WATCHLIST_LIMIT tokens: no room for another. */
  full?: boolean;
}) {
  if (!onToggle) return null;
  const blocked = full && !watched;
  return (
    <button
      type="button"
      className={`scan-star${watched ? " watched" : ""}`}
      aria-pressed={watched}
      aria-label={
        watched
          ? uiText(`Tirar ${symbol} da watchlist`)
          : uiText(`Adicionar ${symbol} à watchlist`)
      }
      title={
        watched
          ? uiText("Na watchlist")
          : blocked
            ? uiText(
                "Watchlist cheia (100 tokens): tire um para adicionar outro",
              )
            : uiText("Adicionar à watchlist")
      }
      disabled={blocked}
      onClick={() => onToggle(mint)}
    >
      <Star size={14} weight={watched ? "fill" : "regular"} />
    </button>
  );
}
