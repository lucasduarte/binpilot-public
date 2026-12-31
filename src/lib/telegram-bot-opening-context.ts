import { logSwallowed } from "./diagnostic-log";
import { quoteOfPool } from "./quote";
import { bounded } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";
import {
  closedPositionsOf,
  closedSince,
  dayNoticeLine,
  poolToken,
  tokenXrayLine,
} from "./telegram-opening-context";
import type { Pool } from "./types";

/** The reads behind an opening review's "raio-x" of the token and the
 * day's notice (telegram-opening-context.ts). The two lines are read apart
 * and each read has its own bound: one that fails or runs late leaves its
 * own part out, never the other line (the 90 days' history takes tens of
 * seconds when it is not cached, the day's notice needs none of it). The
 * review is never held past the bound nor refused for them. */

/** How long an opening's review waits for the raio-x, counted from when it
 * is asked. The plan itself takes longer: the lines are asked before it and
 * collected after. */
export const OPENING_CONTEXT_WAIT_MS = 1500;
/** The same for the day's notice, which has more to it: with ⚡ Modo rápido
 * on it decides whether the tap sends or stops at its review, and its read
 * (each close's result, from Meteora) takes a second or two. Only an
 * opening made within 24 h of a close waits for it, and only past the
 * plan's own time. */
export const DAY_NOTICE_WAIT_MS = 4000;
/** `closedPnl` reads the results of this many closes a call (position-pnl's
 * ENRICHED_CLOSES; not imported: that module is loaded only when a result
 * is asked). A day with more closes is asked in parts, side by side, up to
 * DAY_RESULT_READS of them: what is past that stays unread and is said so. */
export const DAY_RESULTS_PER_READ = 20;
export const DAY_RESULT_READS = 5;
const DAY_MS = 24 * 3_600_000;

export type OpeningContext = {
  lines: string[];
  /** The day's notice is among the lines (the day in the red, or a close
   * of the day still without a result): the review is shown even with
   * ⚡ Modo rápido on (a notice nobody reads says nothing). */
  brake: boolean;
};

/** What the token already has open and how its closes went. The history
 * that does not answer in time leaves its half out (and keeps running: the
 * next opening finds it cached). */
async function xrayLine(bot: BotContext, wallet: string, pool: Pool) {
  // Asked only for a pool with a token: nothing to say about the others.
  if (!poolToken(pool)) return undefined;
  const { d } = bot;
  const [snapshot, history] = await Promise.all([
    bounded(
      d
        .portfolio(wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:openingContext#1", error),
            undefined
          ),
        ),
      OPENING_CONTEXT_WAIT_MS,
      undefined,
    ),
    bounded(
      Promise.resolve(
        d
          .closedHistory?.(wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:openingContext#2", error),
              undefined
            ),
          ),
      ),
      OPENING_CONTEXT_WAIT_MS,
      undefined,
    ),
  ]);
  if (!snapshot) return undefined;
  return tokenXrayLine({
    pool,
    positions: snapshot.positions,
    ...(history
      ? { closed: history.positions, partial: !!history.partial }
      : {}),
  });
}

/** The day's notice: the closes of the last 24 h, by the bot's own record
 * of them, each with its result. When the results do not come in time, what
 * the record alone says stands: a close without a result is said as one. */
async function dayLine(bot: BotContext, wallet: string, pool: Pool) {
  const { d } = bot;
  const until = Date.now() + DAY_NOTICE_WAIT_MS;
  const world = quoteOfPool(pool) === "USDC" ? "USDC" : "SOL";
  const operations = await bounded(
    d
      .operations(wallet)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:openingContext#3", error),
          undefined
        ),
      ),
    DAY_NOTICE_WAIT_MS,
    undefined,
  );
  if (!operations) return undefined;
  const closes = closedSince(operations, d.now() - DAY_MS);
  if (!closes.length) return undefined;
  const known = dayNoticeLine(closedPositionsOf(closes), world);
  const parts: (typeof closes)[] = [];
  for (
    let at = 0;
    at < closes.length && parts.length < DAY_RESULT_READS;
    at += DAY_RESULTS_PER_READ
  )
    parts.push(closes.slice(at, at + DAY_RESULTS_PER_READ));
  const rest = closes.slice(parts.length * DAY_RESULTS_PER_READ);
  const read = await bounded(
    Promise.all(
      parts.map((part) =>
        Promise.resolve(d.closedPnl?.(wallet, part)).then(
          (enriched) => enriched ?? part,
        ),
      ),
    )
      .then((enriched) => ({
        line: dayNoticeLine(
          closedPositionsOf([...enriched.flat(), ...rest]),
          world,
        ),
      }))
      .catch(
        (error) => (
          logSwallowed("telegram-bot:openingContext#4", error),
          undefined
        ),
      ),
    Math.max(0, until - Date.now()),
    undefined,
  );
  return read ? read.line : known;
}

/** Asked when the review starts; awaited once the plan is back. */
export function openingContext(
  bot: BotContext,
  wallet: string,
  pool: Pool,
): Promise<OpeningContext> {
  return Promise.all([
    xrayLine(bot, wallet, pool).catch(
      (error) => (
        logSwallowed("telegram-bot:openingContext#5", error),
        undefined
      ),
    ),
    dayLine(bot, wallet, pool).catch(
      (error) => (
        logSwallowed("telegram-bot:openingContext#6", error),
        undefined
      ),
    ),
  ]).then(([xray, day]) => ({
    lines: [...(xray ? [xray] : []), ...(day ? [day] : [])],
    brake: !!day,
  }));
}
