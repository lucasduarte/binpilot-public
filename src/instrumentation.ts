export async function register() {
  // Which process this is, and every unhandled failure it meets, in the
  // data/logs trails (the listeners only log: Next.js keeps its own policy).
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    try {
      const { installProcessLogging } = await import("./lib/process-log");
      installProcessLogging("panel", {
        mode: process.env.NODE_ENV,
        embeddedEngine: process.env.BINPILOT_EMBEDDED_ENGINE === "1",
      });
    } catch {
      /* logging never keeps the panel from starting */
    }
  }
  // Next.js never runs automations or signs: that is the engine's job
  // (npm run engine / Windows task). Development fallback only when
  // explicitly enabled, and still under the engine's single-instance lease.
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.BINPILOT_EMBEDDED_ENGINE === "1"
  ) {
    const { startEmbeddedEngine } = await import("./lib/engine-runtime");
    // Not awaited: register() must finish before Next serves requests, and
    // the engine start (lease, auto-unlock) must not delay it.
    void startEmbeddedEngine();
  }
}
