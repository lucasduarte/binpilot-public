import { headroomPercent } from "./headroom";
import Decimal from "decimal.js";
import { autoGridTriggerMode, gridLive } from "./auto-grid-policy";
import type { AutoGridDualRule } from "./auto-grid-dual-policy";
import {
  dualAutoRebalanceOn,
  dualCurrentShape,
} from "./auto-grid-dual-auto-rebalance";
import { describeError } from "./http-errors";
import type { NotificationEvent } from "./notify";
import {
  QUOTE_DECIMALS,
  ruleQuote,
  SOL_MINT,
  USDC_MINT,
  type Quote,
} from "./quote";
import type { RangeFollowRule } from "./types";
import {
  simulateDual,
  simulateGrid,
  type SimCandle,
  type SimResult,
} from "./trigger-advice-model";
import { GT_CANDLE_MINUTES } from "./trigger-advice-candles";
import {
  ADVICE_CANDIDATES,
  adviceDue,
  decideAdvice,
  dualTriggerProblem,
  gridTriggerProblem,
  rememberTold,
  rollingWindows,
  toldAdvice,
  triggerStats,
  type AdviceComparison,
  type AdviceNotified,
} from "./trigger-advice-policy";
import {
  adviceDetails,
  dualAdviceSettings,
  gridAdviceSettings,
  type TriggerAdvice,
} from "./trigger-advice-view";

export const TRIGGER_ADVICE_KIND = "trigger-advice";
export const TRIGGER_ADVICE_INTERVAL_MS = 12 * 60 * 60_000;
/** The supervisor looks this often whether a run is due. */
export const TRIGGER_ADVICE_TICK_MS = 10 * 60_000;
/** Nothing in the first minutes after the engine starts (it is busy then). */
export const TRIGGER_ADVICE_START_DELAY_MS = 5 * 60_000;
/** At most this many positions a run (the candles' API is shared). */
export const TRIGGER_ADVICE_MAX_TARGETS = 30;
export const TRIGGER_ADVICE_MAX_SKIPPED = 30;
/** At most this many notices a run (the rest wait for the next run): a burst
 * never takes the rate limit's slots from the other notices. */
export const TRIGGER_ADVICE_MAX_NOTICES = 5;
export const ADVICE_TX_SOL = 0.00008;
/** The Auto Grid's hand when its cycle does not say it (and the SOL price
 * when unknown): only the transaction costs' share depends on it. */
const DEFAULT_HAND: Record<Quote, number> = { SOL: 1, USDC: 1000 };
const FALLBACK_SOL_USD = 150;

export type TriggerAdviceRecord = {
  version: 1;
  wallet: string;
  lastRunAt?: string;
  /** Positions looked at by the last run. */
  checked: number;
  advice: TriggerAdvice[];
  /** Positions the last run could not judge, and why. */
  skipped: { position: string; pair?: string; why: string }[];
  /** What was told per position in the last 7 days (dedupe; a record of
   * before the list holds only the last one). */
  notified: Record<string, AdviceNotified[] | AdviceNotified>;
};

export type AdvicePoolMeta = {
  binStep: number;
  /** Base fee, percent (0.2 = 0.2%). */
  feePercent: number;
  mintX: string;
  mintY: string;
  name?: string;
};

export type TriggerAdvisorDeps = {
  wallet: () => string | undefined;
  grids: (wallet: string) => Promise<RangeFollowRule[]>;
  /** Empty while the dual is switched off. */
  duals: (wallet: string) => Promise<AutoGridDualRule[]>;
  /** A dual position's value now (SOL; US$ in the dollar world), for its
   * transactions' share of it; undefined when unknown (no advice then). */
  dualValue: (
    rule: AutoGridDualRule,
  ) => Promise<{ sol?: number; usd?: number } | undefined>;
  pool: (address: string) => Promise<AdvicePoolMeta | undefined>;
  candles: (pool: string, tokenMint: string) => Promise<SimCandle[]>;
  solUsd: () => number | undefined;
  read: (wallet: string) => Promise<TriggerAdviceRecord | null | undefined>;
  write: (wallet: string, record: TriggerAdviceRecord) => Promise<void>;
  /** Resolves once the delivery ended: true when a channel delivered it (or
   * the owner silenced its type on Telegram), false when it was not
   * (dropped by the rate limit, every channel failed, none configured). */
  notify: (event: NotificationEvent) => Promise<boolean>;
  log: (message: string) => void;
  now?: () => number;
  /** Lets the event loop breathe between simulations. */
  yieldNow?: () => Promise<void>;
  /** When the engine started (the start delay counts from it). */
  startedAt?: number;
  /** The engine is stopping: a run in flight ends between two positions,
   * storing and telling nothing. */
  stopping?: () => boolean;
};

