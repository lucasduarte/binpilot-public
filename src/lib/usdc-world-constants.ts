/** Pure constants of the dollar world's settings (no I/O): usdc-flag.ts
 * re-exports them, and the panel's settings component imports them from here
 * so the client bundle never pulls node:fs. */
export type UsdcStrategy = "accumulate" | "autogrid";

export const DEFAULT_USDC_STRATEGIES: readonly UsdcStrategy[] = ["autogrid"];

/** The strategies the dollar world releases, whatever the saved list says
 * (any saved list, "accumulate" or "autogrid" or both, releases the Auto
 * Grid). Pure; nothing is written back to the file. */
export const usdcStrategiesOf = (
  _saved?: readonly UsdcStrategy[],
): UsdcStrategy[] => [...DEFAULT_USDC_STRATEGIES];

/** The dollar world's setting as the panel reads it (GET `usdc-world`):
 * the effective state (`usdcWorldState()`), whether the environment switch is
 * on and what the owner saved. */
export interface UsdcWorldView {
  enabled: boolean;
  grid: boolean;
  exits: boolean;
  /** Phase 3: selling the pool's token into USDC (needs world and grid). */
  sell: boolean;
  /** Optional owner-chosen safety net, in US$: largest single opening.
   * Absent = no limit (the default). */
  maxOpenUsd?: number;
  /** Optional safety net, in US$: largest sum of open dollar-world
   * positions. Absent = no limit. */
  maxTotalUsd?: number;
  /** Optional safety net, in US$: largest purchase of the local buy-token
   * command. Absent = no limit. */
  maxBuyUsd?: number;
  strategies: UsdcStrategy[];
  /** BINPILOT_USDC_WORLD=on: the world is on whatever is saved. */
  envOn: boolean;
  saved?: {
    enabled?: boolean;
    gridEnabled?: boolean;
    exitsEnabled?: boolean;
    sellEnabled?: boolean;
    maxOpenUsd?: number;
    maxTotalUsd?: number;
    maxBuyUsd?: number;
    strategies?: UsdcStrategy[];
  };
}

/** What POST `usdc-world` takes (every key optional; the route merges it
 * into the saved file). A cap of 0 removes it (= no limit). */
export interface UsdcWorldSave {
  enabled?: boolean;
  gridEnabled?: boolean;
  sellEnabled?: boolean;
  maxOpenUsd?: number;
  maxTotalUsd?: number;
  maxBuyUsd?: number;
  strategies?: UsdcStrategy[];
}
