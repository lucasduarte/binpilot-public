import { cardAmount, cardSol } from "@/lib/card-format";
import { fmtQuoteAmount } from "@/lib/quote";
import type { PositionCapital } from "@/lib/position-capital";
import { quoteSigned } from "./usdc-ui";

/** How "Valor agora" prints its figures (position-card.tsx, the table). The
 * dollar world is in US$ alone ("$20,00"); the SOL world prints SOL with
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
  // Privacy mode: the definition only, never a figure in a hover.
  if (hidden) return base;
  const parts = capitalParts(capital, dollar)
    .map((part) => `${part.label} ${part.value}`)
    .join(" ");
  const placed =
    capital.placed !== undefined
      ? ` Colocado ${capitalAmount(capital.placed, capital.unit, dollar)}; PnL ${capitalAmount(capital.pnl, capital.unit, dollar, true)}.`
      : "";
  return `${base}${parts ? ` ${parts}.` : ""}${placed}`;
}

/** The hover text of "Resultado em $" and "Resultado em SOL": what each one
 * compares. Meteora keeps no SOL history of a USDC pool, so there the SOL one
 * is the dollars converted, and says so. */
export function resultTitle(
  unit: "sol" | "usd",
  reason: string | undefined,
  dollarPool: boolean,
) {
  if (reason) return reason;
  const now =
    "a pool, as taxas a coletar e o que já voltou para a carteira, sem custos de rede";
  if (unit === "usd")
    return `Resultado em $ = quanto a posição vale hoje em dólar (${now}) − os dólares que você colocou, cada aporte ao preço do dia, como na Meteora.`;
  return dollarPool
    ? "Resultado em SOL = o resultado em $ ÷ o preço do SOL agora."
    : `Resultado em SOL = quanto a posição vale hoje em SOL (${now}) − o SOL que você colocou.`;
}
