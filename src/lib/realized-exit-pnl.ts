import Decimal from "decimal.js";
import { SAME_MOMENT_SLOTS } from "./slot-time";
import { SOL } from "./tokens";
import { keepsMint } from "./kept-tokens";
import type { LedgerEvent, Operation, TxStep } from "./types";

// Kept free of RPC/store imports: the Telegram bot and the auto-trip use it.
const numeric = (v: string) => {
  const n = new Decimal(v);
  if (!n.isFinite()) throw new Error("Valor inválido no recibo.");
  return n;
};
/** A receipt's own USD quote of a mint, when contemporary. */
export function receiptPrice(event: LedgerEvent, mint: string) {
  const quote = event.pricesAtExecution?.[mint];
  return quote &&
    event.slot &&
    Math.abs(event.slot - quote.blockId) <= SAME_MOMENT_SLOTS &&
    Number.isFinite(quote.usd) &&
    quote.usd > 0
    ? new Decimal(quote.usd)
    : undefined;
}
/** USD result of a cycle's receipts: the SOL/wSOL of each receipt at that
 * receipt's SOL price; a token the owner put in from the wallet (spent beyond
 * what the cycle had received of it) at its price there; a token still held
 * at the end at the reference price `sol` gives it (the latest receipt that
 * prices it and SOL). A token received and then sold or redeposited is
 * intermediate: its value is in the SOL of the sale. Undefined when a needed
 * price is missing. Expects validated deltas. */
export function cycleUsd(events: LedgerEvent[]): number | undefined {
  let usd = new Decimal(0);
  const ordered = [...events].sort(
    (a, b) =>
      (a.slot ?? 0) - (b.slot ?? 0) || a.timestamp.localeCompare(b.timestamp),
  );
  const units = (token: LedgerEvent["tokens"][number]) =>
    numeric(token.delta).div(new Decimal(10).pow(token.decimals));
  const reference = new Map<string, Decimal>();
  for (const event of ordered) {
    let native = numeric(event.solDelta);
    const solUsd = receiptPrice(event, SOL);
    for (const token of event.tokens) {
      if (token.mint === SOL) {
        native = native.plus(units(token));
        continue;
      }
      const tokenUsd = receiptPrice(event, token.mint);
      if (tokenUsd && solUsd) reference.set(token.mint, tokenUsd);
    }
    if (native.isZero()) continue;
    if (!solUsd) return undefined;
    usd = usd.plus(native.mul(solUsd));
  }
  const stock = new Map<string, Decimal>();
  for (let start = 0; start < ordered.length; ) {
    let end = start;
    while (
      end < ordered.length &&
      (ordered[end].slot ?? 0) === (ordered[start].slot ?? 0)
    )
      end++;
    const slot = ordered.slice(start, end);
    start = end;
    // The order of the transactions inside a slot is unknown: what the cycle
    // received there is available to what it spent there.
    for (const inflow of [true, false])
      for (const event of slot)
        for (const token of event.tokens) {
          const amount = units(token);
          if (
            token.mint === SOL ||
            amount.isZero() ||
            amount.isNegative() === inflow
          )
            continue;
          const held = stock.get(token.mint) ?? new Decimal(0);
          stock.set(token.mint, Decimal.max(0, held.plus(amount)));
          const fromWallet = amount.neg().minus(held);
          if (inflow || !fromWallet.gt(0)) continue;
          const tokenUsd = receiptPrice(event, token.mint);
          if (!tokenUsd) return undefined;
          usd = usd.minus(fromWallet.mul(tokenUsd));
        }
  }
  for (const [mint, amount] of stock) {
    if (amount.isZero()) continue;
    const price = reference.get(mint);
    if (!price) return undefined;
    usd = usd.plus(amount.mul(price));
  }
  return usd.toNumber();
}
/** The SOL price of a cycle's exit: that of its latest receipt that priced
 * SOL. A result is shown in dollars as its SOL result times it, like the LP
 * PnL of a closed position (the owner's rule: the PnL is in SOL, the dollar
 * value only that figure converted). */