type Target = {
  kind: "grid" | "dual";
  position: string;
  pool: string;
  pair?: string;
  current: number;
  /** The token whose price (in the other token) is simulated. */
  tokenMint: string;
  /** What the simulation took from the rule besides the trigger. */
  settings: string;
  simulate: (candles: readonly SimCandle[], trigger: number) => SimResult;
  problemOf: (trigger: number) => string | undefined;
};

export type TriggerAdviceCheck = {
  position: string;
  pair?: string;
  kind: "grid" | "dual";
  current: number;
  outcome: "advice" | "none" | "skipped";
  suggested?: number;
  gainPp?: number;
  wins?: number;
  why?: string;
  windows?: number;
  /** Mean result per window and trigger (p.p./week), for the on-demand look. */
  means?: Record<string, number>;
  comparisons?: AdviceComparison[];
};

export type TriggerAdviceRun = {
  record: TriggerAdviceRecord;
  checks: TriggerAdviceCheck[];
  notified: number;
  dryRun: boolean;
};

const quoteMint = (quote: Quote) => (quote === "USDC" ? USDC_MINT : SOL_MINT);

function gridTarget(
  rule: RangeFollowRule,
  meta: AdvicePoolMeta,
  solUsd: number,
): Target | { skip: string } {
  const s = rule.grid!.settings;
  if (autoGridTriggerMode(s) !== "price")
    return { skip: "gatilho no modelo antigo (distância até a borda)" };
  // The simulation places the whole range under the price: it would judge
  // another grid than this one.
  if (headroomPercent(s))
    return { skip: "faixa com espaço acima do preço, que a simulação não faz" };
  const mintX = rule.mintX ?? meta.mintX,
    mintY = rule.mintY ?? meta.mintY;
  const quote = ruleQuote({ quote: rule.quote, mintX, mintY });
  const tokenMint = mintX === quoteMint(quote) ? mintY : mintX;
  const start = rule.grid!.cycle?.startSol;
  const hand =
    start && /^\d+$/.test(start) && start !== "0"
      ? new Decimal(start)
          .div(new Decimal(10).pow(QUOTE_DECIMALS[quote]))
          .toNumber()
      : DEFAULT_HAND[quote];
  const txFraction =
    (quote === "SOL" ? ADVICE_TX_SOL : ADVICE_TX_SOL * solUsd) / hand;
  return {
    kind: "grid",
    position: rule.position,
    pool: rule.pool,
    pair: meta.name,
    current: s.triggerPercent,
    tokenMint,
    settings: gridAdviceSettings(s),
    simulate: (candles, trigger) =>
      simulateGrid(candles, {
        width: s.widthPercent / 100,
        trigger: trigger / 100,
        binStep: meta.binStep / 10_000,
        fee: meta.feePercent / 100,
        txFraction,
        candleMinutes: GT_CANDLE_MINUTES,
        rebuildPercent: s.rebuildAbovePercent / 100,
        rebuildMinutes: s.rebuildAboveMinutes,
        minRise: 0.01,
      }),
    problemOf: (trigger) => gridTriggerProblem(s, meta.binStep, trigger),
  };
}

function dualTarget(
  rule: AutoGridDualRule,
  meta: AdvicePoolMeta,
  solUsd: number,
  value: { sol?: number; usd?: number } | undefined,
): Target | { skip: string } {
  const s = rule.settings;
  const usd = rule.mintY === USDC_MINT;
  const hand = usd ? value?.usd : value?.sol;
  if (hand === undefined || !Number.isFinite(hand) || hand <= 0)
    return { skip: "sem o valor da posição para pesar o custo das transações" };
  // Pool price space (Y per X): the token X above, the Y below.
  const txFraction = (usd ? ADVICE_TX_SOL * solUsd : ADVICE_TX_SOL) / hand;
  const shape = dualCurrentShape(rule);
  return {
    kind: "dual",
    position: rule.position,
    pool: rule.pool,
    pair: meta.name,
    current: s.autoRebalance!.triggerPercent,
    tokenMint: rule.mintX,
    settings: dualAdviceSettings(s, shape),
    simulate: (candles, trigger) =>
      simulateDual(candles, {
        above: s.abovePercent / 100,
        below: s.belowPercent / 100,
        shape,
        trigger: trigger / 100,
        binStep: meta.binStep / 10_000,
        fee: meta.feePercent / 100,
        txFraction,
        candleMinutes: GT_CANDLE_MINUTES,
        up: {
          follow: s.up.follow,
          trigger: Math.max(s.up.triggerPercent, 1) / 100,
        },
        down: {
          follow: s.down.follow,
          trigger: Math.max(s.down.triggerPercent, 1) / 100,
        },
        rebuildPercent: s.rebuildAbovePercent / 100,
        rebuildMinutes: s.rebuildAboveMinutes,
      }),
    problemOf: (trigger) => dualTriggerProblem(s, meta.binStep, trigger),
  };
}

