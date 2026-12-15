import Decimal from "decimal.js";
import { feesAboveSaleId, isFeesAboveClaim } from "./fees-above-policy";
import { liveSignature, recoveryJobActive } from "./operation-state";
import { SOL } from "./tokens";
import { episodeHasTransit } from "./auto-grid-policy";
import { reshapeEpisodeHolds } from "./reshape-episode-view";
import {
  SWEEP_PROTECTED_MINTS,
  isSweepMint,
  keepSymbol,
  sweepAlwaysProtected,
} from "./keep-mints";
import type {
  FeesAboveRule,
  Operation,
  PositionExitRule,
  RangeFollowRule,
} from "./types";

/** "Vender tudo para SOL" (wallet sweep): the decisions, with no I/O.
 *
 * The sweep is the one place that sells from the wallet's balance instead of
 * a position's receipts, so every rule that keeps a token out of it lives
 * here and is tested on its own: protected mints, dust, tokens held by an
 * operation that is still running, the cap on how many tokens one sweep
 * quotes, and the floor each sale keeps against the reviewed estimate. The
 * bot (telegram-bot.ts) reads the wallet, asks for the quotes and executes
 * one ordinary swap operation per token. */

// The primitives of the list (what a mint is, which ones are protected for
// good, a symbol fit to be shown) live in keep-mints.ts: the exits and the
// panel use them without loading this module.
export { SWEEP_PROTECTED_MINTS, sweepAlwaysProtected, isSweepMint, keepSymbol };

/** The owner's own list of tokens no sweep sells ("🔒 Não vender"), kept
 * in its own record per wallet (keep-list.ts). A token is its MINT: the
 * symbol is the creator's text, stored only to show it, and two tokens with
 * the same symbol are two tokens. The list keeps a token out of the manual
 * sweep, of the automatic one and of "Vender mesmo assim". The exits of a
 * position (Zap Out, TP/SL, "Coletar + vender") follow it too, but not by
 * reading it while they run: each copies it once, when planned or
 * triggered, and withdraws without selling what was marked then
 * (kept-tokens.ts). */
export type SweepKeepToken = { mint: string; symbol: string };
export const SWEEP_KEEP_MAX = 30;
/** What the review and the notices say of a token of that list. */
export const SWEEP_KEPT_TEXT = "mantido (você marcou para não vender)";
export const keepMints = (list: readonly SweepKeepToken[]) =>
  new Set(list.map((token) => token.mint));
export type KeepChange =
  | { ok: true; list: SweepKeepToken[]; kept: boolean; symbol: string }
  | { ok: false; reason: "protected" | "full" | "invalid" | "absent" };
/** "🔒 Não vender": the mint joins the list (already there: its symbol is
 * refreshed). Refused for an always-protected mint and past the limit. */
export function keepToken(
  list: readonly SweepKeepToken[],
  token: { mint: string; symbol?: unknown },
): KeepChange {
  if (!isSweepMint(token.mint)) return { ok: false, reason: "invalid" };
  if (sweepAlwaysProtected(token.mint))
    return { ok: false, reason: "protected" };
  const symbol = keepSymbol(token.symbol, token.mint);
  const others = list.filter((item) => item.mint !== token.mint);
  if (others.length >= SWEEP_KEEP_MAX) return { ok: false, reason: "full" };
  return {
    ok: true,
    list: [...others, { mint: token.mint, symbol }],
    kept: true,
    symbol,
  };
}
/** "🔓 Vender": the mint leaves the list. Only what the owner put there:
 * an always-protected mint is not in it and stays protected. */
export function releaseToken(
  list: readonly SweepKeepToken[],
  mint: string,
): KeepChange {
  if (sweepAlwaysProtected(mint)) return { ok: false, reason: "protected" };
  const found = list.find((item) => item.mint === mint);
  if (!found) return { ok: false, reason: "absent" };
  return {
    ok: true,
    list: list.filter((item) => item.mint !== mint),
    kept: false,
    symbol: found.symbol,
  };
}
export const SWEEP_DUST_LAMPORTS = 1_000_000n;
/** Tokens one sweep quotes and sells (largest estimated value first). A
 * token costs up to two Jupiter requests at the review and two more at the
 * sale; the free plan gives 60 a minute to the whole terminal. */
export const SWEEP_MAX_TOKENS = 8;
/** Requests of the quota the sweep leaves for everything else when the
 * caller does not say what the bucket's own reserve is (jupiter-quota.ts:
 * this is the one of a 60-wide bucket). */
