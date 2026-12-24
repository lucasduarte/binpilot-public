/** The wallet's USDC account, read-only: whether it exists and whether the
 * wallet has the SOL a sale into USDC needs to create it (the account's rent
 * is paid in SOL, in the dollar world too). */
import { accountRent } from "./account-rent";
import { PublicKey, type Connection } from "@solana/web3.js";
import { ACCOUNT_SIZE, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { USDC_MINT } from "./quote";

export type UsdcAccountStatus = {
  exists: boolean;
  /** Rent-exempt minimum of a token account, lamports. */
  rentLamports: number;
  /** The wallet's SOL, lamports. */
  solLamports: number;
};

export async function usdcAccountStatus(
  wallet: string,
  connection: Pick<
    Connection,
    "getAccountInfo" | "getBalance" | "getMinimumBalanceForRentExemption"
  >,
): Promise<UsdcAccountStatus> {
  const owner = new PublicKey(wallet);
  const address = getAssociatedTokenAddressSync(
    new PublicKey(USDC_MINT),
    owner,
    true,
  );
  const [info, solLamports, rentLamports] = await Promise.all([
    connection.getAccountInfo(address, "confirmed"),
    connection.getBalance(owner, "confirmed"),
    accountRent(connection, ACCOUNT_SIZE),
  ]);
  return { exists: !!info, rentLamports, solLamports };
}
