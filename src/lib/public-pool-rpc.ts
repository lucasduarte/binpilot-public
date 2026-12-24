import { Connection, PublicKey } from "@solana/web3.js";
import { opt, rpc } from "./meteora";
import { backupRpcUrls } from "./runtime-config";
import { expectedGenesis } from "./rpc-nodes";
import {
  rpcSchedulerStatus,
  scheduledRpcFetch,
  withRpcBackgroundPriority,
} from "./rpc-scheduler";
import DLMM from "./sdk";

// Only public depth charts use this selection. A user's accounts, deposits,
// signatures, confirmation and expiry proofs all stay on the main connection.
type Sample = { url: string; slot: number; ms: number };
const ROUND_MS = 30_000;
const MAX_LAG = 2;
const available = (url: string) => !rpcSchedulerStatus(url)?.cooldownMs;
const validSlot = (n: number) => Number.isSafeInteger(n) && n > 0;

/** A tiny latency difference is not worth switching away from the primary.
 * A single anomalous node far ahead cannot disqualify the other nodes. */
export function chooseDepthRpc(primary: string, samples: Sample[]) {
  const healthy = samples.filter(
    (s) => validSlot(s.slot) && Number.isFinite(s.ms) && s.ms >= 0,
  );
  const main = healthy.find((s) => s.url === primary);
  const peers = main
    ? healthy.filter((s) => s.slot <= main.slot + 20)
    : healthy;
  const top = Math.max(0, ...peers.map((s) => s.slot));
  const current = peers.filter(
    (s) => top - s.slot <= MAX_LAG && available(s.url),
  );
  current.sort((a, b) => a.ms - b.ms);
  const first = current[0];
  return first && main && current.includes(main) && main.ms <= first.ms + 10
    ? main
    : first;
}

function options(url: string, timeout: number) {
  const send = scheduledRpcFetch(url);
  return {
    commitment: "confirmed" as const,
    disableRetryOnRateLimit: true,
    fetch: ((input, init) =>
      send(input, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      })) as typeof fetch,
  };
}

/** One connection per chart. The SDK calls both context-returning methods
 * through web3's single and multiple account readers. Never go backwards,
 * even when an endpoint behind a load balancer ignores minContextSlot. */
export class DepthConnection extends Connection {
  constructor(
    url: string,
    private floor: number,
  ) {
    super(url, options(url, 3500));
  }

  private config(value: Parameters<Connection["getAccountInfoAndContext"]>[1]) {
    const config = typeof value === "string" ? { commitment: value } : value;
    return {
      ...config,
      minContextSlot: Math.max(this.floor, config?.minContextSlot ?? 0),
    };
  }

  private check(slot: number, min: number) {
    if (!validSlot(slot) || slot < min)
      throw new Error("Leitura de bins atrasada.");
    this.floor = Math.max(slot, this.floor);
  }

  override async getAccountInfoAndContext(
    ...[key, arg]: Parameters<Connection["getAccountInfoAndContext"]>
  ) {
    const config = this.config(arg);
    const result = await super.getAccountInfoAndContext(key, config);
    this.check(result.context.slot, config.minContextSlot);
    return result;
  }

  override async getMultipleAccountsInfoAndContext(
    ...[keys, arg]: Parameters<Connection["getMultipleAccountsInfoAndContext"]>
  ) {
    const config = this.config(arg);
    const result = await super.getMultipleAccountsInfoAndContext(keys, config);
    this.check(result.context.slot, config.minContextSlot);
    if (result.value.length !== keys.length)
      throw new Error("Leitura incompleta de bins.");
    return result;
  }
}

async function sample(url: string) {
  if (!available(url)) return;
  const c = new Connection(url, options(url, 1800));
  if ((await c.getGenesisHash()) !== expectedGenesis()) return;
  const start = performance.now();
  const slot = await c.getSlot("confirmed");
  return { url, slot, ms: performance.now() - start };
}

// No timer, no traffic when idle or without saved backups. A cold request
// uses the primary straight away. The probes only inform subsequent reads.
let round: { key: string; until: number; samples: Sample[] } | undefined;
function route(primary: string) {
  const backups = backupRpcUrls().filter((url) => url !== primary);
  if (!backups.length) {
    round = undefined;
    return;
  }
  const urls = [primary, ...backups];
  const key = JSON.stringify([expectedGenesis(), ...urls]);
  if (round?.key !== key || performance.now() >= round.until) {
    const next = {
      key,
      until: performance.now() + ROUND_MS,
      samples: [] as Sample[],
    };
    round = next;
    void withRpcBackgroundPriority(async () => {
      const results = await Promise.allSettled(urls.map(sample));
      next.samples = results.flatMap((r) =>
        r.status === "fulfilled" && r.value ? [r.value] : [],
      );
    });
  }
  return chooseDepthRpc(primary, round.samples);
}

/** Retry the complete view once on the primary, never mix parts of a
 * partially read chart from two endpoints. No change to the shared RPC. */
export async function readPublicPool<T>(
  address: string,
  view: (pool: InstanceType<typeof DLMM>) => Promise<T>,
) {
  const key = new PublicKey(address);
  const primary = rpc();
  const selected = route(primary.rpcEndpoint);
  if (selected && selected.url !== primary.rpcEndpoint) {
    try {
      const connection = new DepthConnection(selected.url, selected.slot);
      return await view(await DLMM.create(connection, key, opt));
    } catch {
      if (round) round.samples = round.samples.filter((s) => s !== selected);
    }
  }
  return view(await DLMM.create(primary, key, opt));
}
