import { uiText } from "@/lib/i18n";
import { QUOTE_TAG, type Quote } from "@/lib/quote";

export function QuoteChip({ quote }: { quote: Quote }) {
  return (
    <span
      className={`badge quote-chip ${quote === "USDC" ? "info quote-usd" : "neutral quote-sol"}`}
      title={
        quote === "USDC"
          ? uiText("Pool contra USDC: tudo em dólar, nunca somado com SOL")
          : uiText("Pool contra SOL")
      }
    >
      {uiText(QUOTE_TAG[quote])}
    </span>
  );
}
