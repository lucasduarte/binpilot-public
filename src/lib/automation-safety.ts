import { countOf } from "./plural";
import { isExitActive, isFollowActive } from "./rule-state";
import { z } from "zod";
import { create, get, list, replace } from "./store";
import { network } from "./meteora";
import { notify, formatSol, type NotificationEvent } from "./notify";
import { redactSecrets } from "./http-errors";
import { recordSystem } from "./diagnostic-log";
import { formatNumber } from "./display-format";
import {
  POOL_TVL_HOLD_MS,
  poolTvlSamples,
  recordPoolTvl,
  type TvlPoint,
} from "./pool-tvl";
import { cycleProven, realizedExitPnl } from "./realized-exit-pnl";
import { operationWorldOf, ruleQuote } from "./quote";
import { autoGridEpisodePauseText } from "./auto-grid-policy";
import type {
  AutomationAutoTrip,
  AutomationKillSwitch,
  AutomationSafetyStatus,
  Operation,
  Position,
  PositionExitRule,
  RangeFollowRule,
} from "./types";

/** Global kill switch for every automation of a wallet (TP/SL and range
 * follow), plus opt-in auto-trip rules. Manual operations are never blocked:
 * only automation entry points consult assertAutomationAllowed(). The pause
 * is persisted first, then every active rule is paused with the existing
 * pause paths (which also stop recovery of linked operations).
 *
 * An automatic trip (realized loss, TVL drain) is not the owner's "pausar
 * tudo": it pauses everything else, and the TP/SL stays armed. A stop loss
 * is what protects the positions in a crash or a drain, and one already
 * selling what it withdrew must finish. Its rules are not paused and its
 * exits keep signing (assertExitAutomationAllowed); the owner's own pause,
 * also over an automatic one, stops them as always. */

export const defaultAutoTrip: AutomationAutoTrip = {
  lossEnabled: false,
  lossThreshold: 0.5,
  lossUnit: "sol",
  lossWindowHours: 24,
  tvlDrainEnabled: false,
  tvlDrainPercent: 40,
  tvlWindowHours: 6,
};
export const autoTripSchema = z
  .object({
    lossEnabled: z.boolean(),
    lossThreshold: z.number().finite().positive().max(1_000_000_000),
    lossUnit: z.enum(["sol", "usd"]),
    lossWindowHours: z.number().int().min(1).max(168),
    tvlDrainEnabled: z.boolean(),
    tvlDrainPercent: z.number().finite().min(5).max(99),
    tvlWindowHours: z.number().int().min(1).max(72),
  })
  .strict();

export type RealizedEntry = {
  /** Operation id of the close: one entry per position exit. */
  id: string;
  at: string;
  sol?: number;
  usd?: number;
  /** "closed": verified closed-position PnL; "estimate": PnL observed by the
   * TP/SL trigger, replaced by the verified value when it becomes available. */
  source: "closed" | "estimate";
  /** The exit left a token in the wallet by the owner's decision ("🔒 Não
   * vender"): `sol`/`usd` count it at an estimated value, not at a sale. */
  kept?: true;
  /** A Zap Out's realized result over a cycle proven complete (cyclePnl). A
   * closed position's history never changes: a later reading without that
   * proof (a lookup that failed, a close past the enriched ones) never
   * replaces it. */
  proven?: true;
  /** `usd` is in real dollars (the receipts', or the history's USD flows),
   * as every closed entry is written since the dollar PnL shown became the
   * SOL result converted. A closed entry without it was written before, with
   * that converted figure: the closed-PnL observer reads it again. */
  usdReal?: true;
};
/** Whether `entry` keeps every unit `known` has: a reading without a unit
 * (a history still without the SOL value) must not drop a loss the breaker
 * counts in that unit. */
const keepsUnits = (known: RealizedEntry, entry: RealizedEntry) =>
  (["sol", "usd"] as const).every(
    (unit) => !Number.isFinite(known[unit]) || Number.isFinite(entry[unit]),
  );
/** Whether `entry` replaces the recorded `known`: the verified closed PnL
 * replaces the trigger's estimate and is never replaced by it; a later
 * reading of the same source replaces it when a value changed. An unproven
 * entry replaces only with every unit the known one has (a later panel poll
 * of a history still without the SOL value must not drop it); a proven
 * result needs no such check and is never replaced by an unproven one. */
