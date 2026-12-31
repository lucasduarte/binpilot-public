import { errorText, logSwallowed, recordNetwork } from "./diagnostic-log";
import { redactSecrets } from "./http-errors";
import { rpcBodyMethods } from "./rpc-credits-model";

/** State reads of the shared connection (meteora.ts `rpc`) fall over to the
 * owner's backup RPCs while the primary keeps failing.
 *
 * Until now the backups served only the broadcast of a signed transaction
 * (transaction-delivery.ts) and a pool's public chart (public-pool-rpc.ts):
 * with the primary down or out of credits every read of the monitors failed,
 * and no TP/SL, follower or Auto Grid could see its position, with a working
 * RPC saved one line below.
 *
 * What it does, and no more:
 *  - Only reads of the current state (READ_FAILOVER_METHODS). A send, a
 *    signature status, a transaction or anything else that reads history
 *    always goes to the primary: the proof that a signature expired is the
 *    provider's history, and a backup with a shorter one would turn an
 *    outage into "cannot be proven". Those keep failing while it is down, as
 *    before, and are retried as provider failures.
 *  - Only after READ_FAILOVER_AFTER failures of the primary in a row (a
 *    transport error, a timeout, HTTP 5xx or a rate limit; an answer, even
 *    a JSON-RPC error, is no failure). Then reads go straight to a backup
 *    for READ_FAILOVER_PROBE_MS, after which ONE read tries the primary
 *    again: an answer brings every read back to it.
 *  - Only on a backup proven to be the same network (its genesis hash, read
 *    once per address): a node of another cluster would answer that the
 *    positions do not exist.
 *  - Each backup has its own queue and limits (rpc-scheduler.ts), as any
 *    endpoint. With no backup saved nothing changes.
 * A backup that fails, or refuses the read (HTTP 4xx: a key without that
 * method, a public node that blocks it), is skipped, and a refusal is
 * remembered for that method. With none left the primary is asked and its
 * own answer or failure is what the caller gets, as before: a backup's
 * refusal never reaches a caller as the read's verdict (it would turn a
 * provider outage, which every monitor retries, into an error that pauses
 * a TP/SL). */
export const READ_FAILOVER_AFTER = 3;
export const READ_FAILOVER_PROBE_MS = 30_000;
export const READ_FAILOVER_METHODS = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getBalance",
  "getTokenAccountBalance",
  "getTokenAccountsByOwner",
  "getTokenSupply",
  "getSlot",
  "getBlockHeight",
  "getEpochInfo",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getRecentPrioritizationFees",
  "getFeeForMessage",
  "simulateTransaction",
]);

export type ReadFailoverDeps = {
  /** The owner's backups, in order; the primary itself is never one. */
  backups: () => string[];
  /** The scheduled fetch of an endpoint (its own queue). */
  fetchOf: (endpoint: string) => typeof fetch;
  /** The cluster's genesis hash this process runs on. */
  genesis: () => string;
  now: () => number;
  /** Unscheduled, for the one genesis read per backup. */
  rawFetch?: typeof fetch;
};
type State = {
  failures: number;
  /** Since when the reads go to a backup; undefined on the primary. */
  since?: number;
  /** When the next read may try the primary again. */
  probeAt: number;
  /** A read is trying the primary now: the others stay on the backup. */
  probing: boolean;
};
const runtime = globalThis as unknown as {
  binpilotReadFailover?: Map<string, State>;
  binpilotBackupGenesis?: Map<string, { same: Promise<boolean>; at: number }>;
  /** `backup|method` a backup refused, and until when it is not asked. */
  binpilotBackupRefusals?: Map<string, number>;
};
/** The genesis hash of each cluster: what tells a node of this network. */
export const clusterGenesis = (network: string) =>
  network === "devnet"
    ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
    : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const states = () => (runtime.binpilotReadFailover ??= new Map());
const proofs = () => (runtime.binpilotBackupGenesis ??= new Map());
const refusals = () => (runtime.binpilotBackupRefusals ??= new Map());

/** A single read of the current state (never a batch: its parts could not
 * be told apart). */
export function failoverMethod(body: unknown) {
  if (typeof body !== "string" || body.trimStart().startsWith("["))
    return undefined;
  const [method] = rpcBodyMethods(body);
  return READ_FAILOVER_METHODS.has(method) ? method : undefined;
}
/** The primary failed, not the request: nothing came back, or HTTP 5xx. A
 * caller's own cancellation says nothing about the endpoint. */
const cancelled = (error: unknown, init?: RequestInit) =>
  !!init?.signal?.aborted &&
  (error as { name?: string })?.name === "AbortError";

/** Proven once per address. A node that did not answer is not asked again
 * for READ_FAILOVER_PROBE_MS (its reads would each wait for it). */
