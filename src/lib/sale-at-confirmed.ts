import { PublicKey, type SignatureStatus } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { Operation } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The sale of a protective exit sized when its withdrawal is `confirmed`,
 * without waiting the seconds until it is finalized. Off unless the owner
 * turns it on in the engine's environment (`SALE_AT_CONFIRMED=true`); off is
 * the sale as it always was.
 *
 * There is no temporary account here. What bounds the sale is checked on
 * chain, when it is sized and again right before every broadcast: each
 * signature of the withdrawal confirmed, without error, in the slot of its
 * receipt, and the wallet holding of the mint EXACTLY what those receipts
 * brought. A swap sells an exact amount out of the wallet's own account
 * (jupiter-swap-guard), so while that holds it has nothing to sell but this
 * withdrawal's tokens. After the bytes left nothing can be checked again:
 * if a fork then drops the withdrawal AND the same amount of the same token
 * reaches the wallet from elsewhere before the swap expires, the swap sells
 * that amount (never more than it). */
export type SaleSpeed = { sellAtConfirmed: boolean };
export function saleSpeed(
  env: Record<string, string | undefined> = process.env,
): SaleSpeed {
  // Only the exact word turns it on.
  return { sellAtConfirmed: env.SALE_AT_CONFIRMED === "true" };
}

type BalanceReader = {
  getTokenAccountsByOwner?: (
    owner: PublicKey,
    filter: { mint: PublicKey },
    config: { commitment: "confirmed"; minContextSlot?: number },
  ) => Promise<{
    context: { slot: number };
    value: readonly { account: { data: Uint8Array } }[];
  }>;
};
type StatusReader = {
  getSignatureStatuses: (
    signatures: string[],
    config: { searchTransactionHistory: true },
  ) => Promise<{
    context?: { slot: number };
    value: (SignatureStatus | null)[];
  }>;
};
export type ConfirmedSaleConnection = BalanceReader & StatusReader;

/** Everything the wallet holds of a mint, in atomic units, summed over all
 * its token accounts, read at `confirmed` from a bank at or after `minSlot`.
 * Null when it cannot be read or proven that fresh: never a number then. */
export async function heldAtomic(
  connection: BalanceReader,
  wallet: string,
  mint: string,
  minSlot: number,
): Promise<bigint | null> {
  try {
    if (
      !connection.getTokenAccountsByOwner ||
      !Number.isSafeInteger(minSlot) ||
      minSlot < 1
    )
      return null;
    const result = await connection.getTokenAccountsByOwner(
      new PublicKey(wallet),
      { mint: new PublicKey(mint) },
      { commitment: "confirmed", minContextSlot: minSlot },
    );
    if (
      !Number.isSafeInteger(result?.context?.slot) ||
      result.context.slot < minSlot ||
      !Array.isArray(result.value)
    )
      return null;
    let total = 0n;
    for (const row of result.value) {
      const data = Buffer.from(row.account.data);
      // SPL Token and Token-2022 share the base layout: amount at 64.
      if (data.length < 72) return null;
      total += data.readBigUInt64LE(64);
    }
    return total;
  } catch (error) {
    logSwallowed("sale-at-confirmed:heldAtomic", error);
    return null;
  }
}

type AccountsReader = {
  getMultipleAccountsInfoAndContext?: (
    keys: PublicKey[],
    config: { commitment: "confirmed"; minContextSlot?: number },
  ) => Promise<{
    context: { slot: number };
    value: readonly ({ data: Uint8Array; owner: PublicKey } | null)[];
  }>;
};
/** What the wallet holds of a mint in these token accounts only, in atomic
 * units, read at `confirmed` from a bank at or after `minSlot`. An account
 * gone, or one that is not the wallet's SPL Token / Token-2022 account of
 * the mint, holds none of it. Null when it cannot be read or proven that
 * fresh. */
export async function heldInAccounts(
  connection: AccountsReader,
  wallet: string,
  mint: string,
  accounts: readonly string[],
  minSlot: number,
): Promise<bigint | null> {
  try {
    if (
      !connection.getMultipleAccountsInfoAndContext ||
      !accounts.length ||
      !Number.isSafeInteger(minSlot) ||
      minSlot < 1
    )
      return null;
    const result = await connection.getMultipleAccountsInfoAndContext(
      accounts.map((account) => new PublicKey(account)),
      { commitment: "confirmed", minContextSlot: minSlot },
    );
    if (
      !Number.isSafeInteger(result?.context?.slot) ||
      result.context.slot < minSlot ||
      !Array.isArray(result.value) ||
      result.value.length !== accounts.length
    )
      return null;
    const owner = new PublicKey(wallet);
    const token = new PublicKey(mint);
    let total = 0n;
    for (const info of result.value) {
      if (!info) continue;
      const data = Buffer.from(info.data);
      if (
        !(
          info.owner.equals(TOKEN_PROGRAM_ID) ||
          info.owner.equals(TOKEN_2022_PROGRAM_ID)
        ) ||
        data.length < 72 ||
        !new PublicKey(data.subarray(0, 32)).equals(token) ||
        !new PublicKey(data.subarray(32, 64)).equals(owner)
      )
        continue;
      total += data.readBigUInt64LE(64);
    }
    return total;
  } catch (error) {
    logSwallowed("sale-at-confirmed:heldInAccounts", error);
    return null;
  }
}

