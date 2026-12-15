import { uiText } from "@/lib/i18n";
import { poolMarketTokens } from "@/lib/pool-market";
import type { Pool } from "@/lib/types";
import type { VolumeChange } from "@/lib/pool-volume";
import { compactNumber } from "@/lib/display-format";

export function marketCloses(
  pool: Pick<Pool, "x" | "y">,
  closes?: readonly number[],
) {
  if (!closes) return undefined;
  const market = poolMarketTokens(pool)[0];
  const inverted = pool.x.mint !== pool.y.mint && market?.mint === pool.y.mint;
  return inverted ? closes.map((close) => 1 / close) : closes;
}

/** The points of a sparkline in a `width`×`height` box (y grows down), with
 * 2px of room top and bottom; a flat series sits in the middle. */
export function sparklinePoints(
  closes: readonly number[],
  width: number,
  height: number,
) {
  const min = Math.min(...closes),
    max = Math.max(...closes);
  const span = max - min;
  const step = closes.length > 1 ? width / (closes.length - 1) : 0;
  return closes
    .map((close, i) => {
      const y = span
        ? 2 + (1 - (close - min) / span) * (height - 4)
        : height / 2;
      return `${(i * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/** "+1,2% em 2h" of a series (first to last close). */
export function sparklineChange(closes: readonly number[]) {
  const first = closes[0],
    last = closes[closes.length - 1];
  return first > 0 ? ((last - first) / first) * 100 : undefined;
}

/** The Trend cell: the pool's price over the last hours, green when it
 * ended up, red when down; "—" without at least two closes. */
export function Sparkline({
  closes,
  hours,
  pending = false,
}: {
  closes?: readonly number[];
  hours: number;
  /** The read of this pool's closes has not answered yet. */
  pending?: boolean;
}) {
  if (!closes || closes.length < 2)
    return pending ? (
      <span
        className="scan-sparkline-pending"
        aria-label={uiText("Carregando o preço")}
      >
        ···
      </span>
    ) : (
      <>—</>
    );
  const change = sparklineChange(closes) ?? 0;
  const tone = change > 0 ? "up" : change < 0 ? "down" : "flat";
  const label = `Preço nas últimas ${hours}h: ${change > 0 ? "+" : change < 0 ? "−" : ""}${Math.abs(change).toFixed(1)}%`;
  return (
    <svg
      className={`scan-sparkline ${tone}`}
      viewBox="0 0 80 28"
      width="80"
      height="28"
      role="img"
      aria-label={uiText(label)}
    >
      <title>{uiText(label)}</title>
      <polyline
        points={sparklinePoints(closes, 80, 28)}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Share of buys in a buy/sell split, in percent; undefined without both
 * sides known or with no flow at all. */
export function buyPercent(buy?: number, sell?: number) {
  if (buy === undefined || sell === undefined) return undefined;
  const total = buy + sell;
  return total > 0 ? (buy / total) * 100 : undefined;
}

/** A volume figure with the token's buy/sell split under it (green buys,
 * red sells), as in Fabriq's volume columns. No bar without the split. */
export function VolumeWithFlow({
  text,
  buy,
  sell,
  window,
  change,
}: {
  text: string;
  buy?: number;
  sell?: number;
  /** The split's window, for the hint ("1h", "24h"). */
  window: string;
  /** The volume against the stretch before it, under the value (HawkFi
   * review, package 4). */
  change?: VolumeChange;
}) {
  const share = buyPercent(buy, sell);
  if (share === undefined && !change) return <>{uiText(text)}</>;
  const label =
    share === undefined
      ? undefined
      : `Compras ${share.toFixed(0)}% · vendas ${(100 - share).toFixed(0)}% do token em ${window}, somando todas as pools dele (Jupiter)`;
  return (
    <span className="scan-volume-flow" title={uiText(label)}>
      {uiText(text)}
      {change && <VolumeChangeText change={change} />}
      {share !== undefined && (
        <span className="scan-flow-bar" role="img" aria-label={uiText(label)}>
          <span className="buy" style={{ width: `${share}%` }} />
        </span>
      )}
    </span>
  );
}
/** "+35%" under a volume, its tone by the sign; the hint says against
 * what. */
export function VolumeChangeText({ change }: { change: VolumeChange }) {
  const { percent, against } = change;
  const sign = percent > 0.5 ? "+" : percent < -0.5 ? "−" : "";
  const abs = Math.abs(percent);
  const text = `${sign}${abs >= 1000 ? compactNumber(abs) : Math.round(abs)}%`;
  return (
    <small
      className={`scan-volume-change ${sign === "+" ? "up" : sign === "−" ? "down" : ""}`}
      title={uiText(`Volume ${against}: ${text}`)}
    >
      {uiText(text)}
    </small>
  );
}
