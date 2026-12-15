import type { EngineLauncher } from "./engine-control";

/** Registry of the running engine, read by the API handlers (GET /engine,
 * POST /engine/restart). Absent outside the engine process. */
export type EngineStatusView = {
  online: true;
  version: string;
  pid: number;
  instanceId: string;
  startedAt: string;
  uptimeSeconds: number;
  launchedBy: EngineLauncher;
  canRestart: boolean;
  port: number;
  heartbeat: {
    lastBeatAt: string | null;
    ageMs?: number | null;
    intervalMs: number;
    held: boolean;
  };
  vault: {
    state: "unlocked" | "locked" | "opening";
    source: "auto" | "password" | null;
    wallet: string | null;
  };
  autoUnlock: {
    available: boolean;
    enabled: boolean;
    /** On, but it will not open the vault at the next start: why. */
    broken?: string;
    /** Emergency lock: stays locked until a password unlock. */
    lockedByUser?: boolean;
    lastAttempt?: { at: string; ok: boolean; message?: string };
  };
  services: Record<
    string,
    { running: boolean; busy: boolean; heartbeatAt?: string; error?: string }
  >;
  lastErrors: { at: string; service: string; message: string }[];
  /** Log lines this engine could not write (disk full, permissions), in
   * total and per file: a gap in the diagnostic trails is itself a fact an
   * investigation needs. Zero when everything was written. */
  logs?: { lostLines: number; files: Record<string, number> };
  /** Operations whose transactions are being sent/confirmed right now; the
   * auto-reload launcher never restarts the engine while this is above 0. */
  activeOperations?: number;
  node: string;
  platform: NodeJS.Platform;
};
export type EngineRuntimeHandle = {
  status(): EngineStatusView;
  /** Exit so the launcher (Task Scheduler supervisor) starts a fresh engine.
   * False when nothing would restart it. */
  requestRestart(reason: string): boolean;
};
const registry = globalThis as unknown as {
  binpilotEngineRuntime?: EngineRuntimeHandle;
};
export const engineRuntime = () => registry.binpilotEngineRuntime;
export function registerEngineRuntime(handle: EngineRuntimeHandle | undefined) {
  registry.binpilotEngineRuntime = handle;
}
