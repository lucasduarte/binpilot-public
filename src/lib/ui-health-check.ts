
/** HTTP status of a GET on the panel, or null when nothing answered. */
export type UiProbe = (path: string) => Promise<number | null>;

export type UiHealth =
  /** The pages and the API answer. */
  | "healthy"
  /** `/` answers but a page or the API is a 404: restart the panel. */
  | "broken"
  /** No clear answer (no reply, a 5xx, the deadline): leave it alone. */
  | "unknown"
  /** The panel being checked is gone (restarted or stopping). */
  | "stale";

/** A page and the API, both outside `/`: each was a 404 in the broken state. */
export const UI_HEALTH_PATHS = ["/servicos", "/api/terminal/session"] as const;

export async function checkUiHealth(options: {
  probe: UiProbe;
  /** False once the panel this check started for has exited. */
  current: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  /** How long `/` may take to answer: a cold `next dev` compiles first. */
  deadlineMs?: number;
  intervalMs?: number;
}): Promise<UiHealth> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.deadlineMs ?? 5 * 60_000);
  const interval = options.intervalMs ?? 5000;
  let home: number | null = null;
  while (home === null) {
    if (!options.current()) return "stale";
    home = await options.probe("/");
    if (home !== null) break;
    if (now() >= deadline) return "unknown";
    await options.sleep(interval);
  }
  // Only a panel whose home page works is judged: anything else is a
  // different trouble, and a restart is no known cure for it.
  if (home !== 200) return "unknown";
  for (const path of UI_HEALTH_PATHS) {
    if (!options.current()) return "stale";
    const status = await options.probe(path);
    if (status === 404) return options.current() ? "broken" : "stale";
    if (status === null || status >= 500) return "unknown";
  }
  return "healthy";
}

/** One automatic restart per trouble: a panel restarted by the check that
 * comes up broken again is left as it is (and logged), so a lasting fault
 * never turns into a restart loop. A healthy check arms it again. */
export function uiHealthAction(
  health: UiHealth,
  restartedForHealth: boolean,
): { restart: boolean; restartedForHealth: boolean } {
  if (health === "healthy")
    return { restart: false, restartedForHealth: false };
  if (health === "broken" && !restartedForHealth)
    return { restart: true, restartedForHealth: true };
  return { restart: false, restartedForHealth };
}