export const SWEEP_QUOTA_RESERVE = 15;
/** How far a sale's fresh quote may fall below the reviewed estimate (on top
 * of the slippage): past it the token is not sold. */
export const SWEEP_MAX_DRIFT_BPS = 500;

export type SweepHolding = {
  mint: string;
  /** The wallet's associated token account of this mint. */
  account: string;
  program: "spl-token" | "token-2022";
  amountAtomic: string;
  decimals: number;
  frozen?: boolean;
  /** Lamports the account holds (its rent): what closing it would return.
   * Only the burn of dust reads it (dust-burn.ts). */
  rentLamports?: number;
};
export type SweepStatus =
  | "sell"
  | "protected"
  /** On the owner's list of tokens not to sell. */
  | "kept"
  | "dust"
  | "no-route"
  | "impact"
  | "in-use"
  | "not-quoted";
export type SweepEntry = {
  mint: string;
  account: string;
  amountAtomic: string;
  decimals: number;
  status: SweepStatus;
  /** Estimated SOL value in lamports: the quote when there is one,
   * otherwise the price source; absent = unknown. */
  valueLamports?: string;
  valueSource?: "quote" | "price";
  /** Minimum of the quote (after slippage), lamports. */
  minimumLamports?: string;
  priceImpactPercent?: number;
  /** Why it is not sold (in use, no route, left out…). */
  reason?: string;
};
/** One quote for the whole balance, or why there is none. `unavailable` is a
 * quote that did not arrive (quota, provider down, a protective exit selling):
 * it says nothing about the route. `failed` is any other error: nothing was
 * learned about the route either, so the token is only left out. */
export type SweepQuoteResult =
  | {
      ok: true;
      expectedOutputAtomic: string;
      minimumOutputAtomic: string;
      priceImpactPercent: number;
    }
  | { ok: false; kind: "no-route" | "unavailable" | "failed"; reason: string };
/** What the wallet's operations and rules hold, by mint and by pool (whose
 * two mints the caller resolves):
 * - `mints` / `pools`: in use, never sold by any sweep. Something running,
 *   and every Zap Out that has not ended (running, paused, with its
 *   withdrawal incomplete, with or without a token list): its tokens are its
 *   own to sell, and it resumes by itself (zap-out-auto-resume.ts);
 * - `leftovers` / `leftoverPools`: what an operation stopped halfway may
 *   have left in the wallet (the kind, for the review). The manual sweep
 *   sells it, saying so;
 * - `autoOnly` / `autoOnlyPools`: held from the automatic sweep only (nobody
 *   reviews what it sells): a plan under review, not yet sent, and an
 *   operation that stopped halfway less than SWEEP_STOPPED_HOLD_MS ago (it
 *   may still be resumed and need what it left). */
export type SweepLocks = {
  mints: Map<string, string>;
  pools: Map<string, string>;
  leftovers: Map<string, string>;
  leftoverPools: Map<string, string>;
  autoOnly: Map<string, string>;
  autoOnlyPools: Map<string, string>;
};
/** How long the automatic sweep leaves what an operation stopped halfway
 * may still need, counted from the moment it stopped. After it, nobody
 * resumed it: its leftover is a leftover (sold after a notice). */
export const SWEEP_STOPPED_HOLD_MS = 24 * 60 * 60_000;

const allSteps = (op: Operation) => [
  ...op.steps,
  ...(op.previousAttempts ?? []),
];
/** A withdrawal (or a fee claim) that sells what it brought: Zap Out. */
const isZapOut = (op: Operation) =>
  (op.input.action === "close" || op.input.action === "claim") &&
  !!op.input.zapOut;
/** The operation may still move tokens of the wallet: a signature that can
 * land (also of a cancelled plan), a recovery job of this process working on
 * it, an execution or recovery running, or a Zap Out between its withdrawal
 * and the end of its conversion. A review never sent and a finished
 * operation hold nothing here (a Zap Out that stopped is held by
 * `zapOutOpen`). */
