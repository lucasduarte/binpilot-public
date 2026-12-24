import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  sign,
  pbkdf2,
  randomBytes,
} from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  Keypair,
  PublicKey,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { z } from "zod";
import { get, put } from "./store";
import { ForbiddenError, HttpError } from "./http-errors";
import { writePrivateFileAtomic } from "./secure-file";
import { deliveryTuning, serverEnv } from "./runtime-config";
import { recordSystem } from "./diagnostic-log";
import type { AtomicZapRoute } from "./atomic-zap";
import type { Operation } from "./types";
import type { signV1Wire } from "./transaction-v1-wire";

const derive = promisify(pbkdf2);
const KDF = { alg: "pbkdf2-sha256", iter: 600000 } as const;
const encrypted = {
  address: z.string().max(44),
  salt: z.string().max(24),
  iv: z.string().max(16),
  ciphertext: z.string().max(108),
};
const schema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(1), ...encrypted }).strict(),
  z
    .object({
      version: z.literal(2),
      kdf: z
        .object({
          alg: z.literal("pbkdf2-sha256"),
          // Bounded so a modified file cannot turn unlock into a CPU DoS.
          iter: z.number().int().min(100000).max(10000000),
        })
        .strict(),
      ...encrypted,
    })
    .strict(),
]);
type Vault = z.infer<typeof schema>;
const kdfOf = (v: Vault) => (v.version === 2 ? v.kdf : KDF);
/** Best-effort wipe of the private key held inside a web3.js Keypair (its
 * `secretKey` getter returns a copy, so the internal array is cleared). */
function wipeKeypair(pair: Keypair | undefined) {
  const inner = (pair as unknown as { _keypair?: { secretKey?: Uint8Array } })
    ?._keypair?.secretKey;
  if (inner instanceof Uint8Array) inner.fill(0);
}
type Grant = {
  secret: Buffer;
  address: string;
  fingerprint: string;
  file: string;
  /** How the grant was opened: a password typed in the panel, or the engine's
   * DPAPI-protected auto-unlock at start. */
  source: VaultGrantSource;
  openedAt: number;
};
export type VaultGrantSource = "password" | "auto";
export type VaultPassword = string | Buffer;
const state = globalThis as unknown as {
  binpilotVaultGrants?: Map<string, Grant>;
  binpilotUnlockThrottle?: UnlockThrottle;
  binpilotSigningGate?: () => void;
};
/** The engine installs a gate that throws unless it still holds the
 * single-instance lease; nothing is signed by a process that lost it. */
export function setSigningGate(gate: (() => void) | undefined) {
  state.binpilotSigningGate = gate;
}
const grants = (state.binpilotVaultGrants ??= new Map());
export const vaultFile = () =>
  resolve(
    /* turbopackIgnore: true */
    serverEnv().TERMINAL_VAULT_PATH ||
      join(homedir(), ".binpilot-community", "wallet-vault.json"),
  );
export const vaultPreferencesFile = () => `${vaultFile()}.preferences.json`;
/** Non-secret vault preferences. `autoUnlockDeclined` records that the user
 * explicitly turned auto-unlock off, so a password unlock never re-enables it
 * silently. `lockedByUser` is the emergency lock: the engine stays locked,
 * across restarts, until the next password unlock. Absent fields keep the file
 * shape of older versions. */
const preferencesSchema = z
  .object({
    autoUnlockDeclined: z.literal(true).optional(),
    /** Linux only: why the auto-unlock that was on is off now, until the
     * owner turns it on again in the panel: an emergency lock wiped its key,
     * or the wallet key was replaced. Only for what the panel says; nothing
     * turns it back on by itself there. Never written on Windows. */
    autoUnlockOff: z.enum(["emergency", "import"]).optional(),
    // Written by a development build only: read, ignored and dropped.
    autoUnlockOptIn: z.unknown().optional(),
    lockedByUser: z.literal(true).optional(),
    // Lock timer of older versions (grants never expire now): read, ignored
    // and dropped on the next save.
    timeoutMinutes: z.unknown().optional(),
  })
  .strict()
  .transform(
    ({ timeoutMinutes: _legacy, autoUnlockOptIn: _optIn, ...preferences }) =>
      preferences,
  );
