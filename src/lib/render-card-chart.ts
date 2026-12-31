import type { PriceChartModel } from "./price-chart-model";
import type { PnlCardContext } from "./render-pnl-card";
import { uiText } from "./i18n";

/** The price while the position was open, on the PNG card (in the meme's
 * place): the candles, the range as it was at each moment, the entry and the
 * exit. The browser's canvas and the engine's both fit it. */
export type PnlCardChart = {
  model: PriceChartModel;
  /** Seconds of one candle. */
  seconds: number;
  /** Why it was closed ("Stop loss"). */
  cause?: string;
};

const GAIN = "#22bf83";
const LOSS = "#eb5c78";
const BRASS = "#e2b04a";
const WHITE = "#f4f4fa";

/** "ENTRADA 0.0123 → SAÍDA 0.0119 · STOP LOSS", with what is known. */
export function cardChartCaption({ model, cause }: PnlCardChart) {
  const value = (kind: "open" | "close") =>
    model.marks.find((m) => m.kind === kind)?.value;
  const [entry, exit] = [value("open"), value("close")];
  const prices = [
    ...(entry !== undefined
      ? [`${uiText("Entrada")} ${model.text(entry)}`]
      : []),
    ...(exit !== undefined ? [`${uiText("Saída")} ${model.text(exit)}`] : []),
  ].join(" → ");
  return [prices || uiText("Preço durante a posição"), cause && uiText(cause)]
    .filter(Boolean)
    .join(" · ")
    .toUpperCase();
}

export function drawCardChart<Image>(
  c: PnlCardContext<Image>,
  { model, seconds }: PnlCardChart,
  box: { x: number; y: number; width: number; height: number },
) {
  const { candles } = model;
  const first = candles[0].t;
  const span = candles[candles.length - 1].t + seconds - first;
  const x = (t: number) =>
    box.x + Math.min(1, Math.max(0, (t - first) / span)) * box.width;
  const y = (v: number) =>
    box.y +
    Math.min(1, Math.max(0, (model.high - v) / (model.high - model.low))) *
      box.height;
  const stroke = (
    points: [number, number][],
    color: string,
    dash: number[] = [],
  ) => {
    c.beginPath();
    c.strokeStyle = color;
    c.lineWidth = 2;
    c.setLineDash(dash);
    points.forEach(([px, py], i) => (i ? c.lineTo(px, py) : c.moveTo(px, py)));
    c.stroke();
    c.setLineDash([]);
  };
  for (const range of model.ranges ?? []) {
    const [left, right] = [x(range.from), x(range.to)];
    const [top, bottom] = [y(range.high), y(range.low)];
    c.fillStyle = "rgba(226, 176, 74, 0.08)";
    c.fillRect(left, top, right - left, bottom - top);
    stroke(
      [
        [left, top],
        [right, top],
        [right, bottom],
        [left, bottom],
        [left, top],
      ],
      "rgba(226, 176, 74, 0.45)",
    );
  }
  const slot = box.width / (span / seconds);
  const body = Math.max(1.5, slot * 0.68);
  for (const candle of candles) {
    const center = x(candle.t + seconds / 2);
    c.fillStyle = candle.up ? GAIN : LOSS;
    c.fillRect(
      center - 0.75,
      y(candle.high),
      1.5,
      y(candle.low) - y(candle.high),
    );
    const top = y(Math.max(candle.open, candle.close));
    c.fillRect(
      center - body / 2,
      top,
      body,
      Math.max(1.5, y(Math.min(candle.open, candle.close)) - top),
    );
  }
  for (const mark of model.marks) {
    if (mark.kind === "rebalance") continue;
    const at = x(mark.t);
    const color = mark.kind === "open" ? BRASS : WHITE;
    stroke(
      [
        [at, box.y],
        [at, box.y + box.height],
      ],
      color,
      [3, 7],
    );
    if (mark.value === undefined) continue;
    c.beginPath();
    c.fillStyle = "#0b0e13";
    c.arc(at, y(mark.value), 11, 0, 2 * Math.PI);
    c.fill();
    c.beginPath();
    c.fillStyle = color;
    c.arc(at, y(mark.value), 8, 0, 2 * Math.PI);
    c.fill();
  }
}
