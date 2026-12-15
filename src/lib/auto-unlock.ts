import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { physicalPath } from "./keystore-linux";
import { z } from "zod";
import {
  getKeystore,
  KeystoreError,
  type KeystoreId,
  type KeystoreWarning,
} from "./keystore";
import { removePrivateFile, writePrivateFileAtomic } from "./secure-file";
import {
  currentVaultFingerprint,
  decryptVaultSecret,
  engineVaultGrant,
  openVault,
  openVaultWithSecret,
  saveVaultPreferences,
  vaultFile,
  vaultPreferences,
  type VaultPassword,
} from "./server-wallet";
import { describeError, HttpError } from "./http-errors";
import { logSwallowed } from "./diagnostic-log";

/** "Abrir automaticamente neste computador".
 *
 * Saved next to the vault as `<vault>.autounlock.dpapi` (owner-only ACL).
 * v2: a random 32-byte key K is protected by the OS keystore (Windows DPAPI,
 * CurrentUser) and the vault's secret key is sealed with AES-256-GCM under K
 * (AAD = vault fingerprint and address). The vault PASSWORD is never stored,
 * so an infostealer running as the user cannot recover a password that may be
 * reused elsewhere. v1 (older versions) protected the password itself: it is
 * used once more at the next start and then rewritten as v2, the old content
 * zeroed. The blob is bound to the vault's fingerprint (DPAPI entropy, AAD
 * and an explicit field): replacing/re-importing the vault makes it invalid,
 * and it is deleted on the next check. Every buffer holding K, the password
 * or the key is zeroed after use.
 *
 * Linux (keystore-linux.ts): the same v2 file, with K protected by a random
 * key kept in a file only this user can read, outside the vault's folder. It
 * is turned on only by the owner in the panel, with the password and the
 * warning: nothing else ever writes that key (not a password unlock, not
 * after an emergency lock, not after the wallet key was replaced). Turning
 * it off, an emergency lock or a replaced vault zero and delete it. */
export const autoUnlockFile = () => `${vaultFile()}.autounlock.dpapi`;
const common = {
  keystore: z.enum(["dpapi-currentuser", "linux-user-keyfile"]),
  address: z.string().max(44),
  vaultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().max(40),
};
const blobSchema = z.discriminatedUnion("version", [
  z
    .object({
      version: z.literal(1),
      ...common,
      protected: z.string().max(16384),
    })
    .strict(),
  z
    .object({
      version: z.literal(2),
      ...common,
      /** DPAPI(K). */
      protectedKey: z.string().max(16384),
      iv: z.string().max(24),
      /** AES-256-GCM(K, 64-byte secret key) || tag. */
      sealed: z.string().max(128),
    })
    .strict(),
]);
type Blob = z.infer<typeof blobSchema>;
type BlobV2 = Extract<Blob, { version: 2 }>;
/** DPAPI entropy of the v2 key K. */
export const autoUnlockEntropy = (fingerprint: string) =>
  Buffer.from(`BinPilot vault auto-unlock v2:${fingerprint}`, "utf8");
/** DPAPI entropy of a v1 blob (the protected password). */
export const legacyAutoUnlockEntropy = (fingerprint: string) =>
  Buffer.from(`BinPilot vault auto-unlock v1:${fingerprint}`, "utf8");
const sealAad = (fingerprint: string, address: string) =>
  Buffer.from(`BinPilot vault auto-unlock v2:${fingerprint}:${address}`);
