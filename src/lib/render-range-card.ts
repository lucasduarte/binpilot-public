import { uiText } from "./i18n";
import type { RangeMark, RangePicture } from "./range-picture";
import type { PnlCardCanvas, PnlCardContext } from "./render-pnl-card";

/** The Telegram picture of a range (range-picture.ts), drawn in the engine.
 * Read on a phone, where it is about a third of its size: few words, big. */
export const RANGE_CARD_WIDTH = 1080;
export const RANGE_CARD_HEIGHT = 720;

const FONT = '"JetBrains Mono Variable", monospace';
const INK = "#0b0e13";
const DECK = "#13171e";
const TEXT = "#eef1f6";
const MUTED = "#9aa3b2";
const RULE = "#2a313d";
const SIDES = {
  quote: "#a68bf5",
  token: "#5aa9e6",
  both: "#8fa0f0",
  empty: "#3a4352",
};
const MARKS: Record<RangeMark["kind"], { color: string; label: string }> = {
  now: { color: "#e2b04a", label: "Agora" },
  tp: { color: "#22bf83", label: "TP" },
  sl: { color: "#eb5c78", label: "SL" },
};
const PLOT = { left: 40, right: 1040, top: 270, bottom: 560 };

const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉";
/** "0.0₄1234" in stretches: the engine's font has no subscript digits, so
 * they are written as small ones, lower. */
const stretches = (value: string) =>
  value.split(/([₀-₉]+)/).flatMap((text, i) =>
    !text
      ? []
      : [
          i % 2
            ? {
                small: true,
                text: [...text].map((d) => SUBSCRIPTS.indexOf(d)).join(""),
              }
            : { small: false, text },
        ],
  );
/** Writes from `place` on or, without one, only measures. */
function write(
  c: PnlCardContext<unknown>,
  value: string,
  place: { x: number; y: number } | undefined,
  size: number,
  color = TEXT,
  weight = 500,
) {
  let width = 0;
  c.fillStyle = color;
  for (const { small, text } of stretches(value)) {
    c.font = `${weight} ${small ? Math.round(size * 0.62) : size}px ${FONT}`;
    if (place)
      c.fillText(
        text,
        place.x + width,
        place.y + (small ? Math.round(size * 0.14) : 0),
      );
    width += c.measureText(text).width;
  }
  return width;
}

/** Where the two edges of the range are written: under their own edge, and
 * apart enough to be read when the range is narrow. */
export function placeEdges(
  range: { from: number; to: number },
  widths: { low: number; high: number },
  bounds: { left: number; right: number },
  gap = 36,
) {
  const both = widths.low + gap + widths.high;
  const missing = Math.max(0, both - (range.to - range.from));
  const low = Math.max(
    bounds.left,
    Math.min(range.from - missing / 2, bounds.right - both),
  );
  const right = Math.min(
    bounds.right,
    Math.max(low + both, range.to + missing / 2),
  );
  return { low, high: right - widths.high };
}

/** The labels of the marks, in as many rows as it takes for none to cover
 * another: [left, row] of each, in the order given. */
export function placeLabels(
  labels: { center: number; width: number }[],
  bounds: { left: number; right: number },
  gap = 24,
) {
  const rows: { left: number; right: number }[][] = [];
  return labels.map(({ center, width }) => {
    const left = Math.max(
      bounds.left,
      Math.min(bounds.right - width, center - width / 2),
    );
    const box = { left, right: left + width };
    let row = rows.findIndex((taken) =>
      taken.every((o) => box.left > o.right + gap || box.right < o.left - gap),
    );
    if (row < 0) row = rows.push([]) - 1;
    rows[row].push(box);
    return { left, row };
  });
}

