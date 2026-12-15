import { uiText } from "@/lib/i18n";
import type { ReactNode } from "react";
import type { Pool, Operation, Strategy } from "@/lib/types";
import { weights } from "@/lib/math";
import { strategyLabels } from "@/lib/strategies";
import { SOL } from "@/lib/tokens";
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
export type InstrumentAccent =
  | "sky"
  | "violet"
  | "brass"
  | "gain"
  | "loss"
  | "warn"
  | "neutral";
/** One KPI card: tinted icon chip, label, big value and a short note. */
export function Instrument({
  label,
  value,
  sub,
  tone,
  icon,
  accent,
  card,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "positive" | "negative" | "warning" | "";
  icon?: ReactNode;
  accent?: InstrumentAccent;
  /** Which summary card this is (`data-card`, panel-summary.ts
   * SUMMARY_CARDS): every tab draws the same ones. */
  card?: string;
}) {
  const resolved: InstrumentAccent =
    accent ||
    (tone === "positive"
      ? "gain"
      : tone === "negative"
        ? "loss"
        : tone === "warning"
          ? "warn"
          : "neutral");
  return (
    <div
      className={`instrument accent-${resolved}`}
      {...(card ? { "data-card": card } : {})}
    >
      <div className="instrument-head">
        {icon && (
          <span className="instrument-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="instrument-label">{uiText(label)}</span>
      </div>
      <strong className={`instrument-value ${tone || ""}`.trim()}>
        {value}
      </strong>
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
export function Distribution({
  strategy,
  count = 41,
  mode = "both",
  binStep = 100,
}: {
  strategy: Strategy;
  count?: number;
  mode?: "both" | "bid" | "ask";
  binStep?: number;
}) {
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
