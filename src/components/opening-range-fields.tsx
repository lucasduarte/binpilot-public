"use client";
import { uiText } from "@/lib/i18n";
import { numberFormat } from "@/lib/display-format";
import { autoGridRange, type AutoGridSettings } from "@/lib/auto-grid-policy";
import { gridSolSide, realRange, viewBin } from "@/lib/grid-mirror";
import { headroomPercent, roomSide } from "@/lib/headroom";
import { valueScaleText } from "@/lib/market-cap-scale";
import { tokenIsInverted } from "@/lib/token-side";
import type { Pool, Strategy } from "@/lib/types";
import { ageSpan } from "@/lib/data-age";
import { POOL_PRICE_STALE_MS, poolSeenAt } from "@/lib/opening-pool";
import { BusyButton } from "./busy-button";
import { useNow } from "./use-now";
import { DecimalField } from "./decimal-field";
import { OpeningPriceChart, usePoolValueScale } from "./opening-price-chart";
import { OpeningPriceSpans } from "./opening-price-spans";
import type { RangeMode } from "./auto-grid-toggle";
import { Distribution } from "./terminal-presentation";
import { TokenAvatar, TokenLabel, TokenPair } from "./token-avatar";

const number = (n: number) =>
  numberFormat({ maximumFractionDigits: 10 }).format(n);

/** The "Faixa" tab of the opening: its fields, short enough for the wizard to
 * fit a laptop screen without a scrollbar. `range`: what these percents are in
 * this pool, null when they hold no bin. */
