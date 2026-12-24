import { Connection } from "@solana/web3.js";
import { rpc } from "./meteora";
import {
  backupRpcUrls,
  runtimeSettings,
  serverEnv,
  validateRpcUrl,
} from "./runtime-config";
import { logSwallowed } from "./diagnostic-log";

/** Saved RPC nodes (full URLs, for the owner's settings screen) and a probe
 * that measures each one: network, latency, slot lag, blockhash time,
 * version and simulateBundle support. Read-only RPC calls only. */
export type RpcNodeRole = "primary" | "backup" | "bundle" | "draft";
export interface RpcNode {
  role: RpcNodeRole;
  url: string;
}
export interface RpcNodeResult extends RpcNode {
  ok: boolean;
  error?: string;
  networkOk?: boolean;
  latencyMs?: number;
  slot?: number;
  slotLag?: number;
  blockhashMs?: number;
  version?: string;
  simulateBundle?: boolean;
}

export { maskRpcNode, maskRpcUrl } from "./rpc-url-mask";

export function savedRpcNodes(): RpcNode[] {
  const settings = runtimeSettings();
  const nodes: RpcNode[] = [{ role: "primary", url: rpc().rpcEndpoint }];
  for (const url of backupRpcUrls()) nodes.push({ role: "backup", url });
  if (settings.bundleSimulationRpc)
    nodes.push({ role: "bundle", url: settings.bundleSimulationRpc });
  return nodes;
}

export const expectedGenesis = () =>
  serverEnv().SOLANA_NETWORK === "devnet"
    ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
    : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TIMEOUT_MS = 8000;
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function supportsSimulateBundle(url: string) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "simulateBundle",
        params: [{ encodedTransactions: [] }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json()) as {
      result?: unknown;
      error?: { code?: number };
    };
    return body.result !== undefined;
  } catch (error) {
    logSwallowed("rpc-nodes:supportsSimulateBundle", error);
    return false;
  }
}

export async function testRpcNode(node: RpcNode): Promise<RpcNodeResult> {
  const connection = new Connection(node.url, {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
    fetch: (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
  });
  try {
    const genesis = await connection.getGenesisHash();
    const samples: number[] = [];
    let slot = 0;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      slot = await connection.getSlot("confirmed");
      samples.push(performance.now() - started);
    }
    const blockhashStarted = performance.now();
    await connection.getLatestBlockhash("confirmed");
    const blockhashMs = Math.round(performance.now() - blockhashStarted);
    const [version, simulateBundle] = await Promise.all([
      connection
        .getVersion()
        .then((v) => v["solana-core"])
        .catch(
          (error) => (logSwallowed("rpc-nodes:testRpcNode", error), undefined),
        ),
      supportsSimulateBundle(node.url),
    ]);
    return {
      ...node,
      ok: genesis === expectedGenesis(),
      networkOk: genesis === expectedGenesis(),
      error: genesis === expectedGenesis() ? undefined : "Outra rede Solana",
      latencyMs: Math.round(median(samples)),
      slot,
      blockhashMs,
      version,
      simulateBundle,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...node,
      ok: false,
      error: /429|rate/i.test(message)
        ? "Limite de requisições (429)"
        : /timeout|aborted/i.test(message)
          ? "Sem resposta em 8 s"
          : "Falha na conexão",
    };
  }
}

export async function testRpcNodes(drafts: string[] = []) {
  const nodes = savedRpcNodes();
  const seen = new Set(nodes.map((n) => n.url));
  for (const raw of drafts.slice(0, 10)) {
    const url = validateRpcUrl(raw.trim());
    if (!seen.has(url)) {
      seen.add(url);
      nodes.push({ role: "draft", url });
    }
  }
  const results = await Promise.all(nodes.map(testRpcNode));
  const top = Math.max(0, ...results.map((r) => (r.ok ? (r.slot ?? 0) : 0)));
  return {
    checkedAt: new Date().toISOString(),
    results: results.map((r) =>
      !r.ok || r.slot === undefined ? r : { ...r, slotLag: top - r.slot },
    ),
  };
}