type VaultPreferences = z.output<typeof preferencesSchema>;
export function vaultPreferences(): VaultPreferences {
  try {
    return preferencesSchema.parse(
      JSON.parse(readFileSync(vaultPreferencesFile(), "utf8")),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Não foi possível ler as preferências do cofre.");
  }
}
export function saveVaultPreferences(patch: Partial<VaultPreferences>) {
  const next: VaultPreferences = { ...vaultPreferences(), ...patch };
  for (const key of Object.keys(next) as (keyof VaultPreferences)[])
    if (next[key] === undefined) delete next[key];
  writePrivateFileAtomic(
    vaultPreferencesFile(),
    JSON.stringify(preferencesSchema.parse(next)),
    "Não foi possível salvar as preferências do cofre.",
  );
}
/** Emergency lock ("Bloquear agora"): auto-unlock skips while it is set. */
export function setVaultLockedByUser(locked: boolean) {
  saveVaultPreferences({ lockedByUser: locked ? true : undefined });
}
const fingerprint = (v: Vault) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const aad = (address: string) => Buffer.from(`BinPilot wallet v1:${address}`);

export function requireLoopback(url: string, host: string | null) {
  const parsed = new URL(url);
  const authority = new URL(`${parsed.protocol}//${host || "invalid"}`);
  const loopback = ["127.0.0.1", "localhost", "[::1]"];
  // NextURL normalizes 127.0.0.1 to localhost. Validate both authorities and
  // the port instead of requiring the two equivalent loopback names to match.
  if (
    !host ||
    authority.host !== host ||
    !loopback.includes(authority.hostname) ||
    !loopback.includes(parsed.hostname) ||
    authority.port !== parsed.port
  )
    throw new ForbiddenError("O cofre só pode ser usado pelo servidor local.");
}
/** Password attempts (unlock, import, reauth, auto-unlock). Any local
 * process can call these routes, so attempts are counted per browser key
 * (5/min, 20/h, a growing pause after consecutive failures) and under a
 * higher global ceiling that bounds guessing with many keys. A trusted
 * browser is not held back by that ceiling: other programs cannot lock the
 * owner out by burning it. */
export const UNLOCK_LIMITS = {
  perMinute: 5,
  perHour: 20,
  globalPerMinute: 30,
  globalPerHour: 120,
  /** Consecutive failures before the pause starts (5 s, doubling). */
  backoffAfter: 3,
  backoffMs: 5000,
  maxBackoffMs: 15 * 60_000,
  buckets: 500,
};
type UnlockBucket = { attempts: number[]; failures: number; until: number };
type UnlockThrottle = { buckets: Map<string, UnlockBucket>; global: number[] };
export function throttleUnlock(
  bucket: string,
  options: { trusted?: boolean } = {},
) {
  const now = Date.now(),
    hour = now - 3600_000,
    minute = now - 60_000;
  const throttle: UnlockThrottle = (state.binpilotUnlockThrottle ??= {
    buckets: new Map(),
    global: [],
  });
  throttle.global = throttle.global.filter((t) => t > hour);
  for (const [key, value] of throttle.buckets) {
    value.attempts = value.attempts.filter((t) => t > hour);
    if (!value.attempts.length && value.until <= now)
      throttle.buckets.delete(key);
  }
  const own = throttle.buckets.get(bucket) ?? {
    attempts: [],
    failures: 0,
    until: 0,
  };
  if (own.until > now)
    throw new HttpError(
      429,
      `Senha incorreta várias vezes. Aguarde ${Math.ceil((own.until - now) / 1000)} s.`,
    );
  if (own.attempts.filter((t) => t > minute).length >= UNLOCK_LIMITS.perMinute)
    throw new HttpError(
      429,
      "Muitas tentativas de desbloqueio. Aguarde um minuto.",
    );
  if (own.attempts.length >= UNLOCK_LIMITS.perHour)
    throw new HttpError(
      429,
      "Muitas tentativas de desbloqueio na última hora. Aguarde antes de tentar novamente.",
    );
  if (
    !options.trusted &&
    (throttle.global.filter((t) => t > minute).length >=
      UNLOCK_LIMITS.globalPerMinute ||
      throttle.global.length >= UNLOCK_LIMITS.globalPerHour)
  )
    throw new HttpError(
      429,
      "Muitas tentativas de desbloqueio neste computador. Aguarde antes de tentar novamente.",
    );
  own.attempts.push(now);
  if (!options.trusted) throttle.global.push(now);
  throttle.buckets.delete(bucket);
  throttle.buckets.set(bucket, own);
  while (throttle.buckets.size > UNLOCK_LIMITS.buckets)
    throttle.buckets.delete(throttle.buckets.keys().next().value!);
  return {
    failed() {
      own.failures++;
      if (own.failures >= UNLOCK_LIMITS.backoffAfter)
        own.until =
          Date.now() +
          Math.min(
            UNLOCK_LIMITS.maxBackoffMs,
            UNLOCK_LIMITS.backoffMs *
              2 ** (own.failures - UNLOCK_LIMITS.backoffAfter),
          );
    },
    succeeded() {
      own.failures = 0;
      own.until = 0;
    },
  };
}
export const VAULT_IMPORT_FILE_ERROR =
  "Não foi possível importar: o arquivo não existe ou não contém uma chave Solana válida (base58 ou JSON de 32/64 bytes).";
export function parseSecret(input: string): Buffer {
  let bytes: Uint8Array | undefined;
  try {
    if (input.length > 2048) throw new Error();
    const text = input.trim();
    if (text.startsWith("[")) {
      const array = JSON.parse(text);
      if (
        !Array.isArray(array) ||
        ![32, 64].includes(array.length) ||
        !array.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      )
        throw new Error();
      bytes = new Uint8Array(array);
    } else bytes = bs58.decode(text);
    if (![32, 64].includes(bytes.length)) throw new Error();
    const pair =
      bytes.length === 32
        ? Keypair.fromSeed(bytes)
        : Keypair.fromSecretKey(bytes);
    try {
      return Buffer.from(pair.secretKey);
    } finally {
      wipeKeypair(pair);
    }
  } catch {
    throw new Error(
      "O arquivo não contém uma chave Solana válida em base58 ou JSON de 32/64 bytes.",
    );
  } finally {
    bytes?.fill(0);
  }
}
function parseVault(value: unknown): Vault {
  try {
    const v = schema.parse(value);
    if (
      Buffer.from(v.salt, "base64").length !== 16 ||
      Buffer.from(v.iv, "base64").length !== 12 ||
      Buffer.from(v.ciphertext, "base64").length !== 80
    )
      throw new Error();
    new PublicKey(v.address);
    return v;
  } catch {
    throw new Error("Cofre criptografado inválido.");
  }
}
// Antivirus/indexers on Windows briefly hold files open. Such errors must not
// revoke every unlocked grant; only a missing or invalid vault does.
const TRANSIENT_READ = new Set([
  "EBUSY",
  "EPERM",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
]);
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
type VaultCache = { file: string; key: string; vault: Vault };
const vaultCache = state as unknown as { binpilotVaultCache?: VaultCache };
function readVault(): Vault | null {
  const file = vaultFile();
  for (let attempt = 0; ; attempt++) {
    let code: string | undefined;
    try {
      // Every authorization check re-reads the file (at most 2 KB) and compares
      // its content: timestamps can stay equal across a same-size rewrite
      // within the filesystem's clock tick. Only the parse is cached.
      const info = statSync(/* turbopackIgnore: true */ file);
      if (info.size > 2048) throw new Error("size");
      const key = readFileSync(/* turbopackIgnore: true */ file, "utf8");
      if (key.length > 2048) throw new Error("size");
      const cached = vaultCache.binpilotVaultCache;
      if (cached?.file === file && cached.key === key) return cached.vault;
      const vault = parseVault(JSON.parse(key));
      vaultCache.binpilotVaultCache = { file, key, vault };
      return vault;
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        vaultCache.binpilotVaultCache = undefined;
        return null;
      }
    }
    if (code && TRANSIENT_READ.has(code)) {
      if (attempt < 3) {
        pause(25 * (attempt + 1));
        continue;
      }
      throw new Error(
        "Cofre local temporariamente indisponível. Tente novamente.",
      );
    }
    // Corrupt, oversized or otherwise unreadable vault: fail closed.
    vaultCache.binpilotVaultCache = undefined;
    lockVault();
    throw new Error("Não foi possível ler o cofre local.");
  }
}
function assertPasswordLength(password: VaultPassword) {
  const length =
    typeof password === "string" ? password.length : password.byteLength;
  // Strings count characters (8–256); a UTF-8 buffer of 256 characters can
  // take up to 1024 bytes.
  if (length < 8 || length > (typeof password === "string" ? 256 : 1024))
    throw new Error("Use uma senha local com 8 a 256 caracteres.");
}
async function encrypt(
  secret: Buffer,
  password: VaultPassword,
): Promise<Vault> {
  const address = Keypair.fromSecretKey(secret).publicKey.toBase58(),
    salt = randomBytes(16),
    iv = randomBytes(12);
  const key = await derive(password, salt, KDF.iter, 32, "sha256");
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(address));
    const ciphertext = Buffer.concat([
      cipher.update(secret),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      version: 2,
      kdf: { ...KDF },
      address,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    key.fill(0);
  }
}
async function decrypt(v: Vault, password: VaultPassword): Promise<Buffer> {
  const key = await derive(
    password,
    Buffer.from(v.salt, "base64"),
    kdfOf(v).iter,
    32,
    "sha256",
  );
  let secret: Buffer | undefined;
  try {
    const ciphertext = Buffer.from(v.ciphertext, "base64"),
      cipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(v.iv, "base64"),
      );
    cipher.setAAD(aad(v.address));
    cipher.setAuthTag(ciphertext.subarray(-16));
    secret = Buffer.concat([
      cipher.update(ciphertext.subarray(0, -16)),
      cipher.final(),
    ]);
    // The Keypair aliases `secret` (returned to the caller, who wipes it).
    if (Keypair.fromSecretKey(secret).publicKey.toBase58() !== v.address)
      throw new Error();
    return secret;
  } catch {
    secret?.fill(0);
    throw new Error("Senha incorreta ou cofre criptografado inválido.");
  } finally {
    key.fill(0);
  }
}
function saveVault(v: Vault, expected: string | null) {
  const current = readVault();
  if ((current ? fingerprint(current) : null) !== expected)
    throw new Error("O cofre mudou durante a importação. Tente novamente.");
  vaultCache.binpilotVaultCache = undefined;
  writePrivateFileAtomic(
    vaultFile(),
    JSON.stringify(v),
    "Não foi possível salvar o cofre com acesso restrito ao usuário.",
  );
}
/** Wipe and forget the grants (all, or `grant`); returns how many. */
function dropGrants(grant?: string) {
  let dropped = 0;
  for (const [id, value] of grants)
    if (grant === undefined || id === grant) {
      value.secret.fill(0);
      grants.delete(id);
      dropped++;
    }
  return dropped;
}
export function lockVault(grant?: string, reason = "lock") {
  const sources = [...grants.values()].map((value) => value.source);
  if (dropGrants(grant))
    recordSystem("vault-lock", { reason, sources, pid: process.pid });
}
function unlocked(grant: string, wallet: string): Grant {
  const value = grants.get(grant);
  if (!value || value.address !== wallet)
    throw new ForbiddenError("Desbloqueie o cofre local para executar.");
  const disk = readVault();
  if (
    value.file !== vaultFile() ||
    !disk ||
    value.fingerprint !== fingerprint(disk)
  ) {
    if (value) lockVault(grant, "vault-file-changed");
    throw new ForbiddenError("Desbloqueie o cofre local para executar.");
  }
  return value;
}
export function assertVaultUnlocked(grant: string, wallet: string) {
  unlocked(grant, wallet);
}
/** The live vault grant (at most one: every unlock replaces the previous).
 * Server-internal: the grant id is a capability and never leaves the engine. */