export function OpeningRangeFields({
  pool,
  strategy,
  rangeMode,
  lower,
  upper,
  range,
  maxBins,
  fallback,
  notice,
  onMode,
  onLower,
  onUpper,
  onPreset,
  onEdges,
  onReadPrice,
}: {
  pool: Pool | null;
  strategy: Strategy;
  rangeMode: RangeMode;
  lower: number;
  upper: number;
  range?: {
    minBin: number;
    maxBin: number;
    minPrice: number;
    maxPrice: number;
  } | null;
  maxBins: number;
  /** What an emptied field goes back to. */
  fallback: number;
  /** Why this is not the last range used. */
  notice?: string;
  onMode: (mode: RangeMode) => void;
  onLower: (percent: number) => void;
  onUpper: (percent: number) => void;
  onPreset: (percent: number) => void;
  /** Both edges at once, or the one this side has. */
  onEdges: (edges: { lower?: number; upper?: number }) => void;
  /** Reads the pool's price again; absent where the engine places the range
   * at the price of the moment. */
  onReadPrice?: () => Promise<unknown>;
}) {
  const width = range ? range.maxBin - range.minBin + 1 : undefined;
  const marketCap = usePoolValueScale(pool);
  const edges = rangeEdges(pool, range, marketCap);
  // The one token of the "room" range: SOL, or the pool's quote.
  const only = pool ? pool[roomSide(pool)] : undefined;
  const atDefault =
    (rangeMode === "ask" || lower === fallback) &&
    (rangeMode === "bid" || upper === fallback);
  return (
    <div className="opening-range">
      {notice && (
        <div className="notice" role="status">
          {uiText(notice)}
        </div>
      )}
      {pool && (
        <OpeningPriceChart pool={pool} range={range} marketCap={marketCap} />
      )}
      <div className="preset-row">
        {(
          [
            ["both", "Dois ativos"],
            ["bid", `Somente ${pool?.y.symbol} abaixo`],
            ["ask", `Somente ${pool?.x.symbol} acima`],
            ["room", `Só ${only?.symbol}, faixa dos dois lados`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            className={rangeMode === value ? "chip selected" : "chip"}
            onClick={() => onMode(value)}
          >
            {pool &&
              (value === "both" ? (
                <TokenPair pool={pool} />
              ) : (
                <TokenAvatar
                  token={
                    value === "room" ? only! : value === "bid" ? pool.y : pool.x
                  }
                />
              ))}
            {uiText(label)}
          </button>
        ))}
      </div>
      <Distribution
        strategy={strategy}
        count={width ?? 41}
        mode={rangeMode}
        binStep={pool?.binStep}
        {...(rangeMode === "room" || rangeMode === "both"
          ? roomPreview(pool, range)
          : {})}
      />
      {rangeMode === "room" && only && (
        <p className="opening-room-note" role="note">
          {uiText(
            `Entra só ${only.symbol}. Do outro lado do preço os bins nascem vazios: depois de uma queda, o Reshape espalha o que você comprou do preço até o topo da faixa, acima da entrada.`,
          )}
        </p>
      )}
      <div className="opening-range-fields">
        <div className="field-label">
          <label htmlFor="opening-lower">{uiText("Abaixo (%)")}</label>
          <span className="range-stepper">
            <button
              type="button"
              aria-label={uiText("Menos abaixo")}
              disabled={rangeMode === "ask" || !(lower > 0)}
              onClick={() => onLower(stepDown(lower))}
            >
              −
            </button>
            <DecimalField
              id="opening-lower"
              min={0}
              max={90}
              disabled={rangeMode === "ask"}
              value={rangeMode === "ask" ? 0 : lower}
              fallback={fallback}
              onChange={onLower}
            />
            <button
              type="button"
              aria-label={uiText("Mais abaixo")}
              disabled={rangeMode === "ask" || !(lower < 90)}
              onClick={() => onLower(stepUp(lower, 90))}
            >
              +
            </button>
          </span>
          {rangeMode !== "ask" && edges && (
            <small className="range-edge">{uiText(edges.below)}</small>
          )}
        </div>
        <div className="field-label">
          <label htmlFor="opening-upper">{uiText("Acima (%)")}</label>
          <span className="range-stepper">
            <button
              type="button"
              aria-label={uiText("Menos acima")}
              disabled={rangeMode === "bid" || !(upper > 0)}
              onClick={() => onUpper(stepDown(upper))}
            >
              −
            </button>
            <DecimalField
              id="opening-upper"
              min={0}
              max={500}
              disabled={rangeMode === "bid"}
              value={rangeMode === "bid" ? 0 : upper}
              fallback={fallback}
              onChange={onUpper}
            />
            <button
              type="button"
              aria-label={uiText("Mais acima")}
              disabled={rangeMode === "bid" || !(upper < 500)}
              onClick={() => onUpper(stepUp(upper, 500))}
            >
              +
            </button>
          </span>
          {rangeMode !== "bid" && edges && (
            <small className="range-edge">{uiText(edges.above)}</small>
          )}
        </div>
        <div className="preset-row">
          {(rangeMode === "bid"
            ? [1, 2, 5, 10, 50, 75, 80]
            : rangeMode === "room"
              ? [5, 10, 20, 50]
              : [1, 2, 5, 10]
          ).map((n) => (
            <button
              className={
                (
                  rangeMode === "bid"
                    ? lower === n
                    : rangeMode === "ask"
                      ? upper === n
                      : lower === n && upper === n
                )
                  ? "chip selected"
                  : "chip"
              }
              key={n}
              onClick={() => onPreset(n)}
            >
              {rangeMode === "bid" ? "−" : rangeMode === "ask" ? "+" : "±"}
              {n}%
            </button>
          ))}
          {!atDefault && (
            <button
              type="button"
              className="text-button"
              onClick={() => onPreset(fallback)}
              title={uiText(
                `Volta a faixa para ${formatPercent(fallback)} de cada lado`,
              )}
            >
              {uiText("Voltar ao padrão")}
            </button>
          )}
        </div>
      </div>
      {pool && (
        <OpeningPriceSpans
          pool={pool}
          mode={rangeMode}
          lower={lower}
          upper={upper}
          priceText={edgePrice(pool, marketCap)}
          onPick={onEdges}
        />
      )}
      <p className="opening-range-facts">
        <span>
          {uiText("Preço atual")} {number(pool?.price || 0)}{" "}
          {pool && <TokenLabel token={pool.y} />} {uiText("por")}{" "}
          {pool && <TokenLabel token={pool.x} />}
          {pool && onReadPrice && (
            <PoolPriceAge pool={pool} onRead={onReadPrice} />
          )}
        </span>
        {range && width !== undefined && (
          <span>
            {uiText("Faixa")} {number(range.minPrice)} →{" "}
            {number(range.maxPrice)} {uiText("· bins")} {uiText(range.minBin)} →{" "}
            {uiText(range.maxBin)} ·{" "}
            <span className={width > maxBins ? "amber-text" : ""}>
              {width} {uiText("de")} {uiText(maxBins)} {uiText("bins")}
            </span>
          </span>
        )}
      </p>
      {!range && (
        <div className="error-banner">
          {uiText(
            rangeMode === "room"
              ? ROOM_NEEDS_BOTH_SIDES
              : "A faixa precisa conter pelo menos um bin.",
          )}
        </div>
      )}
    </div>
  );
}

/** Beside the price the range is drawn from, once it is over a minute old:
 * how old, and the read of the price now (the percentages stay; the edges
 * follow the new price). */
export function PoolPriceAge({
  pool,
  onRead,
  now: fixed,
}: {
  pool: Pool;
  onRead: () => Promise<unknown>;
  now?: number;
}) {
  const clock = useNow();
  const now = fixed ?? clock;
  const at = poolSeenAt(pool, now || Date.now());
  if (now - at <= POOL_PRICE_STALE_MS) return null;
  return (
    <span className="data-age is-old opening-price-age" role="status">
      {uiText(`há ${ageSpan(now - at)}`)}
      <BusyButton
        className="text-button"
        busyText="Lendo o preço…"
        onPress={onRead}
      >
        {uiText("Atualizar preço")}
      </BusyButton>
    </span>
  );
}

/** What a range with room above the price still misses. */
export const ROOM_NEEDS_BOTH_SIDES =
  "A faixa precisa de bins dos dois lados do preço: preencha Abaixo e Acima.";

/** The preview of a range on both sides of the price: how many of its bins
 * are on each, and, with one token alone (headroom.ts), which side gets it. */
export function roomPreview(
  pool: Pool | null,
  range: { minBin: number; maxBin: number } | null | undefined,
) {
  if (!pool) return { filled: "below" as const };
  const active = pool.activeId;
  return {
    filled: roomSide(pool) === "y" ? ("below" as const) : ("above" as const),
    ...(range && active !== undefined
      ? {
          below: Math.max(0, active - range.minBin),
          above: Math.max(0, range.maxBin - active),
        }
      : {}),
  };
}

/** The bins of an Auto Grid with room above the price, as the engine draws
 * them at the opening (execution-build-open.ts): what the wizard's summary
 * says is what the position gets. Undefined without room above. */
export function gridRoomRange(
  pool: Pool | null | undefined,
  grid: AutoGridSettings | null | undefined,
) {
  const above = headroomPercent(grid);
  if (!pool || pool.activeId === undefined || !grid || !above) return undefined;
  const side = {
    solSide: gridSolSide({ mintX: pool.x.mint, mintY: pool.y.mint }),
  };
  const { minBin, maxBin } = realRange(
    side,
    autoGridRange(
      grid.widthPercent,
      pool.binStep,
      viewBin(side, pool.activeId),
      above,
    ),
  );
  return { minBin, maxBin };
}

const roundPct = (n: number) => Math.round(n * 100) / 100;
/** The − and + of a range field: 1 point up to 10%, 5 above. */
export const stepDown = (value: number) =>
  roundPct(Math.max(0, value > 10 ? value - 5 : value - 1));
export const stepUp = (value: number, max: number) =>
  roundPct(Math.min(max, value >= 10 ? value + 5 : value + 1));
const formatPercent = (n: number) => `${number(n)}%`;

type EdgeScale =
  | { at: (price: number) => number | undefined; scale: "mc" | "usd" }
  | undefined;
/** A pool price as the edges of the range are written (rangeEdges). */
function edgePrice(pool: Pool, marketCap: EdgeScale) {
  const scaled = marketCap && !tokenIsInverted(pool) ? marketCap : undefined;
  return (price: number) =>
    scaled ? valueScaleText(scaled.at(price), scaled.scale) : number(price);
}

/** Under each field: where that edge of the range is and how many bins
 * that side holds. The value is the token's market cap (or US$ price), as
 * the cards show it, in a TOKEN-SOL pool; the pool price in a SOL-TOKEN
 * pool, whose "abaixo" is the token going up (the fields are the pool's). */
export function rangeEdges(
  pool: Pool | null,
  range:
    | { minBin: number; maxBin: number; minPrice: number; maxPrice: number }
    | null
    | undefined,
  marketCap: EdgeScale,
) {
  if (!pool || !range) return undefined;
  const text = edgePrice(pool, marketCap);
  const active = pool.activeId;
  const bins = (n: number | undefined) =>
    n === undefined ? "" : ` · ${n} ${n === 1 ? "bin" : "bins"}`;
  return {
    below: `${text(range.minPrice)}${bins(active === undefined ? undefined : Math.max(0, active - range.minBin))}`,
    above: `${text(range.maxPrice)}${bins(active === undefined ? undefined : Math.max(0, range.maxBin - active))}`,
  };
}