export function sealVaultSecret(
  key: Buffer,
  secret: Buffer,
  fingerprint: string,
  address: string,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(sealAad(fingerprint, address));
  const sealed = Buffer.concat([
    cipher.update(secret),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { iv: iv.toString("base64"), sealed: sealed.toString("base64") };
}
export type AutoUnlockBlobV2 = BlobV2;
export function sealedBlobV2(
  fields: {
    keystore: KeystoreId;
    address: string;
    fingerprint: string;
    protectedKey: Buffer;
  },
  key: Buffer,
  secret: Buffer,
): BlobV2 {
  return {
    version: 2,
    keystore: fields.keystore,
    address: fields.address,
    vaultFingerprint: fields.fingerprint,
    createdAt: new Date().toISOString(),
    protectedKey: fields.protectedKey.toString("base64"),
    ...sealVaultSecret(key, secret, fields.fingerprint, fields.address),
  };
}
/** The vault's secret key out of a v2 file, with K. Throws when the tag does
 * not verify. The result belongs to (and is wiped by) the caller. */
export function openSealedSecret(key: Buffer, blob: BlobV2) {
  const sealed = Buffer.from(blob.sealed, "base64");
  if (sealed.length !== 80) throw new Error("sealed");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(blob.iv, "base64"),
  );
  decipher.setAAD(sealAad(blob.vaultFingerprint, blob.address));
  decipher.setAuthTag(sealed.subarray(-16));
  // The update output is zeroed as well when the tag check (final) fails.
  const parts: Buffer[] = [];
  try {
    parts.push(decipher.update(sealed.subarray(0, -16)));
    parts.push(decipher.final());
    return Buffer.concat(parts);
  } finally {
    for (const part of parts) part.fill(0);
  }
}

export type AutoUnlockFailure =
  | "corrupt"
  | "vault-replaced"
  | "wrong-password"
  | "keystore"
  | "unavailable"
  | "no-vault"
  | "preferences";
type Attempt = {
  at: string;
  ok: boolean;
  reason?: AutoUnlockFailure;
  message?: string;
};
const runtime = globalThis as unknown as {
  binpilotAutoUnlockAttempt?: Attempt;
  binpilotAutoUnlockQueue?: Promise<unknown>;
  binpilotAutoUnlockGeneration?: number;
};
export const lastAutoUnlockAttempt = () => runtime.binpilotAutoUnlockAttempt;

/** Which keystore a blob written now belongs to. */
const keystoreId = (): KeystoreId => getKeystore().id ?? "dpapi-currentuser";
/** The vault file: tells a keystore with key material of its own (Linux)
 * which key is this vault's. Symbolic links are resolved, so an engine
 * started by hand and one started by the logon task (whose launcher enters
 * the project with `pwd -P`) name the same vault. */
export const keystoreScope = () => physicalPath(vaultFile());
/** The keystore keeps a key of its own on disk (Linux), wiped whenever the
 * auto-unlock goes away. */
export const keystoreKeepsKey = () =>
  typeof getKeystore().forget === "function";
/** Zeroes and deletes that key. Never throws. */
function forgetKeystoreKey():
  | { gone: true; otherLink?: boolean }
  | { gone: false; file: string } {
  try {
    return getKeystore().forget?.(keystoreScope()) ?? { gone: true };
  } catch (error) {
    logSwallowed("auto-unlock:forgetKeystoreKey", error);
    return { gone: false, file: "o arquivo da chave" };
  }
}
/** One write at a time (enable, and the owner's disable): two enables would
 * each write a key and a blob, and the pair left on disk could be one's key
 * with the other's blob. */
export function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = (runtime.binpilotAutoUnlockQueue ?? Promise.resolve()).then(
    work,
    work,
  );
  runtime.binpilotAutoUnlockQueue = run.catch(() => undefined);
  return run;
}

/** Disable and emergency-lock generation. Every disable, emergency lock or
 * replaced vault bumps it, synchronously, BEFORE wiping anything; an enable
 * takes a ticket (the generation and the preferences) when it starts, before
 * the password check, and compares it, synchronously, right before writing
 * anything (the new key, then the blob). Single-threaded JavaScript gives the
 * ordering: an enable whose last check ran before the bump has finished
 * writing by then (its check, blob and key are one synchronous block), so the
 * wipe that follows the bump removes it; one that checks after the bump
 * writes nothing and wipes the key it may have prepared. So once a lock or a
 * disable returns, no key is on disk and nothing already in flight writes
 * one. The emergency lock never waits in the queue for that. */
