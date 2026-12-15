import { QUOTE_DECIMALS } from "./quote";
import { jupiterPrices, verifiedMarketPrices } from "./jupiter-prices";
import { rpc } from "./meteora";
import {
  followFeeEstimate,
  followFeeEstimateUsd,
  followFeePace,
  followFeePaceUsd,
  poolFeePace,
  poolFeePaceUsd,
  type FeePace,
  type FeePaceUsd,
} from "./range-follow-budget";
import { indexedPoolMetrics, readKnownPositions } from "./meteora";
import { SOL } from "./tokens";
import { logSwallowed } from "./diagnostic-log";
import type { RangeFollowRule } from "./types";

export type FeeEstimate = ReturnType<typeof followFeeEstimate>;
const feePaceCache = new Map<string, { at: number; pace: FeeEstimate }>();
const FEE_PACE_TTL_MS = 5 * 60_000;
/** Fee pace for the cost gate, read only when a move is due and the gate is
 * enabled, then reused for 5 minutes: the pool's 24 h fees × this position's
 * share of the pool TVL, or the position's own claimed + pending pace when
 * that is higher. Unknown only when neither can be computed. */
export async function feePace(rule: RangeFollowRule): Promise<FeeEstimate> {
  const key = `${rule.wallet}:${rule.position}`;
  const cached = feePaceCache.get(key);
  if (cached && Date.now() - cached.at < FEE_PACE_TTL_MS) return cached.pace;
  let own: FeePace = { reason: "leitura das taxas da posição falhou" };
  let pool: FeePace = { reason: "métricas de taxas da pool indisponíveis" };
  try {
    const [read, indexed] = await Promise.all([
      readKnownPositions(rule.wallet, [rule.position], {
        includeHistory: true,
      }),
      indexedPoolMetrics(rule.pool).catch(
        (error) => (logSwallowed("range-follow:feePace#1", error), undefined),
      ),
    ]);
    const position = read.positions.find((p) => p.address === rule.position);
    if (position) {
      own = followFeePace(position);
      const metrics =
        indexed ?? (position.pool.tvl > 0 ? position.pool : undefined);
      const amountX = Number(position.amountX),
        amountY = Number(position.amountY);
      // A followed position holds SOL only (the quote side).
      const positionSol =
        typeof position.valueSol === "number" && position.valueSol > 0
          ? position.valueSol
          : position.pool.y.mint === SOL && amountX === 0
            ? amountY
            : // A SOL-TOKEN pool: SOL is the first token.
              position.pool.x.mint === SOL && amountY === 0
              ? amountX
              : undefined;
      pool = poolFeePace({
        // An indexed window that is missing is unknown, not zero.
        fees24hUsd: metrics?.feesByWindow
          ? metrics.feesByWindow["24h"]
          : metrics?.fees24h,
        tvlUsd: metrics?.tvl,
        positionSol,
        positionUsd: position.valueUsd,
      });
    } else own = { reason: "posição não encontrada na leitura de taxas" };
  } catch (error) {
    logSwallowed("range-follow:feePace#2", error);
    /* own/pool keep their "unavailable" reasons: the gate fails closed. */
  }
  const pace = followFeeEstimate(pool, own);
  feePaceCache.delete(key);
  feePaceCache.set(key, { at: Date.now(), pace });
  while (feePaceCache.size > 200)
    feePaceCache.delete(feePaceCache.keys().next().value!);
  return pace;
}
export type FeeEstimateUsd = ReturnType<typeof followFeeEstimateUsd>;
const feePaceUsdCache = new Map<string, { at: number; pace: FeeEstimateUsd }>();
/** `feePace` for a rule of the dollar world: the same reads, in US$ per hour
 * (the position's `valueUsd`/`feesUsd`, the pool's fees and TVL in US$). The
 * cache is apart, so a SOL pace is never served to a USDC rule. Unknown only
 * when neither the pool estimate nor the position's own pace exists. */
export async function feePaceUsd(
  rule: RangeFollowRule,
): Promise<FeeEstimateUsd> {
  const key = `${rule.wallet}:${rule.position}`;
  const cached = feePaceUsdCache.get(key);
  if (cached && Date.now() - cached.at < FEE_PACE_TTL_MS) return cached.pace;
  let own: FeePaceUsd = { reason: "leitura das taxas da posição falhou" };
  let pool: FeePaceUsd = { reason: "métricas de taxas da pool indisponíveis" };
  try {
    const [read, indexed] = await Promise.all([
      readKnownPositions(rule.wallet, [rule.position], {
        includeHistory: true,
      }),
      indexedPoolMetrics(rule.pool).catch(
        (error) => (
          logSwallowed("range-follow:feePaceUsd#1", error),
          undefined
        ),
      ),
    ]);
    const position = read.positions.find((p) => p.address === rule.position);
    if (position) {
      own = followFeePaceUsd(position);
      const metrics =
        indexed ?? (position.pool.tvl > 0 ? position.pool : undefined);
      pool = poolFeePaceUsd({
        fees24hUsd: metrics?.feesByWindow
          ? metrics.feesByWindow["24h"]
          : metrics?.fees24h,
        tvlUsd: metrics?.tvl,
        positionUsd: position.valueUsd,
      });
    } else own = { reason: "posição não encontrada na leitura de taxas" };
  } catch (error) {
    logSwallowed("range-follow:feePaceUsd#2", error);
    /* own/pool keep their "unavailable" reasons: the gate fails closed. */
  }
  const pace = followFeeEstimateUsd(pool, own);
  feePaceUsdCache.delete(key);
  feePaceUsdCache.set(key, { at: Date.now(), pace });
  while (feePaceUsdCache.size > 200)
    feePaceUsdCache.delete(feePaceUsdCache.keys().next().value!);
  return pace;
}
/** The SOL price in US$ to convert a network cost (fees, rent, tips: SOL in
 * both worlds) into the dollar world's ledger. VERIFIED: Jupiter's price for
 * wrapped SOL, 9 decimals, whose block is fresh against the RPC's own slot
 * (verifiedMarketPrices); never a default, never a stale or unchecked one.
 * undefined when it cannot be proven now: the caller refuses or waits. */
export async function verifiedSolUsd(): Promise<number | undefined> {
  const read = await Promise.all([
    rpc().getSlot("confirmed"),
    jupiterPrices([SOL]),
  ]).catch(
    (error) => (logSwallowed("range-follow:verifiedSolUsd", error), undefined),
  );
  if (!read) return undefined;
  const [slot, result] = read;
  const price = verifiedMarketPrices(result.prices, slot).prices[SOL];
  return price &&
    price.decimals === QUOTE_DECIMALS.SOL &&
    Number.isFinite(price.usd) &&
    price.usd > 0
    ? price.usd
    : undefined;
}
/** A booking that waited for the SOL price is tried again this often. */
export const SOL_USD_RETRY_MS = 30_000;
export const SOL_USD_MISSING =
  "Preço do SOL em dólar indisponível para registrar o custo do movimento (taxas e aluguel são em SOL). Nada foi enviado; tento de novo sozinho.";
export const SOL_USD_MISSING_LANDED =
  "Preço do SOL em dólar indisponível para registrar o custo do movimento que confirmou (taxas e aluguel são em SOL). Registro assim que o preço voltar; nada novo é enviado antes.";
/** The same for a send that did not land (refused or failed): it paid its
 * network fees all the same. */
export const SOL_USD_MISSING_UNLANDED =
  "Preço do SOL em dólar indisponível para registrar a taxa do envio que não entrou (taxas são em SOL). Registro assim que o preço voltar; nada novo é enviado antes.";
