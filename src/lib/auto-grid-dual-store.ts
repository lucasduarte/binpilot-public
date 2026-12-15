import { get, list, put, remove, replace } from "./store";
import {
  normalizeDualLastUsed,
  type DualLastUsed,
} from "./auto-grid-dual-last-used";
import type { AutoGridDualRule } from "./auto-grid-dual-policy";

/** Where the Auto Grid dual keeps its state: its OWN record kinds in the
 * store the rest of the app uses (nothing of the Auto Grid's "range-follow"
 * collection is read or written here). */
export const DUAL_RULE_KIND = "auto-grid-dual";
export const DUAL_LAST_USED_KIND = "auto-grid-dual-last";

export const listDualRules = (wallet?: string) =>
  list<AutoGridDualRule>(DUAL_RULE_KIND, wallet);
export const getDualRule = (wallet: string, id: string) =>
  get<AutoGridDualRule>(DUAL_RULE_KIND, id, wallet);
export const putDualRule = (rule: AutoGridDualRule) =>
  put(DUAL_RULE_KIND, rule.id, rule.wallet, rule);
/** Compare-and-swap: the new rule replaces `before` only if it is still the
 * stored one; the new rule is returned, or null when somebody changed it. */
export async function replaceDualRule(
  before: AutoGridDualRule,
  patch: Partial<AutoGridDualRule>,
  at = new Date().toISOString(),
): Promise<AutoGridDualRule | null> {
  // The mark of the opening is fixed once written: whatever a patch says.
  const opened =
    before.openedBin !== undefined
      ? {
          openedBin: before.openedBin,
          openedPrice: before.openedPrice,
          openedAt: before.openedAt,
        }
      : {};
  const after: AutoGridDualRule = {
    ...before,
    ...patch,
    ...opened,
    updatedAt: at,
  };
  return (await replace(
    DUAL_RULE_KIND,
    before.id,
    before.wallet,
    before,
    after,
  ))
    ? after
    : null;
}
export const removeDualRule = (rule: Pick<AutoGridDualRule, "id">) =>
  remove(DUAL_RULE_KIND, rule.id);

const lastUsedId = (wallet: string, world: "SOL" | "USDC") =>
  `${wallet}:${world}`;
export async function readDualLastUsed(
  wallet: string,
  world: "SOL" | "USDC",
): Promise<DualLastUsed | undefined> {
  return normalizeDualLastUsed(
    await get<unknown>(DUAL_LAST_USED_KIND, lastUsedId(wallet, world), wallet),
  );
}
export const saveDualLastUsed = (
  wallet: string,
  world: "SOL" | "USDC",
  value: DualLastUsed,
) => put(DUAL_LAST_USED_KIND, lastUsedId(wallet, world), wallet, value);

/** The wait of "mover ao sair por cima" in the stored "último usado" of one
 * world, as the next opening would read it (a record without the field has the
 * default's); undefined when there is no record. */
export async function dualLastUsedRebuildMinutes(
  wallet: string,
  world: "SOL" | "USDC",
) {
  return (await readDualLastUsed(wallet, world))?.settings.rebuildAboveMinutes;
}
/** The engine command `auto-grid-rebuild-minutes`: sets ONLY
 * `settings.rebuildAboveMinutes` in the stored record, by compare-and-swap,
 * leaving every other key (amounts, pool, percents, shape, directions,
 * `updatedAt`) exactly as it is. A world without a record, or already at the
 * value, is not written. Returns `{ before, after }` or undefined. */
export async function setDualLastUsedRebuildMinutes(
  wallet: string,
  world: "SOL" | "USDC",
  minutes: number,
): Promise<{ before: number; after: number } | undefined> {
  const raw = await get<Record<string, unknown>>(
    DUAL_LAST_USED_KIND,
    lastUsedId(wallet, world),
    wallet,
  );
  const normalized = normalizeDualLastUsed(raw);
  if (!raw || !normalized) return undefined;
  const before = normalized.settings.rebuildAboveMinutes;
  if (before === minutes) return { before, after: before };
  const settings =
    raw.settings && typeof raw.settings === "object" ? raw.settings : {};
  const after = {
    ...raw,
    settings: { ...settings, rebuildAboveMinutes: minutes },
  };
  if (
    !(await replace(
      DUAL_LAST_USED_KIND,
      lastUsedId(wallet, world),
      wallet,
      raw,
      after,
    ))
  )
    throw new Error("O último usado mudou enquanto isto era feito.");
  return { before, after: minutes };
}
