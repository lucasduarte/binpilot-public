import Decimal from "decimal.js";
import type { MarketPrices } from "./jupiter-prices";
import { HOUR_MS, SAME_MOMENT_SLOTS, slotsIn } from "./slot-time";
import { SOL, USDC, USDT } from "./tokens";
import type { PnlPriceEvidence, Position } from "./types";

/** Assets whose Jupiter price may convert a pool's bin price into dollars.
 * They trade every slot, so their own price is never taken from a pool. */
export const POOL_PRICE_REFERENCE_MINTS: readonly string[] = [SOL, USDC, USDT];
/** A take profit priced by the pool waits while the pool price is more than
 * this above the last price Jupiter knew for the token. */
export const POOL_PRICE_TP_TOLERANCE_PERCENT = 10;
/** Oldest Jupiter price still accepted as that reference (about 24 h). */
export const POOL_PRICE_TP_REFERENCE_MAX_AGE_SLOTS = slotsIn(24 * HOUR_MS);
/** Difference between a fresh Jupiter price and the pool price that is worth
 * a line in the monitor trail (Jupiter still prevails). */
export const POOL_PRICE_DIVERGENCE_NOTICE_PERCENT = 10;
/** The same gap between the active bin and the market, said in the review of
 * an opening (opening-checks.ts): informational, never a refusal. */
export const POOL_PRICE_OPENING_NOTICE_PERCENT =
  POOL_PRICE_DIVERGENCE_NOTICE_PERCENT;
/** Oldest Jupiter price the review compares the pool with (about 1 h):
 * older, the market price is unknown there. */
export const POOL_PRICE_OPENING_MAX_AGE_SLOTS = slotsIn(HOUR_MS);

/** A protective exit on a pool price more than this below the last Jupiter
 * price (or with no Jupiter price to compare) must persist before selling. */
export const POOL_PRICE_DROP_TOLERANCE_PERCENT = 10;
/** How long that condition has to hold, in readings of different slots. */
export const POOL_PRICE_DROP_PERSIST_MS = 45_000;
/** Two readings further apart than this are not one continuous observation:
 * the persistence starts again. */
export const POOL_PRICE_DROP_MAX_GAP_MS = 120_000;

type PoolPriced = Pick<Position, "pool" | "activeId" | "snapshotSlot"> &
  Partial<Pick<Position, "rewards">>;
const validSlot = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const decimalsOk = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;

/** Dollar price of one of the pair's tokens implied by the active bin of the
 * position's own account snapshot and by the dollar price of the pair's other
 * token. The bin price is Y per X in whole tokens: X = bin × Y, Y = X ÷ bin.
 * Undefined unless the other token is a reference asset and `mint` is not. */
export function poolImpliedUsd(
  p: PoolPriced,
  mint: string,
  otherUsd: number,
): number | undefined {
  const { x, y, binStep } = p.pool;
  const side = mint === x.mint ? "x" : mint === y.mint ? "y" : undefined;
  if (!side || x.mint === y.mint) return undefined;
  const other = side === "x" ? y : x;
  if (
    POOL_PRICE_REFERENCE_MINTS.includes(mint) ||
    !POOL_PRICE_REFERENCE_MINTS.includes(other.mint) ||
    !Number.isSafeInteger(p.activeId) ||
    !Number.isInteger(binStep) ||
    binStep <= 0 ||
    !decimalsOk(x.decimals) ||
    !decimalsOk(y.decimals) ||
    !Number.isFinite(otherUsd) ||
    otherUsd <= 0
  )
    return undefined;
  try {
    const bin = new Decimal(1)
      .add(new Decimal(binStep).div(10000))
      .pow(p.activeId)
      .mul(new Decimal(10).pow(x.decimals - y.decimals));
    if (!bin.isFinite() || !bin.gt(0)) return undefined;
    const usd = (
      side === "x" ? bin.mul(otherUsd) : new Decimal(otherUsd).div(bin)
    ).toNumber();
    return Number.isFinite(usd) && usd > 0 ? usd : undefined;
  } catch {
    return undefined;
  }
}

/** The pair's other token, when `mint` is one of the two. */
export function poolCounterMint(p: Pick<Position, "pool">, mint: string) {
  return mint === p.pool.x.mint
    ? p.pool.y.mint
    : mint === p.pool.y.mint
      ? p.pool.x.mint
      : undefined;
}

/** Prices one position is marked with. Jupiter prevails whenever its price is
 * recent enough for an exit decision (`triggerAgeSlots` around the snapshot).
 * When it is missing, stale, unverifiable or older than that, a token paired
 * with a reference asset takes the price of the pool's active bin, read in
 * the same account snapshot as the balances, converted by the Jupiter price
 * of the reference asset. No request: everything is already in hand. */
