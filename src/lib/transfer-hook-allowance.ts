import {
  ExtensionType,
  getExtensionTypes,
  getPausableConfig,
  getTransferHook,
  TOKEN_2022_PROGRAM_ID,
  type Mint,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { RefusalError } from "./refusal";
import { TRANSFER_HOOK_AUDITS } from "./transfer-hook-allowlist";

const short = (key: PublicKey | string) => {
  const text = typeof key === "string" ? key : key.toBase58();
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
};

/** How a listed mint differs from the profile that was audited
 * (transfer-hook-allowlist.ts), in the owner's words; empty when it matches
 * exactly: on the list, NO hook program set, the audited hook authority and
 * exactly the audited extensions. Not listed is one difference of its own. */
export function hookProfileDrift(mint: Mint): string[] {
  const audit = TRANSFER_HOOK_AUDITS[mint.address?.toBase58()];
  if (!audit) return ["o token não está na lista auditada"];
  const drift: string[] = [];
  const hook = getTransferHook(mint);
  if (!hook) drift.push("a extensão de transfer hook não existe mais");
  else {
    if (!hook.programId.equals(PublicKey.default))
      drift.push(
        `um programa de transfer hook foi ligado (${short(hook.programId)})`,
      );
    if (hook.authority.toBase58() !== audit.hookAuthority)
      drift.push(`a autoridade do hook mudou (${short(hook.authority)})`);
  }
  const names = getExtensionTypes(mint.tlvData)
    .map((type) => ExtensionType[type])
    .sort();
  const added = names.filter((name) => !audit.extensions.includes(name)),
    removed = audit.extensions.filter((name) => !names.includes(name));
  // (A length mismatch with nothing added or removed: a repeated entry.)
  if (
    added.length ||
    removed.length ||
    names.length !== audit.extensions.length
  )
    drift.push(
      `as extensões do token mudaram${added.length ? ` (novas: ${added.join(", ")})` : ""}${removed.length ? ` (removidas: ${removed.join(", ")})` : ""}`,
    );
  return drift;
}

/** Whether a mint's "hook could be switched on" refusal is waived: the mint
 * is on the allowlist, NO hook program is set now, and its hook authority and
 * extensions are exactly what was audited (transfer-hook-allowlist.ts). Any
 * other case (not listed, hook program set, another authority, an extension
 * added or removed) is not allowed. */
export function transferHookAllowed(mint: Mint): boolean {
  return hookProfileDrift(mint).length === 0;
}

/** What is still free for a listed mint whose profile changed, as its sale
 * check decides (meteora.ts assertListedSaleSupported): a sale stops only
 * with a hook program set or the token paused, and a pause stops every
 * transfer. */
export const HOOK_PROFILE_EXITS = {
  free: "Retirar, fechar e vender continuam liberados.",
  hookProgram:
    "Com o programa de hook ligado o bot também não vende o token; retirar e fechar ainda podem ser tentados.",
  paused:
    "Com o token pausado nada se move (nem retirar, nem vender) até o emissor liberar.",
} as const;

/** The refusal of a REDISTRIBUTION (reshape, reposition, the follower's and
 * the Auto Grid's moves) of a listed mint whose profile is no longer the
 * audited one. A standing condition, told by its type: the follower pauses
 * once with this text instead of retrying (range-follow). Exits never throw
 * it (they never run this check). `exits`: what is still free, said as it
 * is (HOOK_PROFILE_EXITS). */
export class HookProfileChanged extends RefusalError {
  constructor(
    readonly symbol: string,
    readonly reasons: readonly string[],
    readonly exits: string = HOOK_PROFILE_EXITS.free,
  ) {
    super(
      "limit",
      `O perfil auditado do ${symbol} mudou: ${reasons.join("; ")}. Por segurança a redistribuição não foi montada (ela move o token). ${exits}`,
    );
    this.name = "HookProfileChanged";
  }
}
/** The type of this refusal, also when it travels as another error's cause. */
export function hookProfileChanged(error: unknown) {
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    if (error instanceof HookProfileChanged) return error;
    error = error.cause;
  }
  return undefined;
}

/** The pinned-profile check a redistribution runs on the mints it already
 * read (no RPC of its own): a listed Token-2022 mint that no longer matches
 * its audit, or is paused by the issuer, throws HookProfileChanged. Mints that
 * are not listed are not judged here (their own checks stay as they were). */
export function assertHookProfilePinned(token: {
  publicKey: PublicKey;
  owner: PublicKey;
  mint: Mint;
}) {
  const audit = TRANSFER_HOOK_AUDITS[token.publicKey.toBase58()];
  if (!audit) return;
  const extended = token.owner.equals(TOKEN_2022_PROGRAM_ID);
  const reasons = extended
    ? hookProfileDrift({ ...token.mint, address: token.publicKey })
    : ["o programa do token mudou"];
  const paused = !!getPausableConfig(token.mint)?.paused;
  if (paused) reasons.push("o token está pausado pelo emissor");
  if (!reasons.length) return;
  const hook = extended ? getTransferHook(token.mint) : null;
  throw new HookProfileChanged(
    audit.symbol,
    reasons,
    paused
      ? HOOK_PROFILE_EXITS.paused
      : hook && !hook.programId.equals(PublicKey.default)
        ? HOOK_PROFILE_EXITS.hookProgram
        : HOOK_PROFILE_EXITS.free,
  );
}

/** `assertHookProfilePinned` for the two tokens of a pool client. */
export const assertPoolHookProfiles = (pool: {
  tokenX: Parameters<typeof assertHookProfilePinned>[0];
  tokenY: Parameters<typeof assertHookProfilePinned>[0];
}) => {
  assertHookProfilePinned(pool.tokenX);
  assertHookProfilePinned(pool.tokenY);
};
