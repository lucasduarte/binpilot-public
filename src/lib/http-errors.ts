import { createHash } from "node:crypto";

/** Errors that carry an explicit HTTP status. Messages are user-facing (pt-BR). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
/** Missing, expired or revoked session (401). */
export class AuthenticationError extends HttpError {
  constructor(message: string) {
    super(401, message);
    this.name = "AuthenticationError";
  }
}
/** Authenticated but not allowed: foreign origin/host or locked vault (403). */
export class ForbiddenError extends HttpError {
  constructor(message: string) {
    super(403, message);
    this.name = "ForbiddenError";
  }
}
export class NotFoundError extends HttpError {
  constructor(message = "Rota não encontrada.") {
    super(404, message);
    this.name = "NotFoundError";
  }
}

/** Session cookies are stored and compared only as SHA-256 digests. */
export const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
/** Exact loopback authority (`host[:port]`), as sent in the Host header. */
export const isLoopbackHost = (host: string | null | undefined) =>
  !!host && LOOPBACK_HOST.test(host);

const BASE58 = "1-9A-HJ-NP-Za-km-z";
const LONG_BASE58 = new RegExp(
  `(?<![${BASE58}])[${BASE58}]{87,}(?![${BASE58}])`,
  "g",
);
const SIGNATURE_LABEL =
  /(?:signature|assinatura|txid|transa[cç][aã]o|transaction|\btx|\bsig)s?["']?\s*[=:(]?\s*["']?$/i;
/** A public address: kept under a weak key name (`Token: <mint>`). */
const ADDRESS = new RegExp(`^[${BASE58}]{32,44}$`);
/** A host label that looks like a credential (an RPC key as subdomain). */
const KEY_LABEL = /^(?=.*\d)(?=.*[a-z])[a-z0-9-]{16,}$|^[0-9a-f-]{16,}$/i;
/** Names whose value is always a credential. */
const STRONG_KEY =
  "api[-_ ]?key|password|passphrase|senha|secret|private[-_ ]?key|authorization|cookie|keypair|vault[-_ ]?session|session[-_ ]?id|bot[-_ ]?token";
/** Names that are a credential only when the value looks like one: `Token:
 * BONK` and `session: aberta` are ordinary text. */
const WEAK_KEY = "token|session|grant";

export function redactSecrets(text: string) {
  return (
    text
      .replace(
        /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s/?#"'<>]+)[^\s"'<>]*/gi,
        (_all, scheme: string, authority: string) => {
          const [host, port] = authority.split(/:(?=\d+$)/);
          const labels = host
            .split(".")
            .map((label) => (KEY_LABEL.test(label) ? "[omitido]" : label));
          return `${scheme}${labels.join(".")}${port ? `:${port}` : ""}/…`;
        },
      )
      // Telegram bot token, with or without the `bot` prefix of the API URL.
      .replace(
        /\b(?:bot)?\d{5,15}:[A-Za-z0-9_-]{30,64}(?![A-Za-z0-9_-])/g,
        "[omitido]",
      )
      .replace(
        /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
        "[omitido]",
      )
      // Before `key: value`: "Authorization: Bearer X" would otherwise redact
      // only the word "Bearer" and keep the token itself.
      .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [omitido]")
      .replace(
        /((?:mnemonic|seed[-_ ]?phrase|frase[-_ ]?semente)["']?\s*[=:]\s*)[^\n]+/gi,
        "$1[omitido]",
      )
      .replace(
        new RegExp(
          `((?:${STRONG_KEY})["']?\\s*[=:]\\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic) \\[omitido\\]|[^\\s,;]+)`,
          "gi",
        ),
        "$1[omitido]",
      )
      .replace(
        new RegExp(
          `((?:${WEAK_KEY})["']?\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`,
          "gi",
        ),
        (all, label: string, value: string) => {
          const bare = value.replace(/^["']|["']$/g, "");
          return bare.length < 16 || ADDRESS.test(bare)
            ? all
            : `${label}[omitido]`;
        },
      )
      // A PIN is digits; "pin: 5 bins" is not one.
      .replace(/(\bpin["']?\s*[=:]\s*)["']?\d{4,}["']?/gi, "$1[omitido]")
      .replace(/\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g, "[omitido]")
      .replace(LONG_BASE58, (run, offset: number, whole: string) =>
        run.length <= 88 &&
        SIGNATURE_LABEL.test(whole.slice(Math.max(0, offset - 24), offset))
          ? run
          : "[omitido]",
      )
      .slice(0, 2000)
  );
}
export const isSignatureText = (value: unknown): value is string =>
  typeof value === "string" && new RegExp(`^[${BASE58}]{64,88}$`).test(value);
/** Error → single redacted line for server logs (message and first stack frame). */
export function describeError(error: unknown) {
  if (error instanceof Error) {
    const frame = error.stack?.split("\n")[1]?.trim();
    return redactSecrets(
      `${error.name}: ${error.message}${frame ? ` (${frame})` : ""}`,
    );
  }
  return redactSecrets(String(error));
}