export function pricesWithPoolFallback(
  p: PoolPriced,
  verified: { prices: MarketPrices; evidence: PnlPriceEvidence[] },
  triggerAgeSlots: number,
  /** Jupiter's whole answer, stale prices included. */
  quoted: MarketPrices = {},
): { prices: MarketPrices; evidence: PnlPriceEvidence[] } {
  const prices = { ...verified.prices };
  const evidence = verified.evidence.map(
    (entry): PnlPriceEvidence => ({ ...entry, source: "jupiter" }),
  );
  const slot = p.snapshotSlot;
  if (!validSlot(slot)) return { prices, evidence };
  // A farm reward has no pool price. When Jupiter's price for it is no
  // longer fresh, the last one it knew (inside the reference window) still
  // values it: dropping it to zero would look like a loss that did not
  // happen. The evidence keeps its real status and says `lastKnown`.
  for (const reward of p.rewards || []) {
    const index = evidence.findIndex((e) => e.mint === reward.mint);
    const known = evidence[index];
    if (
      reward.mint === p.pool.x.mint ||
      reward.mint === p.pool.y.mint ||
      prices[reward.mint] ||
      !quoted[reward.mint] ||
      known?.ageSlots === undefined ||
      known.ageSlots > POOL_PRICE_TP_REFERENCE_MAX_AGE_SLOTS
    )
      continue;
    prices[reward.mint] = quoted[reward.mint];
    evidence[index] = { ...known, lastKnown: true };
  }
  const recent = (mint: string) => {
    const entry = verified.evidence.find((e) => e.mint === mint);
    return (
      !!verified.prices[mint] &&
      entry?.ageSlots !== undefined &&
      Math.abs(entry.ageSlots) <= triggerAgeSlots
    );
  };
  for (const [token, other] of [
    [p.pool.x, p.pool.y],
    [p.pool.y, p.pool.x],
  ]) {
    const reference = verified.prices[other.mint];
    // The reference asset's own Jupiter price must be the accepted one.
    if (!reference || reference.decimals !== other.decimals) continue;
    const usd = poolImpliedUsd(p, token.mint, reference.usd);
    if (usd === undefined) continue;
    const index = evidence.findIndex((e) => e.mint === token.mint);
    const known = index < 0 ? undefined : verified.evidence[index];
    const accepted = verified.prices[token.mint];
    const usable = !!accepted && accepted.decimals === token.decimals;
    // Jupiter recent enough for a trigger: nothing changes, the pool price
    // is only kept beside it for the trail. An older but still accepted
    // price gives way only when the reference asset is the fresher one.
    if (usable && (recent(token.mint) || !recent(other.mint))) {
      evidence[index] = { ...evidence[index], poolUsd: usd };
      continue;
    }
    prices[token.mint] = { usd, decimals: token.decimals, blockId: slot };
    const entry: PnlPriceEvidence = {
      mint: token.mint,
      usd,
      blockId: slot,
      referenceSlot: slot,
      ageSlots: 0,
      status: "fresh",
      source: "pool",
      via: other.mint,
      jupiter: known
        ? {
            status: known.status,
            usd: known.usd,
            blockId: known.blockId,
            ageSlots: known.ageSlots,
          }
        : { status: "missing" },
    };
    if (index < 0) evidence.push(entry);
    else evidence[index] = entry;
  }
  return { prices, evidence };
}

/** Whether the last price Jupiter knew for the token supports the pool price
 * for a take profit: known, not older than the reference window, and the
 * pool not above it beyond the tolerance. A pool BELOW Jupiter only makes
 * the profit smaller, so it never holds a take profit back. */
export function poolPriceConfirmed(entry: PnlPriceEvidence) {
  const last = lastJupiterUsd(entry);
  return (
    last !== undefined &&
    new Decimal(entry.usd).lte(
      new Decimal(last).mul(1 + POOL_PRICE_TP_TOLERANCE_PERCENT / 100),
    )
  );
}
/** The mirror image for a protective exit: the pool price is not far BELOW
 * the last Jupiter price. The active bin can be walked through an empty
 * region at no cost, so a drop only this pool shows has to persist
 * (position-exit-policy.ts) before anything is sold on it. */
export function poolDropConfirmed(entry: PnlPriceEvidence) {
  const last = lastJupiterUsd(entry);
  return (
    last !== undefined &&
    new Decimal(entry.usd).gte(
      new Decimal(last).mul(1 - POOL_PRICE_DROP_TOLERANCE_PERCENT / 100),
    )
  );
}
/** Last Jupiter price of a pool-priced token, when it is a usable reference. */
function lastJupiterUsd(entry: PnlPriceEvidence) {
  const last = entry.jupiter;
  return entry.source === "pool" &&
    !!last &&
    typeof last.usd === "number" &&
    Number.isFinite(last.usd) &&
    last.usd > 0 &&
    typeof last.ageSlots === "number" &&
    Number.isFinite(last.ageSlots) &&
    last.ageSlots >= -SAME_MOMENT_SLOTS &&
    last.ageSlots <= POOL_PRICE_TP_REFERENCE_MAX_AGE_SLOTS
    ? last.usd
    : undefined;
}