async function sameNetwork(url: string, d: ReadFailoverDeps) {
  const known = proofs().get(url);
  if (known) return known.same;
  const proof = (async () => {
    const response = await (d.rawFetch ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getGenesisHash",
      }),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await response.json()) as { result?: unknown };
    if (typeof body.result !== "string")
      throw new Error("Resposta sem o hash de gênese.");
    return body.result === d.genesis();
  })();
  const entry = { same: proof.catch(() => false), at: d.now() };
  proofs().set(url, entry);
  try {
    const same = await proof;
    if (!same)
      recordNetwork("rpc-failover", `wrong-network|${redactSecrets(url)}`, {
        node: redactSecrets(url),
        outcome: "wrong-network",
      });
    return same;
  } catch (error) {
    // Not proven now (the node did not answer): asked again later.
    logSwallowed("rpc-read-failover:sameNetwork", error);
    const forget = setTimeout(() => {
      if (proofs().get(url) === entry) proofs().delete(url);
    }, READ_FAILOVER_PROBE_MS);
    forget.unref?.();
    return false;
  }
}

/** `primaryFetch` with the failover above. */
export function readFailoverFetch(
  primary: string,
  primaryFetch: typeof fetch,
  d: ReadFailoverDeps,
): typeof fetch {
  const state = (): State => {
    let current = states().get(primary);
    if (!current) {
      current = { failures: 0, probeAt: 0, probing: false };
      states().set(primary, current);
    }
    return current;
  };
  const node = redactSecrets(primary);
  const failed = (s: State, error?: unknown) => {
    s.failures++;
    if (
      s.failures < READ_FAILOVER_AFTER ||
      !d.backups().some((backup) => backup !== primary)
    )
      return;
    s.probeAt = d.now() + READ_FAILOVER_PROBE_MS;
    if (s.since !== undefined) return;
    s.since = d.now();
    recordNetwork("rpc-failover", `start|${node}`, {
      node,
      outcome: "start",
      failures: s.failures,
      ...(error !== undefined ? { error: errorText(error) } : {}),
    });
  };
  const answered = (s: State) => {
    s.failures = 0;
    if (s.since === undefined) return;
    recordNetwork("rpc-failover", `end|${node}`, {
      node,
      outcome: "end",
      ms: d.now() - s.since,
    });
    s.since = undefined;
  };
  async function onPrimary(
    s: State,
    url: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) {
    try {
      const response = await primaryFetch(url, init);
      if (response.status >= 500) failed(s);
      else answered(s);
      return response;
    } catch (error) {
      if (!cancelled(error, init)) failed(s, error);
      throw error;
    }
  }
  /** The first backup of this network that answers the read; undefined
   * with none. */
  async function onBackup(method: string, init?: RequestInit) {
    for (const backup of d.backups()) {
      const refusal = `${backup}|${method}`;
      if (
        backup === primary ||
        (refusals().get(refusal) ?? 0) > d.now() ||
        !(await sameNetwork(backup, d))
      )
        continue;
      try {
        const response = await d.fetchOf(backup)(backup, init);
        if (response.ok) return response;
        if (response.status >= 500) continue;
        refusals().set(refusal, d.now() + READ_FAILOVER_PROBE_MS);
        const name = redactSecrets(backup);
        recordNetwork("rpc-failover", `refused|${name}|${method}`, {
          node: name,
          outcome: "refused",
          method,
          status: response.status,
        });
      } catch (error) {
        if (cancelled(error, init)) throw error;
        logSwallowed("rpc-read-failover:onBackup", error);
      }
    }
    return undefined;
  }
  return async (url, init) => {
    const s = state();
    const method = failoverMethod(init?.body);
    // On the primary, or a request that is never moved.
    if (s.since === undefined || !method) return onPrimary(s, url, init);
    // One read tries the primary again once the wait is over.
    let probe: { response: Response } | { error: unknown } | undefined;
    if (d.now() >= s.probeAt && !s.probing) {
      s.probing = true;
      try {
        const response = await onPrimary(s, url, init);
        if (response.status < 500) return response;
        probe = { response };
      } catch (error) {
        if (cancelled(error, init)) throw error;
        // Still down: this read goes to the backup like the others.
        logSwallowed("rpc-read-failover:probe", error);
        probe = { error };
      } finally {
        s.probing = false;
      }
    }
    const response = await onBackup(method, init);
    if (response) return response;
    // No backup answered (none of this network, all failing or refusing
    // it): the primary's own answer or failure, as before.
    if (!probe) return onPrimary(s, url, init);
    if ("response" in probe) return probe.response;
    throw probe.error;
  };
}
/** Tests only. */
export function resetReadFailover() {
  states().clear();
  proofs().clear();
  refusals().clear();
}
/** For the status page: whether reads are on a backup, and since when. */
export function readFailoverStatus(primary: string) {
  const s = states().get(primary);
  return s?.since === undefined ? null : { since: s.since };
}
