import { EXIT_ACTIVE_STATES, FOLLOW_ACTIVE_STATES } from "./rule-state";
import { z } from "zod";
import type { AuditInput } from "./audit-model";
import type { RuleAccountsSnapshot } from "./meteora";
import type {
  Operation,
  PositionExitRule,
  RangeFollowRule,
  TxStep,
} from "./types";
import { takeClosureRequest } from "./rule-closure-signal";
import { exitPausedByOwner, markExitHold } from "./exit-hold";
import { EXIT_REMOVED_BY_OWNER } from "./position-exit-policy";
import { logSwallowed } from "./diagnostic-log";
import { recoveryJobActive } from "./operation-state";
import { gridLive } from "./auto-grid-policy";

/** Closed-position detection for automation rules (range-follow and TP/SL).
 *
 * A rule is ended only with positive on-chain evidence: the position account
 * is absent at a FINALIZED context slot, and that slot is newer than the
 * last slot at which the position is known to have existed (a confirmed
 * transaction on it, or an earlier read that saw it), or the Meteora closed
 * history lists it, or two absent reads at advancing slots at least two
 * minutes apart agree. An RPC failure, an incomplete response or an account
 * owned by another program is never evidence. A rule with an in-flight
 * operation (signed/submitted, not yet settled) is never ended or removed,
 * unless what keeps it so is proven unable to land (`lapsed`): a step left
 * "submitted" past its blockhash, or the cancelled opening of an arming
 * TP/SL. Nothing a recovery may still renew, nor an operation the rule
 * itself is driving (moving, exiting), is ever passed over. */

export type RuleKind = "range-follow" | "position-exit";
type AnyRule = RangeFollowRule | PositionExitRule;

export const CLOSURE_CHECK_TTL_MS = 5 * 60_000;
export const ENDED_RULE_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const ABSENCE_CONFIRM_MS = 2 * 60_000;
const DEFERRED_RECHECK_MS = 30_000;
const DEFERRED_MAX_MS = 10 * 60_000;
export const ENDED_MESSAGE =
  "Posição encerrada na rede. Regra encerrada automaticamente; nenhum fundo foi movido.";

const ACTIVE_STATES: Record<RuleKind, readonly string[]> = {
  "range-follow": FOLLOW_ACTIVE_STATES,
  "position-exit": EXIT_ACTIVE_STATES,
};
/** States in which the rule itself owns an operation that may still land. */
const IN_FLIGHT_STATES = ["arming", "moving", "exiting"];
const SETTLED_STEP = new Set<TxStep["status"]>([
  "confirmed",
  "failed",
  "expired",
]);

/** A signed or submitted attempt whose outcome is not settled yet. */
export function operationInFlight(op: Operation) {
  return [...op.steps, ...(op.previousAttempts || [])].some(
    (step) =>
      (!!step.signature || !!step.submittedAt) &&
      !SETTLED_STEP.has(step.status) &&
      // Signed with its batch by the vault, never sent, and the operation
      // is cancelled: nothing will broadcast it (cancelledAt blocks every
      // send). Bytes signed by an external wallet may have left by another
      // way, so those stay in flight.
      !(
        op.cancelledAt &&
        op.localExecution &&
        step.status === "signed" &&
        !step.submittedAt &&
        !step.lastBroadcastAt &&
        !step.broadcastAttempts
      ),
  );
}

/** Operations that act on the rule's position: linked ones, any other
 * operation on the same position, and the swaps of a linked Zap Out. */
export function relatedOperations(rule: AnyRule, operations: Operation[]) {
  const linked = new Set(
    [rule.pendingOperation, rule.openingOperation].filter(
      (id): id is string => !!id,
    ),
  );
  const direct = operations.filter(
    (op) =>
      linked.has(op.id) ||
      (op.input.position === rule.position &&
        (!rule.network || !op.network || op.network === rule.network)),
  );
  const ids = new Set(direct.map((op) => op.id));
  return [
    ...direct,
    ...operations.filter(
      (op) =>
        !ids.has(op.id) &&
        typeof op.details?.zapParentId === "string" &&
        ids.has(op.details.zapParentId as string),
    ),
  ];
}

export function ruleInFlight(rule: AnyRule, operations: Operation[]) {
  if (!rule.endedAt && IN_FLIGHT_STATES.includes(rule.state)) return true;
  return relatedOperations(rule, operations).some(operationInFlight);
}