export function engineVaultGrant() {
  for (const [grant, value] of grants) {
    try {
      unlocked(grant, value.address);
      return {
        grant,
        wallet: value.address,
        source: value.source,
        openedAt: new Date(value.openedAt).toISOString(),
      };
    } catch {
      /* invalid grant (vault changed on disk): try the next one */
    }
  }
  return null;
}
export const currentVaultFingerprint = () => {
  const v = readVault();
  return v ? fingerprint(v) : null;
};
/** Confirms the password of the current vault without opening a grant. */
export async function verifyVaultPassword(password: VaultPassword) {
  const { secret, ...vault } = await decryptVaultSecret(password);
  secret.fill(0);
  return vault;
}
/** Server-internal (auto-unlock setup): the vault's secret key for this
 * password. The caller wipes `secret`; it never leaves the engine. */
export async function decryptVaultSecret(password: VaultPassword) {
  assertPasswordLength(password);
  const v = readVault();
  if (!v) throw new Error("Nenhum cofre local configurado.");
  const secret = await decrypt(v, password);
  return { secret, address: v.address, fingerprint: fingerprint(v) };
}
// Server-internal capabilities, never serialize or expose these grants via API.
export function backgroundVaultGrants() {
  return [...grants].flatMap(([grant, value]) => {
    try {
      unlocked(grant, value.address);
      return [{ grant, wallet: value.address }];
    } catch {
      return [];
    }
  });
}
export function vaultStatus(grant?: string, wallet?: string) {
  const v = readVault();
  let value: Grant | undefined;
  if (grant && wallet)
    try {
      value = unlocked(grant, wallet);
    } catch {
      /* status remains locked */
    }
  return {
    configured: !!v,
    address: v?.address || null,
    unlocked: !!value,
  };
}
/** Opens a grant that lives until a lock or the end of the engine process
 * ("always open": there is no lock timer). */
