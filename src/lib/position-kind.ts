/** A position's TYPE for the panel tabs ("SOL · Auto Grid", "SOL · Auto Grid
 * dual", ..., "Manuais"). It comes from the same rules that put the
 * "🧩 Auto Grid" / "🧩 Auto Grid dual" badges on its row: a grid follower
 * (`rule.grid`) or an Auto Grid dual rule, neither ended. Pure: the panel
 * passes the rules it already has, no network. */

export type PositionKind = "auto-grid" | "dual" | "manual";
/** A type TAB: a position's type, or "Todas" (every position of both
 * worlds, owner 08/12). */
export type PanelKind = PositionKind | "all";

/** Per-browser choice of the type tab (the world has its own key). */
export const POSITION_KIND_KEY = "binpilot-community:position-kind";
export function parsePositionKind(value: unknown): PanelKind | undefined {
  return value === "auto-grid" ||
    value === "dual" ||
    value === "manual" ||
    value === "all"
    ? value
    : undefined;
}
export function readPositionKind(
  storage?: Pick<Storage, "getItem">,
): PanelKind | undefined {
  try {
    return parsePositionKind(
      (storage ?? localStorage).getItem(POSITION_KIND_KEY),
    );
  } catch {
    return undefined;
  }
}
export function savePositionKind(
  kind: PanelKind,
  storage?: Pick<Storage, "setItem">,
): boolean {
  try {
    (storage ?? localStorage).setItem(POSITION_KIND_KEY, kind);
    return true;
  } catch {
    return false;
  }
}

type Rule = { position: string; endedAt?: string };
export type KindOf = (address: string) => PositionKind;

/** position address → type. A dual rule wins over a grid follower (the
 * dual has its own engine; both at once should not happen). Ended rules
 * do not count: the position is manual again. */
export function positionKinds(
  followers: readonly (Rule & { grid?: unknown })[],
  dualRules: readonly Rule[],
): KindOf {
  const grid = new Set(
    followers.filter((r) => !!r.grid && !r.endedAt).map((r) => r.position),
  );
  const dual = new Set(
    dualRules.filter((r) => !r.endedAt).map((r) => r.position),
  );
  return (address) =>
    dual.has(address) ? "dual" : grid.has(address) ? "auto-grid" : "manual";
}

/** Everything is manual (no rules read): the default of the pure helpers. */
export const allManual: KindOf = () => "manual";