export function operationHoldsTokens(
  op: Operation,
  active: (id: string) => boolean = recoveryJobActive,
) {
  if (allSteps(op).some(liveSignature) || active(op.id)) return true;
  if (op.cancelledAt || op.status === "cancelled" || op.status === "review")
    return false;
  if (op.status === "completed") {
    if (!isZapOut(op)) return false;
    if (op.zapOut?.state === "completed" || op.zapOut?.state === "paused")
      return false;
    // Waiting for its receipts or swapping; stopped only when it says so.
    return !op.recovery || op.recovery.state === "running";
  }
  return op.status === "executing" || op.recovery?.state === "running";
}
const holdReason = (op: Operation) =>
  op.input.action === "swap"
    ? op.details?.zapParentId
      ? "venda de um Zap Out em andamento"
      : "swap em andamento"
    : isZapOut(op)
      ? "Zap Out em andamento"
      : "operação em andamento";
export const SWEEP_EXIT_REASON = "saída TP/SL em andamento";
export const SWEEP_FEES_REASON = "taxas coletadas aguardando a venda";
/** How long the token of a confirmed fee claim waits for its own sale
 * before a sweep may take it when no live rule points at the claim any
 * more (a rule removed with it): the sale is created within seconds; this
 * also covers its wait for final receipts (fees-above.ts). While its rule
 * still points at it (`pendingOperation`), however long the rule waits
 * (the global pause, a protective exit), it stays held. */
export const SWEEP_FEES_HOLD_MS = 60 * 60_000;
/** A claim of "taxas ao sair por cima" with a confirmed step whose sale
 * (`<id>:fees`) does not exist yet: that token is the sale's, sized by the
 * claim's receipts. Sold by a sweep first, the sale would take another
 * balance of the same token. `pending`: the claims a live rule of the
 * wallet still points at. */
export const feesAwaitingSale = (
  op: Operation,
  ids: ReadonlySet<string>,
  now: number,
  pending: ReadonlySet<string> = new Set(),
) =>
  isFeesAboveClaim(op) &&
  // A deposit of the rule brings nothing (its claim holds the token).
  op.input.action !== "add" &&
  // Its rule gave the sale up (nothing to sell, or left in the wallet with
  // a notice that points to the sweep): free.
  op.details.feesAboveSettled !== true &&
  op.steps.some((step) => step.status === "confirmed") &&
  !ids.has(feesAboveSaleId(op.id)) &&
  (pending.has(op.id) ||
    // Unreadable date: held.
    !(now - Date.parse(op.createdAt) > SWEEP_FEES_HOLD_MS));
export const SWEEP_WITHDRAWING_REASON = "Zap Out com retirada incompleta";
/** A Zap Out that stopped with tokens still to sell: they are its own. */
export const SWEEP_PAUSED_ZAP_REASON =
  "Zap Out pausado; ele mesmo vende (retomada automática)";
export const SWEEP_FOLLOW_REASON = "reposição automática em andamento";
export const SWEEP_EPISODE_REASON =
  "rebalanceamento em blocos do Auto Grid em andamento";
/** The owner's "Redistribuir por blocos" running, or stopped with what a
 * block handed back still in the wallet (reshape-episode.ts). */
export const SWEEP_RESHAPE_EPISODE_REASON =
  "redistribuição em blocos em andamento";
export const SWEEP_PLANNED_REASON = "operação em revisão";
const LEFTOVER_KIND: Partial<Record<Operation["input"]["action"], string>> = {
  open: "abertura pausada",
  add: "adição pausada",
  remove: "retirada pausada",
  claim: "coleta pausada",
  close: "encerramento pausado",
  reposition: "reposição pausada",
  reshape: "reshape pausado",
};
/** A Zap Out whose withdrawal is only partly confirmed (one step landed,
 * another did not), stopped or not: its receipts are not complete, so what
 * it will sell cannot be sized yet. */
export const zapOutWithdrawing = (op: Operation) =>
  isZapOut(op) &&
  !op.cancelledAt &&
  (op.status === "partial" || op.status === "failed") &&
  allSteps(op).some((step) => step.status === "confirmed");
/** A Zap Out that withdrew and has not ended its conversion, whatever stopped
 * it: paused, stopped for a review, waiting for its receipts. Only its end
 * (`zapOut.state === "completed"`) or its cancellation frees its tokens. */
export const zapOutOpen = (op: Operation) =>
  isZapOut(op) &&
  op.status === "completed" &&
  !op.cancelledAt &&
  op.zapOut?.state !== "completed";
/** Stopped halfway (part of it confirmed, the rest neither running nor
 * cancelled): what it already moved to the wallet waits there. */
const stoppedMidway = (op: Operation) =>
  !op.cancelledAt &&
  op.input.action !== "swap" &&
  (op.status === "partial" || op.status === "failed") &&
  allSteps(op).some((step) => step.status === "confirmed");
