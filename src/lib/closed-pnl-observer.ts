import type {
  AutomationSafetyRecord,
  RealizedEntry,
} from "./automation-safety";
import type { Operation } from "./types";

/** The realized-loss breaker's look at the wallet's closed positions, on the
 * engine: what the history view feeds it (closed and cycle PnL), without the
 * panel. A manual close (panel, Telegram, claim + close, fees above) counts
 * like a TP/SL exit, whose trigger estimate is replaced by the verified
 * result. Nothing is read from the network unless a close is due: Meteora
 * indexes a close minutes after it lands, so each one is tried 1, 3, 10, 30
 * and 60 min after its completion, then hourly while it is in the loss
 * window, until its entry is proven (or can never be). The schedule lives in
 * memory: a restart starts it again. */

export const CLOSED_PNL_TICK_MS = 60_000;
export const CLOSED_PNL_RETRY_MINUTES = [1, 3, 10, 30, 60];
export const CLOSED_PNL_MAX_PER_TICK = 3;
const HOUR_MS = 3_600_000;

export type ClosedPnlObserverDependencies = {
  now: () => number;
  /** The vault's wallet; none = nothing to look at. */
  wallet: () => string | null | undefined;
  /** The engine is stopping: no new read starts. */
  stopping?: () => boolean;
  /** The wallet's automation-safety record (auto-trip settings, ledger). */
  record: (wallet: string) => Promise<AutomationSafetyRecord>;
  /** The wallet's operations written at or after `since` (an ISO stamp):
   * every close completed since then is among them. Local. */
  recent: (wallet: string, since: string) => Promise<Operation[]>;
  /** The wallet's whole list (openings, conversions). Local. */
  operations: (wallet: string) => Promise<Operation[]>;
  /** The history view's enrichment (position-pnl, cycle-pnl). */
  enrichClosed: (
    wallet: string,
    operations: Operation[],
  ) => Promise<Operation[]>;
  enrichCycle: (
    wallet: string,
    operations: Operation[],
    targets: Operation[],
  ) => Promise<Operation[]>;
  /** observeClosedOperations of the safety module, awaited. */
  observe: (wallet: string, operations: Operation[]) => Promise<void>;
  /** Runs the network reads with the background RPC priority. */
  background: <T>(run: () => Promise<T>) => Promise<T>;
  maxPerTick?: number;
};

/** The closes enrichClosedOperations and enrichCycleOperations look at. */
const enrichable = (op: Operation, wallet: string) =>
  op.wallet === wallet &&
  op.network === "mainnet-beta" &&
  op.input.action === "close" &&
  op.status === "completed" &&
  !!op.input.pool &&
  !!op.input.position;
const stamp = (value?: string) => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : undefined;
};
/** When the close completed (stamped when its status became completed). */
const completedAt = (op: Operation) =>
  stamp(op.metrics?.completedAt) ?? stamp(op.createdAt);
/** Where its backoff starts: a Zap Out's realized result can be proven only
 * once its conversions end, after the close itself. */
const anchorOf = (op: Operation) =>
  Math.max(
    completedAt(op) ?? -Infinity,
    stamp(op.metrics?.workflowCompletedAt) ?? -Infinity,
  );
/** The first try after `last` (the first one at all without it). */
export function closedPnlNextAttempt(anchor: number, last?: number) {
  for (const minutes of CLOSED_PNL_RETRY_MINUTES) {
    const at = anchor + minutes * 60_000;
    if (last === undefined || at > last) return at;
  }
  const end = anchor + CLOSED_PNL_RETRY_MINUTES.at(-1)! * 60_000;
  return end + (Math.floor((last! - end) / HOUR_MS) + 1) * HOUR_MS;
}
/** Only a Zap Out's realized result is ever proven (realizedExitPnl), and
 * only over an opening made here (cyclePnl): without one, the LP PnL it has
 * is all there will be. */
const provable = (close: Operation, all: Operation[]) =>
  !!close.input.zapOut &&
  all.some(
    (op) =>
      op.wallet === close.wallet &&
      op.network === close.network &&
      op.input.action === "open" &&
      op.input.position === close.input.position &&
      op.input.pool === close.input.pool &&
      op.steps.some((step) => step.status === "confirmed"),
  );