/** Highest slot at which a confirmed transaction touched the position. */
export function lastActivitySlot(rule: AnyRule, operations: Operation[]) {
  let slot: number | undefined;
  for (const op of relatedOperations(rule, operations))
    for (const step of [...op.steps, ...(op.previousAttempts || [])]) {
      const confirmed = step.metrics?.confirmedSlot;
      if (
        step.status === "confirmed" &&
        typeof confirmed === "number" &&
        Number.isSafeInteger(confirmed) &&
        (slot === undefined || confirmed > slot)
      )
        slot = confirmed;
    }
  return slot;
}

export const ruleRemovalSchema = z.discriminatedUnion("command", [
  z
    .object({
      command: z.literal("remove"),
      kind: z.enum(["range-follow", "position-exit"]),
      position: z.string().min(32).max(44),
    })
    .strict(),
  z.object({ command: z.literal("clear-ended") }).strict(),
]);

export type RuleClosureDependencies = {
  network: string;
  now: () => number;
  list: <T>(kind: string, wallet?: string) => Promise<T[]>;
  get: <T>(kind: string, id: string, wallet?: string) => Promise<T | null>;
  replace: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
    after: T,
  ) => Promise<boolean>;
  removeExact: <T>(
    kind: string,
    id: string,
    wallet: string,
    before: T,
  ) => Promise<boolean>;
  /** One batched finalized read; throws on any RPC failure. */
  readAccounts: (
    positions: string[],
    pools: string[],
  ) => Promise<RuleAccountsSnapshot>;
  /** Closed position addresses of `wallet` in `pool` (Meteora history). */
  closedHistory?: (wallet: string, pool: string) => Promise<string[]>;
  /** Stop scheduling and release websocket observers of one rule. */
  detach: (kind: RuleKind, id: string) => void;
  ruleId: (kind: RuleKind, wallet: string, position: string) => string;
  audit?: (event: AuditInput) => Promise<void>;
  /** An Auto Grid's token on the wallet's "🔒 Não vender" list
   * (auto-grid-guard.ts keepGridToken); throws when it cannot be written. */
  keepGridToken?: (wallet: string, mint: string) => Promise<void>;
  /** Pending immediate-check request for a wallet (consumed). */
  takeRequest?: (
    wallet: string,
  ) => { positions: string[]; historyClosed: string[] } | undefined;
  /** No signed byte of `op` can land any more: every blockhash it may
   * carry expired at the finalized height (position-exit-resolution
   * assertPositionExitAttemptsLapsed). False on any doubt. Absent: an
   * operation in flight keeps its rule in flight. */
  lapsed?: (op: Operation) => Promise<boolean>;
  /** A recovery job of this process owns the operation (it may renew it). */
  active?: (id: string) => boolean;
};

export type SweepResult = {
  checked: boolean;
  ended: string[];
  purged: number;
  deferred: string[];
};