/** When an operation last did something: the latest stamp of its steps (a
 * send, a confirmation, a finalized failure), else its creation. An
 * operation that ran for days stopped when its last step did, not when it
 * was planned. NaN when nothing in it can be read as a date. */
export function operationStoppedAt(op: Operation) {
  const stamps = [
    op.createdAt,
    ...allSteps(op).flatMap((step) => [
      step.submittedAt,
      step.lastBroadcastAt,
      step.failureFinalizedAt,
      step.metrics?.confirmedAt,
    ]),
  ]
    .map((stamp) => (stamp ? Date.parse(stamp) : NaN))
    .filter((at) => Number.isFinite(at));
  return stamps.length ? Math.max(...stamps) : NaN;
}
/** A plan reviewed and not yet sent, still executable. */
const underReview = (op: Operation, now: number) =>
  op.status === "review" &&
  !op.cancelledAt &&
  !(Date.parse(op.expiresAt) < now);
/** Mints an operation names by itself (its pool's two mints come from the
 * pool, see `pools`). */
function operationMints(op: Operation) {
  const mints = new Set<string>();
  const add = (mint: string | undefined) => {
    if (mint && mint !== SOL) mints.add(mint);
  };
  add(op.input.inputMint);
  add(op.input.outputMint);
  add(op.input.tokenX);
  add(op.input.tokenY);
  // A dust burn (dust-burn.ts) holds what it burns until it settles.
  for (const mint of op.input.burnMints ?? []) add(mint);
  for (const token of op.zapOut?.tokens ?? [])
    if (!token.completed) add(token.mint);
  for (const token of op.exitPreview?.tokens ?? []) add(token.mint);
  for (const event of op.events ?? [])
    for (const token of event.tokens) add(token.mint);
  return mints;
}
/** `rules`: an exit rule that fired (`exiting`) and a range follower in the
 * middle of a move (`moving`) hold their pool's tokens even between two
 * operations; a rule of "taxas ao sair por cima" holds the token of the
 * claim it still points at until its sale exists (feesAwaitingSale).
 * `active`: the recovery jobs of this process. */
export function sweepLocks(
  operations: Operation[],
  rules: {
    exits?: Pick<
      PositionExitRule,
      "state" | "pool" | "mintX" | "mintY" | "endedAt"
    >[];
    followers?: (Pick<RangeFollowRule, "state" | "pool"> &
      Partial<Pick<RangeFollowRule, "endedAt" | "grid">>)[];
    feesAbove?: Pick<FeesAboveRule, "pendingOperation" | "endedAt">[];
  } = {},
  active: (id: string) => boolean = recoveryJobActive,
  now = Date.now(),
): SweepLocks {
  const locks: SweepLocks = {
    mints: new Map(),
    pools: new Map(),
    leftovers: new Map(),
    leftoverPools: new Map(),
    autoOnly: new Map(),
    autoOnlyPools: new Map(),
  };
  const note = (
    mints: Map<string, string>,
    pools: Map<string, string>,
    op: Operation,
    reason: string,
  ) => {
    for (const mint of operationMints(op))
      if (!mints.has(mint)) mints.set(mint, reason);
    if (op.input.pool && !pools.has(op.input.pool))
      pools.set(op.input.pool, reason);
  };
  const ids = new Set(operations.map((op) => op.id));
  // An ended rule is never looked at again (fees-above.ts, tick): it
  // creates no sale.
  const pending = new Set(
    (rules.feesAbove ?? []).flatMap((rule) =>
      rule.pendingOperation && !rule.endedAt ? [rule.pendingOperation] : [],
    ),
  );
  for (const op of operations) {
    // A reshape in blocks running or stopped with liquidity of it in the
    // wallet: both tokens of its pool stay out of every sweep, burn and
    // automatic sale until it ends or the owner cancels it.
    if (reshapeEpisodeHolds(op)) {
      note(locks.mints, locks.pools, op, SWEEP_RESHAPE_EPISODE_REASON);
      continue;
    }
    const holds = operationHoldsTokens(op, active);
    if (feesAwaitingSale(op, ids, now, pending))
      note(locks.mints, locks.pools, op, SWEEP_FEES_REASON);
    if (holds || zapOutWithdrawing(op) || zapOutOpen(op))
      // The mints it names and its pool's two: a Zap Out without a token
      // list yet sizes every token its receipts name when it goes on.
      note(
        locks.mints,
        locks.pools,
        op,
        holds
          ? holdReason(op)
          : zapOutWithdrawing(op)
            ? SWEEP_WITHDRAWING_REASON
            : SWEEP_PAUSED_ZAP_REASON,
      );
    else if (stoppedMidway(op)) {
      const kind = LEFTOVER_KIND[op.input.action] ?? "operação pausada";
      note(locks.leftovers, locks.leftoverPools, op, kind);
      // Unreadable date: held.
      if (!(now - operationStoppedAt(op) > SWEEP_STOPPED_HOLD_MS))
        note(locks.autoOnly, locks.autoOnlyPools, op, kind);
    } else if (underReview(op, now))
      note(locks.autoOnly, locks.autoOnlyPools, op, SWEEP_PLANNED_REASON);
  }
  for (const rule of rules.exits ?? []) {
    if (rule.state !== "exiting" || rule.endedAt) continue;
    if (!locks.pools.has(rule.pool))
      locks.pools.set(rule.pool, SWEEP_EXIT_REASON);
    for (const mint of [rule.mintX, rule.mintY])
      if (mint && mint !== SOL && !locks.mints.has(mint))
        locks.mints.set(mint, SWEEP_EXIT_REASON);
  }
  for (const rule of rules.followers ?? [])
    if (rule.state === "moving" && !locks.pools.has(rule.pool))
      locks.pools.set(rule.pool, SWEEP_FOLLOW_REASON);
    // A wide Auto Grid's rebalance in blocks with funds of it in the wallet
    // (between two blocks, or paused with them): both tokens of its pool
    // stay out of every sweep, whatever the rule's state, until it ends.
    else if (
      !rule.endedAt &&
      episodeHasTransit(rule.grid?.episode) &&
      !locks.pools.has(rule.pool)
    )
      locks.pools.set(rule.pool, SWEEP_EPISODE_REASON);
  return locks;
}
const POOL_UNREAD =
  "Não foi possível confirmar os tokens de uma operação em andamento. Tente de novo.";
