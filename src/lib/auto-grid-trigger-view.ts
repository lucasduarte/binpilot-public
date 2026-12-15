import {
  autoGridTriggerLabel,
  type AutoGridTriggerMarkers,
  type AutoGridTriggerSide,
} from "./auto-grid-policy";
import { cardPrice } from "./card-format";
import {
  valueScaleLabel,
  valueScaleText,
  type ValueScale,
} from "./market-cap-scale";
import { binPrice } from "./math";

/** The words of the rebalance markers on the position card's chart (pt-BR):
 * the labels over the lines, their tooltips, the legend and the plain
 * explanation under the chart. Pure; the numbers come from
 * autoGridTriggerMarkers and the chart's own market cap scale. */

export type TriggerKind = "down" | "up";

type PoolShape = {
  binStep: number;
  x: { decimals: number; symbol?: string };
  y: { decimals: number; symbol?: string };
};

/** Where a trigger bin sits, as the chart reads levels: the bin's price (Y
 * per X) and, when the token's market cap is known, the market cap there. */
export type TriggerLevel = {
  price: number;
  cap?: number;
  /** What `cap` is: the market cap ("mc") or the token's price in US$. */
  scale?: ValueScale;
  /** "MC $3.52M" ("Preço $0.0₅12" in the US$ scale), or "preço 0.0123"
   * while there is neither. */
  text: string;
};

export function triggerLevel(
  bin: number,
  pool: PoolShape,
  marketCap?: {
    at: (price: number) => number | undefined;
    scale?: ValueScale;
  },
): TriggerLevel {
  const price = binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals);
  const cap = marketCap?.at(price);
  const scale = marketCap?.scale ?? "mc";
  return {
    price,
    cap,
    scale,
    text:
      cap !== undefined
        ? `${valueScaleLabel(scale)} ${valueScaleText(cap, scale)}`
        : `preço ${cardPrice(price)}`,
  };
}

/** "−266" (the panel's minus sign). */
export const binText = (bin: number) =>
  bin < 0 ? `−${Math.abs(bin)}` : String(bin);
/** "6,0%" with the sign given. */
const pct = (v: number, sign = "") => `${sign}${v.toFixed(1)}%`;
const signOf = (kind: TriggerKind) => (kind === "down" ? "−" : "+");

/** What the rebalance does, in a clause. */
const WHAT_IT_DOES =
  "o bot refaz a posição inteira no preço novo, sem swap: o SOL fica em ordens de compra abaixo do preço e o token que a posição tem fica em ordens de venda acima, dentro da própria pool";

/** The label box at the top of the chart. Long: "↓ Rebalanceia se cair para
 * MC $3.52M (−6,0%) · bin −266"; compact (narrow charts): "↓ −6,0% · MC
 * $3.52M". */
export function triggerMarkerLabel(
  kind: TriggerKind,
  side: AutoGridTriggerSide,
  level: TriggerLevel,
  compact = false,
) {
  const arrow = kind === "down" ? "↓" : "↑";
  const move = pct(side.percent, signOf(kind));
  if (compact) return `${arrow} ${move} · ${level.text}`;
  return `${arrow} Rebalanceia se ${kind === "down" ? "cair" : "subir"} para ${level.text} (${move}) · bin ${binText(side.bin)}`;
}

/** The label of the line of the last rebalance. */
export function lastBinLabel(lastBin: number, compact = false) {
  return compact
    ? `último · bin ${binText(lastBin)}`
    : `último rebalanceamento · bin ${binText(lastBin)}`;
}

/** The tooltip (and the accessible name) of a trigger marker: bin, price,
 * market cap, the move from the last rebalance, and what happens there. */
export function triggerMarkerTitle(
  kind: TriggerKind,
  side: AutoGridTriggerSide,
  markers: AutoGridTriggerMarkers,
  level: TriggerLevel,
  pool: PoolShape,
) {
  const parts = [
    kind === "down"
      ? "Rebalanceia se o preço cair"
      : "Rebalanceia se o preço subir",
    `bin ${binText(side.bin)}`,
    `preço ${cardPrice(level.price)} ${pool.y.symbol ?? "SOL"} por ${pool.x.symbol ?? "token"}`,
  ];
  if (level.cap !== undefined)
    parts.push(
      level.scale === "usd"
        ? `preço em dólar ${valueScaleText(level.cap, "usd")}`
        : `market cap ${valueScaleText(level.cap, "mc")}`,
    );
  parts.push(
    `${pct(side.percent, signOf(kind))} do último rebalanceamento (bin ${binText(markers.lastBin)})`,
    `aqui ${WHAT_IT_DOES}`,
  );
  return parts.join(" · ");
}

/** Tooltip of the last-rebalance line. */
export function lastBinTitle(lastBin: number) {
  return `Último rebalanceamento · bin ${binText(lastBin)} · é a referência dos percentuais dos gatilhos`;
}

/** What the zone between the triggers means (legend tooltip and the band's
 * accessible name). */
export const NO_ACTION_ZONE = "o preço pode andar aqui sem rebalancear";

/** One short clause naming the trigger mode that applies. */
export function triggerModeClause(markers: AutoGridTriggerMarkers) {
  return markers.mode === "price"
    ? `gatilho em preço: ${autoGridTriggerLabel({ triggerPercent: markers.triggerPercent, triggerMode: "price" })}`
    : "gatilho pela borda (modelo antigo)";
}

/** The plain-language explanation under the chart: what a rebalance is and
 * what happens at each trigger; a missing side says why. `levelOf` gives the
 * level text of a bin ("MC $3.52M"). Undefined when neither side has a
 * trigger. */
export function triggerExplanation(
  markers: AutoGridTriggerMarkers,
  levelOf: (bin: number) => string,
) {
  const { down, up } = markers;
  if (!down && !up) return undefined;
  const parts: string[] = [];
  if (down)
    parts.push(
      `Quando o preço cair ${pct(down.percent)} (até o bin ${binText(down.bin)}, ${levelOf(down.bin)}) ${WHAT_IT_DOES}.`,
    );
  if (up)
    parts.push(
      down
        ? `O mesmo acontece se subir ${pct(up.percent)} (bin ${binText(up.bin)}, ${levelOf(up.bin)}).`
        : `Quando o preço subir ${pct(up.percent)} (até o bin ${binText(up.bin)}, ${levelOf(up.bin)}) ${WHAT_IT_DOES}.`,
    );
  if (!down)
    parts.push(
      "Sem gatilho na queda: o preço já está no piso (ou a queda do gatilho passa dele), então a posição segura o token.",
    );
  parts.push(
    up
      ? "Acima do topo da faixa ele só refaz a faixa."
      : "Sem gatilho na alta: a alta além do topo é da regra de refazer a faixa.",
  );
  const clause = triggerModeClause(markers);
  parts.push(`${clause[0].toUpperCase()}${clause.slice(1)}.`);
  return parts.join(" ");
}
