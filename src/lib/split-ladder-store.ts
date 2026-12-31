import { get, list, put, remove, replace } from "./store";
import type { SplitLadderRule } from "./split-ladder-policy";
import { splitLadderRestoredPatch } from "./split-ladder-control";

/** Where the ladders live: their OWN record kind in the app's store. */
export const SPLIT_LADDER_KIND = "split-ladder";

export const listSplitLadders = (wallet?: string) =>
  list<SplitLadderRule>(SPLIT_LADDER_KIND, wallet);
export const getSplitLadder = (wallet: string, id: string) =>
  get<SplitLadderRule>(SPLIT_LADDER_KIND, id, wallet);
export const putSplitLadder = (rule: SplitLadderRule) =>
  put(SPLIT_LADDER_KIND, rule.id, rule.wallet, rule);
export const removeSplitLadder = (rule: Pick<SplitLadderRule, "id">) =>
  remove(SPLIT_LADDER_KIND, rule.id);

export const SPLIT_LADDER_OWNS_POSITION =
  "Esta posição é uma parte de uma escada: ela não recebe outra automação, reshape nem aporte. Use o card da escada (🪜).";
/** Refuses (pt-BR) when `position` is a part of a ladder still running:
 * another automation, a reshape or more capital would break the ladder's one
 * shape. Closing and collecting stay allowed. */
export async function assertNotSplitLadderPart(
  wallet: string,
  position: string | undefined,
) {
  if (!position) return;
  const ladders = await listSplitLadders(wallet);
  if (
    ladders.some(
      (rule) =>
        rule.state !== "ended" &&
        rule.parts.some((part) => part.position === position),
    )
  )
    throw new Error(SPLIT_LADDER_OWNS_POSITION);
}

/** Compare-and-swap: the new ladder replaces `before` only if it is still the
 * stored one; the new ladder is returned, or null when somebody changed it. */
export async function replaceSplitLadder(
  before: SplitLadderRule,
  patch: Partial<SplitLadderRule>,
  at = new Date().toISOString(),
): Promise<SplitLadderRule | null> {
  const after: SplitLadderRule = {
    ...before,
    ...patch,
    id: before.id,
    wallet: before.wallet,
    pool: before.pool,
    updatedAt: at,
  };
  return (await replace(
    SPLIT_LADDER_KIND,
    before.id,
    before.wallet,
    before,
    after,
  ))
    ? after
    : null;
}

/** Every ladder of the wallet that came in records restored from a copy,
 * paused (splitLadderRestoredPatch). Returns how many are still on: one
 * the watch kept changing, or whose write failed. */
export async function pauseRestoredLadders(
  wallet: string,
  io: {
    list: (wallet: string) => Promise<SplitLadderRule[]>;
    get: (wallet: string, id: string) => Promise<SplitLadderRule | null>;
    replace: (
      before: SplitLadderRule,
      patch: Partial<SplitLadderRule>,
    ) => Promise<SplitLadderRule | null>;
  } = {
    list: listSplitLadders,
    get: getSplitLadder,
    replace: replaceSplitLadder,
  },
) {
  let left = 0;
  for (const listed of await io.list(wallet)) {
    let rule: SplitLadderRule | null = listed;
    let settled = false;
    for (let attempt = 0; attempt < 3 && rule && !settled; attempt++) {
      const patch = splitLadderRestoredPatch(rule);
      if (!patch || (await io.replace(rule, patch))) settled = true;
      else rule = await io.get(wallet, rule.id);
    }
    // Gone meanwhile (removed): nothing of it acts.
    if (rule && !settled) left++;
  }
  return left;
}
