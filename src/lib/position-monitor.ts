import Decimal from "decimal.js";
import { formatNumber } from "./display-format";
import { binPrice } from "./math";
import { SOL } from "./tokens";
import type { Position } from "./types";

export function positionMetrics(p: Position) {
  const lower = binPrice(
    p.minBin,
    p.pool.binStep,
    p.pool.x.decimals,
    p.pool.y.decimals,
  );
  const upper = binPrice(
    p.maxBin + 1,
    p.pool.binStep,
    p.pool.x.decimals,
    p.pool.y.decimals,
  );
  const price = p.pool.price;
  const ownedFeeX = p.feesOwnedByWallet === false ? "0" : p.feeX;
  const ownedFeeY = p.feesOwnedByWallet === false ? "0" : p.feeY;
  const quote = (x: string, y: string) =>
    new Decimal(x).mul(price).add(y).toNumber();
  const sol = (x: string, y: string) =>
    p.pool.y.mint === SOL
      ? quote(x, y)
      : p.pool.x.mint === SOL && price > 0
        ? new Decimal(y).div(price).add(x).toNumber()
        : undefined;
  return {
    lower,
    upper,
    toLower: price > 0 ? (1 - lower / price) * 100 : undefined,
    toUpper: price > 0 ? (upper / price - 1) * 100 : undefined,
    outsidePercent:
      price > 0
        ? p.activeId < p.minBin
          ? (1 - price / lower) * 100
          : (price / upper - 1) * 100
        : undefined,
    valueSol: p.valuation ? p.valueSol : sol(p.amountX, p.amountY),
    feesSol: p.valuation ? p.feesSol : sol(ownedFeeX, ownedFeeY),
    valueQuote: quote(p.amountX, p.amountY),
    feesQuote: quote(ownedFeeX, ownedFeeY),
    activeShare: !p.inRange
      ? 0
      : p.bins?.find((b) => b.id === p.activeId)?.sharePercent,
    marker: Math.max(
      0,
      Math.min(
        100,
        ((p.activeId - p.minBin + 0.5) / (p.maxBin - p.minBin + 1)) * 100,
      ),
    ),
  };
}

const splitText = (percent: number) =>
  percent > 0 && percent < 0.1
    ? "<0.1%"
    : percent > 99.9 && percent < 100
      ? ">99.9%"
      : `${formatNumber(percent, { maximumFractionDigits: 1 })}%`;
/** How the liquidity is split between the two tokens at the pool price, in
 * percent of its value: the SOL side first, otherwise in pair order.
 * Undefined without liquidity or a usable price, never an invented split. */
export function positionSplit(p: Position) {
  const x = Number(p.amountX) * p.pool.price;
  const y = Number(p.amountY);
  const total = x + y;
  if (!(x >= 0) || !(y >= 0) || !(total > 0) || !Number.isFinite(total))
    return undefined;
  const side = (token: "x" | "y", value: number) => {
    const percent = (value / total) * 100;
    return { token, percent, text: splitText(percent) };
  };
  const sides = [side("x", x), side("y", y)];
  return p.pool.y.mint === SOL ? sides.reverse() : sides;
}

export type BinComposition = "x" | "y" | "mixed" | "unknown";

export function binCompositionLabel(p: Position, composition: BinComposition) {
  if (composition === "unknown") return "Composição indisponível";
  const solPair = p.pool.x.mint === SOL || p.pool.y.mint === SOL;
  if (composition === "mixed")
    return solPair ? "Parcialmente preenchido · dois ativos" : "Dois ativos";
  const token = p.pool[composition];
  return solPair
    ? token.mint === SOL
      ? "SOL disponível"
      : `Preenchido · ${token.symbol}`
    : token.symbol;
}

export function positionBars(p: Position, limit = 140) {
  const count = p.maxBin - p.minBin + 1;
  if (count < 1 || limit < 1) return [];
  const bins = new Map((p.bins || []).map((b) => [b.id, b]));
  const composition = (id: number): BinComposition => {
    const bin = bins.get(id);
    if (bin?.amountX === undefined || bin.amountY === undefined)
      return "unknown";
    const x = new Decimal(bin.amountX).gt(0);
    const y = new Decimal(bin.amountY).gt(0);
    return x && y ? "mixed" : x ? "x" : y ? "y" : "unknown";
  };
  // Every bar covers the same number of bins so all bars have equal width:
  // one bar per bin up to `limit`, otherwise fixed groups of `per` bins.
  const per = Math.ceil(count / limit);
  const spans: { start: number; end: number; composition: BinComposition }[] =
    [];
  for (let start = p.minBin; start <= p.maxBin; start += per) {
    const end = Math.min(p.maxBin, start + per - 1);
    const kinds = new Set<BinComposition>();
    for (let id = start; id <= end; id++) kinds.add(composition(id));
    kinds.delete("unknown");
    const kind: BinComposition =
      kinds.size === 0 ? "unknown" : kinds.size === 1 ? [...kinds][0] : "mixed";
    spans.push({ start, end, composition: kind });
  }
  const buckets = spans.map(({ start, end, composition }) => {
    let liquidity = new Decimal(0),
      amountX = new Decimal(0),
      amountY = new Decimal(0),
      share = 0,
      shared = 0,
      amountsKnown = true;
    for (let id = start; id <= end; id++) {
      const bin = bins.get(id);
      liquidity = liquidity.add(bin?.liquidity || 0);
      if (bin?.amountX === undefined || bin.amountY === undefined)
        amountsKnown = false;
      else {
        amountX = amountX.add(bin.amountX);
        amountY = amountY.add(bin.amountY);
      }
      if (bin && Number.isFinite(bin.sharePercent)) {
        share += bin.sharePercent;
        shared++;
      }
    }
    return {
      start,
      end,
      composition,
      // Per-bin SDK amounts are atomic; display them in token units.
      amountX: amountsKnown
        ? amountX.div(new Decimal(10).pow(p.pool.x.decimals)).toNumber()
        : undefined,
      amountY: amountsKnown
        ? amountY.div(new Decimal(10).pow(p.pool.y.decimals)).toNumber()
        : undefined,
      sharePercent: shared ? share / shared : undefined,
      // Mean per bin avoids artificial peaks when a bucket spans two bins
      // and its neighbor spans one. Width still represents the full span.
      liquidity: liquidity.div(end - start + 1),
      active: p.activeId >= start && p.activeId <= end,
    };
  });
  const max = Decimal.max(1, ...buckets.map((b) => b.liquidity));
  return buckets.map((b) => ({
    start: b.start,
    end: b.end,
    active: b.active,
    composition: b.composition,
    label: binCompositionLabel(p, b.composition),
    filled:
      (b.composition === "x" && p.pool.y.mint === SOL) ||
      (b.composition === "y" && p.pool.x.mint === SOL),
    height: b.liquidity.div(max).mul(100).toNumber(),
    funded: b.liquidity.gt(0),
    /** Token amounts of the position summed over the bar's bins (undefined
     * when any bin lacks a reading); share is the mean per-bin share. */
    amountX: b.amountX,
    amountY: b.amountY,
    sharePercent: b.sharePercent,
    /** Price range covered by the bar: lower edge of `start` to the upper
     * edge of `end`, matching positionMetrics' range bounds. */
    minPrice: binPrice(
      b.start,
      p.pool.binStep,
      p.pool.x.decimals,
      p.pool.y.decimals,
    ),
    maxPrice: binPrice(
      b.end + 1,
      p.pool.binStep,
      p.pool.x.decimals,
      p.pool.y.decimals,
    ),
  }));
}
