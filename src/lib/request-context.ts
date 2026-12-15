import { AsyncLocalStorage } from "node:async_hooks";
import * as nextHeaders from "next/headers";

/** Request-scoped cookies/headers for the terminal API handlers.
 *
 * Inside Next.js the handlers used `next/headers`. The engine serves the same
 * handlers from a plain node:http server, where Next's request store does not
 * exist; it runs each request inside `runWithRequestContext`, and these
 * helpers read that context instead. Without a context (Next-hosted code and
 * the unit tests that mock `next/headers`) they fall back to `next/headers`. */
export type CookieOptions = {
  httpOnly?: boolean;
  sameSite?: "strict" | "lax" | "none";
  secure?: boolean;
  path?: string;
  maxAge?: number;
};
type CookieStore = {
  get(name: string): { name: string; value: string } | undefined;
  /** Every value sent under `name`, in header order (absent on mocks). */
  getAll?(name: string): { name: string; value: string }[];
  set(name: string, value: string, options?: CookieOptions): void;
  delete(name: string): void;
};
type Context = {
  headers: Headers;
  cookies: Map<string, string[]>;
  /** Serialized Set-Cookie values, in call order. */
  setCookies: string[];
};
const storage = new AsyncLocalStorage<Context>();

/** Every value per cookie name, in header order. Cookies are not isolated by
 * port, and browsers send longer Paths first (RFC 6265 §5.4): a page on
 * another localhost port can set a same-name cookie with Path=/api/terminal
 * that precedes ours ("cookie tossing"). Authentication picks the value that
 * validates instead of the first one. */
export function parseCookieValues(header: string | null | undefined) {
  const cookies = new Map<string, string[]>();
  for (const part of (header || "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!name) continue;
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      /* keep the raw value */
    }
    const values = cookies.get(name);
    if (values) values.push(value);
    else cookies.set(name, [value]);
  }
  return cookies;
}
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions = {},
) {
  if (!COOKIE_NAME.test(name)) throw new Error("Nome de cookie inválido.");
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${options.path || "/"}`);
  if (options.maxAge !== undefined) {
    const maxAge = Math.floor(options.maxAge);
    parts.push(`Max-Age=${maxAge}`);
    parts.push(`Expires=${new Date(Date.now() + maxAge * 1000).toUTCString()}`);
  }
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  if (options.sameSite)
    parts.push(
      `SameSite=${options.sameSite[0].toUpperCase()}${options.sameSite.slice(1)}`,
    );
  return parts.join("; ");
}

/** Run `work` with request headers and a response cookie jar. The caller
 * appends `setCookies()` of the returned context to its response. */
export function runWithRequestContext<T>(
  headers: Headers,
  work: (context: { setCookies: () => string[] }) => Promise<T>,
) {
  const context: Context = {
    headers,
    cookies: parseCookieValues(headers.get("cookie")),
    setCookies: [],
  };
  return storage.run(context, () =>
    work({ setCookies: () => [...context.setCookies] }),
  );
}
export async function cookies(): Promise<CookieStore> {
  const context = storage.getStore();
  if (!context) return (await nextHeaders.cookies()) as unknown as CookieStore;
  return {
    get(name) {
      const value = context.cookies.get(name)?.[0];
      return value === undefined ? undefined : { name, value };
    },
    getAll(name) {
      return (context.cookies.get(name) ?? []).map((value) => ({
        name,
        value,
      }));
    },
    set(name, value, options) {
      context.cookies.set(name, [value]);
      context.setCookies.push(serializeCookie(name, value, options));
    },
    delete(name) {
      context.cookies.delete(name);
      context.setCookies.push(
        serializeCookie(name, "", { path: "/", maxAge: 0 }),
      );
    },
  };
}
export async function headers(): Promise<Headers> {
  const context = storage.getStore();
  if (!context) return (await nextHeaders.headers()) as unknown as Headers;
  return context.headers;
}