const replaces = (known: RealizedEntry | undefined, entry: RealizedEntry) =>
  !known ||
  (known.source === "estimate" &&
    entry.source === "closed" &&
    (!!entry.proven || keepsUnits(known, entry))) ||
  (known.source === entry.source &&
    (!!entry.proven || (!known.proven && keepsUnits(known, entry))) &&
    (known.sol !== entry.sol ||
      known.usd !== entry.usd ||
      known.kept !== entry.kept ||
      known.proven !== entry.proven ||
      known.usdReal !== entry.usdReal));
export interface AutomationSafetyRecord {
  wallet: string;
  killSwitch: AutomationKillSwitch;
  autoTrip: AutomationAutoTrip;
  realized: RealizedEntry[];
  /** Auto-trip evidence before this instant is ignored (reset on resume). */
  resetAt?: string;
  updatedAt: string;
}
export class AutomationPausedError extends Error {
  constructor(
    message = "Pausa global das automações ativa. Operações manuais continuam liberadas; desative a pausa para retomar as automações.",
  ) {
    super(message);
    this.name = "AutomationPausedError";
  }
}
export const KILL_SWITCH_RULE_MESSAGE =
  "Pausado pela pausa global das automações. Desative a pausa e retome esta automação quando quiser.";
export const PAUSE_KEPT_MESSAGE =
  "Uma automação ainda está ativa e não consegui pausá-la. A pausa global continua ligada: tente de novo em instantes.";
/** Activated by an auto-trip rule, not by the owner: the TP/SL stays armed
 * under it. A record without a source counts as the owner's. */
export const automaticKillSwitch = (
  killSwitch: AutomationKillSwitch | null | undefined,
) =>
  !!killSwitch?.active &&
  (killSwitch.source === "loss" || killSwitch.source === "tvl-drain");
export const TVL_DRAIN_CONFIRM_MS = POOL_TVL_HOLD_MS;
const REALIZED_MAX = 500;
const REALIZED_RETENTION_MS = 8 * 86_400_000;

type TvlSample = TvlPoint;
/** Pure: net realized PnL in the unit over the window (after the reset). A
 * cold ledger never trips (no evidence is not a loss). */
export function evaluateLossTrip(
  entries: RealizedEntry[],
  config: AutomationAutoTrip,
  now: number,
  resetAt?: string,
) {
  const windowStart = now - config.lossWindowHours * 3_600_000;
  // Evidence up to the reset instant (inclusive) belongs to the cleared trip.
  const reset = Date.parse(resetAt || "");
  let total = 0,
    count = 0,
    kept = false;
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    const value = config.lossUnit === "sol" ? entry.sol : entry.usd;
    if (
      !Number.isFinite(at) ||
      at < windowStart ||
      at > now + 60_000 ||
      (Number.isFinite(reset) && at <= reset)
    )
      continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    total += value;
    count++;
    if (entry.kept) kept = true;
  }
  return {
    total,
    count,
    /** Part of the total is the estimated value of a token left unsold. */
    kept,
    tripped: config.lossEnabled && count > 0 && total <= -config.lossThreshold,
  };
}
/** Pure: drop of the latest TVL from the peak observed inside the window
 * (a drain spread over many small steps still trips it). The engine passes
 * held levels as the window (pool-tvl poolTvlSamples), never single
 * readings. */
export function evaluateTvlDrain(
  samples: TvlSample[],
  now: number,
  windowHours: number,
  percent: number,
) {
  const start = now - windowHours * 3_600_000;
  const window = samples.filter(
    (s) => s.at >= start && s.at <= now && s.tvl > 0 && Number.isFinite(s.tvl),
  );
  if (window.length < 2) return { tripped: false, dropPercent: 0 };
  const current = window[window.length - 1];
  const peak = window.reduce((best, s) => (s.tvl > best.tvl ? s : best));
  const dropPercent = ((peak.tvl - current.tvl) / peak.tvl) * 100;
  return {
    tripped: dropPercent >= percent,
    dropPercent,
    peak: peak.tvl,
    current: current.tvl,
    peakAt: peak.at,
  };
}

