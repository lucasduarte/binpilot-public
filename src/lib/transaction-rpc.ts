import type {
  Commitment,
  Connection,
  SignatureStatus,
  PublicKey,
} from "@solana/web3.js";
import type { Operation, TxStep } from "./types";
import { scheduledRpcFetch } from "./rpc-scheduler";
import { qualifySimulationError } from "./dlmm-error";

export class RpcContextLag extends Error {}
// The RPC answered from an acceptable bank, but the transaction itself was
// rejected. Repeating preparation cannot correct an approved program limit.
export class SimulationRejected extends Error {
  constructor(
    message?: string,
    /** The simulation's own answer, when there was one: what refused it
     * and the program log (read by type, never by these words). */
    readonly err?: unknown,
    readonly logs?: readonly string[] | null,
  ) {
    super(qualifySimulationError(message, logs));
  }
}
export function contextFloor(op: Operation, step?: TxStep) {
  return Math.max(
    op.executionMinContextSlot ?? 0,
    step?.minContextSlot ?? 0,
    ...op.steps.map((s) => s.metrics?.confirmedSlot ?? 0),
  );
}
export function contextOptions(op: Operation, step?: TxStep) {
  const minContextSlot = contextFloor(op, step);
  return minContextSlot ? { minContextSlot } : {};
}
export function assertSimulationContext(
  simulation: { context: { slot: number }; value: { err: unknown } },
  minimum = 0,
) {
  if (
    simulation.context.slot < minimum ||
    simulation.value.err === "BlockhashNotFound"
  )
    throw new RpcContextLag(
      "O RPC ainda está sincronizando o estado confirmado. Aguardando o próximo bloco.",
    );
}
export function isContextLag(error: unknown) {
  return (
    error instanceof RpcContextLag ||
    /minimum context slot|minContextSlot|context slot has not been reached|BlockhashNotFound/i.test(
      error instanceof Error ? error.message : String(error),
    )
  );
}

export async function positionClosedOnChain(
  connection: Connection,
  position: PublicKey,
  minimum = 0,
) {
  const options = minimum ? { minContextSlot: minimum } : {};
  const confirmed = await connection.getAccountInfoAndContext(position, {
    commitment: "confirmed",
    ...options,
  });
  if (confirmed.context.slot < minimum)
    throw new RpcContextLag("Estado da posição ainda não sincronizado.");
  if (confirmed.value !== null) return false;
  // A single null at confirmed may be transient. Do not certify a close until
  // the same absence is visible on the finalized fork after its receipt slot.
  const finalized = await connection.getAccountInfoAndContext(position, {
    commitment: "finalized",
    ...options,
  });
  if (finalized.context.slot < minimum)
    throw new RpcContextLag("Fechamento aguardando finalização.");
  return finalized.value === null;
}

// Coalesce simultaneous requests without caching statuses: a null/processed
// result must never hide a newer confirmation or authorize a replacement.
type PendingStatus = {
  signature: string;
  resolve: (status: SignatureStatus | null) => void;
  reject: (error: unknown) => void;
};
const statusQueues = new WeakMap<Connection, PendingStatus[]>();
export async function signatureStatuses(
  connection: Connection,
  signatures: string[],
) {
  const values = signatures.map(
    (signature) =>
      new Promise<SignatureStatus | null>((resolve, reject) => {
        let queue = statusQueues.get(connection);
        if (!queue) {
          queue = [];
          statusQueues.set(connection, queue);
          setTimeout(() => void flushStatuses(connection), 4);
        }
        queue.push({ signature, resolve, reject });
      }),
  );
  return { value: await Promise.all(values) };
}
async function flushStatuses(connection: Connection) {
  const queue = statusQueues.get(connection) ?? [];
  statusQueues.delete(connection);
  const unique = [...new Set(queue.map((request) => request.signature))];
  for (let offset = 0; offset < unique.length; offset += 256) {
    const signatures = unique.slice(offset, offset + 256);
    const selected = queue.filter((request) =>
      signatures.includes(request.signature),
    );
    try {
      // Live polling reads the status cache only. Every signature with a still
      // valid blockhash is there; history is searched solely by proveExpired.
      const result = await connection.getSignatureStatuses(signatures, {
        searchTransactionHistory: false,
      });
      if (result.value.length !== signatures.length)
        throw new Error("Resposta incompleta de assinaturas.");
      const bySignature = new Map(
        signatures.map((signature, i) => [signature, result.value[i]]),
      );
      selected.forEach((request) =>
        request.resolve(bySignature.get(request.signature) ?? null),
      );
    } catch (error) {
      selected.forEach((request) => request.reject(error));
    }
  }
}

