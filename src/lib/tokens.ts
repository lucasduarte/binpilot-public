export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
// Canonical mints of majors (never ticker strings, which anybody can imitate).
// cbBTC: Coinbase's official mint.
export const MAJOR_MINTS = [
  SOL,
  USDC,
  USDT,
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij",
];
export function isMintPrefixSymbol(mint: string, symbol: unknown) {
  const value = typeof symbol === "string" ? symbol.trim() : "";
  return !value || mint.startsWith(value);
}