export function exitSolUsd(events: LedgerEvent[]): number | undefined {
  // In cycleUsd's order; among receipts of one instant, the last listed.
  const ordered = [...events].sort(
    (a, b) =>
      (a.slot ?? 0) - (b.slot ?? 0) || a.timestamp.localeCompare(b.timestamp),
  );
  for (const event of ordered.reverse()) {
    const price = receiptPrice(event, SOL);
    if (price) return price.toNumber();
  }
  return undefined;
}
/** The close's cycle was proven complete (`cyclePnl`, from
 * enrichCycleOperations): every finalized signature of the position and every
 * indexed Meteora event has a local receipt, and the all-time totals match.
 * Only then are the app's receipts every flow of the position; liquidity
 * added, removed or claimed elsewhere is missing from `realizedExitPnl`. */
export function cycleProven(close: Operation) {
  const pnl = close.cyclePnl;
  return !!pnl && (pnl.status !== "unavailable" || pnl.covered === true);
}
/** The close's cycle PnL is at hand and did not prove the cycle. Without it
 * (the bot, the notices and the card read the stored operation) nothing is
 * known, and a realized result is shown as is. */
export function cycleUnproven(close: Operation) {
  return !!close.cyclePnl && !cycleProven(close);
}
/** Beside a realized result whose cycle is `cycleUnproven`. */
export const REALIZED_UNVERIFIED = "não conferido";
export type RealizedExitPnl = {
  sol: number;
  /** In real dollars (cycleUsd): the SOL of each receipt at that receipt's
   * SOL price, a token put in from the wallet at its price there, a token
   * still held at the reference price `sol` uses. What the realized-loss
   * breaker in USD counts; a screen shows `sol × solUsd` instead. */
  usd?: number;
  /** The exit's SOL price (exitSolUsd): the dollar figure a screen shows is
   * `sol` times it, and its percent `solPercent`. */
  solUsd?: number;
  solPercent?: number;
  /** What the owner put in: the SOL that left the wallet in the opening and
   * in later additions (rent and network fee included), the basis of
   * `solPercent`. A move's redeposit is not a contribution and is not here.
   * `basisUsd`: the same, each receipt at its own SOL price. */
  basisSol?: number;
  basisUsd?: number;
  /** Tokens this exit left in the wallet by the owner's decision ("🔒 Não
   * vender"), each counted in `sol` at the reference price of its receipt,
   * not at a sale: with any of them the result is an estimate. */
  kept?: { mint: string; amount: string; estimatedSol: number }[];
};
/** Realized result of a completed Zap Out, from the verified receipts of the
 * position's own operations (opening, moves, claims, the closing and its
 * conversions): slippage, network fees, tips and rent are all in their SOL
 * deltas. Unlike the LP PnL it prices the exit at what actually arrived.
 * Undefined while anything is pending or unproven, or when a token came from
 * the wallet (no basis here). A received token still held counts at its own
 * receipt's price: so does a token the exit kept by the owner's decision,
 * which is then listed apart (`kept`) and makes the result an estimate.
 * Pure: no RPC, no history API. */
