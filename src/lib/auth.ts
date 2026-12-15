import { randomBytes, createPublicKey, verify } from "node:crypto";
import { cookies, headers } from "./request-context";
import { PublicKey } from "@solana/web3.js";
import { get, put, remove, removeWalletRecords, replace } from "./store";
import { assertVaultUnlocked, engineVaultGrant } from "./server-wallet";
import {
  AuthenticationError,
  ForbiddenError,
  HttpError,
  isLoopbackHost,
  sha256Hex,
} from "./http-errors";
import { BROWSER_KEY_HEADER, BROWSER_KEY_PATTERN } from "./browser-key";
import { serverEnv } from "./runtime-config";
/** Persisted session (digest of the HTTP-only cookie → record).
 * - vault (mode absent): created by a password unlock/import. `grant` names the
 *   engine's vault grant it operates with.
 * - local: passwordless session of a trusted browser while the engine vault is
 *   open (auto-unlock). Valid only while its grant is alive.
 * - external: wallet-extension session, never holds a vault grant.
 * `elevatedUntil` marks a recent password entry (sensitive actions).
 * `browser` is the digest of the browser key the session was issued to (see
 * browser-key.ts); a record without it predates the binding and is invalid. */
type Session = {
  wallet: string;
  browser?: string;
  expires: number | null;
  mode?: "external" | "local";
  grant?: string;
  elevatedUntil?: number;
};
/** Password re-entry window for sensitive actions (see README → Segurança). */
export const ELEVATION_MS = 10 * 60 * 1000;
export const SESSION_COOKIE = "binpilot-community-session";
export const DEVICE_COOKIE = "binpilot-community-device";
const globals = globalThis as unknown as {
  terminalChallenges?: Map<
    string,
    { wallet: string; message: string; expires: number }
  >;
};
const challenges = (globals.terminalChallenges ??= new Map());
/** Session cookies are persisted and compared only as SHA-256 digests. */
export const tokenDigest = (token: string) => sha256Hex(token);
/** Digest of the browser key presented with this request ("" when absent or
 * malformed). The engine runs every request in a request context, so headers
 * are always readable there; without one (unit tests mocking only cookies)
 * the request is treated as presenting no key. */
export async function browserDigest() {
  let key: string | null = null;
  try {
    key = (await headers()).get(BROWSER_KEY_HEADER);
  } catch {
    /* no request headers available */
  }
  return key && BROWSER_KEY_PATTERN.test(key) ? tokenDigest(key) : "";
}
/** Sessions and trusted devices are bound to the browser key: without one
 * (a client replaying cookies, a script) nothing is issued, so an empty
 * binding can never match a later request that also lacks it. */
export async function requireBrowserKey() {
  const browser = await browserDigest();
  if (!browser)
    throw new ForbiddenError(
      "Chave deste navegador ausente. Atualize a página e tente novamente.",
    );
  return browser;
}
export const sessionCookieOptions = (indefinite: boolean) => ({
  httpOnly: true,
  sameSite: "strict" as const,
  secure: process.env.NODE_ENV === "production" && serverEnv().TERMINAL_HTTPS,
  path: "/",
  // Browsers bound persistent cookies to 400 days. Active indefinite sessions
  // renew this cookie, and only their live vault grant authorizes its use.
  maxAge: (indefinite ? 400 : 1) * 86400,
});
export function challenge(wallet: string, origin: string) {
  new PublicKey(wallet);
  for (const [id, c] of challenges)
    if (c.expires < Date.now()) challenges.delete(id);
  if (challenges.size > 200)
    throw new HttpError(
      429,
      "Muitas solicitações. Tente novamente em um minuto.",
    );
  const nonce = randomBytes(24).toString("hex");
  const message = `Meteora Terminal\nAutorizar sessão local em ${origin}\nCarteira: ${wallet}\nNonce: ${nonce}\nExpira: ${new Date(Date.now() + 300000).toISOString()}\nEsta mensagem não autoriza transações.`;
  challenges.set(nonce, { wallet, message, expires: Date.now() + 300000 });
  return { nonce, message };
}
export async function authenticate(nonce: string, signature: string) {
  const c = challenges.get(nonce);
  if (!c || c.expires < Date.now())
    throw new Error("Mensagem expirada. Conecte a carteira novamente.");
  challenges.delete(nonce);
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      new PublicKey(c.wallet).toBuffer(),
    ]),
    format: "der",
    type: "spki",
  });
  if (
    !verify(null, Buffer.from(c.message), key, Buffer.from(signature, "base64"))
  )
    throw new Error("Assinatura da sessão inválida.");
  await createSession(c.wallet, undefined, [], "external");
  return c.wallet;
}
/** Every value sent under a cookie name (deduplicated, the last 16: ours,
 * with Path=/, is sent after any longer-Path copy). */
