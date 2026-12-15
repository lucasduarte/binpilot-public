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
  return value ? { ...value } : undefined;
}
