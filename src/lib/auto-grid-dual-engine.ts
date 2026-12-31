import { randomBytes } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { network, poolInfo, readOwnedPositionAccounts, rpc } from "./meteora";
import { createOperation } from "./execution";
import { executeStoredOperation, reviewHash } from "./server-execution";
import { cancelOperation } from "./operation-recovery";
import { executeVaultOperation, planVaultOperation } from "./vault-commands";
import {
  assertVaultUnlocked,
  backgroundVaultGrants,
  engineVaultGrant,
} from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { appendAudit, get, operationsForPositions } from "./store";
import { operationEverSigned, operationNeverSigned } from "./operation-state";
import { withRpcExecutionPriority } from "./rpc-scheduler";
import { notify } from "./notify";
import { readOwner, readPrefs } from "./telegram-store";
import { readWalletTokens } from "./wallet-sweep-io";
import { SOL } from "./tokens";
import { quoteOfPool } from "./quote";
import { autoGridDualEnabled } from "./auto-grid-dual-flag";
import { usdcWorldState } from "./usdc-flag";
import {
  DUAL_BUDGET_EXHAUSTED,
  DUAL_PAUSED_BY_PAUSE,
  dualOperationHoldsPosition,
  dualSettledCostLamports,
  dualWorldRefusal,
  tickDualRule,
  type DualDeps,
  type DualRead,
} from "./auto-grid-dual-follower";
import { createDualControl } from "./auto-grid-dual-control";
import { withDualAlerts } from "./auto-grid-dual-alerts";
import { createOpenDual, dualOpenBalances } from "./engine-open-dual";
import {
  getDualRule,
  listDualRules,
  readDualLastUsed,
  removeDualRule,
  replaceDualRule,
  saveDualLastUsed,
} from "./auto-grid-dual-store";
import type { Operation } from "./types";
import type { AutoGridDualRule } from "./auto-grid-dual-policy";
import { logSwallowed, monitorTrail } from "./diagnostic-log";
import { noteMark } from "./operation-log";

/** The engine's real dependencies for the Auto Grid dual: the follower's
 * service (a tick over the rules of the unlocked wallet), the opening command
 * (`POST /engine/control/open-dual`) and the control route
 * (`POST /engine/control/auto-grid-dual`). The shared planner and executor are
 * the ones every operation goes through (createOperation,
 * executeStoredOperation, planVaultOperation, executeVaultOperation): the
 * signing policy, the transfer-hook allowlist, the simulation and the
 * recovery are theirs, not the dual's. */

/** The position as the chain says now, or `missing` once the read proves it
 * is gone (never a transient failure: that throws). */
export async function readDualPosition(
  rule: Pick<AutoGridDualRule, "wallet" | "pool" | "position">,
): Promise<DualRead> {
  const read = await readOwnedPositionAccounts(rule.wallet, [rule.position], {
    immediate: true,
  });
  if (read.foreign.includes(rule.position))
    throw new Error("A posição não pertence ao cofre.");
  const pool = read.groups.get(rule.pool);
  const position = pool?.lbPairPositionsData.find(
    (p) => p.publicKey.toBase58() === rule.position,
  );
  if (!pool || !position) {
    if (read.groups.size)
      throw new Error("A posição não pertence à pool do Auto Grid dual.");
    if (read.missing.includes(rule.position))
      return {
        missing: true,
        activeId: 0,
        binStep: 0,
        minBin: 0,
        maxBin: 0,
        amountX: "0",
        amountY: "0",
      };
    throw new Error(`Position account ${rule.position} not found`);
  }
  const data = position.positionData;
  return {
    missing: false,
    activeId: pool.lbPair.activeId,
    binStep: pool.lbPair.binStep,
    minBin: data.lowerBinId,
    maxBin: data.upperBinId,
    amountX: data.totalXAmount,
    amountY: data.totalYAmount,
  };
}

/** `missing` is only believed when it is proven at a final read elsewhere
 * (the closed-position sweep); a single read that does not find the account
 * could be a lagging node, so the service asks again before ending a rule. */
