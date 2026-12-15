/** In-process requests for an immediate closed-position check of automation
 * rules (a monitor saw the account missing, a terminal close completed, or the
 * Meteora closed history listed the position). Only a request: the check
 * itself still requires on-chain proof before ending any rule. */
type Request = { positions: Set<string>; history: Set<string>; at: number };
const runtime = globalThis as unknown as {
  binpilotRuleClosureRequests?: Map<string, Request>;
};
const requests = (runtime.binpilotRuleClosureRequests ||= new Map());

export function requestClosureCheck(
  wallet: string,
  positions: string[] = [],
  options: { historyClosed?: boolean } = {},
) {
  if (!wallet) return;
  const entry: Request = requests.get(wallet) || {
    positions: new Set<string>(),
    history: new Set<string>(),
    at: Date.now(),
  };
  for (const position of positions) {
    entry.positions.add(position);
    if (options.historyClosed) entry.history.add(position);
  }
  requests.set(wallet, entry);
  while (requests.size > 100) requests.delete(requests.keys().next().value!);
}

/** Pending request for `wallet`, removed from the queue. */
export function takeClosureRequest(wallet: string) {
  const entry = requests.get(wallet);
  requests.delete(wallet);
  return entry
    ? {
        positions: [...entry.positions],
        historyClosed: [...entry.history],
      }
    : undefined;
}