export function bumpAutoUnlockGeneration() {
  runtime.binpilotAutoUnlockGeneration =
    (runtime.binpilotAutoUnlockGeneration ?? 0) + 1;
}
export type AutoUnlockTicket = {
  generation: number;
  wallet: string | null;
  lockedByUser: boolean;
  off?: "emergency" | "import";
  declined: boolean;
};
/** The state an enable starts from (see bumpAutoUnlockGeneration). */
export function autoUnlockTicket(): AutoUnlockTicket {
  let preferences: ReturnType<typeof vaultPreferences> | undefined;
  try {
    preferences = vaultPreferences();
  } catch (error) {
    logSwallowed("auto-unlock:autoUnlockTicket", error);
    preferences = undefined;
  }
  return {
    generation: runtime.binpilotAutoUnlockGeneration ?? 0,
    wallet: engineVaultGrant()?.wallet ?? null,
    lockedByUser: preferences?.lockedByUser === true,
    off: preferences?.autoUnlockOff,
    declined: preferences?.autoUnlockDeclined === true,
  };
}
/** Nothing changed since the ticket: no disable, no emergency lock, no
 * change of the owner's choice, and the engine still holds this wallet's
 * vault. Throws (and nothing is written) otherwise. */
function assertTicket(ticket: AutoUnlockTicket) {
  const now = autoUnlockTicket();
  const cancelled = (message: string) => new AutoUnlockCancelledError(message);
  if (now.lockedByUser || now.generation !== ticket.generation)
    throw cancelled(
      "O cofre foi bloqueado ou a abertura automática foi desligada enquanto ela era ativada: nada foi gravado. Se ainda quiser, abra o cofre e ative de novo.",
    );
  if (now.off !== ticket.off || now.declined !== ticket.declined)
    throw cancelled(
      "A escolha sobre a abertura automática mudou enquanto ela era ativada: nada foi gravado. Tente de novo.",
    );
  if (!now.wallet || now.wallet !== ticket.wallet)
    throw cancelled(
      "O cofre não está mais aberto no engine: nada foi gravado. Abra o cofre e ative de novo.",
    );
}
export class AutoUnlockCancelledError extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = "AutoUnlockCancelledError";
  }
}

/** `file`: the auto-unlock file beside the vault unless another is named. */
export function readAutoUnlockBlob(
  file = autoUnlockFile(),
): Blob | null | "corrupt" {
  return readBlobFile(file);
}
const readBlob = () => readBlobFile(autoUnlockFile());
function readBlobFile(file: string): Blob | null | "corrupt" {
  try {
    if (statSync(file).size > 32768) return "corrupt";
    return blobSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "corrupt";
  }
}

/** Would the saved auto-unlock open this vault at the next engine start?
 * Checked without opening anything: the blob is bound to this vault and to
 * this system's keystore and, where the keystore can be read without side
 * effects (Linux), its key authenticates the blob (the GCM tags are verified
 * and what was decrypted is zeroed here, never handed to the caller). DPAPI
 * cannot be asked without running PowerShell: there the check ends at the
 * binding, as before. `reason` may name local paths (panel, local log);
 * `short` never does (notifications). */
export type AutoUnlockCheck =
  | { state: "off" }
  | { state: "ok"; warnings: KeystoreWarning[] }
  | {
      state: "broken";
      /** The file itself is unusable (corrupt, another vault, another
       * system) rather than this computer's key. */
      file: boolean;
      reason: string;
      short: string;
    };
