import { randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { network, portfolio, readKnownPositions, rpc } from "./meteora";
import { reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import { executeVaultOperation, planVaultOperation } from "./vault-commands";
import { engineVaultGrant } from "./server-wallet";
import { appendAudit, get, list } from "./store";
import { operationNeverSigned } from "./operation-state";
import { readOwner, readPrefs } from "./telegram-store";
import { listSplitLadders } from "./split-ladder-store";
import { createNextFloor } from "./engine-next-floor";
import { listDualRules } from "./auto-grid-dual-store";
import type { Operation, RangeFollowRule } from "./types";

/** "Próximo andar" (engine-next-floor.ts) with the engine's real
 * dependencies: the opening goes through the vault's own plan and execution
 * (planVaultOperation, executeVaultOperation), like the ladder's parts. */

const stopping = () =>
  !!(globalThis as unknown as { binpilotServicesStopping?: boolean })
    .binpilotServicesStopping;

let commands: ReturnType<typeof createNextFloor> | undefined;
/** One per process: its own guard keeps two openings of the same floor
 * from running at once. */
export function engineNextFloor() {
  commands ??= createNextFloor({
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    stopping,
    vault: engineVaultGrant,
    settings: async () => {
      const owner = await readOwner();
      const prefs = owner ? await readPrefs(owner.userId) : undefined;
      return prefs
        ? {
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
            depositMinBins: prefs.depositMinBins,
          }
        : null;
    },
    position: async (wallet, address) => {
      const read = await readKnownPositions(wallet, [address], { pnl: false });
      return read.positions.find((p) => p.address === address) ?? null;
    },
    poolPositions: async (wallet, pool) =>
      (await portfolio(wallet, false, { maxAgeMs: 15_000 })).positions
        .filter((p) => p.pool.address === pool)
        .map((p) => ({
          address: p.address,
          minBin: p.minBin,
          maxBin: p.maxBin,
        })),
    ladderPart: async (wallet, address) =>
      (await listSplitLadders(wallet)).some(
        (rule) =>
          rule.network === network &&
          rule.state !== "ended" &&
          rule.parts.some((part) => part.position === address),
      ),
    operations: (wallet) => list<Operation>("operation", wallet),
    automation: async (wallet, address) => {
      const live = (rule: { network?: string; endedAt?: string }) =>
        (!rule.network || rule.network === network) && !rule.endedAt;
      const [followers, duals] = await Promise.all([
        list<RangeFollowRule>("range-follow", wallet),
        listDualRules(wallet),
      ]);
      if (
        duals.some(
          (rule) =>
            live(rule) && rule.state !== "ended" && rule.position === address,
        )
      )
        return "dual";
      if (
        followers.some(
          (rule) => live(rule) && !!rule.grid && rule.position === address,
        )
      )
        return "autoGrid";
      return null;
    },
    lamports: (wallet) => rpc().getBalance(new PublicKey(wallet), "confirmed"),
    plan: planVaultOperation,
    reviewHash,
    execute: executeVaultOperation,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    cancel: (id, wallet) =>
      cancelOperation(id, wallet, {
        onlyIf: (op) =>
          op.status === "review" && !op.cancelledAt && operationNeverSigned(op),
      }),
    audit: appendAudit,
    log: (message) => console.log(message),
    id: () => randomBytes(8).toString("base64url"),
  });
  return commands;
}