export async function openVault(
  password: VaultPassword,
  grant: string,
  importInput?: { sourcePath: string },
  authorizeReplacement?: { grant: string; wallet: string },
  options: { source?: VaultGrantSource } = {},
) {
  assertPasswordLength(password);
  const existing = readVault(),
    expected = existing ? fingerprint(existing) : null;
  if (importInput && existing) {
    if (!authorizeReplacement)
      throw new Error("Desbloqueie o cofre existente antes de substituí-lo.");
    unlocked(authorizeReplacement.grant, authorizeReplacement.wallet);
  }
  let secret: Buffer | undefined;
  try {
    let v: Vault;
    if (importInput) {
      const source = importInput.sourcePath || "";
      if (
        !isAbsolute(source) ||
        source.startsWith("\\\\") ||
        source.startsWith("//") ||
        (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(source)) ||
        resolve(/* turbopackIgnore: true */ source) === vaultFile()
      )
        throw new Error(
          "Informe o caminho absoluto de um arquivo local de chave Solana.",
        );
      // One answer for missing, unreadable, oversized and invalid files: a
      // path probe must not learn which files exist on this computer.
      try {
        if (
          !statSync(/* turbopackIgnore: true */ source).isFile() ||
          statSync(/* turbopackIgnore: true */ source).size > 2048
        )
          throw new Error();
        secret = parseSecret(
          readFileSync(/* turbopackIgnore: true */ source, "utf8"),
        );
      } catch {
        throw new Error(VAULT_IMPORT_FILE_ERROR);
      }
      v = await encrypt(secret, password);
      if (existing)
        unlocked(authorizeReplacement!.grant, authorizeReplacement!.wallet);
      saveVault(v, expected);
    } else {
      if (!existing)
        throw new Error(
          "Importe um arquivo de chave para criar o cofre local.",
        );
      v = existing;
      secret = await decrypt(v, password);
      const current = readVault();
      if (!current || fingerprint(current) !== expected)
        throw new Error("O cofre mudou durante o desbloqueio.");
    }
    dropGrants();
    grants.set(grant, {
      secret: Buffer.from(secret),
      address: v.address,
      fingerprint: fingerprint(v),
      file: vaultFile(),
      source: options.source ?? "password",
      openedAt: Date.now(),
    });
    recordSystem("vault-unlock", {
      source: options.source ?? "password",
      wallet: v.address,
      imported: !!importInput,
    });
    return vaultStatus(grant, v.address);
  } catch (error) {
    // A wrong password is expected; the line says it happened and how often.
    recordSystem("vault-unlock-failed", {
      source: options.source ?? "password",
      imported: !!importInput,
      error: error instanceof Error ? error.message.slice(0, 200) : "erro",
    });
    throw error;
  } finally {
    secret?.fill(0);
  }
}
/** Engine auto-unlock: opens the grant from the vault's own secret key (no
 * password), with the same semantics as openVault. The key must derive the
 * current vault's address; `secret` stays owned (and wiped) by the caller. */