export type ExpiryEntry = {
  signature: string;
  lastValidBlockHeight: number;
  /** Slot of the first build simulation (TxStep.buildContextSlot): it
   * predates every signature of the step, so a history that reaches it
   * covers any landing. Without it no absence is proven. */
  buildContextSlot?: number;
  /** Persisted Jito rejection proof for this exact signature (see
   * jito-rejection.ts). Still requires a fresh null history below. */
  rejectedBeforeLanding?: boolean;
};
export type ExpiryVerdict = SignatureStatus | "expired" | null;
export function expiryEntry(step: TxStep): ExpiryEntry {
  return {
    signature: step.signature!,
    lastValidBlockHeight: step.lastValidBlockHeight,
    ...(step.buildContextSlot !== undefined
      ? { buildContextSlot: step.buildContextSlot }
      : {}),
    ...(step.rejectedBeforeLanding?.signature === step.signature
      ? { rejectedBeforeLanding: true }
      : {}),
  };
}
const safeSlot = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
type FinalizedBank = { slot: number; height: number };
/** Finalized slot and block height of ONE bank: two separate reads can be
 * answered by two nodes of a load-balanced endpoint. */
async function finalizedBank(
  connection: Pick<Connection, "getEpochInfo">,
): Promise<FinalizedBank> {
  const info = await connection.getEpochInfo("finalized");
  if (!safeSlot(info?.absoluteSlot) || !safeSlot(info?.blockHeight))
    throw new Error(
      "Altura finalizada indisponível para comprovar a expiração.",
    );
  return { slot: info.absoluteSlot, height: info.blockHeight };
}
/** A status shaped as the RPC describes it, from the bank that answered. */
export function wellFormedStatus(status: SignatureStatus, contextSlot: number) {
  return (
    !!status &&
    typeof status === "object" &&
    safeSlot(status.slot) &&
    status.slot <= contextSlot &&
    (status.err === null ||
      typeof status.err === "object" ||
      typeof status.err === "string") &&
    (status.confirmations === null ||
      status.confirmations === undefined ||
      safeSlot(status.confirmations)) &&
    ["processed", "confirmed", "finalized"].includes(
      status.confirmationStatus || "",
    )
  );
}
type HistoryStatus = {
  status: SignatureStatus | null;
  /** Answered from a bank at or after the slot asked for. A null from an
   * earlier bank says nothing: that node has not seen what landed since. */
  current: boolean;
};
/** Full-history statuses, 256 per request. Kept as given: a status found by
 * a node behind is still evidence. Any failed, incomplete or malformed
 * answer throws. */
async function historyStatuses(
  connection: Pick<Connection, "getSignatureStatuses">,
  signatures: readonly string[],
  minSlot: number,
): Promise<Map<string, HistoryStatus>> {
  const unique = [...new Set(signatures)];
  const statuses = new Map<string, HistoryStatus>();
  for (let offset = 0; offset < unique.length; offset += 256) {
    const batch = unique.slice(offset, offset + 256);
    const result = await connection.getSignatureStatuses(batch, {
      searchTransactionHistory: true,
    });
    if (
      !Array.isArray(result?.value) ||
      result.value.length !== batch.length ||
      !safeSlot(result.context?.slot)
    )
      throw new Error(
        "O RPC retornou um histórico incompleto das assinaturas.",
      );
    const context = result.context.slot;
    batch.forEach((signature, index) => {
      const status = result.value[index] ?? null;
      if (status !== null && !wellFormedStatus(status, context))
        throw new Error(
          "O RPC retornou uma resposta incompleta sobre as assinaturas.",
        );
      statuses.set(signature, { status, current: context >= minSlot });
    });
  }
  return statuses;
}
export type ExpiryConnection = Pick<
  Connection,
  | "getEpochInfo"
  | "getSignatureStatuses"
  | "getFirstAvailableBlock"
  | "getMinimumLedgerSlot"
