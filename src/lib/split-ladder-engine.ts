import { randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { network, poolInfo, readOwnedPositionAccounts, rpc } from "./meteora";
import { reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import { executeVaultOperation, planVaultOperation } from "./vault-commands";
import { backgroundVaultGrants, engineVaultGrant } from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { appendAudit, get } from "./store";
import { operationNeverSigned } from "./operation-state";
import { notify } from "./notify";
import { readOwner, readPrefs } from "./telegram-store";
import { logSwallowed } from "./diagnostic-log";
import { createSplitLadder } from "./engine-split-ladder";
import { createSplitLadderWatch } from "./split-ladder-watch";
import { createSplitLadderControl } from "./split-ladder-control";
import {
  getSplitLadder,
  listSplitLadders,
  putSplitLadder,
  removeSplitLadder,
  replaceSplitLadder,
} from "./split-ladder-store";
import type { Operation } from "./types";

/** The ladder with the engine's real dependencies: its commands
 * (engine-split-ladder.ts) and its watch (split-ladder-watch.ts). Every
 * operation goes through the vault's own plan and execution
 * (planVaultOperation, executeVaultOperation): the signing policy, the
 * simulation and the recovery are theirs. */

/** The engine is stopping (server-services.ts): nothing new is started. */
const stopping = () =>
  !!(globalThis as unknown as { binpilotServicesStopping?: boolean })
    .binpilotServicesStopping;

const ownerPrefs = async () => {
  const owner = await readOwner();
  return owner ? readPrefs(owner.userId) : undefined;
};
const id = () => randomBytes(8).toString("base64url");
const getOperation = (opId: string, wallet: string) =>
  get<Operation>("operation", opId, wallet);
const cancel = (opId: string, wallet: string) =>
  cancelOperation(opId, wallet, {
    onlyIf: (op) =>
      op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
  });

let commands: ReturnType<typeof createSplitLadder> | undefined;
/** The ladder's commands (create, open a part), one per process: its own
 * guard keeps two of them from running at once. */
export function engineSplitLadder() {
  commands ??= createSplitLadder({
    network,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    vault: engineVaultGrant,
    stopping,
    settings: async () => {
      const prefs = await ownerPrefs();
      return prefs
        ? {
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
            depositMinBins: prefs.depositMinBins,
          }
        : null;
    },
    poolInfo,
    lamports: (wallet) => rpc().getBalance(new PublicKey(wallet), "confirmed"),
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation,
    cancel,
    ladders: {
      get: getSplitLadder,
      put: putSplitLadder,
      replace: (before, patch) => replaceSplitLadder(before, patch),
      remove: removeSplitLadder,
    },
    audit: appendAudit,
    log: (message) => console.log(message),
    id,
  });
  return commands;
}

/** The owner's switches of a ladder (pause, resume, end). */
export const engineSplitLadderControl = () =>
  createSplitLadderControl({
    get: getSplitLadder,
    replace: (before, patch) => replaceSplitLadder(before, patch),
  });

/** Positions read through the owned-position read; a missing account counts
 * only once it is missing twice, at least 5 s apart (a lagging node). */
function strictAlive() {
  const firstMissing = new Map<string, number>();
  return async (wallet: string, positions: string[]) => {
    const out = new Map<string, boolean>();
    if (!positions.length) return out;
    const read = await readOwnedPositionAccounts(wallet, positions, {
      immediate: true,
    });
    const now = Date.now();
    for (const position of positions) {
      if (read.foreign.includes(position)) continue;
      if (!read.missing.includes(position)) {
        firstMissing.delete(position);
        out.set(position, true);
        continue;
      }
      const first = firstMissing.get(position);
      if (first === undefined) firstMissing.set(position, now);
      // 20 s apart (was 5): a node that lags behind a fresh opening must
      // not make the ladder take its only part as closed by hand.
      else if (now - first >= 20_000) out.set(position, false);
    }
    return out;
  };
}

/** One look at every ladder of every wallet whose vault is unlocked. */
export function engineSplitLadderWatch() {
  const watches = new Map<string, ReturnType<typeof createSplitLadderWatch>>();
  const alive = strictAlive();
  const watchFor = (grant: string) => {
    let watch = watches.get(grant);
    if (watch) return watch;
    watch = createSplitLadderWatch({
      now: Date.now,
      stopping,
      paused: automationPaused,
      pool: async (address) => {
        const pool = await poolInfo(address);
        return {
          activeId: Number(pool.activeId),
          binStep: pool.binStep,
          name: pool.name,
        };
      },
      alive,
      getOperation,
      save: (before, patch) => replaceSplitLadder(before, patch),
      planClose: async (input, wallet) =>
        planVaultOperation(input, wallet, grant, `split-ladder-close-${id()}`),
      execute: (op) =>
        executeVaultOperation(op.id, op.wallet, grant, reviewHash(op)),
      cancel: (op) => cancel(op.id, op.wallet),
      openPart: (request, options) =>
        engineSplitLadder().openPart(request, options),
      settings: async () => {
        const prefs = await ownerPrefs();
        return prefs
          ? {
              slippageBps: prefs.slippageBps,
              priorityFeeLamports: prefs.priorityFeeLamports,
            }
          : null;
      },
      notify,
      audit: appendAudit,
      log: (message) => console.log(message),
    });
    watches.set(grant, watch);
    return watch;
  };
  let running = false;
  return {
    async tick() {
      if (running || stopping()) return;
      running = true;
      try {
        // The ladder's commands open with the engine's own vault grant: only
        // its wallet's ladders are watched.
        const engine = engineVaultGrant();
        for (const { wallet, grant } of backgroundVaultGrants()) {
          if (wallet !== engine?.wallet) continue;
          const watch = watchFor(grant);
          for (const rule of await listSplitLadders(wallet)) {
            if (rule.network !== network || rule.state === "ended") continue;
            try {
              await watch.tick(rule);
            } catch (error) {
              logSwallowed("split-ladder-engine:tick", error);
            }
          }
        }
      } finally {
        running = false;
      }
    },
  };
}
