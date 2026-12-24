import { estimateRent, BIN_ARRAY_BYTES } from "./account-rent";
/** "📈 Venda na rede": a token of the wallet sold with a DLMM limit order
 * (the pool's own order book) in a ladder of bins above its price, instead
 * of a market sale now. A bin, once crossed, stays sold even if the price
 * comes back (unlike a position's liquidity), and the order earns part of
 * the pool's fee when it fills. The proceeds and what is left stay in the
 * order until "↩ Resgatar" takes them back with its rent.
 *
 * Owner's rule: it never creates a bin array, whose rent never
 * comes back. A ladder only goes where the pool's bin arrays already exist;
 * a target that would need a new one is not offered.
 *
 * Pure decisions here (the ladder, its limits, the review's numbers); the
 * engine's reads and the transaction in limit-sale-io.ts, its signing guard
 * in limit-order-guard.ts. */

/** The targets offered, as a rise of the token's price. */
export const LIMIT_SALE_TARGETS = [10, 20, 50, 100] as const;
export const LIMIT_SALE_DEFAULT_TARGET = 20;
/** Parts of the balance offered (percent). */
export const LIMIT_SALE_SHARES = [50, 100] as const;
/** Bins of one order. The program takes 50, but each bin is 12 bytes of
 * the instruction and the transaction must stay under 1232 bytes with the
 * bin arrays and the new order's signature. */
export const LIMIT_SALE_MAX_BINS = 30;
/** Bin arrays one ladder may touch (each is an account of the transaction). */
export const LIMIT_SALE_MAX_BIN_ARRAYS = 3;
export const BIN_ARRAY_RENT_LAMPORTS = estimateRent(BIN_ARRAY_BYTES);
/** Maximum review age. The signing and submission checks use block heights. */
export const LIMIT_SALE_TTL_MS = 25_000;
/** Bins per bin array (the program's MAX_BIN_ARRAY_SIZE). */
const BINS_PER_ARRAY = 70;

export type LimitSaleSide = "ask" | "bid";
export type LimitBin = { id: number; amount: string };
/** Placing the order: what the review showed and the guard holds the
 * transaction to (the operation's input: covered by the review hash). */
export type LimitOrderPlace = {
  kind: "place";
  pool: string;
  /** The order account: a key the vault derives (it signs its creation). */
  order: string;
  /** The token sold. */
  mint: string;
  /** "ask": the token is the pool's X, sold above the active bin; "bid":
   * it is Y, sold below it (a lower X price is a higher Y price). */
  side: LimitSaleSide;
  amountAtomic: string;
  targetPercent: number;
  activeId: number;
  binStep: number;
  bins: LimitBin[];
};
/** "↩ Resgatar": every bin of the order cancelled (what is unsold and the
 * proceeds back to the wallet) and the emptied order closed (its rent). */
export type LimitOrderRedeem = {
  kind: "redeem";
  pool: string;
  order: string;
  bins: number[];
};
export type LimitOrderIntent = LimitOrderPlace | LimitOrderRedeem;

/** The bin array of a bin (floor division, as the program indexes them). */
export const binArrayIndex = (binId: number) =>
  Math.floor(binId / BINS_PER_ARRAY);
/** Bins from the active one to a rise of `targetPercent`, rounded up. */
export function binsToTarget(binStep: number, targetPercent: number) {
  if (!(binStep > 0) || !(targetPercent > 0)) return 0;
  return Math.ceil(
    Math.log(1 + targetPercent / 100) / Math.log(1 + binStep / 10_000) - 1e-9,
  );
}
/** Offsets from the active bin, 1 up to the target: all of them, or
 * `count` spread evenly from the first to the last. */
export function ladderOffsets(span: number, count: number) {
  if (span < 1 || count < 1) return [];
  if (span <= count) return Array.from({ length: span }, (_, i) => i + 1);
  if (count === 1) return [span];
  const offsets = new Set<number>();
  for (let k = 0; k < count; k++)
    offsets.add(1 + Math.round((k * (span - 1)) / (count - 1)));
  return [...offsets].sort((a, b) => a - b);
}
const binIdsOf = (activeId: number, side: LimitSaleSide, offsets: number[]) =>
  offsets
    .map((offset) => (side === "ask" ? activeId + offset : activeId - offset))
    .sort((a, b) => a - b);
/** Distinct bin arrays of these bins. */
export const ladderBinArrays = (ids: readonly number[]) => [
  ...new Set(ids.map(binArrayIndex)),
];

/** The ladder of a sale: equal parts in each bin from just above the price
 * up to the target (the remainder one atomic unit each in the first bins),
 * increasing bin ids as the program wants them. Throws on what cannot be
 * placed: nothing to sell, a target the pool's bin step puts across too
 * many bin arrays. */
export function limitSaleLadder(input: {
  activeId: number;
  binStep: number;
  side: LimitSaleSide;
  targetPercent: number;
  amountAtomic: bigint;
}): LimitBin[] {
  const { activeId, binStep, side, targetPercent, amountAtomic } = input;
  if (amountAtomic <= 0n) throw new Error("Nada para vender.");
  if (amountAtomic > 0xffff_ffff_ffff_ffffn)
    throw new Error("Quantidade grande demais para uma ordem.");
  const span = binsToTarget(binStep, targetPercent);
  if (span < 1) throw new Error("Alvo inválido.");
  const count = Number(
    amountAtomic < BigInt(LIMIT_SALE_MAX_BINS)
      ? amountAtomic
      : BigInt(LIMIT_SALE_MAX_BINS),
  );
  const ids = binIdsOf(activeId, side, ladderOffsets(span, count));
  if (ladderBinArrays(ids).length > LIMIT_SALE_MAX_BIN_ARRAYS)
    throw new Error(
      "Alvo longe demais para o passo desta pool: escolha um alvo menor.",
    );
  const parts = BigInt(ids.length);
  const base = amountAtomic / parts;
  const rest = amountAtomic % parts;
  // The remainder goes to the bins closest to the price (the first to
  // sell): ascending ids for a bid are the farthest, so count from the end.
  const nearFirst = side === "ask" ? ids : [...ids].reverse();
  const extra = new Set(nearFirst.slice(0, Number(rest)));
  return ids.map((id) => ({
    id,
    amount: (base + (extra.has(id) ? 1n : 0n)).toString(),
  }));
}
/** The targets this pool can take for a sale on `side` (a target whose
 * ladder needs more bin arrays than allowed is left out). */
