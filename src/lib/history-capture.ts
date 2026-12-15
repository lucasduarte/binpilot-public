import { AsyncLocalStorage } from "node:async_hooks";
export type HistoryOrigin =
  | "manual_bot"
  | "manual_panel"
  | "stop_loss"
  | "take_profit"
  | "trailing"
  | "out_of_range"
  | "max_age"
  | "fee_decay"
  | "follower"
  | "sweep"
  | "apply_to_open"
  | "other";
type OriginScope = { origin: HistoryOrigin; open: boolean };
const originStorage = new AsyncLocalStorage<OriginScope>();

/** Run `work` as asked by `origin` (a bot update, a panel request, the
 * bot's "apply to open rules"). An automation named on the record itself
 * still wins. */
export function withHistoryOrigin<T>(origin: HistoryOrigin, work: () => T): T {
  const scope: OriginScope = { origin, open: true };
  const close = () => {
    scope.open = false;
  };
  let result: T;
  try {
    result = originStorage.run(scope, work);
  } catch (error) {
    close();
    throw error;
  }
  if (result && typeof (result as { then?: unknown }).then === "function")
    (result as unknown as Promise<unknown>).then(close, close);
  else close();
  return result;
}
/** Run `work` (a monitor's or scheduler's tick) outside any asking scope:
 * what an automation writes is its own. */
export function withoutHistoryOrigin<T>(work: () => T): T {
  return originStorage.exit(work);
}
function currentOrigin() {
  try {
    const scope = originStorage.getStore();
    return scope?.open ? scope.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Who asked for what the code runs right now: "manual_bot", "manual_panel",
 * "apply_to_open"…; undefined for an automation's own tick (the logs call it
 * "engine"). */
export const currentHistoryOrigin = () => currentOrigin();
