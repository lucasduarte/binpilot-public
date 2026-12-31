import { cardAmount, usdPrice } from "./card-format";
import { breakEven, positionOutcome } from "./position-outcome";
import { signedPercent } from "./range-level";
import Decimal from "decimal.js";
import { binPrice } from "./math";
import { compactUsd } from "./display-format";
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
import { rangeExitMoves, rangeReturnShort, rangeReturnText } from "./range-out";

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
/** The symbol of the compact list: 🟢 in the range, 🟡 glued to the price
 * (rangeGapAbove), 🔴 out of it. */
export const rangeDot = (position: Position) =>
  rangeSide(position) === "in"
    ? "🟢"
    : rangeGapAbove(position)?.glued
      ? "🟡"
      : "🔴";
/** Where the price is, for the card's title: "🟢 na faixa", "🟡 colada no
 * preço", "🔴 abaixo da faixa há 2 dias". Above or below in the token's price
 * (an inverted pool is mirrored, token-side.ts), whatever the pool's own.
 * `out`: how long it has been out ("há 2 dias"), when known. */
export const rangeStatus = (position: Position, out = "") => {
  const side = rangeSide(position);
  if (side === "in") return "🟢 na faixa";
  if (rangeGapAbove(position)?.glued) return "🟡 colada no preço";
  return `🔴 ${tokenRangeSide(position)} da faixa${out ? ` ${out}` : ""}`;
};
/** "acima" / "abaixo" of the range, in the token's price. */
export const tokenRangeSide = (
  position: Parameters<typeof rangeSide>[0] & { pool: Pick<Pool, "x" | "y"> },
) =>
  (rangeSide(position) === "above") !== tokenIsInverted(position.pool)
    ? "acima"
    : "abaixo";
/** "Agora $41.8M · sai com −2.9% ou +6.7%" in the range, "Agora $18.70M ·
 * rende se subir 3.3%" out of it: the token's market cap now (its price in
 * US$ or in the pool's quote without one) and what the price has to do.
 * `alone`: only the price (the move has its own line, rangeMoveLine). One
 * line on every card, so the price crossing an edge moves no button. */
export function nowForms(
  position: Position,
  value?: TokenValue,
  alone = false,
): string[][] {
  const usd = tokenValueUsd(value);
  const poolPrice =
    tokenPrice(position.pool, position.pool.price) ?? position.pool.price;
  const now = positiveNumber(usd)
    ? valueScaleText(usd, tokenValueScale(value))
    : pricedInDollars(position.pool)
      ? usdPrice(poolPrice)
      : formatPrice(poolPrice);
  const move = alone ? undefined : rangeMoveForms(position);
  return [[`Agora ${now}`], ...(move ? [move] : [])];
}
function rangeMoveForms(position: Position): string[] | undefined {
  const moves = rangeExitMoves(position);
  if (moves)
    return [
      `sai com ${moves.down} ou ${moves.up}`,
      `sai ${moves.down} / ${moves.up}`,
    ];
  if (rangeSide(position) === "in") return undefined;
  const short = rangeReturnShort(
    position,
    tokenRangeSide(position) === "acima" ? "above" : "below",
  );
  return short ? [short] : undefined;
}
/** The same move on a line of its own: "Sai da faixa com −2.9% ou +6.7%",
 * "Volta a render se subir 3.3%". Always a line. */
export function rangeMoveLine(position: Position) {
  const moves = rangeExitMoves(position);
  if (moves) return `Sai da faixa com ${moves.down} ou ${moves.up}`;
  if (rangeSide(position) === "in") return "Na faixa";
  return (
    rangeReturnText(
      position,
      tokenRangeSide(position) === "acima" ? "above" : "below",
    ) ?? "Fora da faixa"
  );
}
/** Prices at the range edges (bins stay internal): from where the lowest bin
 * starts to where the highest one ends, as the panel's card
 * (position-monitor.ts positionMetrics). */