export function createRuleClosureService(d: RuleClosureDependencies) {
  const lastCheck = new Map<string, number>();
  /** Last finalized slot at which a position was seen to exist. */
  const present = new Map<string, number>();
  /** First unproven absence of a position. */
  const strikes = new Map<string, { slot: number; at: number }>();
  /** Positions the history confirmed closed (from requests). */
  const historyClosed = new Map<string, Set<string>>();
  const historyCache = new Map<string, { at: number; closed: Set<string> }>();
  /** Requested checks waiting for an in-flight operation to settle. */
  const deferred = new Map<string, { until: number; lastAt: number }>();
  const bounded = <K, V>(map: Map<K, V>, max = 2000) => {
    while (map.size > max) map.delete(map.keys().next().value!);
  };
  const stamp = () => new Date(d.now()).toISOString();
  const audit = async (event: AuditInput) => {
    try {
      await d.audit?.(event);
    } catch (error) {
      logSwallowed("rule-closure:audit", error);
      /* audit is best effort here */
    }
  };

  async function rulesOf(wallet: string) {
    const [follow, exit] = await Promise.all([
      d.list<RangeFollowRule>("range-follow", wallet),
      d.list<PositionExitRule>("position-exit", wallet),
    ]);
    return [
      ...follow
        .filter((r) => !r.network || r.network === d.network)
        .map((rule) => ({
          kind: "range-follow" as const,
          rule: rule as AnyRule,
        })),
      ...exit
        .filter((r) => r.network === d.network)
        .map((rule) => ({
          kind: "position-exit" as const,
          rule: rule as AnyRule,
        })),
    ];
  }

  /** ruleInFlight, but for what is proven unable to land (`lapsed`): an
   * operation of the position left with a step "submitted" or "signed"
   * past its blockhash, that no recovery may renew (cancelled, or with no
   * job and not recorded as running, as right after a restart); and an
   * arming TP/SL whose opening was cancelled (ended as partial), once that
   * opening can no longer land either. A rule driving an operation (moving,
   * exiting, an opening still running) stays in flight. */
  async function stillInFlight(
    kind: RuleKind,
    rule: AnyRule,
    operations: Operation[],
  ) {
    if (!ruleInFlight(rule, operations)) return false;
    if (!d.lapsed || rule.endedAt) return true;
    const waiting = relatedOperations(rule, operations).filter(
      operationInFlight,
    );
    if (IN_FLIGHT_STATES.includes(rule.state)) {
      const opening =
        kind === "position-exit" &&
        rule.state === "arming" &&
        rule.openingOperation
          ? operations.find((op) => op.id === rule.openingOperation)
          : undefined;
      if (!opening?.cancelledAt) return true;
      if (!waiting.includes(opening)) waiting.push(opening);
    }
    const active = d.active ?? recoveryJobActive;
    for (const op of waiting) {
      if (
        !op.cancelledAt &&
        (active(op.id) || op.recovery?.state === "running")
      )
        return true;
      if (!(await d.lapsed(op))) return true;
    }
    return false;
  }

  async function historyProof(wallet: string, rule: AnyRule) {
    if (historyClosed.get(wallet)?.has(rule.position)) return true;
    if (!d.closedHistory) return false;
    const key = `${wallet}:${rule.pool}`;
    let cached = historyCache.get(key);
    if (!cached || d.now() - cached.at > CLOSURE_CHECK_TTL_MS) {
      try {
        cached = {
          at: d.now(),
          closed: new Set(await d.closedHistory(wallet, rule.pool)),
        };
      } catch (error) {
        logSwallowed("rule-closure:historyProof", error);
        // History unavailable: no proof from it (never "closed" by failure).
        cached = { at: d.now(), closed: new Set() };
      }
      historyCache.set(key, cached);
      bounded(historyCache, 500);
    }
    return cached.closed.has(rule.position);
  }

  async function end(
    kind: RuleKind,
    rule: AnyRule,
    wallet: string,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await d.get<AnyRule>(kind, rule.id, wallet);
      if (!fresh || fresh.endedAt) return false;
      // The rule may have changed since the read: re-check in-flight work.
      const operations = await d.list<Operation>("operation", wallet);
      if (await stillInFlight(kind, fresh, operations)) return false;
      // An Auto Grid archived with its closed position: its token
      // stays on the 🔒 list (closing never releases it; the owner does, by
      // hand), even if it went missing from the list while only the grid
      // held it. Written before the archive: not written, the rule waits
      // for the next check, still holding the token.
      const grid = kind === "range-follow" ? (fresh as RangeFollowRule) : null;
      if (grid && gridLive(grid) && grid.mintX && d.keepGridToken) {
        const kept = await d
          .keepGridToken(wallet, grid.mintX)
          .then(() => true)
          .catch((error) => logSwallowed("rule-closure:keepGridToken", error));
        if (kept !== true) return false;
      }
      const state =
        kind === "range-follow"
          ? ACTIVE_STATES[kind].includes(fresh.state)
            ? "stopped"
            : fresh.state
          : ACTIVE_STATES[kind].includes(fresh.state)
            ? "disabled"
            : fresh.state;
      const after = {
        ...fresh,
        state,
        endedAt: stamp(),
        endedReason: "position-closed" as const,
        // Why it was paused stays readable: a Zap Out it left with tokens
        // to sell goes on without the rule (position-exit-access.ts), and
        // a pause of the owner's is still his.
        messageBeforeEnd: fresh.message,
        message: ENDED_MESSAGE,
        updatedAt: stamp(),
      } as AnyRule;
      if (await d.replace(kind, fresh.id, wallet, fresh, after)) {
        d.detach(kind, fresh.id);
        // The archive is purged in a week: whose pause its exit is under
        // goes on the operation, unless it already says (exit-hold.ts).
        if (kind === "position-exit" && fresh.pendingOperation)
          await markExitHold(
            d,
            fresh.pendingOperation,
            wallet,
            { owner: exitPausedByOwner(fresh), reason: fresh.message },
            { onlyIfAbsent: true, now: d.now() },
          ).catch((error) => {
            logSwallowed("rule-closure:end", error);
          });
        await audit({
          wallet,
          category: "automation",
          level: "info",
          position: fresh.position,
          message: `${kind === "range-follow" ? "Acompanhamento" : "TP/SL"} encerrado: posição fechada na rede.`,
          data: { record: fresh.id, reason: "position-closed" },
        });
        return true;
      }
    }
    return false;
  }

  async function purge(
    wallet: string,
    entries: { kind: RuleKind; rule: AnyRule }[],
    all = false,
  ) {
    let purged = 0;
    for (const { kind, rule } of entries) {
      if (!rule.endedAt) continue;
      const age = d.now() - Date.parse(rule.endedAt);
      if (!all && !(age >= ENDED_RULE_RETENTION_MS)) continue;
      if (await d.removeExact(kind, rule.id, wallet, rule)) {
        d.detach(kind, rule.id);
        purged++;
      }
    }
    return purged;
  }

  /** Engine services loop entry point. Without a request it reads the chain
   * at most once per CLOSURE_CHECK_TTL_MS per wallet. */
  async function sweep(
    wallet: string,
    options: { force?: boolean } = {},
  ): Promise<SweepResult> {
    const result: SweepResult = {
      checked: false,
      ended: [],
      purged: 0,
      deferred: [],
    };
    const now = d.now();
    const request = d.takeRequest?.(wallet);
    if (request?.historyClosed.length) {
      const set = historyClosed.get(wallet) || new Set<string>();
      for (const position of request.historyClosed) set.add(position);
      historyClosed.set(wallet, set);
      bounded(historyClosed, 100);
    }
    const waiting = deferred.get(wallet);
    if (waiting && now > waiting.until) deferred.delete(wallet);
    const deferredDue =
      !!waiting &&
      now <= waiting.until &&
      now - waiting.lastAt >= DEFERRED_RECHECK_MS;
    const last = lastCheck.get(wallet);
    const due = last === undefined || now - last >= CLOSURE_CHECK_TTL_MS;
    if (!options.force && !request?.positions.length && !deferredDue && !due)
      return result;
    lastCheck.set(wallet, now);
    bounded(lastCheck, 100);
    if (deferredDue) waiting!.lastAt = now;

    const entries = await rulesOf(wallet);
    result.purged = await purge(wallet, entries);
    const live = entries.filter(({ rule }) => !rule.endedAt);
    const unnamed = entries.filter(({ rule }) => !rule.mintX || !rule.mintY);
    if (!live.length && !unnamed.length) return result;
    const operations = await d.list<Operation>("operation", wallet);
    const candidates: typeof live = [];
    for (const entry of live)
      if (await stillInFlight(entry.kind, entry.rule, operations))
        result.deferred.push(entry.rule.position);
      else candidates.push(entry);
    if (result.deferred.length && request?.positions.length) {
      const requested = new Set(request.positions);
      if (result.deferred.some((p) => requested.has(p)))
        deferred.set(wallet, {
          until: deferred.get(wallet)?.until ?? now + DEFERRED_MAX_MS,
          lastAt: now,
        });
    } else if (!result.deferred.length) deferred.delete(wallet);
    if (!candidates.length && !unnamed.length) return result;

    const read = await d.readAccounts(
      [...new Set(candidates.map(({ rule }) => rule.position))],
      [...new Set(unnamed.map(({ rule }) => rule.pool))],
    );
    result.checked = true;

    // Backfill the pair mints so cards can show the ticker pair.
    for (const { kind, rule } of unnamed) {
      const mints = read.pools.get(rule.pool);
      if (!mints) continue;
      const fresh = await d.get<AnyRule>(kind, rule.id, wallet);
      if (!fresh || (fresh.mintX && fresh.mintY)) continue;
      await d.replace(kind, fresh.id, wallet, fresh, {
        ...fresh,
        mintX: mints.mintX,
        mintY: mints.mintY,
      });
    }

    for (const { kind, rule } of candidates) {
      const exists = read.positions.get(rule.position);
      if (exists === undefined) continue; // not evidence either way
      if (exists) {
        const seen = present.get(rule.position);
        present.set(rule.position, Math.max(seen ?? 0, read.slot));
        bounded(present);
        strikes.delete(rule.position);
        continue;
      }
      const activity = lastActivitySlot(rule, operations);
      const seen = present.get(rule.position);
      const known =
        activity === undefined && seen === undefined
          ? undefined
          : Math.max(activity ?? 0, seen ?? 0);
      // Absent at a slot that is not newer than a known existence: a lagging
      // node, never a closure.
      if (known !== undefined && read.slot <= known) continue;
      let proven = known !== undefined && read.slot > known;
      if (!proven) proven = await historyProof(wallet, rule);
      if (!proven) {
        const strike = strikes.get(rule.position);
        if (
          strike &&
          read.slot > strike.slot &&
          now - strike.at >= ABSENCE_CONFIRM_MS
        )
          proven = true;
        else if (!strike || read.slot < strike.slot) {
          strikes.set(rule.position, { slot: read.slot, at: now });
          bounded(strikes);
        }
      }
      if (!proven) continue;
      if (await end(kind, rule, wallet)) {
        result.ended.push(rule.id);
        strikes.delete(rule.position);
        present.delete(rule.position);
      }
    }
    return result;
  }

  /** Manual removal. Never touches the position or funds: only the rule. */
  async function remove(wallet: string, kind: RuleKind, position: string) {
    const id = d.ruleId(kind, wallet, position);
    const rule = await d.get<AnyRule>(kind, id, wallet);
    if (!rule || rule.wallet !== wallet)
      throw new Error("Regra não encontrada nesta carteira.");
    if (!rule.endedAt && ACTIVE_STATES[kind].includes(rule.state))
      throw new Error("Pause a regra antes de remover.");
    const operations = await d.list<Operation>("operation", wallet);
    if (ruleInFlight(rule, operations))
      throw new Error(
        "Há uma operação em andamento nesta posição. Aguarde a confirmação antes de remover.",
      );
    if (!(await d.removeExact(kind, id, wallet, rule)))
      throw new Error("A regra mudou. Atualize e tente novamente.");
    d.detach(kind, id);
    // A TP/SL removed while it still owned an exit: the rest of that sale
    // is the owner's to resume. (Removing an archive decides nothing: what
    // the operation already says stays.)
    if (kind === "position-exit" && !rule.endedAt && rule.pendingOperation)
      await markExitHold(
        d,
        rule.pendingOperation,
        wallet,
        { owner: true, reason: EXIT_REMOVED_BY_OWNER },
        { byOwner: true, now: d.now() },
      );
    await audit({
      wallet,
      category: "automation",
      level: "info",
      position,
      message: `${kind === "range-follow" ? "Acompanhamento" : "TP/SL"} removido por você.`,
      data: { record: id },
    });
    return { removed: id };
  }

  /** "Limpar": drop every archived (ended) rule of the wallet now. */
  async function clearEnded(wallet: string) {
    return { purged: await purge(wallet, await rulesOf(wallet), true) };
  }

  return { sweep, remove, clearEnded };
}

