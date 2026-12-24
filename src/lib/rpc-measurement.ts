import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcMeasurement } from "./types";
const runtime = globalThis as unknown as {
  binpilotRpcMeasurements?: AsyncLocalStorage<RpcMeasurement>;
};
const context = () =>
  (runtime.binpilotRpcMeasurements ||= new AsyncLocalStorage<RpcMeasurement>());
export function measureRpc<T>(run: () => Promise<T>): Promise<T> {
  return context().run(
    { requests: 0, rateLimits: 0, queueMs: 0, requestMs: 0 },
    run,
  );
}
// Capture when enqueuing: a shared scheduler timer may belong to another caller.
export function captureRpcMeasurement() {
  return context().getStore();
}
export function rpcMeasurementSnapshot() {
  const value = context().getStore();
  return value ? structuredClone(value) : undefined;
}

// Never persist arbitrary RPC names, parameters or node information.
const known = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getBalance",
  "getTokenAccountBalance",
  "getTokenAccountsByOwner",
  "getBlockHeight",
  "getLatestBlockhash",
  "getSlot",
  "getSignatureStatuses",
  "getTransaction",
  "getRecentPrioritizationFees",
  "getFeeForMessage",
  "getMinimumBalanceForRentExemption",
  "getEpochInfo",
  "getProgramAccounts",
  "simulateTransaction",
  "sendTransaction",
  "isBlockhashValid",
]);
export const rpcMetricName = (name: string) =>
  known.has(name) ? name : "other";
export function recordRpcMethod(
  value: RpcMeasurement,
  method: string,
  queueMs: number,
  requestMs: number,
  limited: boolean,
) {
  const methods = (value.methods ??= {});
  const item = (methods[rpcMetricName(method)] ??= {
    requests: 0,
    rateLimits: 0,
    requestMs: 0,
    queueMs: 0,
  });
  item.requests++;
  item.rateLimits += Number(limited);
  item.requestMs += requestMs;
  item.queueMs += queueMs;
}
