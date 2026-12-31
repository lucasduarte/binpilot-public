import { quickMarketCaps } from "./market-cap-lookup";
import { marketCapToken, valueScaleText } from "./market-cap-scale";
import { marketCapRange, rangeText, type RangeAt } from "./telegram-format";
import { pricedInDollars } from "./token-side";

/** A range as the notices say it: in the token's market cap ("$41.8M –
 * $45.9M"), or in its price in US$ in a pool quoted in dollars. Without a
 * market cap, the token's prices, as the card. */
export async function noticeRangeText(
  range: RangeAt,
  caps: typeof quickMarketCaps = quickMarketCaps,
) {
  const token = marketCapToken(range.pool);
  const value =
    token && !pricedInDollars(range.pool)
      ? (await caps([token.mint])).get(token.mint)
      : undefined;
  const cap = marketCapRange(range, value);
  return cap
    ? `${valueScaleText(cap.low, cap.scale)} – ${valueScaleText(cap.high, cap.scale)}`
    : rangeText(range).replace(/^Preço /, "");
}
