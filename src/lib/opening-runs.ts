/** Executions of each operation running in this process (vault-commands.ts
 * counts them): the follower armed before an opening's send is removed only
 * when no execution of it is still under way (one may be signing it right
 * now). On globalThis, like the recovery jobs: a module reloaded in the same
 * process sees the same executions. A leaf module, so that the follower can
 * read it without importing the command layer. */
const runs = ((
  globalThis as unknown as { binpilotOpeningRuns?: Map<string, number> }
).binpilotOpeningRuns ??= new Map<string, number>());

export function openingRunStarted(id: string) {
  runs.set(id, (runs.get(id) ?? 0) + 1);
}
/** How many executions of it are still running here. */
export function openingRunEnded(id: string) {
  const left = (runs.get(id) ?? 1) - 1;
  if (left > 0) runs.set(id, left);
  else runs.delete(id);
  return Math.max(0, left);
}
export const openingRunning = (id: string) => (runs.get(id) ?? 0) > 0;
