"use client";
import { uiText } from "@/lib/i18n";
import type { BeforeAfter, DrawnParts } from "@/lib/before-after";
import { useChartWidth } from "./use-chart-width";

const H = 132;
const TOP = 18;
const BASE = H - 2;

/** What a preview changes, drawn (before-after.ts): the bins as they are,
 * faded, behind the bins as they will be. No amounts: the lines under it say
 * them, when the values are not hidden. */
export function BeforeAfterChart({
  drawing,
  quote,
  token,
  before,
  after,
  label,
}: {
  drawing: BeforeAfter;
  quote: string;
  token: string;
  /** What the faded bins and the solid ones are ("Agora", "Depois"). */
  before: string;
  after: string;
  /** The whole drawing in one sentence, for a screen reader. */
  label: string;
}) {
  const [figure, W] = useChartWidth();
  const wide = W / drawing.columns.length;
  // A hair between the bins while they are wide enough to be told apart.
  const gap = wide > 5 ? 1 : 0;
  const room = BASE - TOP;
  const height = (part: number) => (part > 0 ? Math.max(1, part * room) : 0);
  const both = (p: DrawnParts) => p.quote + p.token;
  const has = (side: "quote" | "token") =>
    drawing.columns.some((c) => c.after[side] > 0);
  const price = drawing.price * W;
  const word =
    drawing.beyond === "low"
      ? `← ${uiText("Preço agora")}`
      : drawing.beyond === "high"
        ? `${uiText("Preço agora")} →`
        : uiText("Preço agora");
  const half = word.length * 3.1 + 4;
  return (
    <figure className="before-after" ref={figure}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        role="img"
        aria-label={uiText(label)}
      >
        {drawing.columns.map((c, i) => {
          const x = i * wide;
          const width = Math.max(0.5, wide - gap);
          const q = height(c.after.quote);
          const t = height(c.after.token);
          return (
            <g key={c.minBin}>
              {both(c.before) > 0 && (
                <rect
                  className="before"
                  x={x}
                  width={width}
                  y={BASE - height(both(c.before))}
                  height={height(both(c.before))}
                />
              )}
              {q > 0 && (
                <rect
                  className="side-y"
                  x={x + width * 0.2}
                  width={width * 0.6}
                  y={BASE - q}
                  height={q}
                />
              )}
              {t > 0 && (
                <rect
                  className="side-x"
                  x={x + width * 0.2}
                  width={width * 0.6}
                  y={BASE - q - t}
                  height={t}
                />
              )}
            </g>
          );
        })}
        <line className="base" x1={0} x2={W} y1={BASE} y2={BASE} />
        <line className="price" x1={price} x2={price} y1={TOP - 4} y2={BASE} />
        <text
          x={Math.min(W - half, Math.max(half, price))}
          y={11}
          textAnchor="middle"
        >
          {word}
        </text>
      </svg>
      <figcaption>
        <span>
          <i className="before" />
          {uiText(before)}
        </span>
        {has("quote") && (
          <span>
            <i className="side-y" />
            {uiText(after)}: {quote}
          </span>
        )}
        {has("token") && (
          <span>
            <i className="side-x" />
            {uiText(after)}: {token}
          </span>
        )}
      </figcaption>
    </figure>
  );
}