export function checkAutoUnlock(): AutoUnlockCheck {
  const broken = (file: boolean, reason: string, short = reason) =>
    ({ state: "broken", file, reason, short }) as const;
  const blob = readBlob();
  if (blob === null) return { state: "off" };
  if (blob === "corrupt")
    return broken(true, "o arquivo da abertura automática está corrompido");
  let fingerprint: string | null;
  try {
    fingerprint = currentVaultFingerprint();
  } catch (error) {
    logSwallowed("auto-unlock:checkAutoUnlock#1", error);
    fingerprint = null;
  }
  if (!fingerprint || blob.vaultFingerprint !== fingerprint)
    return broken(true, "o arquivo salvo não corresponde ao cofre atual");
  const keystore = getKeystore();
  if (blob.keystore !== keystoreId())
    return broken(true, "o arquivo salvo foi criado em outro sistema");
  if (!keystore.inspect || blob.version !== 2)
    return { state: "ok", warnings: [] };
  let key: Buffer | undefined, secret: Buffer | undefined;
  const protectedKey = Buffer.from(blob.protectedKey, "base64");
  try {
    const scope = keystoreScope();
    try {
      key = keystore.inspect(
        protectedKey,
        autoUnlockEntropy(fingerprint),
        scope,
      );
    } catch (error) {
      logSwallowed("auto-unlock:checkAutoUnlock#2", error);
      return error instanceof KeystoreError
        ? broken(
            false,
            error.message,
            error.short ?? "a chave deste computador não pôde ser lida",
          )
        : broken(false, "a chave deste computador não pôde ser lida");
    }
    try {
      secret = openSealedSecret(key, blob);
    } catch (error) {
      logSwallowed("auto-unlock:checkAutoUnlock#3", error);
      return broken(true, "o arquivo da abertura automática está corrompido");
    }
    return { state: "ok", warnings: keystore.warnings?.(scope) ?? [] };
  } finally {
    key?.fill(0);
    secret?.fill(0);
    protectedKey.fill(0);
  }
}

export function autoUnlockStatus() {
  const keystore = getKeystore();
  const blob = readBlob();
  const check = checkAutoUnlock();
  return {
    available: keystore.available(),
    keystore: keystore.name,
    keystoreId: keystoreId(),
    /** On AND able to open the vault at the next start. */
    enabled: check.state === "ok",
    /** The saved file is corrupt, of another vault or of another system. */
    invalid: check.state === "broken" && check.file,
    /** On, but this computer's key cannot open it: why. */
    broken:
      check.state === "broken" && !check.file
        ? { reason: check.reason, short: check.short }
        : undefined,
    warnings: check.state === "ok" ? check.warnings : [],
    /** 1: protects the password (older versions); 2: seals the vault key. */
    version: blob && blob !== "corrupt" ? blob.version : undefined,
    /** The user turned it off explicitly (never re-enabled silently). */
    declined: declinedByUser(),
    /** Linux: it was on and an emergency lock or a new wallet key turned it
     * off; only the owner turns it on again. */
    off: offReason(),
    /** Emergency lock: no auto-unlock until the next password unlock. */
    lockedByUser: lockedByUser() === true,
    lastAttempt: lastAutoUnlockAttempt(),
  };
}
function declinedByUser() {
  try {
    return vaultPreferences().autoUnlockDeclined === true;
  } catch (error) {
    logSwallowed("auto-unlock:declinedByUser", error);
    return false;
  }
}
function offReason() {
  try {
    return vaultPreferences().autoUnlockOff;
  } catch (error) {
    logSwallowed("auto-unlock:offReason", error);
    return undefined;
  }
}
/** The keystore is only ever written by the owner's explicit choice in the
 * panel (Linux). */
const explicitOnly = () => getKeystore().consent === "explicit";
/** undefined when the preferences cannot be read. */
function lockedByUser() {
  try {
    return vaultPreferences().lockedByUser === true;
  } catch (error) {
    logSwallowed("auto-unlock:lockedByUser", error);
    return undefined;
  }
}
export const LOCKED_BY_USER_MESSAGE =
  "Bloqueado manualmente — abra com a senha.";