/** `mints` completed with the two mints of every pool in `pools`. A pool
 * missing from `poolMints` throws: without its mints nothing proves a token
 * is free. */
function withPools(
  mints: ReadonlyMap<string, string>,
  pools: ReadonlyMap<string, string>,
  poolMints: ReadonlyMap<string, readonly string[]>,
  into = new Map(mints),
) {
  for (const [mint, reason] of mints)
    if (!into.has(mint)) into.set(mint, reason);
  for (const [pool, reason] of pools) {
    const known = poolMints.get(pool);
    if (!known) throw new Error(POOL_UNREAD);
    for (const mint of known)
      if (mint !== SOL && !into.has(mint)) into.set(mint, reason);
  }
  return into;
}
/** In use for every sweep: `locks.mints` and the mints of the held pools. */
export const lockedMints = (
  locks: SweepLocks,
  poolMints: ReadonlyMap<string, readonly string[]>,
) => withPools(locks.mints, locks.pools, poolMints);
/** In use for the automatic sweep: the above, what a recently stopped
 * operation may still need when it is resumed, and what a plan under review
 * names. Every pool must be known: nothing is sold without proof that it is
 * free. */
export const autoLockedMints = (
  locks: SweepLocks,
  poolMints: ReadonlyMap<string, readonly string[]>,
) =>
  withPools(
    locks.autoOnly,
    locks.autoOnlyPools,
    poolMints,
    lockedMints(locks, poolMints),
  );
/** What stopped operations may have left, by mint, for the manual review
 * (best effort: a `leftoverPools` pool that could not be read is skipped). */
export function sweepLeftovers(
  locks: SweepLocks,
  poolMints: ReadonlyMap<string, readonly string[]>,
) {
  const kinds = new Map(locks.leftovers);
  for (const [pool, kind] of locks.leftoverPools)
    for (const mint of poolMints.get(pool) ?? [])
      if (mint !== SOL && !kinds.has(mint)) kinds.set(mint, kind);
  return { kinds };
}

/** Why the sweep into SOL leaves a token of the dollar world alone. */
export const SWEEP_DOLLAR_REASON =
  "token de pool em dólar (USDC): a varredura em SOL não o vende, a venda dele é em USDC";
export function withDollarTokens(
  locked: ReadonlyMap<string, string>,
  worlds: {
    dollar: ReadonlySet<string>;
    sol: ReadonlySet<string>;
  },
) {
  const result = new Map(locked);
  for (const mint of worlds.dollar)
    if (!worlds.sol.has(mint) && !result.has(mint))
      result.set(mint, SWEEP_DOLLAR_REASON);
  return result;
}

