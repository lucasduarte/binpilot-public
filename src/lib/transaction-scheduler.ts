import { setTimeout as sleep } from "node:timers/promises";

// Provider limits apply across operations, not independently to each retry.
export class ProviderScheduler {
  private tail = Promise.resolve();
  private nextAt = 0;
  private pending = 0;
  constructor(
    private readonly intervalMs = 1050,
    private readonly now = () => Date.now(),
    private readonly wait = (ms: number, signal?: AbortSignal): Promise<void> =>
      sleep(ms, undefined, { signal }),
  ) {}
  coolDown(milliseconds: number) {
    this.nextAt = Math.max(
      this.nextAt,
      this.now() + Math.max(0, Math.min(milliseconds, 60000)),
    );
  }
  /** Non-blocking slot for low-priority reads (bundle status polls): granted
   * only when no send is queued and the spacing has already elapsed, so a
   * status poll never delays a broadcast that is waiting for the provider. */
  tryAcquire() {
    if (this.pending > 0 || this.nextAt > this.now()) return false;
    this.nextAt = this.now() + this.intervalMs;
    return true;
  }
  /** A redundant copy may leave the queue without using a provider slot.
   * Keep the FIFO tail behind older sends even when a middle waiter leaves.
   * Neither cancellation nor waking up early can shorten a 429 cooldown. */
  async acquire(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.pending >= 32)
      throw new Error(
        "Fila do provedor cheia. Aguardando capacidade antes de reenviar.",
      );
    this.pending++;
    const started = this.now();
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        signal?.throwIfAborted();
        while (this.nextAt > this.now()) {
          await this.wait(this.nextAt - this.now(), signal);
          signal?.throwIfAborted();
        }
        this.nextAt = this.now() + this.intervalMs;
        return this.now() - started;
      });
    this.tail = run.then(
      () => {},
      () => {},
    );
    // Release queue capacity at once even when an older send is still
    // sleeping. The cancelled task skips its slot when it reaches the head.
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason);
    });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await (signal ? Promise.race([run, cancelled]) : run);
    } finally {
      signal?.removeEventListener("abort", abort);
      this.pending--;
    }
  }
}
const providers = new Map<string, ProviderScheduler>();
/** Tests only: forget provider spacing between isolated scenarios. */
export function resetProviderSchedulers() {
  providers.clear();
}
export function jitoScheduler(url: string) {
  const origin = new URL(url).origin;
  let scheduler = providers.get(origin);
  if (!scheduler) {
    scheduler = new ProviderScheduler();
    providers.set(origin, scheduler);
  }
  return scheduler;
}