export type AutoUnlockSetup =
  | "already"
  | "enabled"
  | "declined"
  | "unavailable"
  | "failed"
  /** Linux: on, but it will not work (see the status's `broken`). */
  | "broken"
  /** Linux: off since an emergency lock / since the wallet key changed. */
  | "off-after-emergency"
  | "off-after-import";
/** Writes the v2 blob for this vault key, replacing (and zeroing) any
 * previous blob. `secret` stays owned and wiped by the caller. A keystore
 * with a key of its own (Linux) is settled around the save: the new key
 * replaces the previous one only after the blob is on disk, and a failure
 * leaves the previous working pair or nothing. */
/** Call it inside `serialized`. `ticket`: checked right before the key is
 * prepared and again, in the same synchronous block as the writes, right
 * before the blob is saved. `written` runs in that block too. */
async function writeSealedBlob(
  secret: Buffer,
  address: string,
  fingerprint: string,
  ticket: AutoUnlockTicket,
  written: () => void = () => undefined,
) {
  {
    const keystore = getKeystore();
    const scope = keystoreScope();
    const key = randomBytes(32);
    let protectedKey: Buffer | undefined;
    try {
      // The Linux keystore writes its temporary key synchronously, in this
      // same tick as the check.
      assertTicket(ticket);
      protectedKey = await keystore.protect(
        key,
        autoUnlockEntropy(fingerprint),
        scope,
      );
      try {
        // From here to `written` nothing awaits: no lock or disable can run
        // in between.
        assertTicket(ticket);
        if (currentVaultFingerprint() !== fingerprint)
          throw new Error(
            "O cofre mudou durante a configuração. Tente novamente.",
          );
        const blob = sealedBlobV2(
          { keystore: keystoreId(), address, fingerprint, protectedKey },
          key,
          secret,
        );
        writePrivateFileAtomic(
          autoUnlockFile(),
          JSON.stringify(blob),
          "Não foi possível salvar a abertura automática com acesso restrito ao usuário.",
          // With a key file of its own the previous blob is worthless once
          // its key is zeroed (settle), and until then it must keep working.
          { wipePrevious: !keystore.settle },
        );
      } catch (error) {
        keystore.settle?.(scope, false);
        throw error;
      }
      try {
        keystore.settle?.(scope, true);
      } catch (error) {
        // The new key could not take its place: nothing rather than a blob
        // without its key.
        removePrivateFile(autoUnlockFile());
        try {
          keystore.settle?.(scope, false);
        } catch {
          /* reported by the error below */
        }
        throw error;
      }
      written();
    } catch (error) {
      if (error instanceof KeystoreError)
        throw new AutoUnlockKeystoreError(error);
      throw error;
    } finally {
      key.fill(0);
      protectedKey?.fill(0);
    }
  }
}
/** The password was right and the keystore refused: not a failed password
 * attempt. `short` has no local paths (notifications). */
export class AutoUnlockKeystoreError extends Error {
  readonly short?: string;
  constructor(cause: KeystoreError) {
    super(`Não foi possível proteger a chave do cofre: ${cause.message}`);
    this.name = "AutoUnlockKeystoreError";
    this.short = cause.short;
  }
}

/** Community edition: only the explicit switch enables opening on startup. */
export async function ensureAutoUnlock(
  password: Buffer,
): Promise<{ state: AutoUnlockSetup; message?: string }> {
  const ticket = autoUnlockTicket();
  const status = autoUnlockStatus();
  if (status.declined) return { state: "declined" };
  if (!status.available) return { state: "unavailable" };
  // Linux: the key stays readable on this user's disk, so a password unlock
  // never writes it: not the first time, not after an emergency lock (the
  // owner who pressed it suspects this computer), not after the wallet key
  // was replaced, not to repair a broken one. Only the switch in the panel
  // does, where the warning is shown.
  if (explicitOnly()) {
    if (status.enabled) return { state: "already" };
    if (status.broken)
      return { state: "broken", message: status.broken.reason };
    if (status.off === "emergency") return { state: "off-after-emergency" };
    if (status.off === "import") return { state: "off-after-import" };
    return { state: "declined" };
  }
  // A blob bound to this vault that failed at the last engine start (DPAPI
  // refused it, stale content) is rewritten with the password just verified.
  if (
    status.enabled &&
    status.version === 2 &&
    status.lastAttempt?.ok !== false
  )
    return { state: "already" };
  try {
    await enableAutoUnlock(password, ticket);
    return { state: "enabled" };
  } catch (error) {
    logSwallowed("auto-unlock:ensureAutoUnlock", error);
    return {
      state: "failed",
      message: describeError(error).slice(0, 200),
    };
  }
}