export type AutomationSafetyDependencies = {
  get: typeof get;
  create: typeof create;
  replace: typeof replace;
  list: typeof list;
  now: () => number;
  network: string;
  pauseExit: (
    wallet: string,
    position: string,
    message: string,
  ) => Promise<unknown>;
  pauseFollow: (
    wallet: string,
    position: string,
    message: string,
  ) => Promise<unknown>;
  /** Pauses every Auto Grid dual of the wallet (restored records only);
   * returns how many are still on. */
  pauseDuals?: (wallet: string) => Promise<number>;
  /** The same for the 🪜 Escadas (paused, what they had under way dropped)
   * and for the fee rules (collect above the range, in the range, TP em
   * escada, troca de forma), which have no pause of their own and are
   * switched off. Each returns how many are still on. */
  pauseLadders?: (wallet: string) => Promise<number>;
  pauseFees?: (wallet: string) => Promise<number>;
  notify: (event: NotificationEvent) => void;
  log: (message: string) => void;
  tvl?: {
    record: typeof recordPoolTvl;
    samples: typeof poolTvlSamples;
  };
};
const activeExit = (rule: PositionExitRule) => isExitActive(rule);
const activeFollow = (rule: RangeFollowRule) => isFollowActive(rule);
const usd = (value: number) =>
  `$${formatNumber(value, { maximumFractionDigits: 0 })}`;