async function cookieValues(name: string) {
  const store = await cookies();
  const values =
    typeof store.getAll === "function"
      ? store.getAll(name).map((cookie) => cookie.value)
      : [store.get(name)?.value];
  return [...new Set(values.filter((value): value is string => !!value))].slice(
    -16,
  );
}
/** The cookie value this browser really holds: with several same-name
 * cookies (one tossed by a page on another localhost port), the one whose
 * record is bound to this browser's key; otherwise the first sent. */
async function boundCookie(
  name: string,
  record: (token: string) => Promise<{ browser?: string } | null | undefined>,
) {
  const values = await cookieValues(name);
  if (values.length > 1) {
    const browser = await browserDigest();
    for (const value of values) {
      const found = await record(value);
      if (browser && found?.browser === browser) return value;
    }
  }
  return values[0];
}
const sessionToken = () =>
  boundCookie(SESSION_COOKIE, (token) =>
    get<Session>("session", tokenDigest(token)),
  );
export async function createSession(
  wallet: string,
  token = randomBytes(32).toString("hex"),
  replaceWallets: string[] = [],
  mode?: "external" | "local",
  options: { grant?: string; elevated?: boolean } = {},
) {
  const digest = tokenDigest(token);
  const browser = await requireBrowserKey();
  const cookieStore = await cookies();
  const previous = await sessionToken();
  if (previous && previous !== token)
    await revokeSession(tokenDigest(previous));
  // Unlocking/importing a vault already replaces its in-memory grant. Retire
  // the matching persistent sessions too, including those in other browsers.
  for (const address of new Set(replaceWallets))
    await removeWalletRecords("session", address);
  const grant = mode === "external" ? undefined : options.grant;
  // Grants never expire ("always open"): a session bound to a live grant lives
  // exactly as long as that grant; any other session lasts 24 h.
  const indefinite = !!grant && grantAlive(grant, wallet);
  await put("session", digest, wallet, {
    wallet,
    browser,
    expires: indefinite ? null : Date.now() + 86400000,
    ...(mode ? { mode } : {}),
    ...(grant ? { grant } : {}),
    ...(options.elevated ? { elevatedUntil: Date.now() + ELEVATION_MS } : {}),
  });
  cookieStore.set(SESSION_COOKIE, token, sessionCookieOptions(indefinite));
  return digest;
}
export async function revokeSession(digest: string) {
  if (!digest) return;
  // Logging out never locks the engine's grant: locking is the explicit
  // /vault/lock action.
  await remove("session", digest);
}
export async function sessionDigest() {
  const token = await sessionToken();
  return token ? tokenDigest(token) : "";
}
async function currentRecord() {
  const digest = await sessionDigest();
  if (!digest) return { digest, record: null };
  const record = await get<Session>("session", digest);
  // A cookie replayed without this browser's key names no session.
  if (record && (!record.browser || record.browser !== (await browserDigest())))
    return { digest, record: null };
  return { digest, record };
}
/** Vault grant used by the current session ("" without a session). External
 * sessions return their digest, which never names a grant. */
