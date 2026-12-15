// Provider limits apply across operations, not independently to each retry.
export class ProviderScheduler {
  private tail = Promise.resolve();
  private nextAt = 0;
  private pending = 0;
  constructor(
    private readonly intervalMs = 1050,
    private readonly now = () => Date.now(),
    private readonly wait = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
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
  async acquire() {
    if (this.pending >= 32)
      throw new Error(
        "Fila do provedor cheia. Aguardando capacidade antes de reenviar.",
      );
    this.pending++;
    const started = this.now();
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        while (this.nextAt > this.now())
          await this.wait(this.nextAt - this.now());
        this.nextAt = this.now() + this.intervalMs;
        return this.now() - started;
      });
    this.tail = run.then(
      () => {},
      () => {},
    );
    try {
      return await run;
    } finally {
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