>;
export const EXPIRY_UNPROVEN =
  "O RPC não comprova a ausência da assinatura desde a preparação. Use um RPC com histórico completo e preserve esta operação.";
/** The provider's history no longer reaches the build of a step (or the
 * step has no build slot): its absence proves nothing. Unlike a node
 * behind, waiting does not change it. */
export class ExpiryUnproven extends Error {
  constructor() {
    super(EXPIRY_UNPROVEN);
    this.name = "ExpiryUnproven";
  }
}
/** An entry absent from a history read after `bank` can no longer land. */
const lapsed = (entry: ExpiryEntry, bank: FinalizedBank) =>
  !!entry.rejectedBeforeLanding ||
  (Number.isSafeInteger(entry.lastValidBlockHeight) &&
    entry.lastValidBlockHeight > 0 &&
    bank.height > entry.lastValidBlockHeight);
/** An absence counts only when the provider's history still reaches the
 * step's build slot. Read after the statuses: a pruning bound read before
 * them could miss a pruning in between. Either bound past the floor
 * invalidates a null. */
export async function assertHistoryCovers(
  connection: Pick<
    ExpiryConnection,
    "getFirstAvailableBlock" | "getMinimumLedgerSlot"
  >,
  absent: readonly Pick<ExpiryEntry, "buildContextSlot">[],
) {
  if (!absent.length) return;
  const [firstAvailableBlock, minimumLedgerSlot] = await Promise.all([
    connection.getFirstAvailableBlock(),
    connection.getMinimumLedgerSlot(),
  ]);
  if (!safeSlot(firstAvailableBlock) || !safeSlot(minimumLedgerSlot))
    throw new Error(
      "O RPC não informou a cobertura do histórico necessária para comprovar a expiração.",
    );
  if (
    absent.some(
      ({ buildContextSlot: floor }) =>
        !safeSlot(floor) ||
        floor < 1 ||
        firstAvailableBlock > floor ||
        minimumLedgerSlot > floor,
    )
  )
    throw new ExpiryUnproven();
}
// The only expiry proof. The finalized height and slot (one bank) are read
// BEFORE the status history, so a later null from a bank at or after that
// slot covers that height (a status read first could predate a landing that
// the height then outruns). A null from a bank behind it is no verdict
// (null). An absence counts only when the provider's history still reaches
// the step's build slot (ExpiryUnproven otherwise). Any failed or incomplete
// lookup throws: no response is never a verdict.
export async function proveExpired(
  connection: ExpiryConnection,
  entries: readonly ExpiryEntry[],
): Promise<ExpiryVerdict[]> {
  if (!entries.length) return [];
  const bank = await finalizedBank(connection);
  const history = await historyStatuses(
    connection,
    entries.map((entry) => entry.signature),
    bank.slot,
  );
  const verdicts = entries.map((entry): ExpiryVerdict => {
    const { status, current } = history.get(entry.signature)!;
    if (status) return status;
    return current && lapsed(entry, bank) ? "expired" : null;
  });
  await assertHistoryCovers(
    connection,
    entries.filter((_, index) => verdicts[index] === "expired"),
  );
  return verdicts;
}
/** Where each entry stands on the finalized chain, from a bank at or after
 * the finalized slot: its finalized status (a failure included), or
 * "expired" when it can no longer land and the history proves it never did
 * (as proveExpired: also a confirmation the chain then dropped). Null while
 * the network cannot say it yet: not finalized, or a bank behind. */