/** Enable: the password opens the current vault's key, which is then sealed
 * (v2). `password` is zeroed by the caller (route) after this returns. */
export async function enableAutoUnlock(
  password: VaultPassword,
  ticket = autoUnlockTicket(),
) {
  const vault = await decryptVaultSecret(password);
  try {
    return await sealAutoUnlock(vault, ticket);
  } finally {
    vault.secret.fill(0);
  }
}
/** Seals a vault key already opened with the password (`decryptVaultSecret`;
 * the caller wipes `secret`). Apart from the password check so that a
 * keystore refusal is never counted, or reported, as a wrong password. */
export async function sealAutoUnlock(
  vault: {
    secret: Buffer;
    address: string;
    fingerprint: string;
  },
  /** Taken when the enable started, before the password check. */
  ticket: AutoUnlockTicket,
) {
  if (!getKeystore().available())
    throw new Error(
      "A abertura automática usa o DPAPI do Windows e não está disponível neste sistema.",
    );
  await serialized(() =>
    writeSealedBlob(
      vault.secret,
      vault.address,
      vault.fingerprint,
      ticket,
      () => {
        // A new blob supersedes the failure of the previous one; the owner's
        // choice is recorded in the same block as the writes.
        if (runtime.binpilotAutoUnlockAttempt?.ok === false)
          runtime.binpilotAutoUnlockAttempt = undefined;
        if (declinedByUser() || offReason())
          saveVaultPreferences({
            autoUnlockDeclined: undefined,
            autoUnlockOff: undefined,
          });
      },
    ),
  );
  return autoUnlockStatus();
}

/** Removes the protected blob. `byUser` records the explicit choice so later
 * password unlocks do not turn it back on; internal invalidation (vault
 * replaced) leaves the preference untouched. `because` (Linux): it was on and
 * an emergency lock or a new wallet key turned it off, which the panel says
 * until the owner turns it on again. */
export function disableAutoUnlock(
  options: { byUser?: boolean; because?: "emergency" | "import" } = {},
) {
  // Before anything is wiped: an enable in flight writes nothing after this.
  bumpAutoUnlockGeneration();
  const wasOn = readBlob() !== null;
  const blobGone = removePrivateFile(autoUnlockFile());
  // Linux: the key file as well. There, either file gone already turns it
  // off (neither opens the vault alone). With DPAPI the blob is all there is:
  // while it stays, the vault still opens by itself.
  const keeps = keystoreKeepsKey();
  const key: ReturnType<typeof forgetKeystoreKey> = keeps
    ? forgetKeystoreKey()
    : { gone: true };
  if (!blobGone && !(keeps && key.gone))
    throw new Error(
      "Não foi possível remover a abertura automática. Feche outros programas que usem a pasta do cofre e tente novamente.",
    );
  if (options.byUser)
    saveVaultPreferences({
      autoUnlockDeclined: true,
      autoUnlockOff: undefined,
    });
  else if (options.because && wasOn && explicitOnly())
    try {
      saveVaultPreferences({ autoUnlockOff: options.because });
    } catch (error) {
      logSwallowed("auto-unlock:disableAutoUnlock", error);
      /* only what the panel says; it is off either way */
    }
  if (!blobGone || !key.gone)
    throw new AutoUnlockLeftoverError(
      !key.gone ? key.file : autoUnlockFile(),
      true,
    );
  if (key.otherLink)
    throw new AutoUnlockLeftoverError(
      "um outro nome (hard link) que apontava para o arquivo da chave",
      false,
      "A abertura automática foi desligada e a chave foi zerada, mas o arquivo da chave tinha um outro nome apontando para ele (hard link), que continua existindo, agora só com zeros. Alguém criou esse nome: procure e apague.",
    );
  return autoUnlockStatus();
}
/** The auto-unlock IS off (one of its two files is gone, so the vault no
 * longer opens by itself), but something of it stayed on disk: `file`.
 * `local`: `file` is a local path (kept out of notifications). */