export function openVaultWithSecret(
  secret: Buffer,
  grant: string,
  options: { source?: VaultGrantSource } = {},
) {
  const { expected, v } = checkVaultSecret(secret);
  const current = readVault();
  if (!current || fingerprint(current) !== expected)
    throw new Error("O cofre mudou durante o desbloqueio.");
  dropGrants();
  grants.set(grant, {
    secret: Buffer.from(secret),
    address: v.address,
    fingerprint: expected,
    file: vaultFile(),
    source: options.source ?? "auto",
    openedAt: Date.now(),
  });
  recordSystem("vault-unlock", {
    source: options.source ?? "auto",
    wallet: v.address,
  });
  return vaultStatus(grant, v.address);
}
/** Without opening a grant: `secret` (64 bytes) derives the current vault's
 * address. Throws otherwise; `secret` stays owned by the caller. */
export function verifyVaultSecret(secret: Buffer) {
  const { expected, v } = checkVaultSecret(secret);
  return { address: v.address, fingerprint: expected };
}
function checkVaultSecret(secret: Buffer) {
  const v = readVault();
  if (!v) throw new Error("Nenhum cofre local configurado.");
  const expected = fingerprint(v);
  let pair: Keypair | undefined;
  const copy = Uint8Array.from(secret);
  try {
    // Validates that the public half matches the seed.
    pair = Keypair.fromSecretKey(copy);
    if (secret.length !== 64 || pair.publicKey.toBase58() !== v.address)
      throw new Error();
  } catch {
    throw new Error("A chave salva não corresponde ao cofre atual.");
  } finally {
    wipeKeypair(pair);
    copy.fill(0);
  }
  return { expected, v };
}

