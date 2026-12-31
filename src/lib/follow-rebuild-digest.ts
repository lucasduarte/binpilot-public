import Decimal from "decimal.js";
import { get, list, put, remove } from "./store";
import {
  moveMessageOpen,
  notify,
  notifyDelivered,
  type NotificationEvent,
} from "./notify";
import { logSwallowed, telegramTrail } from "./diagnostic-log";
import { gridName, gridNoticeFlags } from "./auto-grid-policy";
import { QUOTE_DECIMALS, type Quote } from "./quote";
import { headlineTitle, ptSignedAmount } from "./grid-notice";
import {
  addClaimedFees,
  claimedFeesWords,
  type ClaimedFees,
  type FeeTokens,
} from "./claimed-fees";

/** "🔝 PAIR: refez a faixa acima do topo" (the follower rebuilding the
 * range above the top) at most once an hour per position.
 *
 * A grid in a market that keeps rising rebuilds many times in a row; one
 * message each is noise. The first rebuild after a quiet hour goes out right
 * away as the normal notice; the next ones within the hour are counted, and
 * when the hour ends ONE short summary goes out ("🔝 PAIR: refez a faixa N
 * vezes na última hora · +X SOL", with the Solscan link of the last
 * rebuild). A message of either kind restarts the hour.
 *
 * The counter is persisted (store kind `follow-rebuild-digest`, one record per
 * position): a restart neither loses it nor sends it twice (the summary has a
 * stable subject, so the notifier's own 24 h dedupe covers a crash between
 * the delivery and the write that clears the counter). The engine's one-minute
 * service tick calls `flushDueRebuildDigests`, so a summary whose hour ended
 * while the engine was down goes out when it is back.
 *
 * Only the rebuild is digested: failures, attention notices and the
 * rebalance notice are never held here. */
export const REBUILD_DIGEST_KIND = "follow-rebuild-digest";
export const REBUILD_DIGEST_WINDOW_MS = 60 * 60_000;
/** A summary the notifier did not deliver waits this long for its next try. */
export const REBUILD_DIGEST_RETRY_MS = 5 * 60_000;

/** One rebuild: the cycle it closed and what the owner reads of it. */
export type RebuildEntry = {
  /** The cycle the rebuild closed (its number, 1-based). */
  cycle: number;
  /** What the cycle gained (the quote's atomic units: lamports for SOL,
   * millionths for USDC); absent when it cannot be told. */
  gain?: string;
  minBin: number;
  maxBin: number;
  activeId: number;
  signature?: string;
  /** The fees it collected to the wallet, and how to name them. */
  fees?: ClaimedFees;
  feeTokens?: FeeTokens;
};
export type RebuildDigestState = {
  wallet: string;
  pool: string;
  position: string;
  accumulate?: boolean;
  /** Dollar world ONLY (absent for SOL, so a SOL record keeps its JSON): the
   * gains are then USDC atomic units and the summary says them in US$. */
  quote?: "USDC";
  /** When a rebuild message (the first one, or a summary) last went out:
   * the hour counts from it (ms). */
  sentAt: number;
  /** The rebuilds held for the summary. */
  pending?: {
    count: number;
    firstCycle: number;
    lastCycle: number;
    /** Sum of the cycles' gains (quote atomic units); `gainUnknown`: one of them had
     * none, so the sum is left out of the text. */
    gain: string;
    gainUnknown?: true;
    /** When the first of them was held (ms): part of the summary's subject. */
    since: number;
    /** The fees they collected to the wallet (summed) and their tokens. */
    fees?: ClaimedFees;
    feeTokens?: FeeTokens;
    last: Pick<RebuildEntry, "minBin" | "maxBin" | "activeId" | "signature">;
  };
  /** A summary that was not delivered: not tried again before this (ms). */
  retryAt?: number;
};
type Who = Pick<RebuildDigestState, "wallet" | "pool" | "position" | "quote">;

/** A signed gain in its world, pt-BR: "+0,1 SOL" or, in the dollar world,
 * "+$1,50" (from the quote's atomic units). */
const gainText = (atomic: string, quote: Quote = "SOL") =>
  ptSignedAmount(
    new Decimal(atomic)
      .div(new Decimal(10).pow(QUOTE_DECIMALS[quote]))
      .toNumber(),
    quote,
  );

/** The summary notice of the held rebuilds. Pure. */
export function rebuildDigestEvent(
  state: RebuildDigestState,
): NotificationEvent | undefined {
  const p = state.pending;
  if (!p) return undefined;
  const times = p.count === 1 ? "1 vez" : `${p.count} vezes`;
  const gain = p.gainUnknown ? undefined : gainText(p.gain, state.quote);
  const fees = claimedFeesWords(p.fees, p.feeTokens);
  const headline = {
    emoji: "🔝",
    text: `: refez a faixa ${times} na última hora${gain ? ` · ${gain}` : ""}${fees ? ` · ${fees}` : ""}`,
  };
  return {
    type: "follow-moved",
    level: "info",
    wallet: state.wallet,
    pool: state.pool,
    position: state.position,
    title: headlineTitle(gridName(), headline),
    details: [],
    headline,
    ...(p.last.signature ? { signature: p.last.signature } : {}),
    // Stable for this batch: a delivery that raced a restart is not sent
    // twice (the notifier's dedupe), and the next batch is another subject.
    subject: `${state.position}:rebuild-digest:${p.since}`,
    ...gridNoticeFlags({ settings: {} }),
  };
}