const divergence = (poolUsd: number, jupiterUsd: number | undefined) =>
  typeof jupiterUsd === "number" &&
  Number.isFinite(jupiterUsd) &&
  jupiterUsd > 0
    ? (poolUsd / jupiterUsd - 1) * 100
    : undefined;

/** Mints of the pair with a balance or an owned fee valued by the pool. */
export function poolPricedMints(
  p: Pick<
    Position,
    | "pool"
    | "amountX"
    | "amountY"
    | "feeX"
    | "feeY"
    | "feesOwnedByWallet"
    | "accounting"
  > &
    Partial<Pick<Position, "rewards">>,
): string[] {
  const held = (mint: string) => {
    const owned = p.feesOwnedByWallet !== false;
    const amounts =
      mint === p.pool.x.mint
        ? [p.amountX, owned ? p.feeX : "0"]
        : mint === p.pool.y.mint
          ? [p.amountY, owned ? p.feeY : "0"]
          : [];
    return amounts.some((amount) => Number(amount) > 0);
  };
  return (p.accounting?.prices || [])
    .filter((e) => e.source === "pool" && held(e.mint))
    .map((e) => e.mint);
}

/** Short, calm note for the card and the bot when a value on screen came
 * from the pool price (or leaves out a reward without a price). */
export function poolPriceNote(
  p: Parameters<typeof poolPricedMints>[0],
): string | undefined {
  const symbol = (mint: string) =>
    mint === p.pool.x.mint
      ? p.pool.x.symbol
      : mint === p.pool.y.mint
        ? p.pool.y.symbol
        : `${mint.slice(0, 5)}…`;
  const parts: string[] = [];
  const pool = poolPricedMints(p);
  if (pool.length)
    parts.push(
      `Valor calculado pelo preço da pool: a Jupiter está sem cotação recente de ${pool.map(symbol).join(" e ")}.`,
    );
  const last = (p.accounting?.prices || [])
    .filter(
      (e) =>
        e.lastKnown &&
        (p.rewards || []).some(
          (r) => r.mint === e.mint && Number(r.amount) > 0,
        ),
    )
    .map((e) => e.mint);
  if (last.length)
    parts.push(
      `Recompensa avaliada pelo último preço conhecido da Jupiter (${last.map(symbol).join(", ")}).`,
    );
  const unpriced = p.accounting?.unpricedRewards || [];
  if (unpriced.length)
    parts.push(
      `Recompensa sem preço na Jupiter (${unpriced.map(symbol).join(", ")}): fica fora do PnL, e o TP/SL aguarda o preço.`,
    );
  return parts.length ? parts.join(" ") : undefined;
}

/** Monitor trail: where each price came from when it was not plainly
 * Jupiter, and any large gap between a fresh Jupiter price and the pool. */
export function priceTrailFields(
  p: Pick<Position, "accounting">,
): Record<string, unknown> {
  const entries = p.accounting?.prices || [];
  const pool = entries
    .filter((e) => e.source === "pool")
    .map((e) => ({
      mint: e.mint,
      source: "pool",
      usd: e.usd,
      slot: e.blockId,
      via: e.via,
      jupiterStatus: e.jupiter?.status,
      jupiterUsd: e.jupiter?.usd,
      jupiterAgeSlots: e.jupiter?.ageSlots,
      divergencePercent: divergence(e.usd, e.jupiter?.usd),
      confirmed: poolPriceConfirmed(e),
      dropConfirmed: poolDropConfirmed(e),
    }));
  const apart = entries.flatMap((e) => {
    if (e.source === "pool" || e.poolUsd === undefined) return [];
    const percent = divergence(e.poolUsd, e.usd);
    return percent !== undefined &&
      Math.abs(percent) > POOL_PRICE_DIVERGENCE_NOTICE_PERCENT
      ? [
          {
            mint: e.mint,
            source: "jupiter",
            usd: e.usd,
            ageSlots: e.ageSlots,
            poolUsd: e.poolUsd,
            divergencePercent: percent,
          },
        ]
      : [];
  });
  const unpriced = p.accounting?.unpricedRewards || [];
  const lastKnown = entries
    .filter((e) => e.lastKnown)
    .map((e) => ({ mint: e.mint, usd: e.usd, ageSlots: e.ageSlots }));
  return {
    ...(pool.length ? { poolPrices: pool } : {}),
    ...(apart.length ? { priceDivergence: apart } : {}),
    ...(lastKnown.length ? { lastKnownRewards: lastKnown } : {}),
    ...(unpriced.length ? { unpricedRewards: unpriced } : {}),
  };
}