function positionKey(value: { secret: Buffer }, nonce: string) {
  const seed = createHmac("sha256", value.secret.subarray(0, 32))
    .update(`BinPilot position v1:${nonce}`)
    .digest();
  try {
    return Keypair.fromSeed(seed);
  } finally {
    seed.fill(0);
  }
}
export async function newVaultPosition(grant: string, wallet: string) {
  const value = unlocked(grant, wallet),
    nonce = randomBytes(32).toString("hex"),
    pair = positionKey(value, nonce);
  const address = pair.publicKey.toBase58();
  wipeKeypair(pair);
  await put("position-nonce", address, wallet, { nonce });
  unlocked(grant, wallet);
  return address;
}
/** What the caller's own guard checked in every transaction of the batch,
 * right before asking for signatures: the vault's policy lets Jupiter v6
 * and Meteora Zap instructions run only after a Jupiter guard (the /order
 * swap guard, the atomic Zap Out's composition, the isolated sale's build
 * guard), and Burn only after the dust burn's. `zapRoute` is the atomic
 * Zap Out's recorded sale route (atomicZapSigningScope): its Zap forwards
 * to the pool's DLMM program only with "meteora", to Jupiter v6 otherwise. */
export type VaultSigningScope = {
  /** Only set in the server after the reviewed intent matches preparation. */
  v1Operation?: Operation;
  swap?: boolean;
  burn?: boolean;
  zapRoute?: AtomicZapRoute;
  /** The venda na rede's guard (limit-order-guard.ts) checked the batch:
   * DLMM limit-order instructions for the order account in `position`. */
  limitOrder?: boolean;
};
/** What the vault's signing policy (signing-policy.ts) is told of a batch:
 * the wallet, the position it signs for and the caller's scope. One source
 * for the signature and for the dry run at build, so both judge alike. */