export function limitSaleTargetsFor(
  activeId: number,
  binStep: number,
  side: LimitSaleSide,
) {
  return LIMIT_SALE_TARGETS.filter((target) => {
    const span = binsToTarget(binStep, target);
    if (span < 1) return false;
    const ids = binIdsOf(
      activeId,
      side,
      ladderOffsets(span, LIMIT_SALE_MAX_BINS),
    );
    return ladderBinArrays(ids).length <= LIMIT_SALE_MAX_BIN_ARRAYS;
  });
}

/** Every bin array from the bin next to the price up to `targetPercent`
 * (on `side`): what a ladder to that target may touch, all of which must
 * exist (it never creates one). */
export function ladderSpanBinArrays(
  activeId: number,
  binStep: number,
  side: LimitSaleSide,
  targetPercent: number,
) {
  const span = binsToTarget(binStep, targetPercent);
  if (span < 1) return [];
  const [low, high] =
    side === "ask"
      ? [activeId + 1, activeId + span]
      : [activeId - span, activeId - 1];
  const out: number[] = [];
  for (let i = binArrayIndex(low); i <= binArrayIndex(high); i++) out.push(i);
  return out;
}

export const orderBytes = (bins: number) => 120 + 32 * bins;
export const orderRentLamports = (bins: number) =>
  estimateRent(orderBytes(bins));
/** Rise of the token's price at `offset` bins from the active one. */
const premium = (offset: number, binStep: number) =>
  (Math.pow(1 + binStep / 10_000, offset) - 1) * 100;
/** First, last and amount-weighted average rise of the ladder (percent). */
export function ladderPremiums(
  place: Pick<LimitOrderPlace, "bins" | "activeId" | "binStep">,
) {
  const offsets = place.bins.map((bin) => Math.abs(bin.id - place.activeId));
  const total = place.bins.reduce((sum, bin) => sum + Number(bin.amount), 0);
  const average = total
    ? place.bins.reduce(
        (sum, bin, i) =>
          sum + premium(offsets[i], place.binStep) * Number(bin.amount),
        0,
      ) / total
    : 0;
  return {
    first: premium(Math.min(...offsets), place.binStep),
    last: premium(Math.max(...offsets), place.binStep),
    average,
  };
}
/** What the whole ladder pays if every bin sells, in the other token's
 * atomic units (the pool's fee share on top is left out): the bin's price
 * is Y per X, (1 + binStep)^id in atomic units. */
export function ladderProceedsAtomic(
  place: Pick<LimitOrderPlace, "bins" | "binStep" | "side">,
) {
  const base = 1 + place.binStep / 10_000;
  return place.bins.reduce((sum, bin) => {
    const price = Math.pow(base, bin.id);
    return (
      sum +
      (place.side === "ask"
        ? Number(bin.amount) * price
        : Number(bin.amount) / price)
    );
  }, 0);
}

const isKey = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const isAtomic = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
/** The limit order of an operation's input, if it is one and well formed
 * (ids increasing, at most LIMIT_SALE_MAX_BINS, amounts summing to the
 * total); undefined otherwise. */
export function limitOrderIntentOf(value: unknown) {
  const intent = value as LimitOrderIntent | undefined;
  if (!intent || typeof intent !== "object") return undefined;
  if (!isKey(intent.pool) || !isKey(intent.order)) return undefined;
  if (intent.kind === "redeem") {
    const bins = intent.bins;
    if (
      !Array.isArray(bins) ||
      bins.length > 50 ||
      bins.some((id, i) => !Number.isInteger(id) || (i && id <= bins[i - 1]))
    )
      return undefined;
    return intent;
  }
  if (intent.kind !== "place") return undefined;
  const bins = intent.bins;
  if (
    !isKey(intent.mint) ||
    (intent.side !== "ask" && intent.side !== "bid") ||
    !isAtomic(intent.amountAtomic) ||
    !Number.isInteger(intent.activeId) ||
    !Number.isInteger(intent.binStep) ||
    intent.binStep <= 0 ||
    !LIMIT_SALE_TARGETS.includes(
      intent.targetPercent as (typeof LIMIT_SALE_TARGETS)[number],
    ) ||
    !Array.isArray(bins) ||
    !bins.length ||
    bins.length > LIMIT_SALE_MAX_BINS
  )
    return undefined;
  let sum = 0n;
  for (const [i, bin] of bins.entries()) {
    if (
      !Number.isInteger(bin?.id) ||
      !isAtomic(bin.amount) ||
      (i && bin.id <= bins[i - 1].id) ||
      // An ask only above the price, a bid only below it.
      (intent.side === "ask"
        ? bin.id <= intent.activeId
        : bin.id >= intent.activeId)
    )
      return undefined;
    sum += BigInt(bin.amount);
  }
  if (sum !== BigInt(intent.amountAtomic)) return undefined;
  return intent;
}