export function createAutomationSafety(d: AutomationSafetyDependencies) {
  const tvl = d.tvl ?? { record: recordPoolTvl, samples: poolTvlSamples };
  const blank = (wallet: string): AutomationSafetyRecord => ({
    wallet,
    killSwitch: { active: false },
    autoTrip: { ...defaultAutoTrip },
    realized: [],
    updatedAt: new Date(d.now()).toISOString(),
  });
  const normalize = (
    wallet: string,
    saved: AutomationSafetyRecord | null,
  ): AutomationSafetyRecord =>
    saved
      ? {
          ...blank(wallet),
          ...saved,
          killSwitch: saved.killSwitch || { active: false },
          autoTrip: { ...defaultAutoTrip, ...saved.autoTrip },
          realized: saved.realized || [],
        }
      : blank(wallet);
  async function read(wallet: string) {
    return normalize(
      wallet,
      await d.get<AutomationSafetyRecord>("automation-safety", wallet, wallet),
    );
  }
  async function mutate(
    wallet: string,
    change: (record: AutomationSafetyRecord) => AutomationSafetyRecord,
  ) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const saved = await d.get<AutomationSafetyRecord>(
        "automation-safety",
        wallet,
        wallet,
      );
      const base = normalize(wallet, saved);
      const next = {
        ...change(structuredClone(base)),
        wallet,
        updatedAt: new Date(d.now()).toISOString(),
      };
      const stored = saved
        ? await d.replace("automation-safety", wallet, wallet, saved, next)
        : await d.create("automation-safety", wallet, wallet, next);
      if (stored) return next;
    }
    throw new Error(
      "As proteções das automações mudaram. Atualize e tente novamente.",
    );
  }
  async function activeRules(wallet: string) {
    const [exits, follows] = await Promise.all([
      d.list<PositionExitRule>("position-exit", wallet),
      d.list<RangeFollowRule>("range-follow", wallet),
    ]);
    return {
      armed: exits.filter((r) => r.network === d.network && activeExit(r)),
      following: follows.filter(
        (r) => (!r.network || r.network === d.network) && activeFollow(r),
      ),
    };
  }
  /** `keepExits` (an automatic trip): the TP/SL rules are left armed, and
   * the ones selling an exit are returned for the notice. */
  async function pauseRules(wallet: string, keepExits: boolean) {
    const failures: string[] = [];
    const { armed, following } = await activeRules(wallet);
    for (const rule of keepExits ? [] : armed)
      try {
        await d.pauseExit(wallet, rule.position, KILL_SWITCH_RULE_MESSAGE);
      } catch (error) {
        failures.push(rule.position);
        d.log(
          `[automações] Pausa global: falha ao pausar TP/SL ${rule.position}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
        );
      }
    for (const rule of following)
      try {
        // A grid in the middle of a rebalance in blocks: the pause says what
        // of it is in the wallet (Retomar puts it back first).
        await d.pauseFollow(
          wallet,
          rule.position,
          `${KILL_SWITCH_RULE_MESSAGE}${rule.grid?.episode ? autoGridEpisodePauseText({ quote: ruleQuote(rule), solSide: rule.solSide, grid: rule.grid }) : ""}`,
        );
      } catch (error) {
        failures.push(rule.position);
        d.log(
          `[automações] Pausa global: falha ao pausar acompanhamento ${rule.position}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
        );
      }
    return {
      failures,
      selling: keepExits ? armed.filter((r) => r.state === "exiting") : [],
    };
  }
  /** Persist the pause before touching any rule, so automation entry points
   * refuse to sign even while the rules are being paused. The owner's pause
   * over an automatic one becomes his: the TP/SL is paused with the rest. */
  async function activate(
    wallet: string,
    source: NonNullable<AutomationKillSwitch["source"]>,
    reason: string,
  ) {
    let newly = false;
    const record = await mutate(wallet, (current) => {
      newly = false;
      if (
        current.killSwitch.active &&
        !(source === "manual" && automaticKillSwitch(current.killSwitch))
      )
        return current;
      newly = true;
      return {
        ...current,
        killSwitch: {
          active: true,
          source,
          reason,
          activatedAt: new Date(d.now()).toISOString(),
        },
      };
    });
    const automatic = automaticKillSwitch(record.killSwitch);
    const { failures, selling } = await pauseRules(wallet, automatic);
    recordSystem("kill-switch", {
      action: "activate",
      wallet,
      source,
      reason,
      alreadyActive: !newly,
      rulesNotPaused: failures.length,
      ...(automatic ? { exitsArmed: true, exitsSelling: selling.length } : {}),
    });
    const short = (address: string) =>
      `${address.slice(0, 4)}…${address.slice(-4)}`;
    if (newly)
      d.notify({
        type: "kill-switch",
        wallet,
        level: "warning",
        title: automatic
          ? "Pausa global acionada automaticamente"
          : "Pausa global acionada",
        details: [
          reason,
          ...(automatic
            ? [
                "Acompanhamentos e as demais automações pausados (aberturas com automação, coleta de taxas, varredura); operações manuais continuam liberadas.",
                "O TP/SL continua armado: stop loss e take profit seguem valendo, e uma saída já em andamento vai até o fim. Para pausar também o TP/SL, use /panico no Telegram ou o botão da pausa global no painel.",
                selling.length
                  ? `Saídas do TP/SL vendendo agora (continuam): ${selling
                      .slice(0, 8)
                      .map((rule) => `posição ${short(rule.position)}`)
                      .join(
                        ", ",
                      )}${selling.length > 8 ? ` e mais ${selling.length - 8}` : ""}.`
                  : "",
              ]
            : [
                "TP/SL e acompanhamentos pausados; operações manuais continuam liberadas.",
              ]),
          failures.length
            ? `Falha ao pausar ${countOf(failures.length, "automação", "automações")}; confira o painel Serviços.`
            : "",
        ],
      });
    return { record, failures };
  }
  /** Clearing the pause never resumes a rule by itself: each automation is
   * resumed explicitly by the user. Records restored from a copy came with
   * their rules as they were then: every one still active is paused first, and
   * the global pause stays while one is not. Only those: under any other pause
   * an active rule is one the owner has (a TP/SL given back when his manual
   * operation ended), and pausing it here would take his stop away in
   * silence. Auto-trip evidence restarts from now. */
  async function deactivate(wallet: string) {
    const { killSwitch } = await read(wallet);
    if (killSwitch.active && killSwitch.restored) {
      await pauseRules(wallet, false);
      const dualsLeft = (await d.pauseDuals?.(wallet)) ?? 0;
      // The ladders and the fee rules too: they were only held while the
      // pause was on, and came back by themselves with what the copy had
      // under way (a ladder half way through drawing itself again closed
      // its parts and opened the first one, nobody having resumed it).
      const laddersLeft = (await d.pauseLadders?.(wallet)) ?? 0;
      const feesLeft = (await d.pauseFees?.(wallet)) ?? 0;
      // By what is saved, not by what threw: a rule is paused before its
      // operation in flight is stopped.
      const { armed, following } = await activeRules(wallet);
      if (
        armed.length ||
        following.length ||
        dualsLeft ||
        laddersLeft ||
        feesLeft
      )
        throw new Error(PAUSE_KEPT_MESSAGE);
    }
    recordSystem("kill-switch", { action: "deactivate", wallet });
    // resetAt also restarts the TVL evidence: samples before it are ignored.
    return mutate(wallet, (current) => ({
      ...current,
      killSwitch: { active: false },
      resetAt: new Date(d.now()).toISOString(),
    }));
  }
  async function assertAllowed(wallet: string) {
    const record = await d.get<AutomationSafetyRecord>(
      "automation-safety",
      wallet,
      wallet,
    );
    if (record?.killSwitch?.active) throw new AutomationPausedError();
  }
  /** The same for the TP/SL: only the owner's pause holds it. */
  async function assertExitAllowed(wallet: string) {
    const record = await d.get<AutomationSafetyRecord>(
      "automation-safety",
      wallet,
      wallet,
    );
    if (record?.killSwitch?.active && !automaticKillSwitch(record.killSwitch))
      throw new AutomationPausedError();
  }
  async function saveAutoTrip(wallet: string, input: unknown) {
    const autoTrip = autoTripSchema.parse(input);
    return mutate(wallet, (current) => ({ ...current, autoTrip }));
  }
  async function recordRealized(wallet: string, entries: RealizedEntry[]) {
    const valid = entries.filter(
      (e) =>
        e.id &&
        Number.isFinite(Date.parse(e.at)) &&
        ((typeof e.sol === "number" && Number.isFinite(e.sol)) ||
          (typeof e.usd === "number" && Number.isFinite(e.usd))),
    );
    if (!valid.length) return;
    const now = d.now();
    const current = await read(wallet);
    const changed = valid.some((entry) =>
      replaces(
        current.realized.find((r) => r.id === entry.id),
        entry,
      ),
    );
    let record = current;
    if (changed)
      record = await mutate(wallet, (r) => {
        const byId = new Map(r.realized.map((e) => [e.id, e]));
        for (const entry of valid)
          if (replaces(byId.get(entry.id), entry)) byId.set(entry.id, entry);
        return {
          ...r,
          realized: [...byId.values()]
            .filter((e) => now - Date.parse(e.at) <= REALIZED_RETENTION_MS)
            .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
            .slice(0, REALIZED_MAX),
        };
      });
    const loss = evaluateLossTrip(
      record.realized,
      record.autoTrip,
      now,
      record.resetAt,
    );
    if (loss.tripped && !record.killSwitch.active)
      await activate(
        wallet,
        "loss",
        `Perda realizada de ${record.autoTrip.lossUnit === "sol" ? formatSol(-loss.total) : usd(-loss.total)} em ${record.autoTrip.lossWindowHours} h (limite ${record.autoTrip.lossUnit === "sol" ? formatSol(record.autoTrip.lossThreshold) : usd(record.autoTrip.lossThreshold)}).${loss.kept ? " Estimativa: conta token mantido na carteira (marcado para não vender) pelo preço da saída, não por uma venda." : ""}`,
      );
  }
  /** Per wallet and pool: when the reading that first crossed the drain
   * limit was taken (TVL_DRAIN_CONFIRM_MS). Forgotten by a reading that does
   * not cross it, and while the auto-trip is off or a pause is active. */
  const drains = new Map<string, number>();
  /** Record a TVL reading of a pool that has an active rule (data already
   * read by a monitor or the dashboard; this never polls by itself). */
  async function observeTvl(
    wallet: string,
    pool: string,
    value: number,
    pair?: string,
  ) {
    if (!(value > 0) || !Number.isFinite(value)) return;
    const now = d.now();
    // One shared history (pool-tvl.ts), pinned: a pool with an active rule
    // is never evicted by scanner traffic.
    tvl.record(pool, value, now, { pin: true });
    const record = await d.get<AutomationSafetyRecord>(
      "automation-safety",
      wallet,
      wallet,
    );
    const key = `${wallet}:${pool}`;
    if (!record?.autoTrip?.tvlDrainEnabled || record.killSwitch?.active) {
      drains.delete(key);
      return;
    }
    const config = { ...defaultAutoTrip, ...record.autoTrip };
    const reset = Date.parse(record.resetAt || "");
    const windowStart = now - config.tvlWindowHours * 3_600_000;
    const samples = tvl.samples(
      pool,
      Number.isFinite(reset) ? Math.max(windowStart, reset) : windowStart,
      now,
    );
    const drain = evaluateTvlDrain(
      samples,
      now,
      config.tvlWindowHours,
      config.tvlDrainPercent,
    );
    if (!drain.tripped) {
      drains.delete(key);
      return;
    }
    // Confirmed by a second reading of the indexer, never by this one alone
    // (nor by a crossing seen before the evidence was reset).
    const first = drains.get(key);
    if (
      first === undefined ||
      first > now ||
      (Number.isFinite(reset) && first <= reset)
    ) {
      drains.delete(key);
      drains.set(key, now);
      while (drains.size > 1000) drains.delete(drains.keys().next().value!);
      return;
    }
    if (now - first < TVL_DRAIN_CONFIRM_MS) return;
    drains.delete(key);
    await activate(
      wallet,
      "tvl-drain",
      `TVL de ${pair || `pool ${pool.slice(0, 4)}…${pool.slice(-4)}`} caiu ${formatNumber(drain.dropPercent, { maximumFractionDigits: 1 })}% desde o pico de ${usd(drain.peak!)} (agora ${usd(drain.current!)}).`,
    );
  }
  /** Dashboard data: observe pools of positions with an active rule. */
  async function observePositions(wallet: string, positions: Position[]) {
    const record = await d.get<AutomationSafetyRecord>(
      "automation-safety",
      wallet,
      wallet,
    );
    if (!record?.autoTrip?.tvlDrainEnabled || record.killSwitch?.active) return;
    const [exits, follows] = await Promise.all([
      d.list<PositionExitRule>("position-exit", wallet),
      d.list<RangeFollowRule>("range-follow", wallet),
    ]);
    const pools = new Set([
      ...exits.filter(activeExit).map((r) => r.pool),
      ...follows.filter(activeFollow).map((r) => r.pool),
    ]);
    const seen = new Set<string>();
    for (const position of positions)
      if (
        pools.has(position.pool.address) &&
        !seen.has(position.pool.address)
      ) {
        seen.add(position.pool.address);
        await observeTvl(
          wallet,
          position.pool.address,
          position.pool.tvl,
          position.pool.name,
        );
      }
  }
  /** Closed positions already enriched for the history view (closed and
   * cycle PnL; `ops` is the wallet's whole list: a Zap Out's realized result
   * needs its opening and conversions). A Zap Out over a proven cycle counts
   * what actually arrived (slippage, fees, tips, rent); otherwise the LP PnL
   * of the closed history, whose all-time totals include liquidity moved
   * outside the app (the app's receipts alone would not). */
  async function observeClosedOperations(wallet: string, ops: Operation[]) {
    const entries: RealizedEntry[] = [];
    const now = d.now();
    for (const op of ops) {
      if (op.wallet !== wallet || op.input.action !== "close") continue;
      // The dollar world is out of this ledger in phase 2 (by mints): the
      // ledger's loss limit is one number per unit, SOL or US$ of the SOL
      // world, and a dollar-pool loss in `usd` would trip the GLOBAL kill
      // switch, which also refuses selling a token. A per-world breaker comes
      // with phase 3.
      if (operationWorldOf(op) === "USDC") continue;
      const at = op.closedPnl?.closedAt || op.createdAt;
      // Beyond the retention the record drops it anyway: no history scan.
      if (now - Date.parse(at) > REALIZED_RETENTION_MS) continue;
      const lp =
        op.closedPnl && op.closedPnl.status !== "unavailable"
          ? op.closedPnl
          : undefined;
      const realized = cycleProven(op) ? realizedExitPnl(op, ops) : undefined;
      if (!realized && !lp) continue;
      entries.push({
        id: op.id,
        at,
        sol: realized ? realized.sol : lp!.sol,
        // Real dollars on both sides: the shown `lp.usd` is the SOL result
        // at the exit's SOL price, which would count SOL's own move as a
        // loss of a dollar pool.
        usd: realized?.usd ?? lp?.usdHistorical,
        ...((realized?.usd ?? lp?.usdHistorical) !== undefined
          ? { usdReal: true as const }
          : {}),
        source: "closed",
        // Unsold by the owner's decision: counted at the withdrawal's
        // reference price (realized) or at the history's (lp), an estimate.
        ...(op.zapOut?.kept?.length ? { kept: true as const } : {}),
        ...(realized ? { proven: true as const } : {}),
      });
    }
    await recordRealized(wallet, entries);
  }
  async function status(wallet: string): Promise<AutomationSafetyStatus> {
    const record = await read(wallet);
    const config = record.autoTrip;
    const windowHours = config.lossWindowHours;
    const sol = evaluateLossTrip(
      record.realized,
      { ...config, lossUnit: "sol" },
      d.now(),
      record.resetAt,
    );
    const usdTotal = evaluateLossTrip(
      record.realized,
      { ...config, lossUnit: "usd" },
      d.now(),
      record.resetAt,
    );
    return {
      killSwitch: record.killSwitch,
      autoTrip: config,
      realized: {
        sol: sol.count ? sol.total : undefined,
        usd: usdTotal.count ? usdTotal.total : undefined,
        count: Math.max(sol.count, usdTotal.count),
        windowHours,
        ...(sol.kept || usdTotal.kept ? { kept: true as const } : {}),
      },
      notifications: { telegram: false, discord: false, webhook: false },
    };
  }
  return {
    read,
    status,
    activate,
    deactivate,
    assertAllowed,
    assertExitAllowed,
    saveAutoTrip,
    recordRealized,
    observeTvl,
    observePositions,
    observeClosedOperations,
  };
}

