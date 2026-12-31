import type { OpeningRangeMode } from "./headroom";
import Decimal from "decimal.js";
import type { Strategy } from "./types";
export function toAtomic(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error("Casas decimais do token inválidas.");
  if (!/^\d+(\.\d+)?$/.test(value))
    throw new Error("Informe uma quantidade positiva válida.");
  const [whole, fraction = ""] = value.split(".");
  // Validate the original digits before scaling: Decimal's default precision
  // can round an excess fractional digit away even before isInteger().
  if (/[1-9]/.test(fraction.slice(decimals)))
    throw new Error(`Este token aceita até ${decimals} casas decimais.`);
  const atomic =
    (whole + fraction.slice(0, decimals).padEnd(decimals, "0")).replace(
      /^0+/,
      "",
    ) || "0";
  const max = "18446744073709551615";
  if (
    atomic.length > max.length ||
    (atomic.length === max.length && atomic > max)
  )
    throw new Error("Quantidade fora dos limites do token.");
  return atomic;
}
export function binPrice(
  bin: number,
  step: number,
  xDecimals: number,
  yDecimals: number,
): number {
  return new Decimal(1)
    .add(new Decimal(step).div(10000))
    .pow(bin)
    .mul(new Decimal(10).pow(xDecimals - yDecimals))
    .toNumber();
}
export function priceBin(
  price: number,
  step: number,
  xDecimals: number,
  yDecimals: number,
  rounding: "up" | "down",
): number {
  if (!(price > 0) || !(step > 0))
    throw new Error("Preço e bin step devem ser positivos.");
  const raw = new Decimal(price)
    .div(new Decimal(10).pow(xDecimals - yDecimals))
    .ln()
    .div(new Decimal(1).add(new Decimal(step).div(10000)).ln())
    .toNumber();
  return rounding === "up" ? Math.ceil(raw - 1e-9) : Math.floor(raw + 1e-9);
}
export function rangeFromPercent(
  price: number,
  lower: number,
  upper: number,
  step: number,
  xd: number,
  yd: number,
) {
  const minBin = priceBin(price * (1 - lower / 100), step, xd, yd, "up");
  const maxBin = priceBin(price * (1 + upper / 100), step, xd, yd, "down");
  if (maxBin < minBin) throw new Error("A faixa não contém nenhum bin.");
  return {
    minBin,
    maxBin,
    minPrice: binPrice(minBin, step, xd, yd),
    maxPrice: binPrice(maxBin, step, xd, yd),
  };
}
export function liquidityRange(
  price: number,
  lower: number,
  upper: number,
  step: number,
  xd: number,
  yd: number,
  mode: OpeningRangeMode,
  activeId?: number,
) {
  const active = activeId ?? priceBin(price, step, xd, yd, "down");
  const range = rangeFromPercent(
    price,
    mode === "ask" ? 0 : lower,
    mode === "bid" ? 0 : upper,
    step,
    xd,
    yd,
  );
  if (mode === "bid") range.maxBin = Math.min(range.maxBin, active - 1);
  if (mode === "ask") range.minBin = Math.max(range.minBin, active + 1);
  // One token alone needs a bin of its own side, and the range at least one
  // past the price (headroom.ts); its own side is judged by the engine.
  if (mode === "room" && (range.minBin >= active || range.maxBin <= active))
    throw new Error("A faixa precisa de bins dos dois lados do preço.");
  if (range.maxBin < range.minBin)
    throw new Error("A faixa não contém bins deste lado do preço.");
  range.minPrice = binPrice(range.minBin, step, xd, yd);
  range.maxPrice = binPrice(range.maxBin, step, xd, yd);
  return range;
}
export function weights(
  strategy: Strategy,
  size: number,
  mode: "both" | "bid" | "ask" = "both",
  binStep = 100,
): number[] {
  if (!Number.isInteger(size) || size < 1 || size > 1400)
    throw new Error("Faixa de bins inválida.");
  if (strategy === "bidask-spot") {
    const spot = weights("spot", size, mode);
    const bidask = weights("bidask", size, mode);
    if (mode === "ask") {
      if (!Number.isFinite(binStep) || binStep <= 0)
        throw new Error("Bin step inválido.");
      // Each half has the same token X budget, rather than the same quote value.
      // Normalize the SDK's quote-value profiles by their X amount first.
      const inversePrices = spot.map((_, i) =>
        Math.exp(-i * Math.log1p(binStep / 10000)),
      );
      const spotX = spot.reduce(
        (sum, weight, i) => sum + weight * inversePrices[i],
        0,
      );
      const bidaskX = bidask.reduce(
        (sum, weight, i) => sum + weight * inversePrices[i],
        0,
      );
      const raw = spot.map((weight, i) => weight / spotX + bidask[i] / bidaskX);
      const total = raw.reduce((sum, weight) => sum + weight, 0);
      return raw.map((weight) => weight / total);
    }
    return bidask.map((value, i) => (value + spot[i]) / 2);
  }
  const raw = Array.from({ length: size }, (_, i) => {
    // The SDK uses a linear ramp when the active bin is outside the range.
    // Bins run from lower to higher price: bid approaches it from the left,
    // ask moves away from it to the right.
    if (mode !== "both") {
      if (strategy === "spot") return 1;
      const ascending =
        (strategy === "curve" && mode === "bid") ||
        (strategy === "bidask" && mode === "ask");
      return ascending ? i + 1 : size - i;
    }
    const distance =
      size === 1 ? 0 : Math.abs(i - (size - 1) / 2) / ((size - 1) / 2);
    return strategy === "spot"
      ? 1
      : strategy === "curve"
        ? 0.15 + 0.85 * (1 - distance)
        : 0.15 + 0.85 * distance;
  });
  const total = raw.reduce((a, b) => a + b, 0);
  return raw.map((n) => n / total);
}
export function portfolioPnl(
  initial: number,
  current: number,
  deposits: number,
  withdrawals: number,
): number {
  return new Decimal(current)
    .minus(initial)
    .minus(deposits)
    .plus(withdrawals)
    .toNumber();
}
export function csv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  const escape = (x: unknown) => {
    let s = String(x ?? "");
    // Only text can be a formula. A number keeps its sign: with the
    // apostrophe a spreadsheet read every negative flow as text and left it
    // out of the sums.
    if (
      !(typeof x === "number" && Number.isFinite(x)) &&
      /^[=+@\-\t\r]/.test(s)
    )
      s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  return [
    headers.map(escape).join(","),
    ...rows.map((r) => headers.map((h) => escape(r[h])).join(",")),
  ].join("\r\n");
}
