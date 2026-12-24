import { PublicKey } from "@solana/web3.js";
import { readPublicPool } from "./public-pool-rpc";
import { JsonReadCache } from "./read-json";

/** Liquidity depth around the active price, read on demand from the pool's
 * bin arrays (the Meteora data API has no bin distribution). */
export const DEPTH_LEVELS = [2, 5, 10] as const;
export interface DepthLevel {
  /** Distance from the active price, in percent. */
  percent: number;
  /** Token Y below the price (buy side), in Y units. */
  bidY: number;
  /** Token X above the price (sell side), in X units. */
  askX: number;
  /** The same X valued at each bin's own price, in Y units. */
  askInY: number;
}
export interface PoolDepth {
  address: string;
  activeId: number;
  binStep: number;
  levels: DepthLevel[];
  readAt: string;
}

// Bin step 1, the smallest on chain, needs 1055 bins below the price for
// −10% (955 above): about 30 bin arrays, still one account read, and only on
// demand. The cap only bounds a malformed step.
const MAX_BINS_PER_SIDE = 1100;
/** Bins needed on each side to cover the widest level. Prices compound per
 * bin, so a fall of p% spans more bins than a rise of p%. */
export function depthSpan(binStep: number) {
  const widest = DEPTH_LEVELS.at(-1)! / 100;
  const perBin = Math.log(1 + binStep / 10_000);
  const bins = (distance: number) =>
    Math.min(MAX_BINS_PER_SIDE, Math.ceil(distance / perBin) + 1);
  return {
    below: bins(-Math.log(1 - widest)),
    above: bins(Math.log(1 + widest)),
  };
}

/** Pure: sum the bins within each level. Bin k trades at
 * active × (1 + step)^(k − active); the active bin holds both sides, so its
 * X counts above and its Y below. */
export function depthFromBins(
  bins: { binId: number; xAmount: string; yAmount: string }[],
  activeId: number,
  binStep: number,
  decimals: { x: number; y: number },
  activePrice: number,
): DepthLevel[] {
  const growth = 1 + binStep / 10_000;
  return DEPTH_LEVELS.map((percent) => {
    let bidY = 0,
      askX = 0,
      askInY = 0;
    for (const bin of bins) {
      const ratio = growth ** (bin.binId - activeId);
      if (bin.binId <= activeId && 1 - ratio <= percent / 100 + 1e-12)
        bidY += Number(bin.yAmount) / 10 ** decimals.y;
      if (bin.binId >= activeId && ratio - 1 <= percent / 100 + 1e-12) {
        const x = Number(bin.xAmount) / 10 ** decimals.x;
        askX += x;
        askInY += x * activePrice * ratio;
      }
    }
    return { percent, bidY, askX, askInY };
  });
}

/** The part of the DLMM client a depth read uses. */
export interface DepthClient {
  lbPair: { binStep: number };
  tokenX: { mint: { decimals: number } };
  tokenY: { mint: { decimals: number } };
  getBinsAroundActiveBin(
    left: number,
    right: number,
  ): Promise<{
    activeBin: number;
    bins: {
      binId: number;
      xAmount: { toString(): string };
      yAmount: { toString(): string };
      pricePerToken: string;
    }[];
  }>;
}

export async function depthFromClient(
  address: string,
  client: DepthClient,
): Promise<PoolDepth> {
  const binStep = client.lbPair.binStep;
  const span = depthSpan(binStep);
  // Left of the active bin is below the price (lower bin ids).
  const { activeBin, bins } = await client.getBinsAroundActiveBin(
    span.below,
    span.above,
  );
  const active = bins.find((b) => b.binId === activeBin);
  const activePrice = Number(active?.pricePerToken);
  if (!active || !Number.isFinite(activePrice) || activePrice <= 0)
    throw new Error("Bin ativo indisponível para calcular a profundidade.");
  return {
    address,
    activeId: activeBin,
    binStep,
    levels: depthFromBins(
      bins.map((b) => ({
        binId: b.binId,
        xAmount: b.xAmount.toString(),
        yAmount: b.yAmount.toString(),
      })),
      activeBin,
      binStep,
      { x: client.tokenX.mint.decimals, y: client.tokenY.mint.decimals },
      activePrice,
    ),
    readAt: new Date().toISOString(),
  };
}
const readDepth = (address: string) =>
  readPublicPool(address, (client) => depthFromClient(address, client));

// At most 3 RPC depth reads at a time; repeated requests share a 60 s cache.
const MAX_CONCURRENT = 3;
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>) {
  if (running >= MAX_CONCURRENT)
    await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}
const cache = new JsonReadCache(
  async <T>(address: string) => (await limited(() => readDepth(address))) as T,
);

export async function poolDepth(address: string): Promise<PoolDepth> {
  new PublicKey(address);
  return cache.get<PoolDepth>(address, 60_000);
}
