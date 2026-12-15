import { SOL, USDC, USDT } from "./tokens";

/** The primitives of the owner's "🔒 Não vender" list (wallet-sweep.ts) and
 * of what an exit keeps (kept-tokens.ts). Pure and free of heavy imports:
 * the panel's review components load it. */

/** Never sold by the sweep. Add a mint here to protect it. */
export const SWEEP_PROTECTED_MINTS: readonly string[] = [USDC, USDT];
/** Protected for good: the stables above and SOL (native or wrapped, one
 * mint). Nothing the owner does removes these. */
export const sweepAlwaysProtected = (mint: string) =>
  mint === SOL || SWEEP_PROTECTED_MINTS.includes(mint);
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isSweepMint = (value: unknown): value is string =>
  typeof value === "string" && MINT.test(value);
const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;
/** A symbol fit to be shown: one line, no control or invisible characters
 * (line breaks, direction overrides, zero width), at most 16 characters;
 * the short mint when nothing readable is left. */
export function keepSymbol(symbol: unknown, mint: string) {
  const clean = (typeof symbol === "string" ? symbol : "")
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .trim();
  return [...clean].slice(0, 16).join("").trim() || shortMint(mint);
}
