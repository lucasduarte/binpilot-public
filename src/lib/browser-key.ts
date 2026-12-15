/** Browser binding for terminal sessions.
 *
 * Browsers do not isolate cookies by port: every other server on
 * 127.0.0.1/localhost visited in the same browser receives the HTTP-only
 * session and device cookies. Each panel origin therefore keeps a random key
 * in its own localStorage (which IS port-isolated) and sends it on every API
 * call; the engine binds sessions and trusted devices to its digest, so a
 * replayed cookie without the key is rejected. */
export const BROWSER_KEY_HEADER = "x-binpilot-browser";
export const BROWSER_KEY_PATTERN = /^[0-9a-f]{64}$/;
const STORAGE_KEY = "binpilot-community-browser-key";
// Fallback when storage is unavailable (private mode, blocked site data):
// sessions then last only for this tab, as nothing else holds the key.
let memoryKey: string | undefined;

export function browserKey() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && BROWSER_KEY_PATTERN.test(stored)) return stored;
  } catch {
    /* storage unavailable */
  }
  if (memoryKey) return memoryKey;
  const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  try {
    localStorage.setItem(STORAGE_KEY, key);
  } catch {
    /* tab-scoped key below */
  }
  memoryKey = key;
  return key;
}

/** fetch() for /api/terminal/* carrying this browser's binding key. */
export function terminalFetch(input: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set(BROWSER_KEY_HEADER, browserKey());
  return fetch(input, { ...init, headers });
}