async function vaultPolicyContext(
  wallet: string,
  position: string | undefined,
  scope: VaultSigningScope,
) {
  const [policy, meteora, delivery, swapGuard] = await Promise.all([
    import("./signing-policy"),
    import("./meteora"),
    import("./transaction-delivery"),
    import("./jupiter-swap-guard"),
  ]);
  const context = {
    wallet,
    ...(position ? { position } : {}),
    ...(scope.swap ? { swap: true } : {}),
    // Only the pool's route is carried: anything else is Jupiter's, the
    // policy's default.
    ...(scope.swap && scope.zapRoute === "meteora"
      ? { zapRoute: "meteora" as const }
      : {}),
    ...(scope.burn ? { burn: true } : {}),
    ...(scope.limitOrder ? { limitOrder: true } : {}),
    dlmmProgram: meteora.programId.toBase58(),
    // No tip in a mixed RPC batch, including any legacy/v0 tail. A Jito V1
    // is a single transaction with the exact trailing tip checked by the codec.
    tipAccounts:
      scope.v1Operation?.delivery?.transport === "rpc"
        ? new Set<string>()
        : new Set([
            ...delivery.jitoTipAccounts,
            ...delivery.senderTipAccounts,
            ...delivery.jupiterTipAccounts,
            ...swapGuard.KNOWN_TIP_ACCOUNTS,
          ]),
  };
  return { policy, context, connection: meteora.rpc() };
}
/** The vault's signing policy over every transaction of a batch, before
 * the key is touched: one outside it signs nothing of the batch. */
async function assertBatchPolicy(
  wallet: string,
  transactions: string[],
  position: string | undefined,
  scope: VaultSigningScope,
) {
  const { policy, context, connection } = await vaultPolicyContext(
    wallet,
    position,
    scope,
  );
  await policy.assertBatchSigningPolicy(transactions, context, connection);
}
/** The same policy, under the same context, over the instructions of a
 * transaction about to be composed (the atomic Zap Out at build): a dry
 * run that never touches the key nor the vault's state, so a transaction
 * the vault would refuse falls back before it is offered for signing. */