function strictDeps(d: DualDeps): DualDeps {
  const seen = new Map<string, number>();
  return {
    ...d,
    read: async (rule) => {
      const read = await d.read(rule);
      if (!read.missing) {
        seen.delete(rule.id);
        return read;
      }
      // Twice in a row, at least a few seconds apart, before it counts.
      const first = seen.get(rule.id);
      if (first === undefined || d.now() - first < 5_000) {
        if (first === undefined) seen.set(rule.id, d.now());
        throw new Error(`Position account ${rule.position} not found`);
      }
      return read;
    },
  };
}

/** The engine is stopping (server-services.ts): nothing new is started. */
const stopping = () =>
  !!(globalThis as unknown as { binpilotServicesStopping?: boolean })
    .binpilotServicesStopping;

export function dualDeps(overrides: Partial<DualDeps> = {}): DualDeps {
  const deps: DualDeps = {
    now: Date.now,
    enabled: () => autoGridDualEnabled(),
    paused: automationPaused,
    worldRefusal: (rule) => dualWorldRefusal(rule, usdcWorldState().enabled),
    stopping,
    unlocked: (wallet, grant) => {
      try {
        assertVaultUnlocked(grant, wallet);
        return true;
      } catch {
        return false;
      }
    },
    read: readDualPosition,
    getOperation: (id, wallet) => get<Operation>("operation", id, wallet),
    busy: async (rule) =>
      (await operationsForPositions(rule.wallet, [rule.position])).some((op) =>
        dualOperationHoldsPosition(op, rule),
      ),
    create: (input, wallet) =>
      withRpcExecutionPriority(() => createOperation(input, wallet)),
    execute: (op, grant) =>
      withRpcExecutionPriority(() =>
        executeStoredOperation(op.id, op.wallet, grant, reviewHash(op)),
      ),
    cancel: async (op) => {
      await cancelOperation(op.id, op.wallet, {
        onlyIf: (current) =>
          current.status === "review" &&
          !current.cancelledAt &&
          operationNeverSigned(current),
      });
    },
    save: (before, patch) => replaceDualRule(before, patch),
    remove: async (rule) => {
      await removeDualRule(rule);
    },
    notify,
    settledCost: dualSettledCostLamports,
    lastOperation: async (rule) =>
      (await operationsForPositions(rule.wallet, [rule.position]))
        .filter((op) => {
          const dual = op.input.autoGridDual;
          // A plan never signed (cancelled before the send) would hide the
          // half behind it.
          return (
            op.network === rule.network &&
            !!dual &&
            dual.kind !== "open" &&
            dual.ruleId === rule.id &&
            operationEverSigned(op)
          );
        })
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0],
    // The follower's own decisions, in the monitors' trail (the Auto Grid's
    // "follow-monitor" lines), its audit entries and its operation marks.
    trace: (message, data) => {
      try {
        monitorTrail().record("auto-grid-dual", { step: message, ...data });
      } catch {
        /* diagnostics never break the follower */
      }
    },
    audit: (entry) => appendAudit(entry),
    mark: (mark, fields, op) => noteMark(mark, fields, op),
    // The opening of the position, oldest first, to recover the fixed mark of
    // the opening on a rule that was opened before it existed.
    openingOf: async (rule) =>
      (await operationsForPositions(rule.wallet, [rule.position]))
        .filter(
          (op) =>
            op.network === rule.network &&
            op.input.action === "open" &&
            op.input.autoGridDual?.kind === "open" &&
            op.input.position === rule.position &&
            (op.status === "completed" ||
              op.steps.some((step) => step.status === "confirmed")),
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0],
    ...overrides,
  };
  // The follower's notices said as short phone lines (auto-grid-dual-alerts.ts).
  return withDualAlerts(deps);
}

/** One look at every rule of every wallet whose vault is unlocked. Switched
 * off, only the rules left moving are looked at, in the operations store
 * alone (tickDualRule): nothing is read from the chain, built or signed. */
