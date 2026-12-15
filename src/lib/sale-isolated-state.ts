import type { IsolatedSale, Operation } from "./types";

/** What the record of an isolated sale (sale-isolated.ts) says, for the
 * readers that only need to know whether to wait for it. No dependencies:
 * the panel imports some of those readers. */
type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];
/** The temporary account of this token is not proven gone: the ordinary
 * sale, the review of what is left, the automatic resume and the notices
 * all wait for it. */
export const isolatedOpen = (
  token: Pick<ZapToken, "isolated">,
): token is { isolated: IsolatedSale } =>
  !!token.isolated && token.isolated.phase !== "closed";
/** Transactions the network has not settled. */
export const liveTxs = (sale: Pick<IsolatedSale, "txs">, kind?: string) =>
  sale.txs.filter((tx) => !tx.result && (!kind || tx.kind === kind));
/** The isolated sale still has something to do for this token (also after
 * the account is closed: attempts whose end is not on record yet). */
export const isolatedBusy = (token: Pick<ZapToken, "isolated">) =>
  !!token.isolated &&
  (token.isolated.phase !== "closed" || liveTxs(token.isolated).length > 0);
/** Any token of the operation with its temporary account not proven gone. */
export const hasIsolatedOpen = (op: Pick<Operation, "zapOut">) =>
  !!op.zapOut?.tokens.some(isolatedOpen);

const runtime = globalThis as unknown as {
  binpilotIsolatedOpen?: Map<string, Set<string>>;
};
/** Operations of a wallet known to have a temporary account that is not
 * proven gone, for the service that gives back what an interrupted sale
 * left there: it reads these and no others between two full looks. In
 * memory only (the records are the truth, read whole when the service
 * starts). */
const known = (runtime.binpilotIsolatedOpen ??= new Map());
export function noteIsolatedOpen(wallet: string, operation: string) {
  let set = known.get(wallet);
  if (!set) known.set(wallet, (set = new Set()));
  set.add(operation);
}
export const knownIsolatedOpen = (wallet: string): Set<string> =>
  known.get(wallet) ?? new Set();
export function forgetIsolatedOpen(wallet?: string, operation?: string) {
  if (wallet === undefined) known.clear();
  else if (operation === undefined) known.delete(wallet);
  else known.get(wallet)?.delete(operation);
}
