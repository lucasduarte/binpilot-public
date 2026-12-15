import Decimal from "decimal.js";
import {
  reshapeBlockAmounts,
  type BlockRange,
  type BlockTarget,
} from "./reshape-blocks";
import { ladderBin, ladderRange } from "./split-ladder-model";
import { NEXT_FLOOR_MAX_BINS, NEXT_FLOOR_MIN_BINS } from "./next-floor-limits";

export { NEXT_FLOOR_MAX_BINS, NEXT_FLOOR_MIN_BINS };


/** Walking up from the bottom, a bin may hold this much more than the one
 * under it and still count as the same ramp (rounding of the deposit and of
 * the swaps that went through it). */
const RAMP_TOLERANCE = new Decimal("0.001");
const D = Decimal.clone({ precision: 50 });

export type FloorSide = { solSide?: "x" };

/** The line at the bottom of a position, in liquidity (raw units of Y). */
export type FloorRamp = {
  /** The deepest bin of the position that holds liquidity (a real bin). */
  edge: number;
  /** The line's liquidity at `edge`. */
  base: bigint;
  /** What the line grows per bin deeper (never below zero: flat is Spot). */
  slope: bigint;
  /** How many bins, from the bottom up, the line was read from. */
  bins: number;
};

type Bin = { id: number; amountX?: string; amountY?: string };

const RAW = /^\d{1,40}$/;

/** The ramp at the bottom of a position: from its deepest bin with
 * liquidity up, while each bin holds no more than the one under it (a Bid-Ask
 * grows deeper, a Spot is flat), the least-squares line of those bins.
 * A pt-BR refusal when there is no such ramp. */
export function floorRamp(
  bins: Bin[],
  binStep: number,
  side: FloorSide,
): FloorRamp | string {
  if (!(Number.isSafeInteger(binStep) && binStep > 0))
    return "Passo de bin da pool inválido.";
  const step = new D(1).plus(new D(binStep).div(10_000));
  const liquidity = new Map<number, Decimal>();
  for (const bin of bins) {
    const x = bin.amountX ?? "0",
      y = bin.amountY ?? "0";
    if (!Number.isSafeInteger(bin.id) || !RAW.test(x) || !RAW.test(y))
      return "Liquidez por bin da posição ilegível. Atualize e tente de novo.";
    liquidity.set(
      ladderBin(side, bin.id),
      new D(y).plus(new D(x).mul(step.pow(bin.id))),
    );
  }
  const own = [...liquidity.keys()]
    .filter((bin) => liquidity.get(bin)!.gt(0))
    .sort((a, b) => a - b);
  if (!own.length)
    return "A posição não tem liquidez: não há forma para continuar.";
  const tail: { d: number; l: Decimal }[] = [];
  for (let bin = own[0]; liquidity.get(bin)?.gt(0); bin++) {
    const l = liquidity.get(bin)!;
    const below = tail[tail.length - 1];
    if (below && l.gt(below.l.mul(RAMP_TOLERANCE.plus(1)))) break;
    tail.push({ d: bin - own[0], l });
  }
  if (tail.length < 2)
    return "O fundo desta posição não é uma rampa (Bid-Ask) nem uma reta (Spot): o bin de baixo tem menos que o de cima. O próximo andar não tem como continuar essa forma.";
  // Least squares of l = base − slope·d (d: bins above the bottom).
  const n = new D(tail.length);
  const meanD = tail.reduce((s, p) => s.plus(p.d), new D(0)).div(n);
  const meanL = tail.reduce((s, p) => s.plus(p.l), new D(0)).div(n);
  let cov = new D(0),
    variance = new D(0);
  for (const p of tail) {
    const dd = new D(p.d).minus(meanD);
    cov = cov.plus(dd.mul(p.l.minus(meanL)));
    variance = variance.plus(dd.mul(dd));
  }
  let slope = cov.neg().div(variance);
  if (slope.lt(0)) slope = new D(0);
  const base = meanL.plus(slope.mul(meanD));
  if (!base.gte(1))
    return "A posição não tem liquidez suficiente no fundo para continuar a forma.";
  return {
    edge: ladderBin(side, own[0]),
    base: BigInt(base.toFixed(0, Decimal.ROUND_HALF_EVEN)),
    slope: BigInt(slope.toFixed(0, Decimal.ROUND_HALF_EVEN)),
    bins: tail.length,
  };
}

