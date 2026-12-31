import Decimal from "decimal.js";
import type { PositionInfo } from "@meteora-ag/dlmm";
import { getBaseFee, FEE_PRECISION } from "./sdk";
import { binPrice } from "./math";
import { SOL } from "./tokens";
import type { Pool, Token } from "./types";
import { tokenTransferTax } from "./token-transfer-tax";
import { cachedTokenMetadata, tokenMetadata } from "./token-images";
import { logSwallowed } from "./diagnostic-log";
import { feeModeOf } from "./pool-fee-mode";

/** Cached ticker or, on a miss, warm the off-chain metadata cache for the
 * next read (never blocks the snapshot; `paid: false` without the Jupiter
 * key). */
function tickerFallback(mint: string, paid: boolean): string {
  const symbol = cachedTokenMetadata(mint)?.symbol?.trim();
  if (symbol) return symbol;
  void tokenMetadata([mint], { paid }).catch(
    (error) => (
      logSwallowed("portfolio-snapshot:tickerFallback", error),
      undefined
    ),
  );
  return mint.slice(0, 5);
}

// The cross-pair SDK scan already includes the pair and both mint accounts.
// Never load the pair again and combine its newer active bin with older amounts.
export function poolFromPositionSnapshot(
  address: string,
  group: PositionInfo,
  index?: Pool,
  epoch?: bigint,
  options: {
    paid?: boolean;
    /** The pool's creation (ISO) when the index record is not at hand now. */
    createdAt?: string;
  } = {},
): Pool {
  if (
    index?.address !== address ||
    index.x.mint !== group.tokenX.publicKey.toBase58() ||
    index.y.mint !== group.tokenY.publicKey.toBase58()
  )
    index = undefined;
  const token = (reserve: PositionInfo["tokenX"], indexed?: Token): Token => ({
    mint: reserve.publicKey.toBase58(),
    decimals: reserve.mint.decimals,
    transferTax: tokenTransferTax(reserve.mint, epoch),
    symbol:
      reserve.publicKey.toBase58() === SOL
        ? "SOL"
        : indexed?.mint === reserve.publicKey.toBase58()
          ? indexed.symbol
          : tickerFallback(
              reserve.publicKey.toBase58(),
              options.paid !== false,
            ),
    ...(indexed?.mint === reserve.publicKey.toBase58()
      ? { usd: indexed.usd }
      : {}),
  });
  const x = token(group.tokenX, index?.x),
    y = token(group.tokenY, index?.y);
  // The index record carries the creation time; the panel shows the pool's age.
  const createdAt = index?.createdAt ?? options.createdAt;
  return {
    address,
    name: index?.name ?? `${x.symbol}/${y.symbol}`,
    x,
    y,
    activeId: group.lbPair.activeId,
    binStep: group.lbPair.binStep,
    price: binPrice(
      group.lbPair.activeId,
      group.lbPair.binStep,
      x.decimals,
      y.decimals,
    ),
    fee: new Decimal(
      getBaseFee(group.lbPair.binStep, group.lbPair.parameters).toString(),
    )
      .mul(100)
      .div(FEE_PRECISION.toString())
      .toNumber(),
    ...feeModeOf(group.lbPair.parameters?.collectFeeMode),
    // Without an index record these are placeholders (unknown, not zero).
    // Their readers (TVL drain, follower fee pace, liquidity alert) already
    // skip a TVL of 0; poolTvl/poolVolume/poolFees go by `unindexed`.
    tvl: index?.tvl ?? 0,
    volume24h: index?.volume24h ?? 0,
    volume1h: index?.volume1h ?? 0,
    fees24h: index?.fees24h ?? 0,
    ...(index ? {} : { unindexed: true as const }),
    blacklisted: index?.blacklisted,
    ...(createdAt ? { createdAt } : {}),
    updatedAt: new Date().toISOString(),
  };
}
