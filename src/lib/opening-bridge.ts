import type { OpeningRangeMode } from "./headroom";
import { SIM_DEFAULT, type SimRebalance, type SimStrategy } from "./simulator";
import { strategies } from "./strategies";
import type { Strategy } from "./types";

/** The bridge between the Nova posição wizard and the Simulador.
 * The wizard keeps its range in the POOL's
 * terms (Y per X: "bid" is only Y below the price, "ask" only X above); the
 * Simulador keeps it in the owner's terms (the token's price in SOL or US$:
 * "quote" below, "token" above). They differ only in a SOL-TOKEN pool, where
 * the token is Y and its price is 1 / the pool price: a fall of b% of the
 * token is a rise of 1/(1−b) − 1 of the pool price. Pure; it only fills
 * fields: the review and the send stay as they are. */

export type OpeningFields = {
  rangeMode: OpeningRangeMode;
  /** Percent below / above the pool price (the wizard's limits: 90, 500). */
  lower: number;
  upper: number;
  strategy: Strategy;
  followRange: boolean;
};

const WIZARD_LOWER_MAX = 90;
const WIZARD_UPPER_MAX = 500;
const round = (n: number) => Math.round(n * 100) / 100;
/** A fall of `pct`% on one side is a rise of this % on the other. */
const riseOf = (pct: number) => round((1 / (1 - pct / 100) - 1) * 100);
/** A rise of `pct`% on one side is a fall of this % on the other. */
const fallOf = (pct: number) => round((1 - 1 / (1 + pct / 100)) * 100);

/** The Simulador's strategy as the wizard's fields, with what could not be
 * carried over (in Portuguese, for the notice). */
export function openingOfSim(
  chosen: SimStrategy,
  inverted: boolean,
  canFollow = false,
): { fields: OpeningFields; notes: string[] } {
  const notes: string[] = [];
  const rangeMode =
    chosen.side === "both"
      ? "both"
      : (chosen.side === "quote") !== inverted
        ? "bid"
        : "ask";
  let lower = inverted ? fallOf(chosen.above) : chosen.below;
  let upper = inverted ? riseOf(chosen.below) : chosen.above;
  if (lower > WIZARD_LOWER_MAX) {
    lower = WIZARD_LOWER_MAX;
    notes.push(`a faixa abaixo ficou no máximo de ${WIZARD_LOWER_MAX}%`);
  }
  if (upper > WIZARD_UPPER_MAX) {
    upper = WIZARD_UPPER_MAX;
    notes.push(`a faixa acima ficou no máximo de ${WIZARD_UPPER_MAX}%`);
  }
  const eligible = rangeMode === "bid" && !inverted && canFollow;
  const followRange =
    chosen.rebalance === "follow-up" &&
    chosen.triggerPercent === 5 &&
    chosen.waitMinutes === 0 &&
    eligible;
  if (chosen.rebalance !== "none" && !followRange)
    notes.push(
      chosen.triggerPercent === 5 && !eligible
        ? "acompanhar requer cofre e somente SOL abaixo em TOKEN/SOL. Ficou desligado"
        : "rebalanceamento por tempo ou nos dois sentidos é exclusivo da simulação. Acompanhar ficou desligado",
    );
  return {
    fields: {
      rangeMode,
      lower: Math.max(0, lower),
      upper: Math.max(0, upper),
      strategy: chosen.shape,
      followRange,
    },
    notes,
  };
}

export function simOfOpening(
  fields: OpeningFields,
  inverted: boolean,
  followApplies: boolean,
): SimStrategy {
  const follows =
    followApplies &&
    fields.followRange &&
    !inverted &&
    fields.rangeMode === "bid";
  const side =
    // One token alone with bins on both sides ("room"): the Simulador has no
    // such opening, so the wizard offers neither its link nor the saved
    // strategies there; the range itself is two-sided.
    fields.rangeMode === "both" || fields.rangeMode === "room"
      ? "both"
      : (fields.rangeMode === "bid") !== inverted
        ? "quote"
        : "token";
  return {
    side,
    below: inverted ? fallOf(fields.upper) : fields.lower,
    above: inverted ? riseOf(fields.lower) : fields.upper,
    shape: fields.strategy,
    rebalance: follows ? "follow-up" : "none",
    waitMinutes: follows ? 0 : SIM_DEFAULT.waitMinutes,
    ...(follows ? { triggerPercent: 5 as const } : {}),
  };
}

/** The Simulador's page for this pool and strategy, run on arrival. */
export function simulatorHref(address: string, chosen: SimStrategy) {
  const args = new URLSearchParams({
    pool: address,
    side: chosen.side,
    below: String(chosen.below),
    above: String(chosen.above),
    shape: chosen.shape,
    rebalance: chosen.rebalance,
    wait: String(chosen.waitMinutes),
    ...(chosen.triggerPercent === 5 ? { trigger: "5" } : {}),
    run: "1",
  });
  return `/simulador?${args}`;
}

const SIDES = ["both", "quote", "token"] as const;
const REBALANCES: SimRebalance[] = ["none", "follow", "follow-up"];
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const percent = (raw: string | null, max: number) => {
  if (raw === null || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
};

/** A Simulador link's pool and strategy (simulatorHref), each part checked:
 * what is missing or wrong falls back to the page's defaults. */
export function parseSimulatorLink(search: string): {
  address?: string;
  strategy?: SimStrategy;
  run: boolean;
} {
  const args = new URLSearchParams(search);
  const pool = args.get("pool") ?? "";
  const address = ADDRESS.test(pool) ? pool : undefined;
  const side = SIDES.find((s) => s === args.get("side"));
  if (!side) return { address, run: false };
  const shape = strategies.find((s) => s === args.get("shape"));
  const rebalance = REBALANCES.find((r) => r === args.get("rebalance"));
  const wait = percent(args.get("wait"), 240);
  const strategy: SimStrategy = {
    side,
    below: percent(args.get("below"), 100) ?? SIM_DEFAULT.below,
    above: percent(args.get("above"), 10_000) ?? SIM_DEFAULT.above,
    shape: shape ?? SIM_DEFAULT.shape,
    rebalance: rebalance ?? "none",
    waitMinutes: wait ?? SIM_DEFAULT.waitMinutes,
    ...(args.get("trigger") === "5" && wait === 0 && rebalance === "follow-up"
      ? { triggerPercent: 5 as const }
      : {}),
  };
  return { address, strategy, run: !!address && args.get("run") === "1" };
}
