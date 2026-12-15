import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDirectory } from "./engine-control";
import { restrictToCurrentUser } from "./secure-file";

const state = globalThis as unknown as {
  binpilotPseudonymKey?: { path: string; key: Buffer };
};
function loadKey() {
  const path = join(dataDirectory(), "log-pseudonym.key");
  const known = state.binpilotPseudonymKey;
  if (known && known.path === path) return known.key;
  let key: Buffer | undefined;
  const read = () => {
    const text = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, "hex") : undefined;
  };
  try {
    key = read();
  } catch {
    /* not created yet */
  }
  if (!key) {
    const fresh = randomBytes(32);
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Exclusive: two processes starting together end up with one key.
      writeFileSync(path, fresh.toString("hex"), { flag: "wx", mode: 0o600 });
      restrictToCurrentUser(path);
      key = fresh;
    } catch {
      try {
        key = read();
      } catch {
        /* cannot store it, cannot read one: this process only */
      }
    }
    key ??= fresh;
  }
  state.binpilotPseudonymKey = { path, key };
  return key;
}

/** `prefix#` plus 8 hex characters of HMAC(secret, `prefix:value`). */
export function pseudonym(prefix: string, value: unknown) {
  try {
    return `${prefix}#${createHmac("sha256", loadKey())
      .update(`${prefix}:${String(value)}`)
      .digest("hex")
      .slice(0, 8)}`;
  } catch {
    return `${prefix}#unavailable`;
  }
}