export function createTriggerAdvisor(deps: TriggerAdvisorDeps) {
  const now = deps.now ?? Date.now;
  const yieldNow =
    deps.yieldNow ?? (() => new Promise<void>((r) => setImmediate(r)));
  const startedAt = deps.startedAt ?? now();
  let running: Promise<TriggerAdviceRun | undefined> | undefined;

  async function judge(target: Target): Promise<TriggerAdviceCheck> {
    const base = {
      position: target.position,
      pair: target.pair,
      kind: target.kind,
      current: target.current,
    };
    const candles = await deps.candles(target.pool, target.tokenMint);
    const windows = rollingWindows(candles, GT_CANDLE_MINUTES);
    const triggers = [...new Set([...ADVICE_CANDIDATES, target.current])];
    const stats = [];
    for (const trigger of triggers) {
      const results: SimResult[] = [];
      // One window at a time (a few ms each): the engine's loop is never
      // held for a whole trigger.
      for (const window of windows) {
        results.push(target.simulate(window, trigger));
        await yieldNow();
      }
      stats.push(triggerStats(trigger, results));
    }
    const decision = decideAdvice(target.current, stats, target.problemOf);
    const means = Object.fromEntries(
      stats.map((s) => [String(s.trigger), Number(s.meanPp.toFixed(3))]),
    );
    return decision.kind === "advice"
      ? {
          ...base,
          outcome: "advice",
          suggested: decision.suggested,
          windows: decision.windows,
          why: decision.reason,
          means,
          comparisons: decision.comparisons,
          gainPp: decision.gainPp,
          wins: decision.wins,
        }
      : {
          ...base,
          outcome: "none",
          why: decision.why,
          windows: windows.length,
          means,
          comparisons: decision.comparisons,
        };
  }

  async function targetsOf(wallet: string) {
    const out: (Target | { position: string; pair?: string; skip: string })[] =
      [];
    const solUsd = deps.solUsd() ?? FALLBACK_SOL_USD;
    const grids = (await deps.grids(wallet)).filter(
      (rule) => gridLive(rule) && rule.wallet === wallet,
    );
    const duals = (await deps.duals(wallet)).filter(
      (rule) =>
        rule.state !== "ended" &&
        rule.wallet === wallet &&
        dualAutoRebalanceOn(rule.settings),
    );
    for (const rule of grids) {
      if (out.length >= TRIGGER_ADVICE_MAX_TARGETS) break;
      const meta = await deps.pool(rule.pool).catch(() => undefined);
      if (!meta) {
        out.push({ position: rule.position, skip: "pool sem dados no índice" });
        continue;
      }
      const t = gridTarget(rule, meta, solUsd);
      out.push(
        "skip" in t
          ? { position: rule.position, pair: meta.name, skip: t.skip }
          : t,
      );
    }
    for (const rule of duals) {
      if (out.length >= TRIGGER_ADVICE_MAX_TARGETS) break;
      const meta = await deps.pool(rule.pool).catch(() => undefined);
      if (!meta) {
        out.push({ position: rule.position, skip: "pool sem dados no índice" });
        continue;
      }
      const value = await deps.dualValue(rule).catch(() => undefined);
      const t = dualTarget(rule, meta, solUsd, value);
      out.push(
        "skip" in t
          ? { position: rule.position, pair: meta.name, skip: t.skip }
          : t,
      );
    }
    return out;
  }

  async function runOnce(
    dryRun: boolean,
  ): Promise<TriggerAdviceRun | undefined> {
    const wallet = deps.wallet();
    if (!wallet) return undefined;
    const at = new Date(now()).toISOString();
    const previous = await deps.read(wallet);
    const targets = await targetsOf(wallet);
    const checks: TriggerAdviceCheck[] = [];
    const advice: TriggerAdvice[] = [];
    const skipped: TriggerAdviceRecord["skipped"] = [];
    for (const target of targets) {
      if (deps.stopping?.()) return undefined;
      if ("skip" in target) {
        skipped.push({
          position: target.position,
          pair: target.pair,
          why: target.skip,
        });
        continue;
      }
      try {
        const check = await judge(target);
        checks.push(check);
        if (check.outcome === "advice") {
          advice.push({
            position: target.position,
            pool: target.pool,
            kind: target.kind,
            ...(target.pair ? { pair: target.pair } : {}),
            current: target.current,
            suggested: check.suggested!,
            gainPp: Number(check.gainPp!.toFixed(3)),
            wins: check.wins!,
            windows: check.windows!,
            reason: check.why!,
            computedAt: at,
            settings: target.settings,
          });
        }
      } catch (error) {
        const why = describeError(error).slice(0, 200);
        deps.log(`[gatilho] ${target.pair ?? target.position}: ${why}`);
        skipped.push({ position: target.position, pair: target.pair, why });
        checks.push({
          position: target.position,
          pair: target.pair,
          kind: target.kind,
          current: target.current,
          outcome: "skipped",
          why,
        });
      }
    }
    // Only the positions still open keep their "already told" marks.
    const open = new Set(targets.map((t) => t.position));
    const notified: Record<string, AdviceNotified[]> = {};
    for (const [position, marks] of Object.entries(previous?.notified ?? {})) {
      const kept = toldAdvice(marks, now());
      if (open.has(position) && kept.length) notified[position] = kept;
    }
    let told = 0;
    let waiting = 0;
    if (!dryRun)
      for (const a of advice) {
        if (!adviceDue(notified[a.position], a, now())) continue;
        // Past the cap, or the engine stopping: a later run tells it.
        if (told >= TRIGGER_ADVICE_MAX_NOTICES || deps.stopping?.()) {
          waiting++;
          continue;
        }
        // One at a time, awaited: marked only once delivered.
        const delivered = await deps.notify({
          type: "trigger-advice",
          level: "info",
          title: "Sugestão de gatilho",
          wallet,
          pool: a.pool,
          ...(a.pair ? { pair: a.pair } : {}),
          position: a.position,
          details: adviceDetails(a),
          subject: `trigger-advice:${a.position}:${a.current}:${a.suggested}:${a.computedAt}`,
          ...(a.kind === "grid" ? { autoGrid: true as const } : {}),
        });
        if (!delivered) {
          waiting++;
          continue;
        }
        notified[a.position] = rememberTold(notified[a.position], a, at);
        told++;
      }
    const record: TriggerAdviceRecord = {
      version: 1,
      wallet,
      lastRunAt: at,
      checked: targets.length,
      advice,
      skipped: skipped.slice(0, TRIGGER_ADVICE_MAX_SKIPPED),
      notified,
    };
    if (!dryRun) await deps.write(wallet, record);
    deps.log(
      `[gatilho] ${dryRun ? "Simulação sob demanda" : "Rodada"}: ${targets.length} posição(ões), ${advice.length} sugestão(ões), ${skipped.length} sem análise, ${told} aviso(s)${waiting ? `, ${waiting} para a próxima rodada` : ""}.`,
    );
    return { record, checks, notified: told, dryRun };
  }

  /** One run (the on-demand one too): never two at a time. */
  function run(options: { dryRun?: boolean } = {}) {
    if (running) return running;
    running = runOnce(!!options.dryRun).finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    run,
    /** The supervisor's look: a run when the last one is 12 h old. */
    async tick() {
      if (now() - startedAt < TRIGGER_ADVICE_START_DELAY_MS) return;
      const wallet = deps.wallet();
      if (!wallet) return;
      const last = Date.parse((await deps.read(wallet))?.lastRunAt ?? "");
      if (Number.isFinite(last) && now() - last < TRIGGER_ADVICE_INTERVAL_MS)
        return;
      await run();
    },
    /** What is stored (the panel's and the control route's read). */
    async view() {
      const wallet = deps.wallet();
      return wallet ? ((await deps.read(wallet)) ?? null) : null;
    },
  };
}

/** `/engine/control/trigger-advice` (local control token only): GET the
 * stored record; POST runs the advisor now, `{"dryRun": true}` to compute
 * without storing or telling. Read-only either way. */
export async function handleTriggerAdvice(
  method: string,
  body: Buffer,
  advisor: () => Promise<ReturnType<typeof createTriggerAdvisor>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (method === "GET")
    return { status: 200, body: { record: await (await advisor()).view() } };
  if (method !== "POST")
    return { status: 405, body: { error: "Use GET ou POST." } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8") || "{}");
  } catch {
    return { status: 400, body: { error: "Corpo inválido (JSON)." } };
  }
  const dryRun =
    typeof parsed === "object" &&
    parsed !== null &&
    (parsed as { dryRun?: unknown }).dryRun === true;
  try {
    const result = await (await advisor()).run({ dryRun });
    return result
      ? { status: 200, body: { ...result } }
      : { status: 409, body: { error: "Cofre do engine sem carteira." } };
  } catch (error) {
    return { status: 500, body: { error: describeError(error) } };
  }
}