const ATOMIC = /^\d+$/;
export function atomicToDecimal(atomic: string, decimals: number) {
  if (
    !ATOMIC.test(atomic) ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 30
  )
    throw new Error("Quantidade de token inválida.");
  const digits = atomic.replace(/^0+(?=\d)/, "").padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
/** SOL value (lamports) of a balance from USD prices; undefined without a
 * usable price. */
export function estimateLamports(
  amountAtomic: string,
  decimals: number,
  tokenUsd: number | undefined,
  solUsd: number | undefined,
) {
  if (
    !ATOMIC.test(amountAtomic) ||
    tokenUsd === undefined ||
    solUsd === undefined ||
    !Number.isFinite(tokenUsd) ||
    !Number.isFinite(solUsd) ||
    tokenUsd <= 0 ||
    solUsd <= 0
  )
    return undefined;
  const lamports = new Decimal(amountAtomic)
    .div(new Decimal(10).pow(decimals))
    .mul(tokenUsd)
    .div(solUsd)
    .mul(1e9)
    .floor();
  return lamports.isFinite() ? lamports.toFixed(0) : undefined;
}
const lamportsOf = (value: string | undefined) =>
  value !== undefined && ATOMIC.test(value) ? BigInt(value) : undefined;
const entryOf = (
  holding: SweepHolding,
  status: SweepStatus,
  extra: Partial<SweepEntry> = {},
): SweepEntry => ({
  mint: holding.mint,
  account: holding.account,
  amountAtomic: holding.amountAtomic,
  decimals: holding.decimals,
  status,
  ...extra,
});

/** First pass, before any quote: what is already decided (protected, on the
 * owner's list, in use,
 * frozen, dust by the price source, over the cap) and which tokens are worth
 * a quote, largest estimated value first. Wrapped SOL, empty accounts and
 * NFT-like balances (0 decimals, 1 unit) are not part of the sweep. */
export function prepareSweep(input: {
  holdings: SweepHolding[];
  /** Mint → why a running operation holds it. */
  locked: ReadonlyMap<string, string>;
  /** Mint → estimated SOL value in lamports (price source); absent = unknown. */
  estimates: Readonly<Record<string, string | undefined>>;
  protectedMints?: readonly string[];
  /** The owner's list (mints): never quoted, never sold. */
  keep?: Iterable<string>;
  maxTokens?: number;
}) {
  const guarded = new Set(input.protectedMints ?? SWEEP_PROTECTED_MINTS);
  const keep = new Set(input.keep ?? []);
  const maxTokens = input.maxTokens ?? SWEEP_MAX_TOKENS;
  const settled: SweepEntry[] = [];
  const candidates: { holding: SweepHolding; estimate?: bigint }[] = [];
  const seen = new Set<string>();
  for (const holding of input.holdings) {
    if (holding.mint === SOL || seen.has(holding.mint)) continue;
    if (!ATOMIC.test(holding.amountAtomic)) continue;
    const amount = BigInt(holding.amountAtomic);
    if (amount <= 0n || (holding.decimals === 0 && amount === 1n)) continue;
    seen.add(holding.mint);
    const estimate = lamportsOf(input.estimates[holding.mint]);
    const priced =
      estimate !== undefined
        ? { valueLamports: estimate.toString(), valueSource: "price" as const }
        : {};
    if (guarded.has(holding.mint))
      settled.push(entryOf(holding, "protected", priced));
    else if (keep.has(holding.mint))
      settled.push(entryOf(holding, "kept", priced));
    else if (input.locked.has(holding.mint))
      settled.push(
        entryOf(holding, "in-use", {
          ...priced,
          reason: input.locked.get(holding.mint),
        }),
      );
    else if (holding.frozen)
      settled.push(
        entryOf(holding, "no-route", { ...priced, reason: "conta congelada" }),
      );
    else if (estimate !== undefined && estimate < SWEEP_DUST_LAMPORTS)
      settled.push(entryOf(holding, "dust", priced));
    else candidates.push({ holding, estimate });
  }
  // Largest known value first; unknown values last; the mint breaks ties so
  // the same wallet always reviews in the same order.
  candidates.sort((a, b) => {
    if (a.estimate !== b.estimate) {
      if (a.estimate === undefined) return 1;
      if (b.estimate === undefined) return -1;
      return a.estimate > b.estimate ? -1 : 1;
    }
    return a.holding.mint < b.holding.mint ? -1 : 1;
  });
  for (const { holding, estimate } of candidates.splice(Math.max(0, maxTokens)))
    settled.push(
      entryOf(holding, "not-quoted", {
        ...(estimate !== undefined
          ? {
              valueLamports: estimate.toString(),
              valueSource: "price" as const,
            }
          : {}),
        reason: `limite de ${maxTokens} tokens por varredura`,
      }),
    );
  return { settled, toQuote: candidates.map((c) => c.holding) };
}
/** A candidate after its quote: sell, dust, over the impact limit, no route,
 * or left out because the quote did not arrive. */
export function quotedEntry(
  holding: SweepHolding,
  result: SweepQuoteResult,
  limits: { maxPriceImpactBps: number },
  estimate?: string,
): SweepEntry {
  const priced =
    lamportsOf(estimate) !== undefined
      ? { valueLamports: estimate, valueSource: "price" as const }
      : {};
  if (!result.ok)
    return entryOf(
      holding,
      result.kind === "no-route" ? "no-route" : "not-quoted",
      { ...priced, reason: result.reason },
    );
  const expected = lamportsOf(result.expectedOutputAtomic);
  const minimum = lamportsOf(result.minimumOutputAtomic);
  if (expected === undefined || minimum === undefined || minimum > expected)
    return entryOf(holding, "not-quoted", {
      ...priced,
      reason: "cotação incompleta",
    });
  const quoted = {
    valueLamports: expected.toString(),
    valueSource: "quote" as const,
    minimumLamports: minimum.toString(),
    priceImpactPercent: result.priceImpactPercent,
  };
  if (expected < SWEEP_DUST_LAMPORTS) return entryOf(holding, "dust", quoted);
  if (
    !Number.isFinite(result.priceImpactPercent) ||
    Math.abs(result.priceImpactPercent) * 100 > limits.maxPriceImpactBps
  )
    return entryOf(holding, "impact", {
      ...quoted,
      reason: "impacto acima do limite",
    });
  return entryOf(holding, "sell", quoted);
}
const ORDER: SweepStatus[] = [
  "sell",
  "impact",
  "no-route",
  "in-use",
  "protected",
  "kept",
  "not-quoted",
  "dust",
];
/** The reviewed plan: entries in display order, the total of what will be
 * sold and how many tokens stayed out of this sweep. */
export function sweepPlan(entries: SweepEntry[]) {
  const value = (entry: SweepEntry) => lamportsOf(entry.valueLamports) ?? -1n;
  const sorted = [...entries].sort((a, b) => {
    const order = ORDER.indexOf(a.status) - ORDER.indexOf(b.status);
    if (order) return order;
    if (value(a) !== value(b)) return value(a) > value(b) ? -1 : 1;
    return a.mint < b.mint ? -1 : 1;
  });
  const counts = Object.fromEntries(ORDER.map((s) => [s, 0])) as Record<
    SweepStatus,
    number
  >;
  for (const entry of sorted) counts[entry.status]++;
  const sell = sorted.filter((entry) => entry.status === "sell");
  return {
    entries: sorted,
    sell,
    counts,
    totalLamports: sell.reduce((sum, entry) => sum + value(entry), 0n),
    leftOut: counts["not-quoted"],
  };
}

const lamportsToSol = (lamports: bigint) =>
  atomicToDecimal(lamports.toString(), 9);
/** The SOL minimum a sale must still quote: the reviewed estimate less the
 * accepted drift and the slippage. Below it the sale is refused before any
 * signature, so nothing sells far from what the review showed. */
export function sweepFloorSol(
  expectedOutputAtomic: string,
  slippageBps: number,
  driftBps = SWEEP_MAX_DRIFT_BPS,
) {
  return lamportsToSol(
    sweepFloorLamports(expectedOutputAtomic, slippageBps, driftBps),
  );
}
/** The same minimum for a sale into an output with other decimals (USDC: 6),
 * as the decimal text the plan carries. SOL keeps `sweepFloorSol`. */
export function sweepFloorOutput(
  expectedOutputAtomic: string,
  slippageBps: number,
  decimals: number,
  driftBps = SWEEP_MAX_DRIFT_BPS,
) {
  return atomicToDecimal(
    sweepFloorLamports(expectedOutputAtomic, slippageBps, driftBps).toString(),
    decimals,
  );
}
/** That minimum in lamports: the least a signed sale can receive. */
export function sweepFloorLamports(
  expectedOutputAtomic: string,
  slippageBps: number,
  driftBps = SWEEP_MAX_DRIFT_BPS,
) {
  if (
    !ATOMIC.test(expectedOutputAtomic) ||
    !Number.isInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > 10_000 ||
    !Number.isInteger(driftBps) ||
    driftBps < 0 ||
    driftBps > 10_000
  )
    throw new Error("Limites da varredura inválidos.");
  return (
    (BigInt(expectedOutputAtomic) *
      BigInt(10_000 - driftBps) *
      BigInt(10_000 - slippageBps)) /
    100_000_000n
  );
}
/** A sale refused by its limits, in the result's words; undefined for any
 * other failure (shown with its own reason). */
export function sweepRefusal(message: string) {
  if (/impacto de preço acima do limite/i.test(message))
    return "não vendido: impacto acima do limite";
  // Jupiter gave no impact for this quote: nothing says it is over the limit.
  if (/impacto de preço indisponível/i.test(message))
    return "não vendido: impacto de preço indisponível";
  if (/abaixo do piso aprovado/i.test(message))
    return `não vendido: a cotação caiu mais de ${SWEEP_MAX_DRIFT_BPS / 100}% desde a revisão`;
  return undefined;
}
/** A failure that says the Jupiter quota is not the sweep's right now (a
 * 429, or a quote deferred to a protective exit): the sales stop there
 * instead of spending one more request per remaining token. */
export function sweepInterrupted(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (
    (error instanceof Error && error.name === "JupiterDeferredError") ||
    /adiada: há uma saída de proteção/i.test(message)
  )
    return "há uma saída de proteção vendendo";
  // Not sent: it would take from the share kept for the protective sales.
  if (error instanceof Error && error.name === "JupiterQuotaError")
    return "cota da Jupiter perto do limite";
  if (/Limite de consultas da Jupiter|HTTP 429/i.test(message))
    return "a Jupiter recusou por limite de consultas (429)";
  return undefined;
}
/** What the sweep reads of the Jupiter quota (wallet-sweep-io: sweepUsage). */
export type SweepUsage = {
  remaining: number;
  /** What a sweep request must leave in the bucket (jupiter-quota.ts). */
  reserve?: number;
  /** The bucket's size, for the texts. */
  limit?: number;
  protectiveExits?: number;
};
/** Whether the Jupiter quota has room, now, for `requests` more requests of
 * the sweep above the reserve, which the usage states for the bucket
 * Jupiter reports (a reserve of 15 can never be met by a bucket of 10);
 * unknown usage does not hold the sweep. The default of two is a token's
 * quote and order. */
export function sweepQuotaAllows(
  usage: SweepUsage | undefined,
  reserve = usage?.reserve ?? SWEEP_QUOTA_RESERVE,
  requests = 2,
) {
  return !usage || usage.remaining - requests >= reserve;
}
/** Each look at the quota while the sweep waits for room. */
export const SWEEP_ROOM_STEP_MS = 1_000;
/** Waits, up to `maxMs`, until the quota has room for `requests` sweep
 * requests (the bucket empties within its window: on the 10-per-10 s plan a
 * token's turn comes in seconds). False: still no room, or `stop` said so. */
export async function waitSweepRoom(
  usage: () => SweepUsage | undefined,
  sleep: (ms: number) => Promise<void>,
  maxMs: number,
  requests = 1,
  stop?: () => boolean,
) {
  for (let waited = 0; ; waited += SWEEP_ROOM_STEP_MS) {
    if (sweepQuotaAllows(usage(), undefined, requests)) return true;
    if (waited >= maxMs || stop?.()) return false;
    await sleep(SWEEP_ROOM_STEP_MS);
  }
}
/** Why the sweep stopped for the quota, with the numbers that were true. */
export function sweepQuotaText(usage: SweepUsage | undefined, requests = 1) {
  if (!usage) return "cota da Jupiter perto do limite";
  const free = Math.max(0, Math.floor(usage.remaining));
  const reserve = usage.reserve ?? SWEEP_QUOTA_RESERVE;
  return `cota da Jupiter perto do limite: ${free}${usage.limit ? ` de ${usage.limit}` : ""} consultas livres, ${reserve} guardadas para as vendas de proteção e ${requests === 1 ? "1 precisa" : `${requests} precisam`} ficar acima delas`;
}
