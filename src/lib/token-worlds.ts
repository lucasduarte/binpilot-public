import { operationWorldOf, ruleQuote, type Quote } from "./quote";
import { SOL, USDC, USDT } from "./tokens";
import type { Operation } from "./types";

export interface TokenWorlds {
  dollar: Set<string>;
  sol: Set<string>;
}

/** What a rule or an exit rule names of its pool (any of the shapes). */
type RuleLike = {
  quote?: Quote;
  mintX?: string;
  mintY?: string;
  endedAt?: string;
};

const QUOTE_SIDE = new Set([SOL, USDC, USDT]);
const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** The world sets from the wallet's stored operations and rules. The quote
 * side of a pool (SOL, USDC, USDT) is never a "world token": it is what
 * tokens are sold INTO. A dollar-marked swap (a sale into USDC) names the
 * token it sold. */
export function tokenWorlds(
  operations: readonly Operation[],
  rules: readonly RuleLike[],
): TokenWorlds {
  const worlds: TokenWorlds = { dollar: new Set(), sol: new Set() };
  const add = (world: Quote, ...mints: (string | undefined)[]) => {
    const set = world === "USDC" ? worlds.dollar : worlds.sol;
    for (const mint of mints) if (mint && !QUOTE_SIDE.has(mint)) set.add(mint);
  };
  for (const op of operations) {
    const input = op.input ?? ({} as Operation["input"]);
    if (input.action === "swap") {
      // Only the dollar world's own sales name a token's world.
      if ((op.quote ?? input.quote) === "USDC") add("USDC", input.inputMint);
      continue;
    }
    const d = op.details ?? {};
    const x = text(d.tokenX) ?? input.tokenX;
    const y = text(d.tokenY) ?? input.tokenY;
    if (!x && !y) continue;
    add(operationWorldOf(op), x, y);
  }
  for (const rule of rules) {
    if (!rule.mintX && !rule.mintY) continue;
    add(ruleQuote(rule), rule.mintX, rule.mintY);
  }
  return worlds;
}