export async function assertVaultPolicyDryRun(
  wallet: string,
  instructions: readonly TransactionInstruction[],
  position: string | undefined,
  scope: VaultSigningScope,
) {
  const { policy, context, connection } = await vaultPolicyContext(
    wallet,
    position,
    scope,
  );
  await policy.assertInstructionsPolicy(instructions, context, connection);
}
export async function signVaultTransactions(
  grant: string,
  wallet: string,
  transactions: string[],
  position?: string,
  scope: VaultSigningScope = {},
) {
  state.binpilotSigningGate?.();
  unlocked(grant, wallet);
  if (!transactions.length || transactions.length > 64)
    throw new Error("Lote inválido.");
  // No caller can replace a string while the asynchronous policy runs.
  transactions = transactions.slice();
  const op = scope.v1Operation;
  const signingV1 = !!op && transactions.includes(op.steps[0]?.transaction);
  const codec = op ? await import("./transaction-v1-wire") : undefined;
  if (op) {
    const remaining = op.steps.filter((s) => s.status !== "confirmed");
    if (
      !op.localExecution ||
      scope.swap ||
      scope.burn ||
      scope.limitOrder ||
      scope.zapRoute ||
      op.wallet !== wallet ||
      op.input.position !== position ||
      remaining.length !== transactions.length ||
      remaining.some((s, i) => s.transaction !== transactions[i])
    )
      throw new Error("V1 fora do lote autorizado no cofre.");
    codec!.assertV1Execution(op, op.steps[0].transaction);
  }
  for (const raw of transactions) {
    if (raw.length > (op ? 5464 : 5000)) throw new Error("Transação inválida.");
    // The cheap identity check first: another wallet's transaction is
    // refused as such, before the policy reads anything.
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, "base64"));
    if (tx.version === 1 && (!op || raw !== op.steps[0].transaction))
      throw new Error("V1 exige uma abertura ou depósito autorizado no cofre.");
    const payer = tx.message.staticAccountKeys[0];
    if (payer?.toBase58() !== wallet)
      throw new Error("A transação não pertence à carteira desbloqueada.");
  }
  let nonce: string | undefined;
  if (position)
    nonce = (await get<{ nonce: string }>("position-nonce", position, wallet))
      ?.nonce;
  await assertBatchPolicy(wallet, transactions, position, scope);
  if (op && signingV1) {
    const config = serverEnv();
    if (
      config.BINPILOT_V1_EXECUTION !== "adaptive" ||
      op.input.priorityFeeLamports > config.MAX_PRIORITY_FEE_LAMPORTS ||
      (op.delivery?.transport === "jito" && !deliveryTuning().jitoRpcFanout)
    )
      throw new Error(
        "A configuração da execução V1 mudou. Prepare outro plano.",
      );
  }
  // The lease may have been lost while the nonce was read or the policy read
  // the chain: check again right before the key is touched.
  state.binpilotSigningGate?.();
  const value = unlocked(grant, wallet),
    // fromSecretKey keeps a reference to its argument: sign with a copy so
    // wiping it afterwards never touches the grant's own buffer.
    signer = Keypair.fromSecretKey(Uint8Array.from(value.secret));
  const pair = nonce ? positionKey(value, nonce) : undefined;
  try {
    return signAll(
      transactions,
      wallet,
      signer,
      pair,
      position,
      codec?.signV1Wire,
    );
  } finally {
    // The grant keeps its own buffer; per-call key copies are wiped.
    wipeKeypair(signer);
    wipeKeypair(pair);
  }
}
function signAll(
  transactions: string[],
  wallet: string,
  signer: Keypair,
  pair: Keypair | undefined,
  position: string | undefined,
  signV1?: typeof signV1Wire,
) {
  return transactions.map((raw) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, "base64"));
    const required = tx.message.staticAccountKeys.slice(
      0,
      tx.message.header.numRequiredSignatures,
    );
    if (tx.message.staticAccountKeys[0].toBase58() !== wallet)
      throw new Error("A transação não pertence à carteira desbloqueada.");
    if (tx.version === 1) {
      if (!signV1) throw new Error("V1 exige autorização do cofre.");
      return signV1(raw, (address, message) => {
        const key =
          address === wallet ? signer : address === position ? pair : undefined;
        if (!key || key.publicKey.toBase58() !== address)
          throw new Error("O cofre não tem o assinante desta abertura.");
        // Use Node's Ed25519 implementation synchronously inside the lease.
        // Wipe both the keypair getter's copy and the transient PKCS#8 DER.
        const secret = key.secretKey;
        const der = Buffer.alloc(48);
        try {
          der.write("302e020100300506032b657004220420", "hex");
          der.set(secret.subarray(0, 32), 16);
          return sign(
            null,
            message,
            createPrivateKey({ key: der, format: "der", type: "pkcs8" }),
          );
        } finally {
          secret.fill(0);
          der.fill(0);
        }
      });
    }
    if (position && required.some((k) => k.toBase58() === position)) {
      if (!pair || pair.publicKey.toBase58() !== position)
        throw new Error(
          "Esta abertura antiga precisa de um novo plano no cofre local.",
        );
      tx.sign([pair]);
    }
    tx.sign([signer]);
    return Buffer.from(tx.serialize()).toString("base64");
  });
}
