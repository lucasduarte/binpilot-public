import { cardAmount, cardSol } from "./card-format";
import { capitalSum } from "./position-capital";
import type { PlacedNowCard } from "./portfolio-pnl-totals";
import { filterWorld } from "./portfolio-world";
import { positionIn } from "./position-unit";
import { fmtQuoteAmount } from "./quote";
import type { Position } from "./types";

/** "Valor agora" of the summary band (sol-strip.tsx, usd-strip.tsx): the sum
 * of the cards' own "Valor agora" (position-capital.ts capitalSum), in the
 * world's unit, with what was put in under it, so the band and the cards
 * never show two figures for one thing. The SOL world also says the dollars
 * (each card's US$ figure, summed). A position whose value is not known
 * makes the sum a floor ("≥"). World: the one given. Pure. */
export function valueNowCard(
  allPositions: readonly Position[],
  world: "SOL" | "USDC",
  loaded: boolean,
  waiting: boolean,
): PlacedNowCard {
  const positions = filterWorld(allPositions, world);
  if (!loaded)
    return {
      value: "—",
      lines: waiting ? ["Consultando posições…"] : [],
      title: "",
      veilLines: false,
    };
  if (!positions.length)
    return {
      value: "—",
      lines: ["Sem posições abertas"],
      title: "",
      veilLines: false,
    };
  const dollar = world === "USDC";
  const sum = capitalSum(positions, dollar ? "usd" : "sol");
  if (!sum) return { value: "—", lines: [], title: "", veilLines: false };
  const floor = sum.count < positions.length ? "≥ " : "";
  const money = (value: number) =>
    dollar ? fmtQuoteAmount("USDC", value) : cardSol(value);
  const lines: string[] = [];
  if (sum.placed !== undefined) lines.push(`colocado ${money(sum.placed)}`);
  if (!dollar) {
    const usd = capitalSum(
      positions.map((p) => positionIn(p, "usd")),
      "usd",
    );
    if (usd) lines.push(`≈ ${floor}${cardAmount(usd.total, "usd")}`);
  }
  return {
    value: `${floor}${money(sum.total)}`,
    lines,
    title:
      "Soma do Valor agora dos cards: o que está na pool + taxas a coletar + " +
      "taxas já coletadas + saques e sobras já devolvidos. Colocado: a base do PnL.",
    veilLines: true,
  };
}