export type RebuildDigestDependencies = {
  get: <T>(kind: string, id: string, wallet?: string) => Promise<T | null>;
  put: <T>(kind: string, id: string, wallet: string, value: T) => Promise<void>;
  list: <T>(kind: string) => Promise<T[]>;
  remove: (kind: string, id: string) => Promise<void>;
  now: () => number;
  /** Fire and forget, like every follower notice. */
  notify: (event: NotificationEvent) => void;
  /** The movement has its message open on Telegram (it was told as it began,
   * or as a try failed): its end rewrites it, and is never held. Absent:
   * never. */
  moveOpen?: (event: NotificationEvent) => Promise<boolean>;
  /** True when a channel delivered it (or the owner silenced it). */
  notifyDelivered: (event: NotificationEvent) => Promise<boolean>;
  trail: (event: string, fields: Record<string, unknown>) => void;
};

const idOf = (wallet: string, position: string) => `${wallet}:${position}`;

export function createRebuildDigest(d: RebuildDigestDependencies) {
  /** One position's reads and writes in order (a record and a flush of the
   * same position never interleave). */
  const queues = new Map<string, Promise<unknown>>();
  function exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (queues.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(run);
    queues.set(id, result);
    void result
      .finally(() => {
        if (queues.get(id) === result) queues.delete(id);
      })
      .catch(() => undefined);
    return result;
  }
  const note = (event: string, fields: Record<string, unknown>) => {
    try {
      d.trail(event, fields);
    } catch {
      /* diagnostics never hold a notice */
    }
  };
  const identity = (who: Who) => ({
    type: "follow-moved",
    position: who.position,
    pool: who.pool,
  });

  /** Send the held rebuilds as one summary; the counter is cleared only once
   * it was delivered. */
  async function flush(state: RebuildDigestState, now: number) {
    const event = rebuildDigestEvent(state);
    if (!event) return false;
    let delivered = false;
    try {
      delivered = await d.notifyDelivered(event);
    } catch (error) {
      logSwallowed("follow-rebuild-digest:flush#1", error);
    }
    const id = idOf(state.wallet, state.position);
    const next: RebuildDigestState = delivered
      ? { ...state, sentAt: now, pending: undefined, retryAt: undefined }
      : { ...state, retryAt: now + REBUILD_DIGEST_RETRY_MS };
    try {
      await d.put(REBUILD_DIGEST_KIND, id, state.wallet, next);
    } catch (error) {
      logSwallowed("follow-rebuild-digest:flush#2", error);
    }
    note("rebuild-digest", {
      ...identity(state),
      outcome: delivered ? "flushed" : "not-delivered",
      title: event.title,
      count: state.pending!.count,
      firstCycle: state.pending!.firstCycle,
      lastCycle: state.pending!.lastCycle,
      ...(delivered ? {} : { retryInMs: REBUILD_DIGEST_RETRY_MS }),
    });
    return delivered;
  }

  return {
    /** A rebuild that landed. `notice` is its normal notice: sent right away
     * when the position had a quiet hour, else held for the summary. Never
     * throws and never loses the notice: when the record cannot be read or
     * written, the notice goes out as it always did. */
    record(who: Who, entry: RebuildEntry, notice: NotificationEvent) {
      const id = idOf(who.wallet, who.position);
      return exclusive(id, async (): Promise<"immediate" | "held"> => {
        const now = d.now();
        // Held, the message of its start would read "refazendo a faixa" for
        // the rest of the hour. Over it, the end adds no message.
        if (
          await d
            .moveOpen?.(notice)
            .catch(
              (error) => (
                logSwallowed("follow-rebuild-digest:record#0", error),
                false
              ),
            )
        ) {
          d.notify(notice);
          note("rebuild-digest", {
            ...identity(who),
            outcome: "over-its-message",
          });
          return "immediate";
        }
        let state: RebuildDigestState | null;
        try {
          state = await d.get<RebuildDigestState>(
            REBUILD_DIGEST_KIND,
            id,
            who.wallet,
          );
        } catch (error) {
          logSwallowed("follow-rebuild-digest:record#1", error);
          d.notify(notice);
          return "immediate";
        }
        // An unreadable clock (in the future) is never a quiet hour.
        const age = state ? now - state.sentAt : Infinity;
        const hourEnded = age >= REBUILD_DIGEST_WINDOW_MS;
        if (!state?.pending && (!state || hourEnded)) {
          // Quiet: this one goes out now and starts the hour.
          try {
            await d.put<RebuildDigestState>(
              REBUILD_DIGEST_KIND,
              id,
              who.wallet,
              {
                ...who,
                sentAt: now,
              },
            );
          } catch (error) {
            logSwallowed("follow-rebuild-digest:record#2", error);
          }
          d.notify(notice);
          note("rebuild-digest", { ...identity(who), outcome: "immediate" });
          return "immediate";
        }
        const before = state?.pending;
        const next: RebuildDigestState = {
          ...who,
          sentAt: state?.sentAt ?? now,
          ...(state?.retryAt !== undefined ? { retryAt: state.retryAt } : {}),
          pending: {
            count: (before?.count ?? 0) + 1,
            firstCycle: before?.firstCycle ?? entry.cycle,
            lastCycle: entry.cycle,
            gain: new Decimal(before?.gain ?? "0")
              .plus(entry.gain ?? "0")
              .toFixed(0),
            ...(before?.gainUnknown || entry.gain === undefined
              ? { gainUnknown: true as const }
              : {}),
            since: before?.since ?? now,
            ...(() => {
              const fees = addClaimedFees(before?.fees, entry.fees);
              const feeTokens = entry.feeTokens ?? before?.feeTokens;
              return fees && feeTokens ? { fees, feeTokens } : {};
            })(),
            last: {
              minBin: entry.minBin,
              maxBin: entry.maxBin,
              activeId: entry.activeId,
              ...(entry.signature ? { signature: entry.signature } : {}),
            },
          },
        };
        try {
          await d.put<RebuildDigestState>(
            REBUILD_DIGEST_KIND,
            id,
            who.wallet,
            next,
          );
        } catch (error) {
          // Not held (nothing to count on): said as it always was.
          logSwallowed("follow-rebuild-digest:record#3", error);
          d.notify(notice);
          return "immediate";
        }
        note("notice-suppressed", {
          ...identity(who),
          title: notice.title,
          reason: "digest",
          pendingCount: next.pending!.count,
          sinceLastMs: age,
          digestInMs: Math.max(0, REBUILD_DIGEST_WINDOW_MS - age),
        });
        // The hour ended while rebuilds were held (the engine was down at
        // the time): this one closes the batch right now.
        if (hourEnded) await flush(next, now);
        return "held";
      });
    },
    /** The summaries whose hour has ended, and the records of positions that
     * had their quiet hour (nothing to remember): from the engine's tick.
     * Resolves to how many summaries were delivered. */
    async flushDue() {
      let all: RebuildDigestState[];
      try {
        all = await d.list<RebuildDigestState>(REBUILD_DIGEST_KIND);
      } catch (error) {
        logSwallowed("follow-rebuild-digest:flushDue#1", error);
        return 0;
      }
      let sent = 0;
      for (const seen of all) {
        if (!seen?.wallet || !seen.position) continue;
        const id = idOf(seen.wallet, seen.position);
        await exclusive(id, async () => {
          const now = d.now();
          const state = await d
            .get<RebuildDigestState>(REBUILD_DIGEST_KIND, id, seen.wallet)
            .catch(
              (error) => (
                logSwallowed("follow-rebuild-digest:flushDue#2", error),
                null
              ),
            );
          if (!state) return;
          const age = now - state.sentAt;
          if (!state.pending) {
            if (age >= 2 * REBUILD_DIGEST_WINDOW_MS)
              await d
                .remove(REBUILD_DIGEST_KIND, id)
                .catch((error) =>
                  logSwallowed("follow-rebuild-digest:flushDue#3", error),
                );
            return;
          }
          if (age < REBUILD_DIGEST_WINDOW_MS) return;
          if (state.retryAt !== undefined && now < state.retryAt) return;
          if (await flush(state, now)) sent++;
        }).catch((error) =>
          logSwallowed("follow-rebuild-digest:flushDue#4", error),
        );
      }
      return sent;
    },
  };
}