export async function sessionGrant() {
  const { digest, record } = await currentRecord();
  if (!record || record.mode === "external") return digest;
  return record.grant ?? "";
}
export async function sessionMode(): Promise<"external" | "vault" | "local"> {
  const wallet = await session();
  const record = await get<Session>("session", await sessionDigest(), wallet);
  return record?.mode === "external"
    ? "external"
    : record?.mode === "local"
      ? "local"
      : "vault";
}
export async function session(): Promise<string> {
  const cookieStore = await cookies();
  const token = await sessionToken();
  if (!token)
    throw new AuthenticationError(
      "Conecte e autentique sua carteira primeiro.",
    );
  const digest = tokenDigest(token);
  const s = await get<Session>("session", digest);
  const alive = !!s?.grant && grantAlive(s.grant, s.wallet);
  if (
    !s ||
    !s.browser ||
    s.browser !== (await browserDigest()) ||
    (s.expires === null
      ? !alive
      : !Number.isFinite(s.expires) || s.expires <= Date.now()) ||
    // A local session never outlives the engine grant it was issued for.
    (s.mode === "local" && !alive)
  )
    throw new AuthenticationError(
      "Sessão expirada. Conecte sua carteira novamente.",
    );
  if (s.expires === null)
    cookieStore.set(SESSION_COOKIE, token, sessionCookieOptions(true));
  return s.wallet;
}
function grantAlive(grant: string, wallet: string) {
  try {
    assertVaultUnlocked(grant, wallet);
    return true;
  } catch {
    return false;
  }
}
export class ReauthRequiredError extends ForbiddenError {
  readonly code = "reauth-required";
  constructor(
    message = "Confirme a senha do cofre para esta alteração sensível.",
  ) {
    super(message);
    this.name = "ReauthRequiredError";
  }
}
/** Sensitive actions (server connections/keys, removing protections, vault
 * replacement): the unlocked vault AND a password entered in this
 * browser within ELEVATION_MS. A passwordless local session must re-enter it. */
export async function assertElevated(wallet: string) {
  const { record } = await currentRecord();
  if (!record || record.wallet !== wallet || record.mode === "external")
    throw new ForbiddenError("Desbloqueie o cofre local para executar.");
  if (!record.elevatedUntil || record.elevatedUntil <= Date.now())
    throw new ReauthRequiredError();
}
export async function sessionElevated(wallet: string) {
  try {
    await assertElevated(wallet);
    return true;
  } catch {
    return false;
  }
}
/** Mark the current session as recently password-confirmed. */
export async function elevateSession(wallet: string) {
  const { digest, record } = await currentRecord();
  if (!record || record.wallet !== wallet || record.mode === "external")
    throw new AuthenticationError("Sessão expirada. Desbloqueie o cofre.");
  const renewed = await replace<Session>("session", digest, wallet, record, {
    ...record,
    elevatedUntil: Date.now() + ELEVATION_MS,
  });
  if (!renewed)
    throw new AuthenticationError("A sessão mudou. Tente novamente.");
}
export async function sessionElevatedUntil() {
  const { record } = await currentRecord();
  return record?.elevatedUntil && record.elevatedUntil > Date.now()
    ? new Date(record.elevatedUntil).toISOString()
    : null;
}

// Trusted browsers: a browser where the vault password was entered receives a
// long-lived HTTP-only device cookie. While the engine vault is open (e.g.
// auto-unlocked at logon) only such a browser may obtain a passwordless local
// session; other OS users or programs reaching 127.0.0.1 do not have it.
// The device cookie is bound to the browser key like sessions are.
// Trust expires after TRUSTED_DEVICE_IDLE_MS without use (enforced here, not
// by the cookie): every use slides it, at most one write per
// TRUSTED_DEVICE_TOUCH_MS.
type TrustedDevice = {
  wallet: string;
  browser?: string;
  createdAt: string;
  lastUsedAt: string;
};
export const TRUSTED_DEVICE_IDLE_MS = 30 * 86400_000;
const TRUSTED_DEVICE_TOUCH_MS = 3600_000;
export const deviceCookieOptions = () => ({
  ...sessionCookieOptions(true),
  maxAge: TRUSTED_DEVICE_IDLE_MS / 1000,
});
const deviceToken = (wallet: string) =>
  boundCookie(DEVICE_COOKIE, async (token) =>
    token.length <= 128
      ? get<TrustedDevice>("trusted-device", tokenDigest(token), wallet)
      : undefined,
  );
