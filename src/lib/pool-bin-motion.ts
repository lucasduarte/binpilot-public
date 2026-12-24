import type { Connection } from "@solana/web3.js";

// Only the active bin of an already-read pool. Never share observations
// across RPC connections, persist them, or use them to authorize a trade.
const WINDOW_MS = 10_000;
export const MOTION_SLOTS = 30;
const MAX_POOLS = 256;
type Observation = { slot: number; activeId: number; at: number };
type History = { binStep: number; points: Observation[] };
const pools = new WeakMap<Connection, Map<string, History>>();

export function observePoolBins(
  connection: Connection,
  address: string,
  pair: { activeId: number; binStep: number },
  slot: number | undefined,
) {
  if (
    !address ||
    !slot ||
    !Number.isSafeInteger(slot) ||
    slot <= 0 ||
    !Number.isSafeInteger(pair.activeId) ||
    Math.abs(pair.activeId) > 2_147_483_647 ||
    !Number.isSafeInteger(pair.binStep) ||
    pair.binStep < 1 ||
    pair.binStep > 10_000
  )
    return;
  let map = pools.get(connection);
  if (!map) {
    map = new Map();
    pools.set(connection, map);
  }
  const old = map.get(address);
  const last = old?.points.at(-1);
  if (last && slot <= last.slot) {
    // Replays never renew freshness. A contradictory reading in the same
    // slot invalidates the signal until two newer observations agree.
    if (
      slot === last.slot &&
      (pair.activeId !== last.activeId || pair.binStep !== old?.binStep)
    )
      map.set(address, { binStep: 0, points: [last] });
    return;
  }
  const at = Date.now();
  const points =
    old?.binStep === pair.binStep
      ? old.points.filter(
          (p) =>
            at >= p.at &&
            at - p.at <= WINDOW_MS &&
            slot - p.slot <= MOTION_SLOTS,
        )
      : [];
  points.push({ slot, activeId: pair.activeId, at });
  map.delete(address);
  map.set(address, { binStep: pair.binStep, points });
  if (map.size > MAX_POOLS) map.delete(map.keys().next().value!);
}

/** Target markup on an observed market price only. Conservative linear
 * displacement in basis points, with a two-bin minimum to ignore jitter.
 * The simulator's bank must include both observations. */
export function poolBinPriorityPct(
  connection: Connection,
  address: string,
  simulationSlot: number,
  binStep: unknown,
) {
  const history = pools.get(connection)?.get(address);
  if (
    !history ||
    !history.binStep ||
    history.binStep !== binStep ||
    !Number.isSafeInteger(simulationSlot)
  )
    return 0;
  const latest = history.points.at(-1)!;
  const now = Date.now();
  if (simulationSlot < latest.slot || now < latest.at) return 0;
  const first = history.points.find(
    (p) => simulationSlot - p.slot <= MOTION_SLOTS && now - p.at <= WINDOW_MS,
  );
  if (!first || latest.slot === first.slot) return 0;
  const bins = Math.abs(latest.activeId - first.activeId);
  const bps = bins * history.binStep;
  if (bins >= 4 && bps >= 100) return 25;
  if (bins >= 2 && bps >= 50) return 12.5;
  return 0;
}