/** Where the withdrawal stands against the receipts the sale was sized from.
 * - `final`: every signature finalized, without error, in its receipt's slot.
 * - `confirmed`: the same, at least confirmed.
 * - `moved`: every signature finalized without error, at least one in a
 *   slot other than its receipt's (a fork dropped the block the receipt was
 *   read from and the transaction landed again): the receipt must be read
 *   again.
 * - `failed`: a signature finalized with an error.
 * - `unread`: a signature without its receipt.
 * - `doubt`: anything else (not shown, only processed, or differing from
 *   its receipt without being final): nothing can be said yet. */
export type WithdrawalStanding =
  | "final"
  | "confirmed"
  | "moved"
  | "failed"
  | "unread"
  | "doubt";
export function withdrawalStanding(
  op: Pick<Operation, "steps" | "events">,
  statuses: readonly (SignatureStatus | null | undefined)[],
): WithdrawalStanding {
  if (!op.steps.length) return "doubt";
  const rows = op.steps.map((step, index) => ({
    status: statuses[index],
    receipt: step.signature
      ? op.events?.find((event) => event.signature === step.signature)
      : undefined,
  }));
  const final = (status: SignatureStatus | null | undefined) =>
    status?.confirmationStatus === "finalized";
  if (rows.some(({ status }) => final(status) && status!.err)) return "failed";
  if (rows.some(({ status }) => !status)) return "doubt";
  const differs = rows.filter(
    ({ status, receipt }) => receipt && status!.slot !== receipt.slot,
  );
  if (rows.some(({ status }) => status!.err)) return "doubt";
  if (rows.every(({ status }) => final(status))) {
    if (differs.length) return "moved";
    return rows.some(({ receipt }) => !receipt) ? "unread" : "final";
  }
  if (differs.length) return "doubt";
  if (rows.some(({ receipt }) => !receipt)) return "unread";
  return rows.every(
    ({ status }) => final(status) || status!.confirmationStatus === "confirmed",
  )
    ? "confirmed"
    : "doubt";
}

/** The highest slot of the withdrawal's receipts: no read that decides the
 * sale may come from a bank before it. Undefined without every receipt. */
export function withdrawalSlot(op: Pick<Operation, "steps" | "events">) {
  let floor = 0;
  for (const step of op.steps) {
    const slot = op.events?.find(
      (event) => event.signature === step.signature,
    )?.slot;
    if (!step.signature || !Number.isSafeInteger(slot) || slot! < 1)
      return undefined;
    floor = Math.max(floor, slot!);
  }
  return floor || undefined;
}

/** Reads where the withdrawal stands. `stale`: the node answered from a
 * bank before the withdrawal's receipts (or did not say from which): no
 * verdict at all. Throws when the node does not answer. */
export async function readWithdrawalStanding(
  connection: StatusReader,
  op: Pick<Operation, "steps" | "events">,
): Promise<{
  standing: WithdrawalStanding | "stale";
  statuses: (SignatureStatus | null)[];
}> {
  const result = await connection.getSignatureStatuses(
    op.steps.map((step) => step.signature!),
    { searchTransactionHistory: true },
  );
  const statuses = Array.isArray(result?.value) ? result.value : [];
  const floor = withdrawalSlot(op);
  if (
    statuses.length !== op.steps.length ||
    (floor !== undefined &&
      (!Number.isSafeInteger(result.context?.slot) ||
        result.context!.slot < floor))
  )
    return { standing: "stale", statuses };
  return { standing: withdrawalStanding(op, statuses), statuses };
}

const proven = new Map<string, number>();
/** How long a positive answer of `confirmedSaleStands` is reused: the gate
 * of one broadcast asks several times within the same instant. A negative
 * or failed one is never kept. */
export const CONFIRMED_SALE_PROOF_MS = 1_000;
/** The two facts a sale sized at `confirmed` rests on, read from the
 * network now: the withdrawal stands as its receipts say, and the wallet
 * holds of this mint exactly `amountAtomic`. Any doubt is a no. */
export async function confirmedSaleStands(
  connection: ConfirmedSaleConnection,
  op: Pick<Operation, "id" | "wallet" | "steps" | "events">,
  mint: string,
  amountAtomic: string,
  now = Date.now(),
): Promise<boolean> {
  const key = `${op.id}:${mint}:${amountAtomic}`;
  const until = proven.get(key);
  if (
    until !== undefined &&
    now < until &&
    now >= until - CONFIRMED_SALE_PROOF_MS
  )
    return true;
  proven.delete(key);
  try {
    const floor = withdrawalSlot(op);
    if (floor === undefined) return false;
    const { standing } = await readWithdrawalStanding(connection, op);
    if (standing !== "confirmed" && standing !== "final") return false;
    const held = await heldAtomic(connection, op.wallet, mint, floor);
    if (held === null || held.toString() !== amountAtomic) return false;
    if (proven.size > 200) proven.clear();
    proven.set(key, now + CONFIRMED_SALE_PROOF_MS);
    return true;
  } catch (error) {
    logSwallowed("sale-at-confirmed:confirmedSaleStands", error);
    return false;
  }
}
/** Tests: forget every answer kept. */
export const resetConfirmedSaleProofs = () => proven.clear();