export function rangeEdges(
  position: Pick<Position, "minBin" | "maxBin"> & {
    pool: Pick<Pool, "binStep" | "x" | "y">;
  },
) {
  const { pool } = position;
  const price = (bin: number) =>
    binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals);
  return { min: price(position.minBin), max: price(position.maxBin + 1) };
}
/** A range (bins) at its pool's active bin. */
export type RangeAt = Pick<Position, "minBin" | "maxBin" | "activeId"> & {
  pool: Pick<Pool, "binStep" | "x" | "y">;
};
/** Where the position breaks even, the fees so far included
 * (position-outcome.ts): "⚖️ Empata em $41.2M (−1.4%)", in the range's own
 * scale, and "Em dólar, empata em …" for a SOL pool the owner counts in
 * dollars (the bold result over it is in SOL). Always a line: what is not
 * known is a "—", so it never moves a button. */
export function breakEvenForms(
  position: Position,
  value?: TokenValue,
): string[][] {
  const outcome = positionOutcome(position);
  if (!outcome) return [["Empate —"]];
  const even = breakEven(outcome);
  const dollars =
    outcome.unit === "usd" && quoteOfPool(position.pool) !== "USDC";
  if (even.kind === "paid") return [["As taxas já pagaram a posição"]];
  if (even.kind === "short") {
    const missing = cardAmount(even.missing, outcome.unit);
    return [[`Faltam ${missing} de taxas para empatar`, `Faltam ${missing}`]];
  }
  const usd = tokenValueUsd(value);
  const level = positiveNumber(usd)
    ? valueScaleText((usd * even.price) / outcome.now, tokenValueScale(value))
    : pricedInDollars(position.pool)
      ? usdPrice(even.price)
      : formatPrice(even.price);
  const at = `${level} (${signedPercent((even.price / outcome.now - 1) * 100)})`;
  return [
    dollars
      ? [`Em dólar, empata em ${at}`, `Em $, empata em ${at}`]
      : [`Empata em ${at}`],
  ];
}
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
/** "📏 $640K ━━━●━━━ $1.5M" (the range edges in market cap, or in US$ price,
 * low → high: an inverted pool's bar is mirrored); without the token's value,
 * its prices "📏 0.0₅3123 ━━━●━━━ 0.0₅3912" (mirrored too, token-side.ts). */
export function rangeLine(position: Position, marketCapUsd?: TokenValue) {
  const cap = marketCapRange(position, marketCapUsd);
  if (cap) {
    const track = cap.inverted
      ? rangeTrack(-position.maxBin, -position.minBin, -position.activeId)
      : rangeTrack(position.minBin, position.maxBin, position.activeId);
    return `📏 ${valueScaleText(cap.low, cap.scale)} ${track} ${valueScaleText(cap.high, cap.scale)}`;
  }
  const { min, max } = rangeEdges(position);
  if (pricedInDollars(position.pool))
    return `📏 ${usdPrice(min)} ${rangeTrack(position.minBin, position.maxBin, position.activeId)} ${usdPrice(max)}`;
  if (tokenIsInverted(position.pool))
    return `📏 ${formatPrice(tokenPrice(position.pool, max))} ${rangeTrack(-position.maxBin, -position.minBin, -position.activeId)} ${formatPrice(tokenPrice(position.pool, min))}`;
  return `📏 ${formatPrice(min)} ${rangeTrack(position.minBin, position.maxBin, position.activeId)} ${formatPrice(max)}`;
}
/** The bar of that line alone ("━━━●━━━"), mirrored as it is there. */
export function positionTrack(position: Position, marketCapUsd?: TokenValue) {
  const cap = marketCapRange(position, marketCapUsd);
  const mirrored = cap
    ? cap.inverted
    : !pricedInDollars(position.pool) && tokenIsInverted(position.pool);
  return mirrored
    ? rangeTrack(-position.maxBin, -position.minBin, -position.activeId)
    : rangeTrack(position.minBin, position.maxBin, position.activeId);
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
