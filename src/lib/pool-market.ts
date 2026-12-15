import { SOL, USDC, USDT } from "./tokens";
import type { Pool } from "./types";

export function poolMarketTokens(pool: Pick<Pool, "x" | "y">) {
  const tokens = [pool.x, pool.y].filter(
    (token, i, all) => all.findIndex((t) => t.mint === token.mint) === i,
  );
  const assets = tokens.filter(
    (token) => ![SOL, USDC, USDT].includes(token.mint),
  );
  return assets.length
    ? assets
    : [tokens.find((token) => token.mint === SOL) || tokens[0]];
}