export function createClosedPnlObserver(d: ClosedPnlObserverDependencies) {
  /** Last try per close id. */
  const tried = new Map<string, number>();
  /** Closes whose recorded LP PnL can never be proven. */
  const settled = new Set<string>();
  return {
    async tick() {
      const wallet = d.wallet();
      if (!wallet) return;
      const record = await d.record(wallet);
      if (!record.autoTrip.lossEnabled) {
        tried.clear();
        settled.clear();
        return;
      }
      const now = d.now();
      // Evidence before the reset is ignored by the breaker: not read either.
      const since = Math.max(
        now - record.autoTrip.lossWindowHours * HOUR_MS,
        stamp(record.resetAt) ?? -Infinity,
      );
      const closes = (
        await d.recent(wallet, new Date(since).toISOString())
      ).filter(
        (op) =>
          enrichable(op, wallet) && (completedAt(op) ?? -Infinity) >= since,
      );
      const present = new Set(closes.map((op) => op.id));
      for (const id of tried.keys()) if (!present.has(id)) tried.delete(id);
      for (const id of settled) if (!present.has(id)) settled.delete(id);
      const entries = new Map(record.realized.map((e) => [e.id, e]));
      // The breaker skips an entry without a value in its unit (Meteora's
      // history can lack the SOL value at first): it is read again.
      // So is a dollar value written before entries were in real dollars
      // (the SOL result converted): it would count SOL's own move.
      const unit = record.autoTrip.lossUnit;
      const counted = (entry?: RealizedEntry) =>
        entry?.source === "closed" &&
        Number.isFinite(entry[unit]) &&
        (unit !== "usd" || !!entry.usdReal || !!entry.proven);
      const due = closes
        .filter((op) => {
          const entry = entries.get(op.id);
          // A proven result is final; so is the LP PnL of a plain close (or
          // of a Zap Out opened elsewhere) once it counts.
          if (entry?.proven) return false;
          if (counted(entry) && (!op.input.zapOut || settled.has(op.id)))
            return false;
          return true;
        })
        .map((op) => ({
          op,
          at: closedPnlNextAttempt(anchorOf(op), tried.get(op.id)),
        }))
        .filter((item) => item.at <= now)
        .sort((a, b) => a.at - b.at || a.op.id.localeCompare(b.op.id))
        .slice(0, d.maxPerTick ?? CLOSED_PNL_MAX_PER_TICK);
      if (!due.length) return;
      // Counted before reading: a failure waits for the next due time.
      for (const { op } of due) tried.set(op.id, now);
      const all = await d.operations(wallet);
      const byId = new Map(all.map((op) => [op.id, op]));
      const targets = due
        .map(({ op }) => byId.get(op.id))
        .filter((op): op is Operation => !!op && enrichable(op, wallet))
        .filter((op) => {
          if (!counted(entries.get(op.id)) || provable(op, all)) return true;
          settled.add(op.id);
          return false;
        });
      if (!targets.length || d.stopping?.()) return;
      const ids = new Set(targets.map((op) => op.id));
      const positions = new Set(targets.map((op) => op.input.position));
      // enrichClosedOperations takes the first 20 closes it is given: only
      // the due ones (with any other close of their positions), beside every
      // other operation of the wallet (openings and conversions).
      const scoped = all.filter(
        (op) =>
          !enrichable(op, wallet) ||
          ids.has(op.id) ||
          positions.has(op.input.position),
      );
      const enriched = await d.background(async () => {
        const closed = await d.enrichClosed(wallet, scoped);
        if (d.stopping?.()) return undefined;
        const cycles = new Map(
          (
            await d.enrichCycle(
              wallet,
              closed,
              closed.filter((op) => ids.has(op.id)),
            )
          ).map((op) => [op.id, op]),
        );
        return closed.map((op) => cycles.get(op.id) ?? op);
      });
      // The engine stopped meanwhile (lease lost, vault locked, store about
      // to close): nothing is written; the next start reads them again.
      if (!enriched || d.stopping?.()) return;
      await d.observe(wallet, enriched);
    },
  };
}
