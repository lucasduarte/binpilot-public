import type { Connection, PublicKey } from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ExtensionType,
  getExtensionTypes,
  getAccountLenForMint,
  getMint,
  type Mint,
} from "@solana/spl-token";
import { AtomicZapError } from "./atomic-zap-fallback";

// Metadata extensions do not change transferred amounts or require extra CPI
// accounts. Fees, hooks, frozen defaults and unknown extensions need a separate
// implementation; never assume that every Token-2022 mint transfers identically.
export function atomicTokenAccountSize(mint: Mint): number {
  const supported = new Set([
    ExtensionType.MetadataPointer,
    ExtensionType.TokenMetadata,
    ExtensionType.MintCloseAuthority,
    ExtensionType.GroupPointer,
    ExtensionType.GroupMemberPointer,
    ExtensionType.TokenGroup,
    ExtensionType.TokenGroupMember,
  ]);
  try {
    if (
      !mint.isInitialized ||
      getExtensionTypes(mint.tlvData).some((type) => !supported.has(type))
    )
      throw new Error("Unsupported mint");
    return getAccountLenForMint(mint);
  } catch (error) {
    throw new AtomicZapError(
      "token_extensions_unsupported",
      "eligibility",
      error,
    );
  }
}

export async function atomicInputAccountSize(
  connection: Connection,
  address: PublicKey,
  program: PublicKey,
) {
  if (program.equals(TOKEN_PROGRAM_ID)) return ACCOUNT_SIZE;
  if (!program.equals(TOKEN_2022_PROGRAM_ID))
    throw new AtomicZapError("token_program_unsupported", "eligibility");
  let mint: Mint;
  try {
    mint = await getMint(connection, address, "confirmed", program);
  } catch (error) {
    throw new AtomicZapError("accounts_unavailable", "accounts", error);
  }
  return atomicTokenAccountSize(mint);
}
