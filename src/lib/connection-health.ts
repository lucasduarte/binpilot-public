import { rpc } from "./meteora";
import { readFailoverStatus } from "./rpc-read-failover";
import { integrationSettingsStatus } from "./runtime-config";
import { jupiterPrices, verifiedMarketPrices } from "./jupiter-prices";
import { SOL } from "./tokens";
import { observerHealth } from "./transaction-observer";

export interface ConnectionHealth {
  checkedAt: string;
  rpc: {
    ok: boolean;
    host: string;
    latencyMs: number;
    slot?: number;
    /** The primary keeps failing and the state reads are served by a backup
     * RPC (rpc-read-failover.ts): the slot and the latency above are the
     * backup's, and sends still go to the primary. */
    onBackup?: boolean;
  };
  jupiter: {
    configured: boolean;
    ok: boolean;
    latencyMs: number;
    fresh: boolean;
  };
  jito: { selected: boolean; region: string; bundleConfigured: boolean };
  websocket: { activeSubscriptions: number; lastConfirmedAt?: string };
}
let pending: Promise<ConnectionHealth> | undefined;
let cached: { until: number; key: string; value: ConnectionHealth } | undefined;
export async function connectionHealth(): Promise<ConnectionHealth> {
  const settings = integrationSettingsStatus();
  const key = JSON.stringify(settings);
  if (cached && cached.until > Date.now() && cached.key === key)
    return cached.value;
  if (pending) return pending;
  pending = (async () => {
    let slot: number | undefined;
    const start = performance.now();
    const [rpcResult, prices] = await Promise.all([
      (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          slot = await Promise.race([
            rpc().getSlot("confirmed"),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Timeout")), 8000);
            }),
          ]);
          return {
            ok: true,
            host: settings.rpcHost,
            latencyMs: Math.round(performance.now() - start),
            slot,
            ...(readFailoverStatus(rpc().rpcEndpoint)
              ? { onBackup: true }
              : {}),
          };
        } catch {
          return {
            ok: false,
            host: settings.rpcHost,
            latencyMs: Math.round(performance.now() - start),
          };
        } finally {
          if (timer) clearTimeout(timer);
        }
      })(),
      (async () => {
        const value = await jupiterPrices([SOL]);
        return { value, latencyMs: Math.round(performance.now() - start) };
      })(),
    ]);
    const value: ConnectionHealth = {
      checkedAt: new Date().toISOString(),
      rpc: rpcResult,
      jupiter: {
        configured: settings.jupiterConfigured,
        ok: !!prices.value.prices[SOL],
        latencyMs: prices.latencyMs,
        fresh: !!verifiedMarketPrices(prices.value.prices, slot).prices[SOL],
      },
      jito: {
        selected: settings.transactionTransport === "jito",
        region: settings.jitoRegion || "mainnet",
        bundleConfigured: !!settings.bundleSimulationConfigured,
      },
      websocket: observerHealth(),
    };
    cached = { until: Date.now() + 15000, key, value };
    return value;
  })().finally(() => {
    pending = undefined;
  });
  return pending;
}