let service: ReturnType<typeof createRuleClosureService> | undefined;
async function defaultService() {
  if (service) return service;
  const store = await import("./store");
  const meteora = await import("./meteora");
  const { positionExitId } = await import("./position-exit-access");
  const { detachRangeFollower } = await import("./range-follow");
  const { detachPositionExit } = await import("./position-exit");
  const { walletClosedPositions } = await import("./watched-wallets");
  const { assertPositionExitAttemptsLapsed } = await import(
    "./position-exit-resolution"
  );
  const runtime = globalThis as unknown as {
    binpilotRuleClosure?: ReturnType<typeof createRuleClosureService>;
  };
  service = runtime.binpilotRuleClosure ||= createRuleClosureService({
    network: meteora.network,
    now: Date.now,
    list: store.list,
    get: store.get,
    replace: store.replace,
    removeExact: store.removeExact,
    readAccounts: (positions, pools) =>
      meteora.readRuleAccounts(positions, pools),
    closedHistory:
      meteora.network === "mainnet-beta"
        ? async (wallet, pool) =>
            (await walletClosedPositions(wallet, pool)).positions.map(
              (p) => p.address,
            )
        : undefined,
    detach: (kind, id) =>
      kind === "range-follow"
        ? detachRangeFollower(id)
        : detachPositionExit(id),
    ruleId: (kind, wallet, position) =>
      kind === "range-follow"
        ? `${wallet}:${position}`
        : positionExitId(meteora.network, wallet, position),
    audit: store.appendAudit,
    keepGridToken: async (wallet, mint) =>
      (await import("./auto-grid-guard")).keepGridToken(
        wallet,
        meteora.network,
        mint,
      ),
    takeRequest: takeClosureRequest,
    lapsed: async (op) => {
      let lapsed = false;
      try {
        await assertPositionExitAttemptsLapsed(op);
        lapsed = true;
      } catch (error) {
        logSwallowed("rule-closure:lapsed", error);
      }
      return lapsed;
    },
  });
  return service;
}

export const sweepClosedRules = async (wallet: string) =>
  (await defaultService()).sweep(wallet);
export const removeAutomationRule = async (
  wallet: string,
  kind: RuleKind,
  position: string,
) => (await defaultService()).remove(wallet, kind, position);
export const clearEndedRules = async (wallet: string) =>
  (await defaultService()).clearEnded(wallet);
