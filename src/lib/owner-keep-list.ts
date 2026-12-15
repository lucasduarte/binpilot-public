import { network } from "./meteora";
import { readSellKeepList } from "./keep-list";
import { withKeepDecision } from "./kept-tokens";
import type { OperationInput } from "./types";

/** The owner's "🔒 Não vender" list of a wallet as it is now, read from
 * its own record (keep-list.ts), whoever is or is not paired in Telegram,
 * with the token of every live Auto Grid of the wallet added
 * (readSellKeepList: on the list or not, it is never sold). It throws when
 * the list cannot be read (the store failed, or the record is malformed):
 * an exit is then not planned, instead of being planned as if nothing were
 * marked (a sale is not undone). */
export async function ownerKeepMints(wallet: string): Promise<string[]> {
  return (await readSellKeepList(wallet, network)).map((token) => token.mint);
}
/** The same for a wallet that is not the vault's (an external-wallet
 * session of the panel): its own list, never the one copied from the bot's
 * preferences. */
export async function sessionKeepMints(wallet: string): Promise<string[]> {
  return (
    await readSellKeepList(wallet, network, undefined, { migrate: false })
  ).map((token) => token.mint);
}
/** The input of a plan with the list of this instant written on it
 * (kept-tokens.ts): called once, where the plan is built or the trigger
 * fires. Whatever the caller sent in `keepMints` is dropped. `sell`: the
 * engine's own "Fechar e vender" of an Auto Grid whose token another live
 * Auto Grid keeps on the list: that one mint is sold by this exit (never a
 * field of the request). */
export async function stampKeepDecision<T extends OperationInput>(
  input: T,
  wallet: string,
  read: (wallet: string) => Promise<readonly string[]> = ownerKeepMints,
  options: { sell?: string } = {},
): Promise<T> {
  if (!input.zapOut || (input.action !== "close" && input.action !== "claim"))
    return withKeepDecision(input, []);
  const mints = await read(wallet);
  return withKeepDecision(
    input,
    options.sell ? mints.filter((mint) => mint !== options.sell) : mints,
  );
}
