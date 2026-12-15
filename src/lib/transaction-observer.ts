import type { Connection, SignatureStatus } from "@solana/web3.js";

const observations = new Map<
  string,
  { status: SignatureStatus; until: number }
>();
const subscriptions = new Map<string, () => void>();
const wakes = new Map<string, () => void>();
let lastConfirmedAt: string | undefined;
export function observerHealth() {
  return { activeSubscriptions: subscriptions.size, lastConfirmedAt };
}
export function registerExecutionWake(id: string, wake: () => void) {
  wakes.set(id, wake);
}
export function removeExecutionWake(id: string) {
  wakes.delete(id);
}
export function observedSignature(signature: string) {
  const observation = observations.get(signature);
  if (!observation || observation.until < Date.now()) {
    observations.delete(signature);
    return null;
  }
  return observation.status;
}
// HTTP reconciliation remains authoritative for expiry and failed signatures.
// A receivedSignature notification is never treated as confirmation.
export function watchSignature(
  connection: Connection,
  signature: string,
  operation: string,
) {
  if (observations.size >= 2000) {
    for (const [key, value] of observations)
      if (value.until < Date.now()) observations.delete(key);
    if (observations.size >= 2000)
      observations.delete(observations.keys().next().value!);
  }
  if (subscriptions.has(signature) || observedSignature(signature)) return;
  let listener = -1;
  const timer = setTimeout(() => cleanup(), 120000);
  timer.unref();
  const cleanup = () => {
    clearTimeout(timer);
    subscriptions.delete(signature);
    if (listener >= 0)
      void connection.removeSignatureListener(listener).catch(() => {});
  };
  subscriptions.set(signature, cleanup);
  try {
    listener = connection.onSignature(
      signature,
      (value, context) => {
        if (!value.err) lastConfirmedAt = new Date().toISOString();
        if (!value.err)
          observations.set(signature, {
            status: {
              slot: context.slot,
              confirmations: 1,
              err: null,
              confirmationStatus: "confirmed",
            },
            until: Date.now() + 120000,
          });
        listener = -1; // Terminal subscriptions are removed by the RPC.
        cleanup();
        wakes.get(operation)?.();
      },
      "confirmed",
    );
  } catch {
    cleanup();
  }
}
export function clearTransactionObservers() {
  for (const cleanup of subscriptions.values()) cleanup();
  observations.clear();
}
