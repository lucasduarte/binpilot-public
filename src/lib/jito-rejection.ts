import type { Connection } from "@solana/web3.js";
import type { Operation, TxStep } from "./types";
import { get, replace } from "./store";
import { deliveryTuning } from "./runtime-config";
import {
  bundleLanded,
  inflightBundleStatus,
  ProviderBusy,
} from "./transaction-delivery";
import { logSwallowed } from "./diagnostic-log";

/** Bundle-status supervision for Jito deliveries.
 *
 * A bundle that the block engine reports as Failed ("all regions that
 * received it marked it failed and it was not forwarded") cannot land. The
 * renewal may then re-sign before the blockhash expiry (some 32 s), but only
 * through this ordered proof, never on a single report:
 *
 * 1. Failed observed -> quarantine (persisted, compare-and-swap). From then
 *    on no rebroadcast of these bytes starts: the rebroadcast loop skips the
 *    bundle and the provider hook re-reads the record right before fetch.
 * 2. Quiet period: JITO_QUIET_MS after max(quarantine, last broadcast),
 *    longer than the 8s send timeout, so any send that passed its hook
 *    before the quarantine has reached (or missed) the block engine.
 * 3. A fresh inflight status is still Failed (Pending/Landed lift the
 *    quarantine; Invalid is not evidence and keeps waiting for expiry).
 * 4. getBundleStatuses has no landed record for the bundle id.
 * 5. A fresh RPC history lookup (searchTransactionHistory) finds no status
 *    for ANY signature of the bundle. Any failed/incomplete read = no verdict.
 * Only then are the steps marked expired with `rejectedBeforeLanding`, which
 * proveExpired accepts in place of the block-height proof (it still repeats
 * the history lookup and keeps any status it finds).
 */
export const JITO_FIRST_POLL_MS = 1000;
export const JITO_STATUS_POLL_MS = 3000;
export const JITO_QUIET_MS = 12000;
export const QUARANTINE_MESSAGE =
  "O Jito recusou o bundle antes de entrar em bloco. Reenvio suspenso enquanto as assinaturas são conferidas.";
export const REJECTED_MESSAGE =
  "Bundle recusado pelo Jito e nenhuma assinatura encontrada na rede. A renovação pode assinar novamente sem esperar a validade.";

type Watched = {
  id: string;
  steps: TxStep[];
  quarantinedAt?: string;
  lastBroadcastAt: string;
  setQuarantine: (value: string | undefined) => void;
};
const inFlight = (step: TxStep | undefined) =>
  !!step?.signature && ["submitted", "unknown"].includes(step.status);

export function watchedJitoBundle(op: Operation): Watched | null {
  if (
    op.delivery?.transport !== "jito" ||
    op.cancelledAt ||
    op.details.parallelOpening ||
    op.input.action === "swap"
  )
    return null;
  const bundle = op.bundle;
  if (bundle) {
    if (!bundle.id) return null;
    const steps = bundle.indices.map((index) => op.steps[index]);
    if (
      !steps.length ||
      steps.some(
        (step, index) =>
          !inFlight(step) || step.signature !== bundle.signatures[index],
      )
    )
      return null;
    return {
      id: bundle.id,
      steps,
      quarantinedAt: bundle.quarantinedAt,
      lastBroadcastAt: bundle.lastBroadcastAt,
      setQuarantine: (value) => {
        bundle.quarantinedAt = value;
      },
    };
  }
  const step = op.steps.find((s) => s.status !== "confirmed");
  // Bytes also broadcast through the RPC can land regardless of the bundle:
  // a Jito rejection proves nothing for them (no quarantine/early renewal).
  if (!step || !inFlight(step) || !step.bundleId || step.parallelRpc)
    return null;
  return {
    id: step.bundleId,
    steps: [step],
    quarantinedAt: step.bundleQuarantinedAt,
    lastBroadcastAt: step.lastBroadcastAt || step.submittedAt || "",
    setQuarantine: (value) => {
      step.bundleQuarantinedAt = value;
    },
  };
}
/** True while queued sends of these steps must not reach a provider. */
export function broadcastSuspended(current: Operation, steps: TxStep[]) {
  return steps.some((step) => {
    const stored = current.steps[step.index];
    return (
      !!stored?.bundleQuarantinedAt ||
      !!stored?.rejectedBeforeLanding ||
      stored?.status === "expired" ||
      (!!current.bundle?.quarantinedAt &&
        current.bundle.indices.includes(step.index))
    );
  });
}

