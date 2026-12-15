import { DUAL_AUTO_REBALANCE_DEFAULT } from "./auto-grid-dual-auto-rebalance";
import {
  DUAL_DEFAULTS,
  dualDailyBudgetProblem,
  dualSettingsProblem,
  type AutoGridDualSettings,
  type DualShape,
} from "./auto-grid-dual-policy";

/** "Últimos usados" of the Auto Grid dual (pure; its storage is in
 * auto-grid-dual-store.ts): the values of the last opening, kept per wallet
 * and per world (SOL or dollar) to be the default of the next one, the
 * panel's wizard and the bot's review included (parts 2 and 3). It keeps
 * what the owner chose: the amounts of each token (in units of the token),
 * the two percents, the shape, and for each direction whether it was ON and
 * its trigger, the rule out the top and the hysteresis. Nothing here limits
 * a value; an opening is only refused by the pool's own bin limits. */
export type DualLastUsed = {
  /** The pool the amounts were for: the amounts are a default only there. */
  pool?: string;
  /** Units of each token, as typed (a decimal string). */
  amountX?: string;
  amountY?: string;
  settings: AutoGridDualSettings;
  /** The rule's daily budget in SOL (absent: the default). */
  dailyBudgetSol?: string;
  updatedAt: string;
};

const AMOUNT = /^\d+(\.\d+)?$/;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** The settings from any stored or requested value, each key checked; a field
 * that is missing takes the default's (a stored record from before a field
 * existed). `undefined` when something present is not usable. */
export function normalizeDualSettings(
  raw: unknown,
): AutoGridDualSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (v: unknown, fallback: number) =>
    v === undefined ? fallback : typeof v === "number" ? v : Number.NaN;
  const direction = (v: unknown, fallback: AutoGridDualSettings["up"]) => {
    if (v === undefined) return fallback;
    if (!isRecord(v) || typeof v.follow !== "boolean") return undefined;
    return {
      follow: v.follow,
      triggerPercent: num(v.triggerPercent, fallback.triggerPercent),
    };
  };
  const up = direction(raw.up, DUAL_DEFAULTS.up);
  const down = direction(raw.down, DUAL_DEFAULTS.down);
  if (!up || !down) return undefined;
  let shape: DualShape = DUAL_DEFAULTS.shape;
  if (raw.shape !== undefined) {
    if (!isRecord(raw.shape)) return undefined;
    const kind = raw.shape.kind;
    if (kind === "mix")
      shape = {
        kind,
        bidaskPercent:
          typeof raw.shape.bidaskPercent === "number"
            ? raw.shape.bidaskPercent
            : 50,
      };
    else if (kind === "bidask" || kind === "curve" || kind === "spot")
      shape = { kind };
    else return undefined;
  }
  let autoRebalance: AutoGridDualSettings["autoRebalance"];
  if (raw.autoRebalance !== undefined) {
    const a = raw.autoRebalance;
    if (!isRecord(a) || typeof a.enabled !== "boolean") return undefined;
    autoRebalance = {
      enabled: a.enabled,
      triggerPercent: num(
        a.triggerPercent,
        DUAL_AUTO_REBALANCE_DEFAULT.triggerPercent,
      ),
    };
  }
  const settings: AutoGridDualSettings = {
    abovePercent: num(raw.abovePercent, DUAL_DEFAULTS.abovePercent),
    belowPercent: num(raw.belowPercent, DUAL_DEFAULTS.belowPercent),
    shape,
    up,
    down,
    rebuildAbovePercent: num(
      raw.rebuildAbovePercent,
      DUAL_DEFAULTS.rebuildAbovePercent,
    ),
    rebuildAboveMinutes: num(
      raw.rebuildAboveMinutes,
      DUAL_DEFAULTS.rebuildAboveMinutes,
    ),
    ...(raw.hysteresisBins !== undefined && raw.hysteresisBins !== 0
      ? { hysteresisBins: num(raw.hysteresisBins, 0) }
      : {}),
    ...(autoRebalance ? { autoRebalance } : {}),
  };
  // Every number must be a number; the bounds are the policy's to judge.
  const numbers = [
    settings.abovePercent,
    settings.belowPercent,
    settings.up.triggerPercent,
    settings.down.triggerPercent,
    settings.rebuildAbovePercent,
    settings.rebuildAboveMinutes,
    settings.hysteresisBins ?? 0,
    settings.autoRebalance?.triggerPercent ?? 0,
  ];
  return numbers.every(Number.isFinite) ? settings : undefined;
}

/** A stored record read back: `undefined` when it is not one. */
export function normalizeDualLastUsed(raw: unknown): DualLastUsed | undefined {
  if (!isRecord(raw)) return undefined;
  const settings = normalizeDualSettings(raw.settings);
  if (!settings) return undefined;
  const amount = (v: unknown) =>
    typeof v === "string" && AMOUNT.test(v) && v.length <= 40 ? v : undefined;
  return {
    ...(typeof raw.pool === "string" && raw.pool ? { pool: raw.pool } : {}),
    ...(amount(raw.amountX) ? { amountX: amount(raw.amountX) } : {}),
    ...(amount(raw.amountY) ? { amountY: amount(raw.amountY) } : {}),
    settings,
    ...(raw.dailyBudgetSol !== undefined &&
    !dualDailyBudgetProblem(raw.dailyBudgetSol)
      ? { dailyBudgetSol: raw.dailyBudgetSol as string }
      : {}),
    updatedAt:
      typeof raw.updatedAt === "string"
        ? raw.updatedAt
        : new Date(0).toISOString(),
  };
}

/** What the next opening remembers of this one. */
export function dualLastUsedOf(
  opened: {
    pool: string;
    amountX: string;
    amountY: string;
    settings: AutoGridDualSettings;
    dailyBudgetSol?: string;
  },
  at: string,
): DualLastUsed {
  return {
    pool: opened.pool,
    amountX: opened.amountX,
    amountY: opened.amountY,
    settings: opened.settings,
    ...(opened.dailyBudgetSol !== undefined
      ? { dailyBudgetSol: opened.dailyBudgetSol }
      : {}),
    updatedAt: at,
  };
}

/** The default of the next opening: the last used settings (the factory's
 * where there are none, or they no longer fit this pool's bins), and the
 * amounts only on the very pool they were typed for. */
export function dualDefaultsFrom(
  last: DualLastUsed | undefined,
  pool?: { address: string; binStep: number },
): {
  settings: AutoGridDualSettings;
  amountX?: string;
  amountY?: string;
  dailyBudgetSol?: string;
  fromLast: boolean;
} {
  const settings = last?.settings ?? DUAL_DEFAULTS;
  const fits = !pool || !dualSettingsProblem(settings, pool.binStep);
  const samePool = !!last && !!pool && last.pool === pool.address;
  return {
    settings: fits ? settings : DUAL_DEFAULTS,
    ...(samePool && last?.amountX ? { amountX: last.amountX } : {}),
    ...(samePool && last?.amountY ? { amountY: last.amountY } : {}),
    // The budget is the owner's in any pool.
    ...(last?.dailyBudgetSol ? { dailyBudgetSol: last.dailyBudgetSol } : {}),
    fromLast: !!last && fits,
  };
}