export type FloorPlan = {
  /** The new position's range (real bins). */
  range: BlockRange;
  /** The line over that range, anchored at the active bin it was planned at
   * (the opening re-expresses it at the active bin of its landing). */
  target: BlockTarget;
  /** The SOL it deposits, in lamports. */
  lamports: bigint;
  /** The SOL of its first bin (right under the original or the price) and
   * of its deepest one. */
  firstBin: bigint;
  lastBin: bigint;
  /** The price is already below the original: the floor starts right
   * below the price, and the line goes on from the original's bottom. */
  belowPrice: boolean;
};

/** Why `width` bins make no floor (pt-BR), or undefined. */
export function floorWidthProblem(width: number): string | undefined {
  if (
    !Number.isSafeInteger(width) ||
    width < NEXT_FLOOR_MIN_BINS ||
    width > NEXT_FLOOR_MAX_BINS
  )
    return `O andar tem de ${NEXT_FLOOR_MIN_BINS} a ${NEXT_FLOOR_MAX_BINS} bins.`;
  return undefined;
}

/** The floor of `width` bins under `position` (or under the price, when the
 * price is already below it) holding the ramp's line, with the price at
 * `active`. Only SOL, wholly below the price. A pt-BR refusal when no floor
 * fits. */
export function floorPlan(
  ramp: FloorRamp,
  position: BlockRange,
  active: number,
  width: number,
  binStep: number,
  side: FloorSide,
): FloorPlan | string {
  const problem = floorWidthProblem(width);
  if (problem) return problem;
  if (!Number.isSafeInteger(active))
    return "Não consegui ler o preço atual da pool.";
  const ownPosition = ladderRange(side, position);
  const ownActive = ladderBin(side, active);
  const ownEdge = ladderBin(side, ramp.edge);
  const top = Math.min(ownPosition.minBin, ownActive) - 1;
  const own = { minBin: top - width + 1, maxBin: top };
  const range = ladderRange(side, own);
  if (range.minBin < -443636 || range.maxBin > 443636)
    return "O andar ultrapassa os limites de preço do protocolo.";
  // The line: base + slope·(edge − bin), in the ladder's direction. The SDK
  // places bid side y0 + dy·(a − b) and ask side (x0 + dx·(b − a)) / P.
  const solX = side.solSide === "x";
  const at = new D(ramp.base.toString()).plus(
    new D(ramp.slope.toString()).mul(ownEdge - ownActive),
  );
  const start = BigInt(at.toFixed(0));
  const target: BlockTarget = {
    anchor: active,
    x0: solX ? start.toString() : "0",
    y0: solX ? "0" : start.toString(),
    deltaX: solX ? ramp.slope.toString() : "0",
    deltaY: solX ? "0" : ramp.slope.toString(),
    favorX: solX,
    totalX: "0",
    totalY: "0",
  };
  const amounts = reshapeBlockAmounts(target, range, active, binStep);
  let lamports = 0n;
  for (const amount of amounts.values()) {
    const sol = solX ? amount.x : amount.y;
    const token = solX ? amount.y : amount.x;
    if (token !== 0n || sol <= 0n)
      return "O andar não ficou só com SOL abaixo do preço. Nada foi planejado.";
    lamports += sol;
  }
  if (amounts.size !== width)
    return "O andar não cobriu todos os seus bins. Nada foi planejado.";
  const sol = (own: number) => {
    const amount = amounts.get(ladderBin(side, own))!;
    return solX ? amount.x : amount.y;
  };
  return {
    range,
    target: {
      ...target,
      totalX: solX ? lamports.toString() : "0",
      totalY: solX ? "0" : lamports.toString(),
    },
    lamports,
    firstBin: sol(own.maxBin),
    lastBin: sol(own.minBin),
    belowPrice: ownActive < ownPosition.minBin,
  };
}