const runtime = globalThis as unknown as {
  binpilotRebuildDigest?: ReturnType<typeof createRebuildDigest>;
};
const digest = () =>
  (runtime.binpilotRebuildDigest ??= createRebuildDigest({
    get,
    put,
    list,
    remove,
    now: Date.now,
    notify,
    notifyDelivered,
    moveOpen: moveMessageOpen,
    trail: (event, fields) => telegramTrail().record(event, fields),
  }));

/** The follower's rebuild above the top landed: notice now, or held for the
 * hour's summary. Fire and forget, never throws. */
export function recordRebuild(
  who: Who,
  entry: RebuildEntry,
  notice: NotificationEvent,
) {
  void digest()
    .record(who, entry, notice)
    .catch((error) => {
      logSwallowed("follow-rebuild-digest:recordRebuild", error);
      notify(notice);
    });
}
let flushing: Promise<number> | undefined;
/** From the engine's one-minute tick. Never throws; a pass still going on
 * (a summary waiting for the notifier's retries) is not started twice. */
export function flushDueRebuildDigests() {
  flushing ??= digest()
    .flushDue()
    .catch((error) => {
      logSwallowed("follow-rebuild-digest:flushDueRebuildDigests", error);
      return 0;
    })
    .finally(() => {
      flushing = undefined;
    });
  return flushing;
}
