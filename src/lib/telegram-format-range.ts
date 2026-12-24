import { usdPrice } from "./card-format";
import Decimal from "decimal.js";
import { binPrice } from "./math";
import { compactUsd, formatNumber } from "./display-format";
import {
  marketCapEdges,
  marketCapScale,
  marketCapToken,
  tokenValueScale,
  tokenValueUsd,
  valueScaleLabel,
  valueScaleText,
  type TokenValue,
} from "./market-cap-scale";
import type { AtomicZapFallbackCode } from "./atomic-zap-fallback";
import { SOL } from "./tokens";
import { quoteOfPool } from "./quote";
import { rangeGluedBelowPrice } from "./range-follow-policy";
import { pricedInDollars, tokenIsInverted, tokenPrice } from "./token-side";
import type { Pool, Position } from "./types";
import { formatPrice } from "./telegram-format-basics";

/** Where the active bin sits in the range: ▕───●────▏, ◀▕────▏ (below),
 * ▕────▏▶ (above). Linear in bins = logarithmic in price, like the chart. */
export function rangeBar(
  minBin: number,
  maxBin: number,
  activeId: number,
  width = 10,
) {
  const track = "─".repeat(width);
  if (activeId < minBin) return `◀▕${track}▏`;
  if (activeId > maxBin) return `▕${track}▏▶`;
  const span = maxBin - minBin;
  const index =
    span <= 0
      ? Math.floor(width / 2)
      : Math.round(((activeId - minBin) / span) * (width - 1));
  return `▕${"─".repeat(index)}●${"─".repeat(width - 1 - index)}▏`;
}
/** Compact bar for cards: "━━━●━━━", "◀━━━━━━━", "━━━━━━━▶". */
export function rangeTrack(
  minBin: number,
  maxBin: number,
  activeId: number,
  width = 7,
) {
  const track = "━".repeat(width);
  if (activeId < minBin) return `◀${track}`;
  if (activeId > maxBin) return `${track}▶`;
  const span = maxBin - minBin;
  const index =
    span <= 0
      ? Math.floor(width / 2)
      : Math.round(((activeId - minBin) / span) * (width - 1));
  return `${"━".repeat(index)}●${"━".repeat(width - 1 - index)}`;
}
export type RangeSide = "in" | "below" | "above";
export const rangeSide = (
  position: Pick<Position, "minBin" | "maxBin" | "activeId">,
): RangeSide =>
  position.activeId < position.minBin
    ? "below"
    : position.activeId > position.maxBin
      ? "above"
      : "in";
/** How far above its range the price of a SOL-quoted pool is: the bins
 * between the range's top and the active bin, and how much the price has to
 * fall (percent, from the bin step) to be back in it. `glued`: the range is
 * as close as it can be (its top one bin under the price, the follower's own
 * test: rangeGluedBelowPrice) and holds SOL only, as the follower requires
 * (follow-rebalance.ts assertSolOnly): it is where every move of a follower
 * with the smallest distance leaves the position, not a follower that failed.
 * Undefined in the range, below it, or in a pool not quoted in SOL.
 *
 * Words and symbols only: what decides anything by "in or out of the range"
 * (the TP/SL's time out of range, taxas ao sair por cima, the follower)
 * reads the bins, never this. */
export function rangeGapAbove(
  position: Pick<
    Position,
    "minBin" | "maxBin" | "activeId" | "amountX" | "amountY"
  > & { pool: Pick<Pool, "binStep" | "x" | "y"> },
) {
  const { pool } = position;
  const bins = position.activeId - position.maxBin;
  if (
    (pool.y.mint !== SOL && quoteOfPool(pool) !== "USDC") ||
    pool.x.mint === SOL ||
    !Number.isSafeInteger(bins) ||
    bins < 1 ||
    !(pool.binStep > 0)
  )
    return undefined;
  const percent = (1 - (1 + pool.binStep / 10_000) ** -bins) * 100;
  if (!Number.isFinite(percent)) return undefined;
  let solOnly = false;
  try {
    // Less than one atomic unit of token is residue of the share arithmetic.
    solOnly =
      new Decimal(position.amountX || "0")
        .mul(new Decimal(10).pow(pool.x.decimals))
        .lt(1) && new Decimal(position.amountY || "0").gt(0);
  } catch {
    /* an unreadable amount is not SOL only */
  }
  return {
    bins,
    percent,
    glued: solOnly && rangeGluedBelowPrice(position),
  };
}
/** "≈1.23%": two decimals under 10, one under 100, none above. A value
 * below 100 is never printed as 100 (99.95 and up read "≈99.9%"). */