export async function trustCurrentDevice(wallet: string) {
  const browser = await requireBrowserKey();
  const cookieStore = await cookies();
  const existing = await deviceToken(wallet);
  const now = new Date().toISOString();
  if (existing && existing.length <= 128) {
    const record = await get<TrustedDevice>(
      "trusted-device",
      tokenDigest(existing),
      wallet,
    );
    if (record?.browser === browser) {
      await put("trusted-device", tokenDigest(existing), wallet, {
        ...record,
        lastUsedAt: now,
      });
      cookieStore.set(DEVICE_COOKIE, existing, deviceCookieOptions());
      return;
    }
  }
  const token = randomBytes(32).toString("hex");
  await put<TrustedDevice>("trusted-device", tokenDigest(token), wallet, {
    wallet,
    browser,
    createdAt: now,
    lastUsedAt: now,
  });
  cookieStore.set(DEVICE_COOKIE, token, deviceCookieOptions());
}
/** This browser is trusted for `wallet`: device cookie + browser key, used
 * within the last 30 days. A valid check counts as use; an expired record
 * is deleted. */
export async function isTrustedDevice(wallet: string) {
  const cookieStore = await cookies();
  const token = await deviceToken(wallet);
  if (!token || token.length > 128) return false;
  const digest = tokenDigest(token);
  const record = await get<TrustedDevice>("trusted-device", digest, wallet);
  const browser = await browserDigest();
  if (!record || !record.browser || record.browser !== browser) return false;
  const now = Date.now();
  const used = Date.parse(record.lastUsedAt);
  if (!Number.isFinite(used) || now - used > TRUSTED_DEVICE_IDLE_MS) {
    await remove("trusted-device", digest);
    return false;
  }
  if (now - used > TRUSTED_DEVICE_TOUCH_MS) {
    await replace<TrustedDevice>("trusted-device", digest, wallet, record, {
      ...record,
      lastUsedAt: new Date(now).toISOString(),
    });
    cookieStore.set(DEVICE_COOKIE, token, deviceCookieOptions());
  }
  return true;
}
/** Every trusted browser of `wallet` is forgotten and every other session of
 * it ends (passwordless local sessions came from that trust). The current
 * session is kept. */
export async function revokeTrustedDevices(wallet: string) {
  const { digest, record } = await currentRecord();
  await removeWalletRecords("trusted-device", wallet);
  await removeWalletRecords("session", wallet);
  if (digest && record?.wallet === wallet)
    await put("session", digest, wallet, record);
  (await cookies()).delete(DEVICE_COOKIE);
}
/** Passwordless local session: loopback + same origin are checked by the
 * caller; here the engine grant must be open and the browser trusted. */
export async function createLocalSession() {
  const engine = engineVaultGrant();
  if (!engine)
    throw new ForbiddenError("Cofre travado — desbloqueie com a senha.");
  if (!(await isTrustedDevice(engine.wallet)))
    throw new ReauthRequiredError(
      "Este navegador ainda não é confiável. Desbloqueie com a senha uma vez.",
    );
  await createSession(engine.wallet, undefined, [], "local", {
    grant: engine.grant,
  });
  return engine.wallet;
}
export async function sameOrigin() {
  const h = await headers();
  const origin = h.get("origin");
  const host = h.get("host");
  let originHost: string | undefined;
  try {
    originHost = origin ? new URL(origin).host : undefined;
  } catch {
    /* malformed Origin */
  }
  // DNS rebinding: a foreign name resolving to 127.0.0.1 sends a matching
  // Origin/Host pair, so both must also be an exact loopback authority.
  if (!originHost || originHost !== host || !isLoopbackHost(host))
    throw new ForbiddenError("Origem da solicitação não autorizada.");
}