export function engineAutoGridDual(overrides: Partial<DualDeps> = {}) {
  const deps = strictDeps(dualDeps(overrides));
  let running = false;
  return {
    async tick() {
      if (running) return;
      const on = deps.enabled();
      running = true;
      try {
        for (const { wallet, grant } of backgroundVaultGrants()) {
          for (const rule of await listDualRules(wallet)) {
            if (rule.network !== network || rule.endedAt) continue;
            if (!on && rule.state !== "moving") continue;
            try {
              await tickDualRule(rule, grant, deps);
            } catch (error) {
              logSwallowed("auto-grid-dual-engine:engineAutoGridDual", error);
            }
          }
        }
      } finally {
        running = false;
      }
    },
  };
}

const ownerPrefs = async () => {
  const owner = await readOwner();
  return owner ? readPrefs(owner.userId) : undefined;
};

/** `POST /engine/control/open-dual` with the engine's real dependencies. */
export function engineOpenDual() {
  return createOpenDual({
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    vault: engineVaultGrant,
    paused: automationPaused,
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
    poolWarnings: async (address) =>
      (await import("./pool-warnings")).poolWarnings(address),
    solPrice: async () => {
      const price = (
        await (await import("./jupiter-prices")).jupiterPrices([SOL])
      ).prices[SOL];
      return price?.decimals === 9 ? price.usd : undefined;
    },
    balances: async (wallet, pool) => {
      const [tokens, lamports] = await Promise.all([
        readWalletTokens(wallet),
        rpc().getBalance(new PublicKey(wallet), "confirmed"),
      ]);
      // The exact units of each token (the panel's "máx" is the same
      // string): a float would read a large balance a hair lower.
      return dualOpenBalances(pool, tokens.holdings, lamports);
    },
    lastUsed: readDualLastUsed,
    saveLastUsed: saveDualLastUsed,
    plan: planVaultOperation,
    // The preview is never stored: a throwaway position address (nothing is
    // signed with it) and no vault nonce, operation or audit line.
    preview: (input, wallet) =>
      withRpcExecutionPriority(() =>
        createOperation(
          { ...input, position: Keypair.generate().publicKey.toBase58() },
          wallet,
          undefined,
          { persist: false },
        ),
      ),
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
}

/** The duals of records restored from a copy, paused by the owner's own
 * command before the global pause is turned off (automation-safety.ts
 * deactivate): each waits for his Retomar. One with an operation in flight
 * keeps the pause for when it settles, before anything else is launched; one
 * paused by the daily budget no longer comes back by itself. Returns how many
 * are still on (none counts while the dual is switched off: nothing acts). */
export async function pauseRestoredDuals(
  wallet: string,
  control: Pick<
    ReturnType<typeof createDualControl>,
    "pause"
  > = engineDualControl(),
) {
  let left = 0;
  for (const rule of await listDualRules(wallet)) {
    if (rule.state === "ended") continue;
    try {
      let saved =
        rule.state === "paused"
          ? rule
          : await control.pause(wallet, rule.position);
      if (saved.state === "paused" && saved.message === DUAL_BUDGET_EXHAUSTED)
        saved =
          (await replaceDualRule(saved, { message: DUAL_PAUSED_BY_PAUSE })) ??
          rule;
      if (saved.state !== "paused" && !saved.requested?.pause) left++;
    } catch (error) {
      left++;
      console.error("[auto-grid-dual] Pausa após restaurar:", error);
    }
  }
  return autoGridDualEnabled() ? left : 0;
}

/** `POST /engine/control/auto-grid-dual` with the engine's real dependencies. */
export function engineDualControl() {
  const deps = dualDeps();
  return createDualControl({
    ...deps,
    rules: {
      list: (wallet) => listDualRules(wallet),
      get: (wallet, id) => getDualRule(wallet, id),
    },
    createPreview: (input, wallet) =>
      withRpcExecutionPriority(() =>
        createOperation(input, wallet, undefined, { persist: false }),
      ),
    lastUsed: readDualLastUsed,
    poolInfo: async (address) => {
      const pool = await poolInfo(address);
      return {
        address: pool.address,
        binStep: pool.binStep,
        name: pool.name,
        quote: quoteOfPool(pool),
      };
    },
    vault: engineVaultGrant,
  });
}
