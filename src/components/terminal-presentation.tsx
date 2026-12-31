import type { OpeningRangeMode } from "@/lib/headroom";
import { uiText } from "@/lib/i18n";
import type { ReactNode } from "react";
import type { Pool, Operation, Strategy } from "@/lib/types";
import { weights } from "@/lib/math";
import { strategyLabels } from "@/lib/strategies";
import { SOL } from "@/lib/tokens";
import { LiveFigure } from "./live-figure";
import { TokenPair } from "./token-avatar";
const short = (s: string) =>
  s.length > 14 ? `${s.slice(0, 5)}…${s.slice(-5)}` : s;
/** Brand glyph: five bins, the tallest one is the active (brass) bin. */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <svg
      className="brand-mark"
      width={size}
      height={size}
      viewBox="0 0 22 22"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1" y="12" width="3" height="8" rx="0.75" fill="#5AA9E6" />
      <rect x="5.5" y="7" width="3" height="13" rx="0.75" fill="#5AA9E6" />
      <rect x="10" y="2" width="3" height="18" rx="0.75" fill="#E2B04A" />
      <rect x="14.5" y="9" width="3" height="11" rx="0.75" fill="#A68BF5" />
      <rect x="19" y="14" width="2.5" height="6" rx="0.75" fill="#A68BF5" />
    </svg>
  );
}
/** One KPI card: icon, label, big value and a short note. */
export function Instrument({
  label,
  short,
  value,
  sub,
  tone,
  icon,
  card,
  liveOf,
}: {
  label: string;
  /** The board on a phone: what the tile says in one line, beside its value
   * (world-panels.css). The whole label stays for a screen reader. */
  short?: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "positive" | "negative" | "warning" | "";
  icon?: ReactNode;
  /** Which summary card this is (`data-card`, panel-summary.ts
   * SUMMARY_CARDS): every tab draws the same ones. */
  card?: string;
  /** The figure is read again and again: it lights up when it changes, while
   * it is about the same thing (live-figure.tsx `of`). */
  liveOf?: string;
}) {
  const valueClass = `instrument-value ${tone || ""}`.trim();
  return (
    <div className="instrument" {...(card ? { "data-card": card } : {})}>
      <div className="instrument-head">
        {icon && (
          <span className="instrument-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className={`instrument-label${short ? " has-short" : ""}`}>
          {uiText(label)}
        </span>
        {short && (
          <span className="instrument-short" aria-hidden="true">
            {uiText(short)}
          </span>
        )}
      </div>
      {liveOf !== undefined && typeof value === "string" ? (
        <LiveFigure className={valueClass} text={value} of={liveOf} />
      ) : (
        <strong className={valueClass}>{value}</strong>
      )}
      {/* An empty sub-note ("—") would only repeat the empty value. */}
      {sub !== undefined && sub !== "—" && (
        <small className="instrument-sub">{uiText(sub)}</small>
      )}
    </div>
  );
}
export function InstrumentStrip({
  label,
  children,
  footer,
}: {
  label: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <section className="instrument-strip" aria-label={uiText(label)}>
      <div className="instrument-row">{children}</div>
      {footer && <div className="instrument-footer">{uiText(footer)}</div>}
    </section>
  );
}
export function OperationTokens({
  op,
  pools,
}: {
  op: Operation;
  pools: Pool[];
}) {
  const pool = pools.find(
    (pool) => pool.address === (op.input.pool || op.details.pool),
  );
  if (pool) return <TokenPair pool={pool} />;
  const x = op.input.inputMint || op.input.tokenX || op.details.tokenX;
  const y = op.input.outputMint || op.input.tokenY || op.details.tokenY;
  if (typeof x !== "string" || typeof y !== "string") return null;
  return (
    <TokenPair
      pool={{
        x: { mint: x, symbol: x === SOL ? "SOL" : short(x), decimals: 0 },
        y: { mint: y, symbol: y === SOL ? "SOL" : short(y), decimals: 0 },
      }}
    />
  );
}
/** One token alone with the range on both sides of the price (headroom.ts):
 * the bars of its own side, the empty bins of the other as outlines, and the
 * price between them where it is in the range. */
function RoomDistribution({
  strategy,
  count,
  binStep,
  filled,
  below,
  above,
}: {
  strategy: Strategy;
  count: number;
  binStep: number;
  filled: "below" | "above";
  below?: number;
  above?: number;
}) {
  const known = !!below && !!above;
  const shown = Math.min(70, Math.max(2, count));
  // The price's own bin starts empty too: it goes with the empty side.
  const left = Math.min(
    shown - 1,
    Math.max(
      1,
      known
        ? Math.round(
            (shown * (below + (filled === "above" ? 1 : 0))) /
              (below + above + 1),
          )
        : shown >> 1,
    ),
  );
  const right = shown - left;
  const values =
    filled === "below"
      ? weights(strategy, left, "bid", binStep)
      : weights(strategy, right, "ask", binStep);
  const max = Math.max(...values);
  const empty = Array.from(
    { length: filled === "below" ? right : left },
    (_, i) => <span key={`e${i}`} className="bar empty" />,
  );
  const bars = values.map((v, i) => (
    <span
      key={i}
      className={filled === "below" ? "bar cyan" : "bar yellow"}
      style={{ height: `${12 + (v / max) * 75}%` }}
    />
  ));
  const at = { left: `${(left / shown) * 100}%` };
  return (
    <div
      className="distribution"
      data-mode="room"
      role="img"
      aria-label={uiText(
        `Perfil ilustrativo ${strategyLabels[strategy]} em ${count} bins, só de um lado do preço; os bins do outro lado nascem vazios`,
      )}
    >
      {filled === "below" ? [...bars, ...empty] : [...empty, ...bars]}
      <i className="price-marker" style={at} />
      <span className="price-label" style={at}>
        {uiText("Preço atual")}
      </span>
    </div>
  );
}

/** Two tokens in a range that is not the same size on each side of the price:
 * each side ramps over its own bins (the SDK's toWeightBidAsk/Curve), the
 * price on its own bin, which holds both. */
function BothDistribution({
  strategy,
  count,
  below,
  above,
}: {
  strategy: Strategy;
  count: number;
  below: number;
  above: number;
}) {
  const shown = Math.min(70, below + above + 1);
  const left = Math.min(
    shown - 1 - (above ? 1 : 0),
    Math.max(below ? 1 : 0, Math.round((shown * below) / (below + above + 1))),
  );
  const right = shown - 1 - left;
  const shape = (ramp: "spot" | "curve" | "bidask") => {
    const raw = Array.from({ length: shown }, (_, i) => {
      const far =
        i < left ? (left - i) / left : i > left ? (i - left) / right : 0;
      return ramp === "spot"
        ? 1
        : 0.1 + 0.9 * (ramp === "curve" ? 1 - far : far);
    });
    const total = raw.reduce((sum, v) => sum + v, 0);
    return raw.map((v) => v / total);
  };
  const values =
    strategy === "bidask-spot"
      ? shape("spot").map((v, i) => v + shape("bidask")[i])
      : shape(strategy);
  const max = Math.max(...values);
  const at = { left: `${((left + 0.5) / shown) * 100}%` };
  return (
    <div
      className="distribution"
      data-mode="both"
      role="img"
      aria-label={uiText(
        `Perfil ilustrativo ${strategyLabels[strategy]} em ${count} bins${count > shown ? ", prévia simplificada" : ""}`,
      )}
    >
      {values.map((v, i) => (
        <span
          key={i}
          className={
            i < left ? "bar cyan" : i > left ? "bar yellow" : "bar both"
          }
          style={{ height: `${12 + (v / max) * 75}%` }}
        />
      ))}
      <i className="price-marker" style={at} />
      <span className="price-label" style={at}>
        {uiText("Preço atual")}
      </span>
    </div>
  );
}

export function Distribution({
  strategy,
  count = 41,
  mode = "both",
  binStep = 100,
  filled = "below",
  below,
  above,
}: {
  strategy: Strategy;
  count?: number;
  mode?: OpeningRangeMode;
  binStep?: number;
  /** "room" only: the side that gets the one token deposited. */
  filled?: "below" | "above";
  /** The bins of the range on each side of the price. */
  below?: number;
  above?: number;
}) {
  if (mode === "room")
    return (
      <RoomDistribution
        strategy={strategy}
        count={count}
        binStep={binStep}
        filled={filled}
        below={below}
        above={above}
      />
    );
  if (mode === "both" && below !== undefined && above !== undefined)
    return <BothDistribution {...{ strategy, count, below, above }} />;
  const values = weights(
    strategy,
    Math.min(70, Math.max(1, count)),
    mode,
    binStep,
  );
  const max = Math.max(...values);
  return (
    <div
      className="distribution"
      data-mode={mode}
      role="img"
      aria-label={uiText(
        `Perfil ilustrativo ${strategyLabels[strategy]} em ${count} bins${count > values.length ? ", prévia simplificada" : ""}${mode === "bid" ? ", abaixo do preço atual" : mode === "ask" ? ", acima do preço atual" : ""}`,
      )}
    >
      {values.map((v, i) => (
        <span
          key={i}
          className={
            mode === "bid" || (mode === "both" && i < values.length / 2)
              ? "bar cyan"
              : "bar yellow"
          }
          style={{ height: `${12 + (v / max) * 75}%` }}
        />
      ))}
      <i className="price-marker" />
      <span className="price-label">{uiText("Preço atual")}</span>
    </div>
  );
}