export class AutoUnlockLeftoverError extends Error {
  constructor(
    readonly file: string,
    readonly local = true,
    message = `A abertura automática foi desligada, mas não foi possível apagar ${file}. Apague esse arquivo manualmente.`,
  ) {
    super(message);
    this.name = "AutoUnlockLeftoverError";
  }
}

/** Engine start: open the vault without expiry as the engine's background
 * grant. Never throws; the result says why the engine stayed locked. */
export async function tryAutoUnlock(grant: string): Promise<
  | { state: "absent" }
  | { state: "locked-by-user"; message: string }
  | { state: "unlocked"; wallet: string }
  | {
      state: "failed";
      reason: AutoUnlockFailure;
      /** For the panel and the local log: may name local paths. */
      message: string;
      /** For notifications: never a local path or the user name. */
      notice: string;
    }
> {
  const fail = (
    reason: AutoUnlockFailure,
    message: string,
    notice = message,
  ) => {
    runtime.binpilotAutoUnlockAttempt = {
      at: new Date().toISOString(),
      ok: false,
      reason,
      message,
    };
    return { state: "failed" as const, reason, message, notice };
  };
  // The emergency lock outlives restarts, crashes and reboots; an unreadable
  // preferences file fails closed as well.
  const manual = lockedByUser();
  if (manual)
    return { state: "locked-by-user", message: LOCKED_BY_USER_MESSAGE };
  const blob = readBlob();
  if (blob === null) return { state: "absent" };
  if (manual === undefined)
    return fail(
      "preferences",
      "Não foi possível ler as preferências do cofre. Abra com a senha.",
    );
  if (blob === "corrupt")
    return fail(
      "corrupt",
      "Arquivo da abertura automática corrompido. Desbloqueie com a senha e ative novamente.",
    );
  let fingerprint: string | null;
  try {
    fingerprint = currentVaultFingerprint();
  } catch (error) {
    logSwallowed("auto-unlock:tryAutoUnlock#1", error);
    fingerprint = null;
  }
  if (!fingerprint) return fail("no-vault", "Cofre local ausente ou ilegível.");
  if (blob.vaultFingerprint !== fingerprint) {
    // The vault was replaced/re-imported: this blob can never be valid again.
    bumpAutoUnlockGeneration();
    removePrivateFile(autoUnlockFile());
    forgetKeystoreKey();
    return fail(
      "vault-replaced",
      "O cofre foi substituído; a abertura automática foi desativada. Desbloqueie e ative novamente.",
    );
  }
  const keystore = getKeystore();
  if (!keystore.available())
    return fail("unavailable", "DPAPI indisponível neste sistema.");
  if (blob.keystore !== keystoreId())
    return fail(
      "keystore",
      "A abertura automática salva foi criada em outro sistema e não abre neste. Abra o cofre com a senha e ative de novo.",
    );
  /** A keystore with messages of its own (Linux) already says what is wrong
   * with its key file in plain words, and in a short form without paths. */
  const refused = (error: unknown, windows: string) => {
    if (!keystore.id || keystore.id === "dpapi-currentuser") {
      const text = `${windows} (${describeError(error).slice(0, 160)}).`;
      return fail("keystore", text);
    }
    const generic =
      "Não foi possível ler a chave da abertura automática neste computador.";
    return error instanceof KeystoreError
      ? fail(
          "keystore",
          error.message.slice(0, 400),
          error.short
            ? `${error.short[0].toUpperCase()}${error.short.slice(1)}. O caminho está em Serviços → Cofre e no log do engine.`
            : generic,
        )
      : fail("keystore", generic);
  };
  const unlocked = (wallet: string) => {
    runtime.binpilotAutoUnlockAttempt = {
      at: new Date().toISOString(),
      ok: true,
    };
    return { state: "unlocked" as const, wallet };
  };
  if (blob.version === 1) {
    let password: Buffer | undefined;
    const sealed = Buffer.from(blob.protected, "base64");
    try {
      try {
        password = await keystore.unprotect(
          sealed,
          legacyAutoUnlockEntropy(fingerprint),
          keystoreScope(),
        );
      } catch (error) {
        logSwallowed("auto-unlock:tryAutoUnlock#2", error);
        return refused(error, "O Windows não liberou a senha protegida");
      }
      let wallet: string;
      try {
        wallet = (
          await openVault(password, grant, undefined, undefined, {
            source: "auto",
          })
        ).address!;
      } catch (error) {
        logSwallowed("auto-unlock:tryAutoUnlock#3", error);
        const text = error instanceof Error ? error.message : "";
        return /Senha incorreta/.test(text)
          ? fail(
              "wrong-password",
              "A senha salva não abre o cofre atual. Desbloqueie com a senha e ative novamente.",
            )
          : fail("corrupt", text.slice(0, 200) || "Falha ao abrir o cofre.");
      }
      // Used once: the password leaves the disk, replaced by the sealed key
      // (v2) with the old content zeroed. On failure v1 is tried again at the
      // next start.
      try {
        const ticket = autoUnlockTicket();
        const vault = await decryptVaultSecret(password);
        try {
          if (vault.fingerprint === fingerprint)
            await serialized(() =>
              writeSealedBlob(vault.secret, vault.address, fingerprint, ticket),
            );
        } finally {
          vault.secret.fill(0);
        }
      } catch (error) {
        logSwallowed("auto-unlock:tryAutoUnlock#4", error);
        /* the vault is open; migration is retried */
      }
      return unlocked(wallet);
    } finally {
      password?.fill(0);
      sealed.fill(0);
    }
  }
  let key: Buffer | undefined, secret: Buffer | undefined;
  const protectedKey = Buffer.from(blob.protectedKey, "base64");
  try {
    try {
      key = await keystore.unprotect(
        protectedKey,
        autoUnlockEntropy(fingerprint),
        keystoreScope(),
      );
    } catch (error) {
      logSwallowed("auto-unlock:tryAutoUnlock#5", error);
      return refused(error, "O Windows não liberou a chave protegida");
    }
    try {
      secret = openSealedSecret(key, blob);
    } catch (error) {
      logSwallowed("auto-unlock:tryAutoUnlock#6", error);
      return fail(
        "corrupt",
        "Arquivo da abertura automática corrompido. Desbloqueie com a senha e ative novamente.",
      );
    }
    try {
      return unlocked(
        openVaultWithSecret(secret, grant, { source: "auto" }).address!,
      );
    } catch (error) {
      logSwallowed("auto-unlock:tryAutoUnlock#7", error);
      const text = error instanceof Error ? error.message : "";
      return /não corresponde/.test(text)
        ? fail(
            "wrong-password",
            "A chave salva não abre o cofre atual. Desbloqueie com a senha e ative novamente.",
          )
        : fail("corrupt", text.slice(0, 200) || "Falha ao abrir o cofre.");
    }
  } finally {
    key?.fill(0);
    secret?.fill(0);
    protectedKey.fill(0);
  }
}