export async function finalizedOutcomes(
  connection: ExpiryConnection,
  entries: readonly ExpiryEntry[],
): Promise<ExpiryVerdict[]> {
  if (!entries.length) return [];
  const bank = await finalizedBank(connection);
  const history = await historyStatuses(
    connection,
    entries.map((entry) => entry.signature),
    bank.slot,
  );
  const outcomes = entries.map((entry): ExpiryVerdict => {
    const { status, current } = history.get(entry.signature)!;
    if (!current) return null;
    if (status)
      return status.confirmationStatus === "finalized" ? status : null;
    return lapsed(entry, bank) ? "expired" : null;
  });
  await assertHistoryCovers(
    connection,
    entries.filter((_, index) => outcomes[index] === "expired"),
  );
  return outcomes;
}

const heights = new WeakMap<
  Connection,
  Map<Commitment, { until: number; value: Promise<number> }>
>();
// Used for polling only. Call the connection directly when proving expiry
// before issuing a different signature.
export function pollingBlockHeight(
  connection: Connection,
  commitment: Commitment = "confirmed",
) {
  let map = heights.get(connection);
  if (!map) {
    map = new Map();
    heights.set(connection, map);
  }
  const existing = map.get(commitment);
  if (existing && existing.until > Date.now()) return existing.value;
  const entry = {
    until: Date.now() + 250,
    value: connection.getBlockHeight(commitment),
  };
  map.set(commitment, entry);
  entry.value.catch(() => {
    if (map!.get(commitment) === entry) map!.delete(commitment);
  });
  return entry.value;
}

type PrioritySample = { slot: number; prioritizationFee: number };
const priorityReads = new WeakMap<
  object,
  Map<
    string,
    {
      loadedAt?: number;
      value: Promise<unknown>;
    }
  >
>();
// Share reads in flight and keep the normal ten-second budget. Protective
// exits and renewals can refresh a slow-moving market after 1.5 seconds.
// Confirmation and expiry proofs must keep using fresh reads; cached fee
// samples never authorize a replacement.
function cachedPriorityRead<T>(
  owner: object,
  key: string,
  read: () => Promise<T>,
  urgent = false,
): Promise<T> {
  let map = priorityReads.get(owner);
  if (!map) {
    map = new Map();
    priorityReads.set(owner, map);
  }
  let entry = map.get(key);
  const ttl = urgent ? 1500 : 10_000;
  if (
    !entry ||
    (entry.loadedAt !== undefined && Date.now() - entry.loadedAt >= ttl)
  ) {
    const fresh: NonNullable<typeof entry> = {
      value: read() as Promise<unknown>,
    };
    entry = fresh;
    map.set(key, fresh);
    if (map.size > 128) map.delete(map.keys().next().value!);
    void fresh.value.then(
      () => {
        fresh.loadedAt = Date.now();
      },
      () => {
        if (map!.get(key) === fresh) map!.delete(key);
      },
    );
  }
  return entry.value as Promise<T>;
}
function canonicalAccounts(accounts: PublicKey[]) {
  const unique = [
    ...new Map(
      accounts.map((account) => [account.toBase58(), account]),
    ).entries(),
  ].sort(([a], [b]) => a.localeCompare(b));
  if (unique.length > 128)
    throw new Error("Mais de 128 contas na estimativa de prioridade.");
  return unique;
}
export async function recentPrioritySamples(
  connection: Connection,
  accounts: PublicKey[],
  urgent = false,
): Promise<PrioritySample[]> {
  const unique = canonicalAccounts(accounts);
  const samples = await cachedPriorityRead(
    connection,
    `recent:${unique.map(([address]) => address).join(",")}`,
    () =>
      connection.getRecentPrioritizationFees({
        lockedWritableAccounts: unique.map(([, account]) => account),
      }),
    urgent,
  );
  return samples.map((sample) => ({ ...sample }));
}
export async function recentPriorityFees(
  connection: Connection,
  accounts: PublicKey[],
) {
  return (await recentPrioritySamples(connection, accounts)).map(
    (sample) => sample.prioritizationFee,
  );
}
/** Market bid (µL/CU) from getRecentPrioritizationFees: idle slots (zero)
 * say nothing about competition and would pull a percentile to the floor.
 * max(p75 of the non-zero fees of the last 30 slots, median of all non-zero
 * fees), so a fresh spike counts and a sparse recent window cannot sink it.
 * `recentPercentile`: 1 reads the dearest of the last 30 slots instead (a
 * protective withdrawal: protective-priority.ts). */
