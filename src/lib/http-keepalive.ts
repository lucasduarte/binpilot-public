// Engine only. Node's fetch keeps idle sockets 4 s (undici default) unless the
// server sends a Keep-Alive hint, so RPC, Jito and Jupiter calls after a short
// idle period paid a new TCP+TLS handshake. Node 24 bundles undici; its global
// dispatcher is shared through this registry symbol (the same one the undici
// package uses), and a new Agent of that bundled class keeps the exact version
// fetch was built with: no extra dependency, no version skew.
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

const DISPATCHER = Symbol.for("undici.globalDispatcher.1");
// Below the ~20 s idle close of common Solana RPC servers (web3.js uses 19 s):
// reusing a socket the server is closing can fail a POST mid-flight. Jito and
// Jupiter publish no idle timeout, so they get the same bound, and they are
// not kept warm either: a keep-warm request would spend Jito's 1 req/s per
// region or the owner's Jupiter quota, the very slots a TP/SL send or quote
// needs. The engine's warm-up (start, unlock) covers the first build.
export const KEEP_ALIVE_MS = 19_000;
export const CONNECT_ATTEMPT_MS = 4_000;
const marker = Symbol.for("binpilot.keepAliveDispatcher");

type Agent = {
  constructor: new (options: Record<string, unknown>) => Agent;
  close?: () => Promise<void>;
  [marker]?: true;
};
const registry = globalThis as unknown as Record<symbol, Agent | undefined>;

/** Installs a 19 s keep-alive Agent as fetch's global dispatcher (once),
 * after giving each address of a host CONNECT_ATTEMPT_MS to connect.
 * Returns false (default dispatcher kept) when the bundled Agent is not
 * reachable. Shorter server hints still win (undici honours them). */
export async function configureKeepAlive() {
  if (registry[DISPATCHER]?.[marker]) return true;
  try {
    setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);
  } catch {
    /* older runtime without the setter: keep its default */
  }
  try {
    // The bundled undici registers its dispatcher on first use; a data: URL
    // initializes it without any network access.
    if (!registry[DISPATCHER]) await (await fetch("data:,")).arrayBuffer();
    const current = registry[DISPATCHER];
    if (current?.constructor?.name !== "Agent") return false;
    const agent = new current.constructor({
      keepAliveTimeout: KEEP_ALIVE_MS,
      keepAliveMaxTimeout: 10 * KEEP_ALIVE_MS,
    });
    agent[marker] = true;
    registry[DISPATCHER] = agent;
    // In-flight requests of the old dispatcher finish before it closes.
    void current.close?.().catch(() => {});
    return true;
  } catch {
    return false;
  }
}
