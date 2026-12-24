import { SIM_DEFAULT, type SimStrategy } from "./simulator";
import { strategies } from "./strategies";

export const SAVED_STRATEGIES_KEY = "binpilot-community:saved-strategies:v1";
export const SAVED_STRATEGIES_MAX = 20;
const NAME_MAX = 40;

export type SavedExit = Record<string, string | boolean>;
export type SavedStrategy = {
  name: string;
  strategy: SimStrategy;
  exit?: SavedExit;
};

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A strategy read back, or undefined when any part is off. */
function strategyOf(raw: unknown): SimStrategy | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  if (s.side !== "both" && s.side !== "quote" && s.side !== "token")
    return undefined;
  if (!finite(s.below) || !finite(s.above)) return undefined;
  const shape = strategies.find((x) => x === s.shape);
  if (!shape) return undefined;
  const rebalance =
    s.rebalance === "follow" || s.rebalance === "follow-up"
      ? s.rebalance
      : "none";
  return {
    side: s.side,
    below: s.below,
    above: s.above,
    shape,
    rebalance,
    ...(s.triggerPercent === 5 &&
    rebalance === "follow-up" &&
    s.waitMinutes === 0
      ? { triggerPercent: 5 as const }
      : {}),
    waitMinutes: finite(s.waitMinutes)
      ? s.waitMinutes
      : SIM_DEFAULT.waitMinutes,
  };
}

/** What was accepted for one pool only: "confirmo" of a stop loss tighter
 * than that pool's exit cost. The next pool asks again. */
const POOL_ONLY = ["stopBelowCostConfirmed"];
/** Only plain text and on/off fields of a TP/SL draft. */
function exitOf(raw: unknown): SavedExit | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: SavedExit = {};
  for (const [key, value] of Object.entries(raw))
    if (
      (typeof value === "string" || typeof value === "boolean") &&
      !POOL_ONLY.includes(key)
    )
      out[key] = value;
  return Object.keys(out).length ? out : undefined;
}

export function parseSavedStrategies(raw: string | null): SavedStrategy[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: SavedStrategy[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name =
      typeof item.name === "string" ? item.name.trim().slice(0, NAME_MAX) : "";
    const strategy = strategyOf(item.strategy);
    if (!name || !strategy) continue;
    if (out.some((s) => s.name.toLowerCase() === name.toLowerCase())) continue;
    const exit = exitOf(item.exit);
    out.push({ name, strategy, ...(exit ? { exit } : {}) });
    if (out.length === SAVED_STRATEGIES_MAX) break;
  }
  return out;
}

/** Never throws: storage unavailable is "nothing saved". */
export function readSavedStrategies(
  storage: () => Pick<Storage, "getItem">,
): SavedStrategy[] {
  try {
    return parseSavedStrategies(storage().getItem(SAVED_STRATEGIES_KEY));
  } catch {
    return [];
  }
}
export function writeSavedStrategies(
  storage: () => Pick<Storage, "setItem">,
  list: SavedStrategy[],
) {
  try {
    storage().setItem(SAVED_STRATEGIES_KEY, JSON.stringify(list));
  } catch {
    /* A browser without storage keeps nothing. */
  }
}

/** `entry` first; one with the same name (any case) is replaced; the
 * oldest goes past the cap. */
export function withSavedStrategy(
  list: SavedStrategy[],
  entry: SavedStrategy,
): SavedStrategy[] {
  const name = entry.name.trim().slice(0, NAME_MAX);
  if (!name) return list;
  return [
    { ...entry, name },
    ...list.filter((s) => s.name.toLowerCase() !== name.toLowerCase()),
  ].slice(0, SAVED_STRATEGIES_MAX);
}
export const withoutSavedStrategy = (list: SavedStrategy[], name: string) =>
  list.filter((s) => s.name !== name);