const gapPercent = (percent: number) => {
  const text = formatNumber(percent, {
    maximumFractionDigits: percent < 10 ? 2 : percent < 100 ? 1 : 0,
  });
  return `≈${percent < 100 && text === "100" ? "99.9" : text}%`;
};
const binsText = (bins: number) => `${bins} ${bins === 1 ? "bin" : "bins"}`;
/** Where the price is in the range, one line that EVERY card has (a line
 * that came and went as the price crossed the range's top moved the
 * buttons under it):
 *   "🟢 Topo a 8 bins · base a 12 bins"        in the range
 *   "🟡 Entra na faixa se cair 1 bin (≈1.23%)" glued to the price
 *   "🔴 12 bins acima · entra se cair ≈13.8%"  above it
 *   "🔴 12 bins abaixo · entra se subir ≈16.1%" below it
 * The percent is how much the price has to move to be back in the range,
 * from the bin step. `inverted` as rangeStatus: the words follow an inverted
 * pool's token (its top is the range's lowest bin). */
export function rangeDetailLine(
  position: Parameters<typeof rangeGapAbove>[0],
  inverted = false,
) {
  // Mirrored for an inverted pool, like its bar (rangeLine).
  const [min, max, active] = inverted
    ? [-position.maxBin, -position.minBin, -position.activeId]
    : [position.minBin, position.maxBin, position.activeId];
  if (active >= min && active <= max)
    return `🟢 Topo a ${binsText(max - active)} · base a ${binsText(active - min)}`;
  const above = active > max;
  const bins = above ? active - max : min - active;
  const step = 1 + position.pool.binStep / 10_000;
  const percent = above ? (1 - step ** -bins) * 100 : (step ** bins - 1) * 100;
  const move =
    position.pool.binStep > 0 && Number.isFinite(percent)
      ? gapPercent(percent)
      : "";
  if (!inverted && rangeGapAbove(position)?.glued)
    return `🟡 Entra na faixa se cair 1 bin${move ? ` (${move})` : ""}`;
  return `🔴 ${binsText(bins)} ${above ? "acima" : "abaixo"} · entra se ${above ? "cair" : "subir"}${move ? ` ${move}` : ""}`;
}
/** The symbol of the compact list: 🟢 in the range, 🟡 glued to the price
 * (rangeGapAbove), 🔴 out of it. */
export const rangeDot = (position: Position) =>
  rangeSide(position) === "in"
    ? "🟢"
    : rangeGapAbove(position)?.glued
      ? "🟡"
      : "🔴";
/** `inverted`: an inverted pool (SOL is X, token-side.ts), where the pool
 * price below the range is the token's price (and market cap) above it. */
export const rangeStatus = (position: Position, inverted = false) => {
  const side = rangeSide(position);
  if (side === "in") return "🟢 na faixa";
  if (rangeGapAbove(position)?.glued) return "🟡 colada no preço";
  return `🔴 fora · ${(side === "above") !== inverted ? "acima" : "abaixo"}`;
};
/** Prices at the range edges (bins stay internal). */
export function rangeEdges(
  position: Pick<Position, "minBin" | "maxBin"> & {
    pool: Pick<Pool, "binStep" | "x" | "y">;
  },
) {
  const { pool } = position;
  const price = (bin: number) =>
    binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals);
  return { min: price(position.minBin), max: price(position.maxBin) };
}
/** A range (bins) at its pool's active bin. */
export type RangeAt = Pick<Position, "minBin" | "maxBin" | "activeId"> & {
  pool: Pick<Pool, "binStep" | "x" | "y">;
};
const positiveNumber = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;
/** A range in its token's market cap (the range notices' scale), or in its
 * price in US$ when `value` is one (market-cap-scale.ts TokenValue): the
 * edges low → high, whether the pool is inverted (SOL is X) and the scale;
 * undefined without the token's current value (USD). */
export function marketCapRange(range: RangeAt, value?: TokenValue) {
  const marketCapUsd = tokenValueUsd(value);
  if (!positiveNumber(marketCapUsd)) return undefined;
  const { pool } = range;
  const token = marketCapToken(pool);
  if (!token) return undefined;
  const at = marketCapScale(
    pool,
    { mint: token.mint, usd: marketCapUsd },
    binPrice(range.activeId, pool.binStep, pool.x.decimals, pool.y.decimals),
  );
  const { min, max } = rangeEdges(range);
  const edges = at && marketCapEdges(at, min, max);
  return (
    edges && {
      ...edges,
      now: marketCapUsd,
      inverted: token.inverted,
      scale: tokenValueScale(value),
    }
  );
}
/** "MC $640K – $1.2M" with the token's market cap, "Preço $0.0₅64 –
 * $0.0₅12" with its price in US$; else the token's prices "0.0₅6253 –
 * 0.0₅763" (an inverted pool's are 1 / the pool's). */
