import { cardAmount, cardSol } from "@/lib/card-format";
import { fmtQuoteAmount } from "@/lib/quote";
import type { PositionCapital } from "@/lib/position-capital";
import { quoteSigned } from "./usdc-ui";

/** How "Valor agora" prints its figures (position-card.tsx, the table). The
 * dollar world is in US$ alone ("US$ 20,00"); the SOL world prints SOL with
 * the panel's decimals and dollars as "$1,234.56". */
export function capitalAmount(
  value: number | undefined,
  unit: "sol" | "usd",
  dollar: boolean,
  signed = false,
) {
  if (dollar)
    return signed
      ? quoteSigned("USDC", value)
      : fmtQuoteAmount("USDC", value ?? NaN);
  if (unit === "sol" && !signed) return cardSol(value);
  return cardAmount(value, unit, signed);
}

/** What the sum is made of, in the order the owner reads it: in the pool,
 * pending fees, fees already collected, and the rest that already went back
 * to the wallet. A part under half a cent of its unit is left out (a dust
 * "+ devolvido 0 SOL" says nothing). */
export function capitalParts(
  capital: PositionCapital,
  dollar: boolean,
): { key: string; label: string; value: string }[] {
  const text = (v: number) => capitalAmount(v, capital.unit, dollar);
  const tiny = capital.unit === "usd" ? 0.005 : 0.00005;
  const parts: { key: string; label: string; value: string }[] = [];
  if (capital.pool !== undefined)
    parts.push({ key: "pool", label: "na pool", value: text(capital.pool) });
  if (capital.pending !== undefined)
    parts.push({
      key: "pending",
      label: "+ taxas a coletar",
      value: text(capital.pending),
    });
  if (capital.claimed !== undefined)
    parts.push({
      key: "claimed",
      label: "+ taxas já coletadas",
      value: text(capital.claimed),
    });
  if (capital.other !== undefined && Math.abs(capital.other) >= tiny)
    parts.push({
      key: "other",
      label:
        capital.other < 0
          ? "− diferença de preço"
          : capital.claimed === undefined
            ? "+ coletadas e devolvidas"
            : "+ saques/sobras devolvidos",
      value: text(Math.abs(capital.other)),
    });
  return parts;
}

/** The hover text of the "Valor agora" field. */
export function capitalTitle(
  capital: PositionCapital,
  dollar: boolean,
  hidden = false,
) {
  const base = capital.complete
    ? "Valor agora = o que está na pool (liquidez) + taxas a coletar + taxas já coletadas + saques e sobras já devolvidos à carteira: os mesmos termos do PnL. Valor agora − colocado = PnL."
    : "Sem o histórico de aportes ainda: só o que está na pool + taxas a coletar. Não inclui o que já foi coletado ou devolvido à carteira.";
  // In dollars the SOL world's sum is the SOL result at today's SOL price.
  const note =
    !dollar && capital.unit === "usd"
      ? " Em US$: resultado em SOL × preço do SOL agora; não é o dólar histórico da Meteora (ver PnL)."
      : "";
  // Privacy mode: the definition only, never a figure in a hover.
  if (hidden) return `${base}${note}`;
  const parts = capitalParts(capital, dollar)
    .map((part) => `${part.label} ${part.value}`)
    .join(" ");
  const placed =
    capital.placed !== undefined
      ? ` Colocado ${capitalAmount(capital.placed, capital.unit, dollar)}; PnL ${capitalAmount(capital.pnl, capital.unit, dollar, true)}.`
      : "";
  return `${base}${note}${parts ? ` ${parts}.` : ""}${placed}`;
}

/** The hover text of the "PnL da posição" field. In the SOL world the dollars
 * shown are the SOL result times the SOL price now; the real-dollar result
 * (each deposit valued at the SOL price of its day, as the Meteora site shows
 * it) is named here so the two are never mistaken for one another. */
export function pnlTitle(
  pnl:
    | {
        usdHistorical?: number;
        usdHistoricalPercent?: number;
        reason?: string;
      }
    | undefined,
  dollar: boolean,
  hidden = false,
) {
  if (pnl?.reason) return pnl.reason;
  if (dollar)
    return "PnL = valor agora − colocado, em US$ (preço de cada movimento, sem custos de rede).";
  const percent = pnl?.usdHistoricalPercent;
  const real =
    !hidden &&
    pnl?.usdHistorical !== undefined &&
    Number.isFinite(pnl.usdHistorical)
      ? ` Em dólares reais (cada aporte ao preço do SOL do dia, como a Meteora mostra): ${cardAmount(pnl.usdHistorical, "usd", true)}${
          percent !== undefined && Number.isFinite(percent)
            ? ` (${percent > 0 ? "+" : percent < 0 ? "−" : ""}${Math.abs(percent).toFixed(2)}%)`
            : ""
        }.`
      : "";
  return `PnL = valor agora − colocado. Em SOL: pool + taxas a coletar + taxas já coletadas + saques/sobras − aportes. Em USD: esse resultado em SOL × o preço do SOL agora, com o mesmo percentual.${real}`;
}
