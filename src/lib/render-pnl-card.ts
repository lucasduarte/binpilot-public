import { uiLocale, uiText } from "./i18n";
import { pnlDuration, pnlPercent, type PnlShareModel } from "./pnl-share-card";
import { formatNumber } from "./display-format";
import {
  cardChartCaption,
  drawCardChart,
  type PnlCardChart,
} from "./render-card-chart";

export const PNL_CARD_WIDTH = 1920;
export const PNL_CARD_HEIGHT = 1080;
/** The part of a 2D canvas the card draws with: the browser's canvas and
 * @napi-rs/canvas (the bot's card, in the engine) both fit it, so both run
 * this same drawing code. */
export type PnlCardImage = { naturalWidth: number; naturalHeight: number };
export interface PnlCardContext<Image> {
  font: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  beginPath(): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  fill(): void;
  setLineDash(segments: number[]): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  drawImage(
    image: Image,
    dx: number,
    dy: number,
    width: number,
    height: number,
  ): void;
}
export interface PnlCardCanvas<Image> {
  width: number;
  height: number;
  getContext(type: "2d"): PnlCardContext<Image> | null;
}
function closedFootnote(model: PnlShareModel, noCapital: boolean) {
  const capital = noCapital
    ? "Capital —: o histórico não informa o aporte nesta moeda."
    : model.realized
      ? "Capital: o que saiu da carteira na abertura e em aportes."
      : "Capital aportado na sua posição.";
  const pnl = model.realized
    ? "PnL pelo que voltou à carteira; inclui rede, aluguel e swaps."
    : "PnL histórico; exclui rede, aluguel e swaps externos.";
  return `${capital} ${pnl} USD usa o preço do SOL de cada movimento.`;
}
export function renderPnlCard<Image>(
  canvas: PnlCardCanvas<Image>,
  model: PnlShareModel,
  unit: "usd" | "sol",
  hidden: boolean,
  meme?: { image: Image & PnlCardImage; caption: string },
  /** The price while it was open, in the meme's place; like it, never with
   * the values hidden. */
  chart?: PnlCardChart,
) {
  canvas.width = PNL_CARD_WIDTH;
  canvas.height = PNL_CARD_HEIGHT;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("Não foi possível desenhar o card neste navegador.");
  const white = "#f4f4fa",
    muted = "#94939f";
  const pnl = unit === "usd" ? model.usd : model.sol;
  const percentage = unit === "usd" ? model.usdPercent : model.solPercent;
  const green = pnl !== undefined && pnl < 0 ? "#f6465d" : "#0ecb81";
  const veil = (s: string) => (hidden ? "••••••" : s);
  const drawnChart = hidden ? undefined : chart;
  const hasMeme = !!meme || !!drawnChart;
  const number = (n?: number, digits = 2) =>
    n === undefined ? "—" : formatNumber(n, { maximumFractionDigits: digits });
  const amount = (n?: number, currency: "usd" | "sol" = unit) =>
    n === undefined
      ? "—"
      : n !== 0 && Math.abs(n) < 0.01
        ? `${n < 0 ? "−" : "+"}${currency === "usd" ? "$" : ""}<0.01${currency === "sol" ? " SOL" : ""}`
        : // The sign before the "$" ("-$110", as the panel writes it).
          `${n > 0 ? "+" : n < 0 ? "-" : ""}${currency === "usd" ? "$" : ""}${number(Math.abs(n))}${currency === "sol" ? " SOL" : ""}`;
  const display =
    '"Orbitron", "IBM Plex Mono", "JetBrains Mono Variable", monospace';
  const text = (
    s: string,
    x: number,
    y: number,
    size: number,
    color = white,
    maxWidth?: number,
    family = display,
    localize = true,
  ) => {
    if (localize) s = uiText(s);
    c.font = `700 ${size}px ${family}`;
    if (maxWidth)
      while (c.measureText(s).width > maxWidth && size > 18) {
        size -= 1;
        c.font = `700 ${size}px ${family}`;
      }
    c.fillStyle = color;
    c.fillText(s, x, y);
  };
  /** One line of parts in their own colors, shrunk as one to `maxWidth`. */
  const parts = (
    segments: [string, string][],
    x: number,
    y: number,
    size: number,
    maxWidth: number,
  ) => {
    const width = () =>
      segments.reduce((sum, [s]) => sum + c.measureText(s).width, 0);
    c.font = `700 ${size}px ${display}`;
    while (width() > maxWidth && size > 18) {
      size -= 1;
      c.font = `700 ${size}px ${display}`;
    }
    for (const [s, color] of segments) {
      c.fillStyle = color;
      c.fillText(s, x, y);
      x += c.measureText(s).width;
    }
  };
  const line = (
    x: number,
    y: number,
    endX: number,
    endY: number,
    color: string,
    dashed = false,
  ) => {
    c.beginPath();
    c.strokeStyle = color;
    c.lineWidth = 2;
    c.setLineDash(dashed ? [10, 9] : []);
    c.moveTo(x, y);
    c.lineTo(endX, endY);
    c.stroke();
    c.setLineDash([]);
  };
  c.fillStyle = "#0b0e13";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = "#13171e";
  for (let y = 20; y < 1080; y += 34)
    for (let x = 18; x < 1920; x += 34) {
      c.beginPath();
      c.arc(x, y, 1.5, 0, 2 * Math.PI);
      c.fill();
    }
  text("BINPILOT / METEORA DLMM", 65, 61, 23, muted);
  text(
    model.consolidated?.period
      ? "CARD DO PERÍODO · REALIZADO"
      : model.consolidated
        ? "CARD GERAL · CONSOLIDADO"
        : model.state === "open"
          ? "POSIÇÃO ABERTA"
          : "POSIÇÃO ENCERRADA",
    1395,
    61,
    23,
    muted,
    460,
  );
  text(
    model.consolidated
      ? `${model.consolidated.positions} POSIÇÕES · ${model.consolidated.pools} POOLS · ${model.consolidated.period ?? model.consolidated.day.split("-").reverse().join("/")}`
      : "DLMM · BASE / QUOTE",
    65,
    153,
    26,
    muted,
  );
  text(
    model.name.toUpperCase().slice(0, 65),
    65,
    257,
    98,
    white,
    1780,
    display,
    false,
  );
  line(65, 301, 1855, 301, "#262c37");
  text(
    `PNL ${model.state === "mixed" ? "CONSOLIDADO" : model.state === "open" ? "EM ABERTO" : "REALIZADO"} (${unit.toUpperCase()})${model.pnlStatus === "partial" ? " · PARCIAL" : ""}${model.realized && model.unverified ? " · NÃO CONFERIDO" : ""}`,
    65,
    375,
    27,
    muted,
  );
  text(
    veil(amount(pnl)),
    65,
    561,
    180,
    hidden || pnl === undefined ? white : green,
    hasMeme ? 1050 : 1780,
  );
  // A closed position's result in its two parts: the fees it earned and
  // the rest, the liquidity's own result (the price, the rebalances; in a
  // realized result also rent, network and swaps).
  const fees =
    model.state === "closed" && !model.consolidated
      ? unit === "usd"
        ? model.feesUsd
        : model.feesSol
      : undefined;
  // A period's result: what the winning closes made, what the losing took.
  const gross =
    pnl !== undefined ? model.consolidated?.gross?.[unit] : undefined;
  const split =
    pnl !== undefined && fees !== undefined
      ? (y: number, size: number) =>
          parts(
            [
              [uiText("TAXAS "), muted],
              [veil(amount(fees)), white],
              [uiText("  ·  LIQUIDEZ "), muted],
              [veil(amount(pnl - fees)), white],
            ],
            68,
            y,
            size,
            hasMeme ? 1050 : 1780,
          )
      : gross
        ? (y: number, size: number) =>
            parts(
              [
                [uiText("LUCRO BRUTO "), muted],
                [veil(amount(gross.profit)), hidden ? white : "#0ecb81"],
                [uiText("  ·  PERDA BRUTA "), muted],
                [veil(amount(gross.loss)), hidden ? white : "#f6465d"],
              ],
              68,
              y,
              size,
              hasMeme ? 1050 : 1780,
            )
        : undefined;
  const other = unit === "usd" ? model.sol : model.usd;
  // The other currency's figure, when there is one; the split takes its
  // place in a card without it (a dollar pool has no SOL figure).
  if (other !== undefined || !split)
    text(
      veil(amount(other, unit === "usd" ? "sol" : "usd")),
      68,
      642,
      42,
      white,
      hasMeme ? 1050 : 1780,
    );
  split?.(other === undefined ? 642 : 688, other === undefined ? 36 : 26);
  if (drawnChart) {
    drawCardChart(c, drawnChart, { x: 1170, y: 335, width: 685, height: 520 });
    // Its own words: the prices are figures, the reason is translated there.
    text(
      cardChartCaption(drawnChart),
      1170,
      908,
      25,
      muted,
      685,
      display,
      false,
    );
  } else if (meme) {
    const image = meme.image;
    const scale = Math.min(650 / image.naturalWidth, 570 / image.naturalHeight);
    const width = image.naturalWidth * scale,
      height = image.naturalHeight * scale;
    c.drawImage(image, 1510 - width / 2, 590 - height / 2, width, height);
    text(meme.caption, 1170, 908, 25, "#b8a7ff", 680);
  }
  text(
    model.consolidated ? "TEMPO DO GRUPO" : "TEMPO NA POSIÇÃO",
    65,
    744,
    26,
    muted,
  );
  text(pnlDuration(model.duration), 65, 821, 62, white, hasMeme ? 520 : 850);
  text(`RETORNO (${unit.toUpperCase()})`, hasMeme ? 650 : 1020, 744, 26, muted);
  text(
    veil(pnlPercent(percentage)),
    hasMeme ? 650 : 1020,
    821,
    62,
    hidden || percentage === undefined
      ? white
      : percentage < 0
        ? "#f6465d"
        : "#0ecb81",
    hasMeme ? 440 : 830,
  );
  text(
    model.state !== "closed"
      ? model.observedAt
        ? `DADOS ${new Date(model.observedAt).toLocaleString(uiLocale())}`
        : "POSIÇÃO ABERTA · LEITURA ATUAL"
      : model.closedAt
        ? `FECHADA ${new Date(model.closedAt).toLocaleString(uiLocale())}`
        : "FECHAMENTO CONFIRMADO",
    68,
    897,
    20,
    muted,
    hasMeme ? 1050 : 1780,
  );

  line(40, 951, 1880, 951, "#262c37");
  const stats = [
    [
      model.state === "closed"
        ? "CAPITAL APORTADO"
        : model.state === "mixed"
          ? "CAPITAL ATUAL + APORTADO"
          : "CAPITAL DA POSIÇÃO",
      veil(
        unit === "sol"
          ? model.tvlSol === undefined
            ? "—"
            : `${number(model.tvlSol)} SOL`
          : model.tvl === undefined
            ? "—"
            : `$${number(model.tvl)}`,
      ),
    ],
    [
      model.consolidated ? "ABERTAS / ENCERRADAS" : "BIN STEP",
      model.consolidated
        ? `${model.consolidated.open} / ${model.consolidated.closed}`
        : number(model.binStep, 0),
    ],
    [model.consolidated ? "BINS SOMADOS" : "BINS", number(model.bins, 0)],
    [
      "TAXA BASE*",
      model.baseFee === undefined ? "—" : `${number(model.baseFee)}%`,
    ],
    [
      `PNL (${unit.toUpperCase()})`,
      veil(percentage === undefined ? "—" : pnlPercent(percentage)),
    ],
  ];
  stats.forEach(([label, value], i) => {
    text(label, 60 + i * 370, 989, 17, muted);
    text(
      value,
      60 + i * 370,
      1025,
      27,
      i === 4 && !hidden ? green : white,
      345,
    );
  });
  text(
    model.consolidated
      ? "Capital soma suas posições: valor atual das abertas e aportes das encerradas. PnL exclui rede, aluguel e swaps."
      : model.state === "open"
        ? "Capital da sua posição, sem taxas pendentes. PnL em aberto; exclui rede, aluguel e swaps externos."
        : closedFootnote(
            model,
            (unit === "sol" ? model.tvlSol : model.tvl) === undefined,
          ),
    65,
    1062,
    14,
    muted,
    1800,
    '"IBM Plex Mono", "JetBrains Mono Variable", monospace',
  );
}