const runtime = globalThis as unknown as {
  binpilotAutomationSafety?: ReturnType<typeof createAutomationSafety>;
};
const safety = () =>
  (runtime.binpilotAutomationSafety ??= createAutomationSafety({
    get,
    create,
    replace,
    list,
    now: Date.now,
    network,
    // Lazy imports: rule services import this module for the guard.
    pauseExit: async (wallet, position, message) =>
      (await import("./position-exit")).pausePositionExit(
        wallet,
        position,
        message,
      ),
    pauseFollow: async (wallet, position, message) =>
      (await import("./range-follow")).pauseRangeFollower(
        wallet,
        position,
        message,
      ),
    pauseDuals: async (wallet) =>
      (await import("./auto-grid-dual-engine")).pauseRestoredDuals(wallet),
    pauseLadders: async (wallet) =>
      (await import("./split-ladder-store")).pauseRestoredLadders(wallet),
    pauseFees: async (wallet) =>
      (await import("./fees-above-engine")).pauseRestoredFeeRules(wallet),
    notify,
    log: (message) => console.error(message),
  }));

export const automationSafetyStatus = (wallet: string) =>
  safety().status(wallet);
/** The wallet's record (auto-trip settings and realized ledger). */
export const automationSafetyRecord = (wallet: string) => safety().read(wallet);
export const activateKillSwitch = (
  wallet: string,
  reason = "Pausa acionada por você.",
) => safety().activate(wallet, "manual", reason);
export const deactivateKillSwitch = (wallet: string) =>
  safety().deactivate(wallet);
