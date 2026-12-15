import type { ServicesSnapshot } from "./types";
import { describeError } from "./http-errors";

/** Process-owned loop: no request, browser cookie, polling tab or HTTP dependency. */
export function createServiceSupervisor(
  reconcile: () => Promise<void>,
  onError: (error: unknown) => Promise<void>,
  intervalMs = 5000,
  /** Optional per-cycle delay (e.g. faster while a batch is in flight). */
  nextDelay?: () => number,
) {
  const state: ServicesSnapshot["server"] = { running: false, busy: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cycle: Promise<void> | undefined;
  const stamp = () => new Date().toISOString();
  function schedule(delay: number) {
    if (!state.running) return;
    timer = setTimeout(() => void run(), delay);
    timer.unref?.();
  }
  function run(): Promise<void> {
    if (!state.running) return Promise.resolve();
    if (cycle) return cycle;
    if (timer) clearTimeout(timer);
    state.busy = true;
    state.heartbeatAt = stamp();
    cycle = (async () => {
      try {
        await reconcile();
        state.error = undefined;
      } catch (error) {
        // The public status stays generic (it is served without a session);
        // the real error goes to onError, which logs and audits it redacted.
        state.error = "Falha na supervisão. Verifique o estado dos serviços.";
        await onError(error).catch((reportError) =>
          console.error(
            "[services] Falha ao registrar erro da supervisão:",
            describeError(reportError),
          ),
        );
      } finally {
        state.completedAt = stamp();
        state.busy = false;
        cycle = undefined;
        schedule(nextDelay?.() ?? intervalMs);
      }
    })();
    return cycle;
  }
  return {
    start() {
      if (state.running) return;
      state.running = true;
      state.startedAt = stamp();
      schedule(0);
    },
    /** Stop scheduling; resolves when an in-flight cycle has finished. */
    stop(): Promise<void> {
      state.running = false;
      if (timer) clearTimeout(timer);
      return cycle ?? Promise.resolve();
    },
    status: () => ({ ...state }),
    run,
  };
}
