import { randomBytes } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { isProcessAlive } from "./engine-control";
import { create, get, replace } from "./store";

/** Single-instance lease of the engine (the only process allowed to hold
 * vault keys, run automations and sign).
 *
 * The lease is one store record (kind "engine", id "lease"), changed only by
 * atomic insert-if-absent and compare-and-swap, so concurrent starts — in this
 * or another process — have exactly one winner. The record doubles as the
 * heartbeat: the holder rewrites it every few seconds.
 *
 * Takeover of an existing lease only when it was released, its PID is gone
 * (same host), or its last beat is older than `staleMs`. The holder treats
 * itself as holding the lease only while its own last successful beat is
 * newer than `staleMs / 2`; a taker needs a beat older than `staleMs`, so a
 * stalled old holder has stopped signing before anyone may take over. */
export const ENGINE_LEASE = { kind: "engine", id: "lease" } as const;
export type EngineLeaseRecord = {
  instanceId: string;
  pid: number;
  hostname: string;
  startedAt: string;
  /** ms since epoch of the last successful heartbeat write */
  lastBeatAt: number;
  beat: number;
  released?: boolean;
  stoppedAt?: string;
  /** Free-form status published with every beat (version, vault, services). */
  status?: Record<string, unknown>;
};
export type LeaseDependencies = {
  get: typeof get;
  create: typeof create;
  replace: typeof replace;
  now: () => number;
  pid: number;
  hostname: string;
  isPidAlive: (pid: number) => boolean;
};
/** Same-host liveness check (shared with the Next proxy). */
export const isPidAlive = isProcessAlive;
const defaults = (): LeaseDependencies => ({
  get,
  create,
  replace,
  now: Date.now,
  pid: process.pid,
  hostname: osHostname(),
  isPidAlive,
});

export class EngineLockedError extends Error {
  constructor(readonly holder: EngineLeaseRecord) {
    super(
      `Outro engine já está em execução (PID ${holder.pid}, desde ${holder.startedAt}).`,
    );
    this.name = "EngineLockedError";
  }
}

/** Why an existing lease may be taken over, or undefined if it is live. */
export function takeoverReason(
  holder: EngineLeaseRecord,
  d: Pick<LeaseDependencies, "now" | "hostname" | "isPidAlive" | "pid">,
  staleMs: number,
): string | undefined {
  if (holder.released) return "released";
  if (
    holder.hostname === d.hostname &&
    holder.pid !== d.pid &&
    !d.isPidAlive(holder.pid)
  )
    return "pid-gone";
  if (
    !Number.isFinite(holder.lastBeatAt) ||
    d.now() - holder.lastBeatAt > staleMs
  )
    return "stale-heartbeat";
  return undefined;
}

export function createEngineLease(
  options: Partial<LeaseDependencies> & { staleMs?: number } = {},
) {
  const d = { ...defaults(), ...options };
  const staleMs = options.staleMs ?? 30_000;
  const instanceId = randomBytes(12).toString("hex");
  let current: EngineLeaseRecord | undefined;
  let lastConfirmed = 0;
  let lost = false;
  const { kind, id } = ENGINE_LEASE;

  return {
    instanceId,
    staleMs,
    /** Acquire or take over. Resolves to the previous record (crash
     * detection) or throws EngineLockedError while another holder is live. */
    async acquire(status: Record<string, unknown> = {}) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const now = d.now();
        const mine: EngineLeaseRecord = {
          instanceId,
          pid: d.pid,
          hostname: d.hostname,
          startedAt: new Date(now).toISOString(),
          lastBeatAt: now,
          beat: 0,
          status,
        };
        const previous = await d.get<EngineLeaseRecord>(kind, id, "");
        if (!previous) {
          if (await d.create(kind, id, "", mine)) {
            current = mine;
            lastConfirmed = now;
            return { previous: undefined, takeover: undefined };
          }
          continue; // someone inserted first: re-read
        }
        const reason = takeoverReason(previous, d, staleMs);
        if (!reason) throw new EngineLockedError(previous);
        if (await d.replace(kind, id, "", previous, mine)) {
          current = mine;
          lastConfirmed = now;
          return { previous, takeover: reason };
        }
        // Lost the CAS to a concurrent starter or a live beat: re-evaluate.
      }
      const holder = await d.get<EngineLeaseRecord>(kind, id, "");
      throw new EngineLockedError(
        holder || {
          instanceId: "?",
          pid: 0,
          hostname: "?",
          startedAt: "?",
          lastBeatAt: 0,
          beat: 0,
        },
      );
    },
    /** Heartbeat (CAS). False means the lease was lost: stop everything. */
    async beat(status: Record<string, unknown> = {}) {
      if (!current || lost) return false;
      const now = d.now();
      const next: EngineLeaseRecord = {
        ...current,
        lastBeatAt: now,
        beat: current.beat + 1,
        status,
      };
      if (await d.replace(kind, id, "", current, next)) {
        current = next;
        lastConfirmed = now;
        return true;
      }
      lost = true;
      return false;
    },
    /** True while this instance may sign/run automations. */
    held() {
      return (
        !!current && !lost && d.now() - lastConfirmed < Math.floor(staleMs / 2)
      );
    },
    lost: () => lost,
    record: () => current,
    /** Clean stop: mark released so the next start knows it was not a crash. */
    async release(status: Record<string, unknown> = {}) {
      if (!current || lost) return false;
      const released: EngineLeaseRecord = {
        ...current,
        released: true,
        stoppedAt: new Date(d.now()).toISOString(),
        status,
      };
      const ok = await d.replace(kind, id, "", current, released);
      current = undefined;
      return ok;
    },
  };
}
export type EngineLease = ReturnType<typeof createEngineLease>;

/** Heartbeat for status readers (engine:status, Next offline view). */
export async function readEngineHeartbeat(
  d: Pick<LeaseDependencies, "get"> = { get },
) {
  return d.get<EngineLeaseRecord>(ENGINE_LEASE.kind, ENGINE_LEASE.id, "");
}