export const saveAutoTripConfig = (wallet: string, input: unknown) =>
  safety().saveAutoTrip(wallet, input);
/** Automation entry points call this before building or signing. */
export const assertAutomationAllowed = (wallet: string) =>
  safety().assertAllowed(wallet);
export async function automationPaused(wallet: string) {
  try {
    await safety().assertAllowed(wallet);
    return false;
  } catch {
    return true;
  }
}
/** The TP/SL's entry points (its monitor, its exits, their renewals and
 * sales): only the owner's pause refuses them, an automatic trip does not. */
export const assertExitAutomationAllowed = (wallet: string) =>
  safety().assertExitAllowed(wallet);
export async function exitAutomationPaused(wallet: string) {
  try {
    await safety().assertExitAllowed(wallet);
    return false;
  } catch {
    return true;
  }
}
/** Fire-and-forget observers: an auto-trip failure never breaks the caller. */
function background(task: () => Promise<unknown>) {
  try {
    void task().catch((error) =>
      console.error(
        "[automações] Proteção automática:",
        redactSecrets(error instanceof Error ? error.message : String(error)),
      ),
    );
  } catch {
    /* never throw into a monitor or a request */
  }
}
export const recordRealizedPnl = (wallet: string, entries: RealizedEntry[]) =>
  background(() => safety().recordRealized(wallet, entries));
export const observePoolTvl = (
  wallet: string,
  pool: string,
  value: number,
  pair?: string,
) => background(() => safety().observeTvl(wallet, pool, value, pair));
export const observePortfolioForSafety = (
  wallet: string,
  positions: Position[],
) => background(() => safety().observePositions(wallet, positions));
export const observeClosedOperationsForSafety = (
  wallet: string,
  ops: Operation[],
) => background(() => safety().observeClosedOperations(wallet, ops));
/** The same observation, awaited: an engine service sees its errors and
 * bounds its look (closed-pnl-observer.ts). */
export const observeClosedOperationsNow = (wallet: string, ops: Operation[]) =>
  safety().observeClosedOperations(wallet, ops);