const lastPoll = new Map<string, number>();
function remember(id: string, at: number) {
  lastPoll.delete(id);
  lastPoll.set(id, at);
  if (lastPoll.size > 500) lastPoll.delete(lastPoll.keys().next().value!);
}
export function clearJitoPolls() {
  lastPoll.clear();
}
async function persist(op: Operation, mutate: (watched: Watched) => void) {
  const before = structuredClone(op);
  const watched = watchedJitoBundle(op);
  if (!watched) return op;
  mutate(watched);
  if (!(await replace("operation", op.id, op.wallet, before, op)))
    return (await get<Operation>("operation", op.id, op.wallet)) ?? before;
  return op;
}
function earlyRenewalEnabled() {
  try {
    return deliveryTuning().jitoEarlyRenewal;
  } catch {
    return false;
  }
}
const lift = (watched: Watched) => {
  watched.setQuarantine(undefined);
  watched.steps.forEach((step) => {
    if (step.error === QUARANTINE_MESSAGE) step.error = undefined;
  });
};

/** Returns the operation when this tick must not rebroadcast (quarantine or
 * a persisted change), or null to continue with the normal same-bytes
 * rebroadcast. Never signs, never sends. */
export async function superviseJitoBundle(
  op: Operation,
  connection: Pick<Connection, "getSignatureStatuses">,
  options: { earlyRenewal?: boolean } = {},
): Promise<Operation | null> {
  const watched = watchedJitoBundle(op);
  if (!watched) return null;
  const now = Date.now();
  if (!watched.quarantinedAt) {
    const sent = Date.parse(watched.lastBroadcastAt);
    if (!(now - sent >= JITO_FIRST_POLL_MS)) return null;
    if (now - (lastPoll.get(watched.id) ?? 0) < JITO_STATUS_POLL_MS)
      return null;
    let status;
    try {
      // Non-blocking: a status poll never delays a waiting broadcast.
      status = await inflightBundleStatus(watched.id, op.delivery!, {
        nonBlocking: true,
      });
    } catch (error) {
      if (!(error instanceof ProviderBusy)) remember(watched.id, now);
      return null;
    }
    remember(watched.id, now);
    // The poll used this tick's provider slot; the same-bytes rebroadcast
    // runs on the next tick instead of queueing behind it.
    if (status !== "Failed") return op;
    return persist(op, (current) => {
      current.setQuarantine(new Date(now).toISOString());
      current.steps.forEach((step) => {
        step.error = QUARANTINE_MESSAGE;
      });
    });
  }
  const since = Math.max(
    Date.parse(watched.quarantinedAt),
    Date.parse(watched.lastBroadcastAt) || 0,
  );
  if (!(now >= since + JITO_QUIET_MS)) return op;
  if (now - (lastPoll.get(watched.id) ?? 0) < JITO_STATUS_POLL_MS) return op;
  remember(watched.id, now);
  const signatures = watched.steps.map((step) => step.signature!);
  try {
    const status = await inflightBundleStatus(watched.id, op.delivery!);
    if (status === "Pending" || status === "Landed") return persist(op, lift);
    if (status !== "Failed") return op; // Invalid proves nothing; wait.
    if (await bundleLanded(watched.id, op.delivery!)) return persist(op, lift);
    // Default: stay quarantined (no resends) and let the ordinary
    // finalized-height expiry proof decide. Early renewal is opt-in.
    if (!(options.earlyRenewal ?? earlyRenewalEnabled())) return op;
    const history = await connection.getSignatureStatuses(signatures, {
      searchTransactionHistory: true,
    });
    if (
      !Array.isArray(history?.value) ||
      history.value.length !== signatures.length ||
      history.value.some((value) => value !== null)
    )
      return op; // Found or unknown: confirmation polling decides.
  } catch (error) {
    logSwallowed("jito-rejection:superviseJitoBundle", error);
    return op; // No verdict: never re-sign on a failed lookup.
  }
  return persist(op, (current) => {
    const at = new Date().toISOString();
    current.steps.forEach((step) => {
      step.status = "expired";
      step.error = REJECTED_MESSAGE;
      step.rejectedBeforeLanding = {
        signature: step.signature!,
        bundleId: current.id,
        at,
      };
    });
    op.status = op.steps.some((step) => step.status === "confirmed")
      ? "partial"
      : "failed";
  });
}
