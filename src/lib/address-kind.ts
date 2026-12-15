import { PublicKey, type Connection } from "@solana/web3.js";
import { rpc } from "./meteora";

/** What an address is on the chain, for the panel's "/" search (HawkFi
 * review, package 3): a DLMM pool or position, a token's mint, a wallet, or
 * something else / nothing. Public chain data only. */
export type AddressKind =
  | { kind: "pool" }
  | { kind: "position"; pool: string; owner: string }
  | { kind: "mint" }
  | { kind: "wallet" }
  | { kind: "unknown" };

const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PE1ZsAXbD95Gx6";
// The DLMM program's account discriminators (its IDL).
const LB_PAIR = [33, 11, 49, 98, 181, 101, 177, 13];
const POSITION_V2 = [117, 176, 212, 199, 245, 180, 133, 182];
const starts = (data: Uint8Array, bytes: number[]) =>
  data.length >= 8 && bytes.every((b, i) => data[i] === b);

/** The kind from an account's program and bytes (null: no account). */
export function addressKindOf(
  account: { owner: string; data: Uint8Array } | null,
): AddressKind {
  if (!account) return { kind: "unknown" };
  const { owner, data } = account;
  if (owner === SYSTEM) return { kind: "wallet" };
  if (owner === DLMM) {
    if (starts(data, LB_PAIR)) return { kind: "pool" };
    if (starts(data, POSITION_V2) && data.length >= 72)
      return {
        kind: "position",
        pool: new PublicKey(data.subarray(8, 40)).toBase58(),
        owner: new PublicKey(data.subarray(40, 72)).toBase58(),
      };
    return { kind: "unknown" };
  }
  // A mint is 82 bytes; a Token-2022 mint with extensions says so in the
  // account-type byte after the 165 of a token account.
  if (
    (owner === TOKEN || owner === TOKEN_2022) &&
    (data.length === 82 || (data.length > 165 && data[165] === 1))
  )
    return { kind: "mint" };
  return { kind: "unknown" };
}

export async function readAddressKind(
  address: string,
  connection: Pick<Connection, "getAccountInfo"> = rpc(),
): Promise<AddressKind> {
  const info = await connection.getAccountInfo(
    new PublicKey(address),
    "confirmed",
  );
  return addressKindOf(
    info ? { owner: info.owner.toBase58(), data: info.data } : null,
  );
}