export function realizedExitPnl(
  close: Operation,
  all: Operation[],
): RealizedExitPnl | undefined {
  if (
    close.input.action !== "close" ||
    !close.input.zapOut ||
    close.status !== "completed" ||
    close.verified !== true ||
    close.zapOut?.state !== "completed" ||
    !close.input.position ||
    !close.input.pool
  )
    return undefined;
  const own = [close, ...all.filter((o) => o.id !== close.id)].filter(
    (o) => o.wallet === close.wallet && o.network === close.network,
  );
  const scoped = own.filter(
    (o) =>
      o.input.position === close.input.position &&
      o.input.pool === close.input.pool,
  );
  const parents = new Set(scoped.map((o) => o.id));
  const operations = [
    ...scoped,
    ...own.filter(
      (o) =>
        typeof o.details.zapParentId === "string" &&
        parents.has(o.details.zapParentId),
    ),
  ];
  if (
    !scoped.some(
      (o) =>
        o.input.action === "open" &&
        o.steps.some((s) => s.status === "confirmed"),
    ) ||
    // Every conversion must be in the list, or its sale would look held.
    scoped.some((o) =>
      o.zapOut?.tokens.some(
        (t) =>
          !!t.operationId &&
          !operations.some(
            (child) =>
              child.id === t.operationId && child.details.zapParentId === o.id,
          ),
      ),
    ) ||
    // A token that left the wallet outside the sale (the owner sold or
    // moved it: zap-out `outside`) would be counted at its receipt's price
    // as if still held: what it brought is unknown here, so is the result.
    scoped.some((o) => o.zapOut?.tokens.some((t) => !!t.outside))
  )
    return undefined;
  const receipts: { op: Operation; event: LedgerEvent }[] = [];
  for (const op of operations) {
    // An earlier exit whose withdrawal landed but whose conversion never
    // finished left tokens unsold. One that withdrew nothing (an atomic exit
    // that reverted, an expired one) only cost its mined fee, counted below.
    if (
      op.input.zapOut &&
      op.zapOut?.state !== "completed" &&
      op.steps.some((s) => s.status === "confirmed")
    )
      return undefined;
    // A replaced attempt was proven expired or failed before its renewal;
    // only a failure was mined (and charged). A signature the approved queue
    // never broadcast (rejected by its own simulation) has no receipt.
    const mined = (s: TxStep) =>
      s.status === "failed" && (!op.openingApproval || !!s.submittedAt);
    const sent = [
      ...op.steps.filter(
        (s) =>
          !!s.signature &&
          (["confirmed", "submitted", "unknown"].includes(s.status) ||
            mined(s)),
      ),
      ...(op.previousAttempts || []).filter((s) => !!s.signature && mined(s)),
    ];
    for (const step of sent) {
      if (["submitted", "unknown"].includes(step.status)) return undefined;
      const event = op.events?.find((e) => e.signature === step.signature);
      if (!event?.receiptVerified) return undefined;
      if (!receipts.some((r) => r.event.signature === event.signature))
        receipts.push({ op, event });
    }
  }
  receipts.sort(
    (a, b) =>
      (a.event.slot ?? 0) - (b.event.slot ?? 0) ||
      a.event.timestamp.localeCompare(b.event.timestamp),
  );
  try {
    let sol = new Decimal(0),
      basis = new Decimal(0),
      basisUsd = new Decimal(0),
      basisUsdComplete = true;
    const held = new Map<
      string,
      { amount: Decimal; decimals: number; value?: Decimal }
    >();
    for (const { op, event } of receipts) {
      let native = numeric(event.solDelta);
      const solUsd = receiptPrice(event, SOL);
      for (const token of event.tokens) {
        const amount = numeric(token.delta);
        if (
          !amount.isInteger() ||
          !Number.isInteger(token.decimals) ||
          token.decimals < 0 ||
          token.decimals > 255
        )
          return undefined;
        const units = amount.div(new Decimal(10).pow(token.decimals));
        if (token.mint === SOL) {
          if (token.decimals !== 9) return undefined;
          native = native.plus(units);
          continue;
        }
        const row = held.get(token.mint);
        if (row && row.decimals !== token.decimals) return undefined;
        const tokenUsd = receiptPrice(event, token.mint);
        held.set(token.mint, {
          amount: (row?.amount || new Decimal(0)).plus(units),
          decimals: token.decimals,
          // The latest receipt with evidence prices whatever is still held.
          value: tokenUsd && solUsd ? tokenUsd.div(solUsd) : row?.value,
        });
      }
      sol = sol.plus(native);
      if (["open", "add"].includes(op.input.action)) {
        basis = basis.minus(native);
        if (solUsd) basisUsd = basisUsd.minus(native.mul(solUsd));
        else if (!native.isZero()) basisUsdComplete = false;
      }
    }
    const keep = new Set(
      (close.zapOut?.kept ?? [])
        .map((token) => token.mint)
        .filter((mint) => keepsMint(close, mint)),
    );
    const kept: NonNullable<RealizedExitPnl["kept"]> = [];
    for (const [mint, row] of held) {
      if (row.amount.isZero()) continue;
      if (row.amount.isNegative() || !row.value) return undefined;
      const value = row.amount.mul(row.value);
      sol = sol.plus(value);
      if (keep.has(mint))
        kept.push({
          mint,
          amount: row.amount.toFixed(),
          estimatedSol: value.toNumber(),
        });
    }
    const usd = cycleUsd(receipts.map((r) => r.event));
    const solUsd = exitSolUsd(receipts.map((r) => r.event));
    return {
      ...(kept.length ? { kept } : {}),
      sol: sol.toNumber(),
      ...(usd !== undefined ? { usd } : {}),
      ...(solUsd !== undefined ? { solUsd } : {}),
      ...(basis.gt(0)
        ? {
            solPercent: sol.div(basis).mul(100).toNumber(),
            basisSol: basis.toNumber(),
            ...(basisUsdComplete && basisUsd.gt(0)
              ? { basisUsd: basisUsd.toNumber() }
              : {}),
          }
        : {}),
    };
  } catch {
    return undefined;
  }
}