export function rangeText(
  position: Parameters<typeof rangeEdges>[0] & { activeId?: number },
  marketCapUsd?: TokenValue,
) {
  const cap =
    position.activeId !== undefined
      ? marketCapRange(position as RangeAt, marketCapUsd)
      : undefined;
  if (cap)
    return `${valueScaleLabel(cap.scale)} ${valueScaleText(cap.low, cap.scale)} – ${valueScaleText(cap.high, cap.scale)}`;
  const { min, max } = rangeEdges(position);
  if (pricedInDollars(position.pool))
    return `Preço ${usdPrice(min)} – ${usdPrice(max)}`;
  if (tokenIsInverted(position.pool))
    return `${formatPrice(1 / max)} – ${formatPrice(1 / min)}`;
  return `${formatPrice(min)} – ${formatPrice(max)}`;
}
/** "📏 MC $640K ━━━●━━━ $1.5M" (the range edges in market cap, low → high:
 * an inverted pool's bar is mirrored); without it, the token's prices
 * "📏 0.0₅3123 ━━━●━━━ 0.0₅3912" (mirrored too, token-side.ts). */
export function rangeLine(position: Position, marketCapUsd?: TokenValue) {
  const cap = marketCapRange(position, marketCapUsd);
  if (cap) {
    const track = cap.inverted
      ? rangeTrack(-position.maxBin, -position.minBin, -position.activeId)
      : rangeTrack(position.minBin, position.maxBin, position.activeId);
    return `📏 ${valueScaleLabel(cap.scale)} ${valueScaleText(cap.low, cap.scale)} ${track} ${valueScaleText(cap.high, cap.scale)}`;
  }
  const { min, max } = rangeEdges(position);
  if (pricedInDollars(position.pool))
    return `📏 ${usdPrice(min)} ${rangeTrack(position.minBin, position.maxBin, position.activeId)} ${usdPrice(max)}`;
  if (tokenIsInverted(position.pool))
    return `📏 ${formatPrice(tokenPrice(position.pool, max))} ${rangeTrack(-position.maxBin, -position.minBin, -position.activeId)} ${formatPrice(tokenPrice(position.pool, min))}`;
  return `📏 ${formatPrice(min)} ${rangeTrack(position.minBin, position.maxBin, position.activeId)} ${formatPrice(max)}`;
}
/** "💎 MC $1.2M", "💲 Preço $0.0₅6907" with the token's price in US$;
 * without either the pool's price "💲 Preço 0.0₅6907". */
export const marketCapLine = (
  price: number,
  marketCapUsd?: TokenValue,
  /** Dollar world: the price is in US$ (USDC per token). */
  quote?: "USDC",
) => {
  const usd = tokenValueUsd(marketCapUsd);
  if (!positiveNumber(usd))
    return `💲 Preço ${quote === "USDC" ? usdPrice(price) : formatPrice(price)}`;
  const scale = tokenValueScale(marketCapUsd);
  return scale === "usd"
    ? `💲 Preço ${valueScaleText(usd, scale)}`
    : `💎 MC ${compactUsd(usd)}`;
};
/** Why a Zap Out goes by steps, short (the plan's fallback code). */
export const FALLBACK_SHORT: Record<AtomicZapFallbackCode, string> = {
  preview_unavailable: "prévia indisponível",
  non_sol_pair: "par sem SOL",
  range_too_wide: "faixa larga demais",
  pending_rewards: "recompensas pendentes",
  external_fee_owner: "taxas de outra carteira",
  token_program_unsupported: "programa de token",
  token_extensions_unsupported: "token com extensões",
  no_token_to_swap: "nada a converter",
  in_range: "posição na faixa",
  atomic_reverted: "atômica já falhou",
  token_kept: "token marcado para não vender",
  jupiter_configuration: "sem chave Jupiter",
  jupiter_auth: "chave Jupiter recusada",
  jupiter_rate_limit: "limite da Jupiter",
  quote_unavailable: "sem cotação",
  quote_incompatible: "cotação incompatível",
  price_impact_limit: "impacto acima do limite",
  instructions_unavailable: "instruções indisponíveis",
  route_unsupported: "rota incompatível",
  dlmm_route_unavailable: "rota Meteora indisponível",
  dlmm_quote_unavailable: "sem cotação na pool",
  dlmm_route_unsupported: "rota Meteora incompatível",
  accounts_unavailable: "contas indisponíveis",
  withdrawal_unsupported: "retirada incompatível",
  output_below_minimum: "abaixo do mínimo",
  transaction_too_large: "transação grande demais",
  simulation_failed: "simulação falhou",
  compute_limit: "limite de computação",
  quote_expired: "cotação expirou",
  signing_policy: "fora da política de assinatura",
  composition_failed: "montagem falhou",
  final_preparation_failed: "preparação falhou",
};