export function recentFeeMarket(
  samples: PrioritySample[],
  recentPercentile = 0.75,
  knownSlot = 0,
) {
  const observed = samples.filter(
    (s) =>
      Number.isSafeInteger(s.slot) &&
      s.slot >= 0 &&
      Number.isSafeInteger(s.prioritizationFee) &&
      s.prioritizationFee >= 0,
  );
  // Zero fees are real clock readings. The last positive reading can be
  // many slots older than the latest sample, or than our plan's bank.
  const newest = Math.max(knownSlot, ...observed.map((s) => s.slot));
  const valid = observed.filter(
    (s) => s.prioritizationFee > 0 && s.slot > newest - 150,
  );
  if (!valid.length) return undefined;
  const percentile = (values: number[], p: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  };
  const recent = valid
    .filter((s) => s.slot > newest - RECENT_SLOTS)
    .map((s) => s.prioritizationFee);
  return Math.max(
    recent.length ? percentile(recent, recentPercentile) : 0,
    percentile(
      valid.map((s) => s.prioritizationFee),
      0.5,
    ),
  );
}
const RECENT_SLOTS = 30;

// Helius estimates from its own fee market per account set (docs.helius.dev,
// getPriorityFeeEstimate). Other providers lack the method: never asked.
export const isHeliusRpc = (endpoint: string) => {
  try {
    return /(^|\.)(helius-rpc\.com|helius\.xyz)$/i.test(
      new URL(endpoint).hostname,
    );
  } catch {
    return false;
  }
};
const heliusDown = new Map<string, number>();
const HELIUS_RETRY_MS = 60_000;
export type PriorityLevel = "High" | "VeryHigh";
/** µL/CU from Helius getPriorityFeeEstimate, or undefined (not Helius, the
 * method failed recently, or the answer is malformed). Goes through the same
 * endpoint scheduler as every other read; shorter cache for VeryHigh. */
export async function heliusPriorityEstimate(
  connection: Pick<Connection, "rpcEndpoint">,
  accounts: PublicKey[],
  level: PriorityLevel,
  fetcher?: typeof fetch,
): Promise<number | undefined> {
  const endpoint = connection.rpcEndpoint;
  if (!endpoint || !isHeliusRpc(endpoint)) return undefined;
  if ((heliusDown.get(endpoint) ?? 0) > Date.now()) return undefined;
  const unique = canonicalAccounts(accounts);
  const send = fetcher ?? scheduledRpcFetch(endpoint);
  try {
    return await cachedPriorityRead(
      connection,
      `helius:${level}:${unique.map(([address]) => address).join(",")}`,
      async () => {
        const response = await send(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getPriorityFeeEstimate",
            params: [
              {
                accountKeys: unique.map(([address]) => address),
                options: { priorityLevel: level },
              },
            ],
          }),
        });
        const body = (await response.json()) as {
          result?: { priorityFeeEstimate?: unknown };
        };
        const value = Number(body?.result?.priorityFeeEstimate);
        if (!response.ok || !Number.isFinite(value) || value < 0)
          throw new Error("Estimativa de prioridade indisponível.");
        return Math.ceil(value);
      },
      level === "VeryHigh",
    );
  } catch {
    heliusDown.set(endpoint, Date.now() + HELIUS_RETRY_MS);
    if (heliusDown.size > 16)
      heliusDown.delete(heliusDown.keys().next().value!);
    return undefined;
  }
}