export function renderRangeCard<Image>(
  canvas: PnlCardCanvas<Image>,
  picture: RangePicture,
) {
  canvas.width = RANGE_CARD_WIDTH;
  canvas.height = RANGE_CARD_HEIGHT;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("Não foi possível desenhar a faixa.");
  const x = (at: number) => PLOT.left + at * (PLOT.right - PLOT.left);
  const line = (
    points: [number, number][],
    color: string,
    width: number,
    dash: number[] = [],
  ) => {
    c.beginPath();
    c.strokeStyle = color;
    c.lineWidth = width;
    c.setLineDash(dash);
    points.forEach(([px, py], i) => (i ? c.lineTo(px, py) : c.moveTo(px, py)));
    c.stroke();
    c.setLineDash([]);
  };
  c.fillStyle = INK;
  c.fillRect(0, 0, RANGE_CARD_WIDTH, RANGE_CARD_HEIGHT);
  write(c, picture.pair, { x: PLOT.left, y: 72 }, 48, TEXT, 700);
  write(c, uiText(picture.detail), { x: PLOT.left, y: 118 }, 30, MUTED);
  // What the colours are, from the right; one alone needs no legend.
  const held = new Set(
    picture.columns.flatMap(({ side, height }) =>
      height === undefined ? [] : height ? [side] : ["empty" as const],
    ),
  );
  const legend = [
    ...(held.has("quote") || held.has("both")
      ? [{ color: SIDES.quote, text: picture.quote }]
      : []),
    ...(held.has("token") || held.has("both")
      ? [{ color: SIDES.token, text: picture.token }]
      : []),
    ...(held.has("empty")
      ? [{ color: SIDES.empty, text: uiText("Vazio por enquanto") }]
      : []),
  ];
  let right = PLOT.right;
  if (legend.length > 1)
    for (const { color, text } of legend.reverse()) {
      right -= write(c, text, undefined, 26);
      write(c, text, { x: right, y: 68 }, 26, MUTED);
      c.fillStyle = color;
      c.fillRect(right - 32, 48, 20, 20);
      right -= 32 + 28;
    }

  // The range itself, behind its bins: seen even with no bin known.
  const [from, to] = [x(picture.range.from), x(picture.range.to)];
  c.fillStyle = DECK;
  c.fillRect(from, PLOT.top, to - from, PLOT.bottom - PLOT.top);
  const tall = PLOT.bottom - PLOT.top - 14;
  for (const column of picture.columns) {
    const left = x(column.from);
    const wide = x(column.to) - left;
    const gap = Math.min(3, wide * 0.22);
    // An empty bin is a stub: there, and holding nothing.
    const height =
      column.side === "empty" || !column.height
        ? 8
        : Math.max(10, column.height * tall);
    if (column.height === undefined) continue;
    c.fillStyle = SIDES[column.height ? column.side : "empty"];
    c.fillRect(
      left + gap / 2,
      PLOT.bottom - height,
      Math.max(1.5, wide - gap),
      height,
    );
  }
  line(
    [
      [PLOT.left, PLOT.bottom],
      [PLOT.right, PLOT.bottom],
    ],
    RULE,
    2,
  );

  const labels = picture.marks.map((mark) => {
    const { label } = MARKS[mark.kind];
    const arrow = mark.beyond === "low" ? "‹ " : "";
    const after = mark.beyond === "high" ? " ›" : "";
    return `${arrow}${uiText(label)} ${mark.value}${mark.move ? ` ${mark.move}` : ""}${after}`;
  });
  const placed = placeLabels(
    labels.map((label, i) => ({
      center: x(picture.marks[i].at),
      width: write(c, label, undefined, 32, TEXT, 600),
    })),
    PLOT,
  );
  const row = (i: number) => PLOT.top - 28 - placed[i].row * 44;
  picture.marks.forEach((mark, i) =>
    line(
      [
        [x(mark.at), row(i) + 12],
        [x(mark.at), PLOT.bottom],
      ],
      MARKS[mark.kind].color,
      mark.kind === "now" ? 4 : 3,
      mark.kind === "now" ? [] : [10, 8],
    ),
  );
  // Over the lines: one that comes from a row above never crosses a value.
  picture.marks.forEach((mark, i) => {
    const { left } = placed[i];
    const wide = write(c, labels[i], undefined, 32, INK, 600);
    c.fillStyle = INK;
    c.fillRect(left - 6, row(i) - 30, wide + 12, 40);
    const { color } = MARKS[mark.kind];
    write(c, labels[i], { x: left, y: row(i) }, 32, color, 600);
  });

  const [lowText, highText] = [picture.low, picture.high].map(
    ({ value, move }) => (move ? `${value} ${move}` : value),
  );
  const high = write(c, highText, undefined, 34, TEXT, 600);
  const at = placeEdges(
    { from, to },
    { low: write(c, lowText, undefined, 34, TEXT, 600), high },
    PLOT,
  );
  const top = uiText("Topo");
  const topAt = at.high + high - write(c, top, undefined, 26);
  write(c, uiText("Fundo"), { x: at.low, y: 606 }, 26, MUTED);
  write(c, top, { x: topAt, y: 606 }, 26, MUTED);
  write(c, lowText, { x: at.low, y: 648 }, 34, TEXT, 600);
  write(c, highText, { x: at.high, y: 648 }, 34, TEXT, 600);
  if (picture.note) {
    const note = uiText(picture.note);
    const wide = write(c, note, undefined, 26);
    write(c, note, { x: (RANGE_CARD_WIDTH - wide) / 2, y: 696 }, 26, MUTED);
  }
}
