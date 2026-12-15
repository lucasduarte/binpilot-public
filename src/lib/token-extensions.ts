import {
  AccountState,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getDefaultAccountState,
  getNonTransferable,
  getPausableConfig,
  getPermanentDelegate,
  getTransferHook,
  type Mint,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import type { TokenExtensions } from "./types";

/** Token-2022 mint extensions that make a token dangerous to hold, decoded
 * from the mint account the app already read (the pool client's, or the
 * shared mint cache). Mint and freeze authorities and transfer fee are
 * handled elsewhere (meteora.ts poolInfo, pool-quality.ts,
 * token-transfer-tax.ts).
 *
 * undefined: unknown (an owner that is not a token program, a malformed
 * TLV). A classic SPL mint has none of them. */
export function tokenExtensions(
  mint: Pick<Mint, "tlvData">,
  owner: PublicKey | undefined,
): TokenExtensions | undefined {
  try {
    if (!owner) return undefined;
    if (owner.equals(TOKEN_PROGRAM_ID)) return { program: "spl-token" };
    if (!owner.equals(TOKEN_2022_PROGRAM_ID)) return undefined;
    const tlv = mint.tlvData;
    // Every entry must fit: a truncated TLV is unknown, not "no extension".
    // Trailing zero padding (the account size) is allowed.
    for (let offset = 0; offset < tlv.length; ) {
      if (offset + 4 > tlv.length) {
        if (tlv.subarray(offset).some((byte) => byte !== 0)) return undefined;
        break;
      }
      const next = offset + 4 + tlv.readUInt16LE(offset + 2);
      if (next > tlv.length) return undefined;
      offset = next;
    }
    const result: TokenExtensions = { program: "token-2022" };
    const delegate = getPermanentDelegate(mint as Mint)?.delegate;
    // A delegate set to the default key was revoked: nobody can use it.
    if (delegate && !delegate.equals(PublicKey.default))
      result.permanentDelegate = delegate.toBase58();
    const hook = getTransferHook(mint as Mint);
    if (hook && !hook.programId.equals(PublicKey.default))
      result.transferHookProgram = hook.programId.toBase58();
    else if (hook && !hook.authority.equals(PublicKey.default))
      // No hook now, but its authority can set one later.
      result.transferHookMutable = true;
    if (getDefaultAccountState(mint as Mint)?.state === AccountState.Frozen)
      result.defaultFrozen = true;
    if (getNonTransferable(mint as Mint)) result.nonTransferable = true;
    // PausableConfig (type 26 in @solana/spl-token 0.4.15: authority, then
    // the paused flag): its authority can stop every transfer at once, the
    // pool reserve's withdrawal and the sale included. A default-key
    // authority was revoked; a paused mint stays paused then.
    const pause = getPausableConfig(mint as Mint);
    if (pause && !pause.authority.equals(PublicKey.default))
      result.pauseAuthority = pause.authority.toBase58();
    if (pause?.paused) result.paused = true;
    return result;
  } catch {
    return undefined;
  }
}
