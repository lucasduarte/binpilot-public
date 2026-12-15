import Decimal from "decimal.js";
import type { Connection } from "@solana/web3.js";
import { get } from "./store";
import { rpc } from "./meteora";
import { reconcile } from "./execution";
import { SOL } from "./tokens";
import { receiptRentUnproven, zapAttemptLimits, zapOutput } from "./zap-out";
import { isLadderSale, isProtectiveSale } from "./protective-sale";
import { keptMints } from "./kept-tokens";
import { goneFromWallet, outputAtomic, saleDustLimitAtomic } from "./sale-dust";
import type { SaleOutput } from "./sale-output";
import type { LedgerEvent, Operation, TxStep } from "./types";
import {
  assertPositionExitAttemptsResolved,
  type PositionExitResolutionConnection,
} from "./position-exit-resolution";

export interface PositionExitCompletionDependencies {
  get: typeof get<Operation>;
  hydrate: (operation: Operation) => Promise<Operation>;
  connection: () => PositionExitResolutionConnection;
}
const defaults: PositionExitCompletionDependencies = {
  get,
  hydrate: (operation) => reconcile(operation, false),
  connection: rpc,
};
const safe = (value: number | undefined): value is number =>
  Number.isSafeInteger(value) && value! >= 0;

function receipts(operation: Operation): LedgerEvent[] | undefined {
  if (
    !operation.steps.length ||
    operation.steps.some(
      (step) => step.status !== "confirmed" || !step.signature,
    )
  )
    return;
  const signatures = new Set(operation.steps.map((step) => step.signature));
  if (signatures.size !== operation.steps.length) return;
  const result: LedgerEvent[] = [];
  for (const signature of signatures) {
    const found = operation.events?.filter(
      (event) => event.signature === signature,
    );
    if (
      found?.length !== 1 ||
      !found[0].receiptVerified ||
      !safe(found[0].slot) ||
      found[0].action !== operation.input.action ||
      (operation.input.pool && found[0].pool !== operation.input.pool) ||
      (operation.input.position &&
        found[0].position !== operation.input.position)
    )
      return;
    result.push(found[0]);
  }
  return result;
}

function tokenTotals(events: LedgerEvent[]) {
  const totals = new Map<string, { raw: Decimal; decimals: number }>();
  for (const event of events) {
    const seen = new Set<string>();
    for (const token of event.tokens) {
      if (
        !token.mint ||
        seen.has(token.mint) ||
        !safe(token.decimals) ||
        token.decimals > 30 ||
        (token.mint === SOL && token.decimals !== 9)
      )
        throw new Error("Invalid token receipt");
      seen.add(token.mint);
      const raw = new Decimal(token.delta);
      const previous = totals.get(token.mint);
      if (
        !raw.isFinite() ||
        !raw.isInteger() ||
        (previous && previous.decimals !== token.decimals)
      )
        throw new Error("Invalid receipt amount");
      totals.set(token.mint, {
        raw: (previous?.raw || new Decimal(0)).plus(raw),
        decimals: token.decimals,
      });
    }
  }
  return totals;
}

/** A verified receipt whose costs (fee, tip, account rent) could not all be
 * read from its transaction: its SOL delta cannot be split into proceeds
 * and costs. A verified receipt is never read again, so this is final. */
const costsUnproven = (event: LedgerEvent) =>
  !event.costsComplete ||
  !safe(event.feeLamports) ||
  !safe(event.tipLamports) ||
  !safe(event.rentLockedLamports) ||
  !safe(event.rentReturnedLamports);
/** A SOL delta that is not a whole, plausible number of lamports was not
 * read from a balance: nothing can be told from it, in either direction. */
function solUnreadable(event: LedgerEvent) {
  try {
    const lamports = new Decimal(event.solDelta).mul(1e9);
    return (
      !lamports.isFinite() ||
      !lamports.isInteger() ||
      lamports.abs().gt(Number.MAX_SAFE_INTEGER)
    );
  } catch {
    return true;
  }
}
/** A token the Zap Out finished without a sale of its own that the exit may
 * end on all the same: left in the wallet as dust (sale-dust.ts), what its
 * sale would have paid, recorded when it was judged, under the floor of
 * this exit's own priority fee; or gone from the wallet when its sale was
 * refused for lack of funds (`outside`, nothing held, of the amount to
 * sell). Never with an attempt linked or paused; the caller holds it to the
 * exact amount of the receipts. Anything else needs its own proven sale. */
function doneWithoutSale(
  token: NonNullable<Operation["zapOut"]>["tokens"][number],
  out: Pick<SaleOutput, "quote" | "decimals">,
  priorityFeeLamports: number | undefined,
) {
  if (!token.completed || token.paused || token.operationId) return false;
  if (token.dust && !token.outside) {
    const value = outputAtomic(token.dust.expectedOutput, out.decimals);
    return (
      value !== undefined &&
      value < saleDustLimitAtomic(out, priorityFeeLamports)
    );
  }
  return (
    !token.dust &&
    goneFromWallet(token) &&
    token.outside!.amount === token.amount
  );
}

/** A receipt the SOL result cannot be read from: without its costs, or
 * with a SOL delta that is no balance change. */
const blindReceipt = (event: LedgerEvent) =>
  costsUnproven(event) || solUnreadable(event);
function grossSolReceived(events: LedgerEvent[], wrapped: Decimal) {
  let received = wrapped;
  for (const event of events) {
    if (costsUnproven(event)) throw new Error("Unverified SOL receipt costs");
    const native = new Decimal(event.solDelta).mul(1e9);
    if (!native.isFinite() || !native.isInteger())
      throw new Error("Invalid SOL receipt");
    received = received
      .plus(native)
      .plus(event.feeLamports!)
      .plus(event.tipLamports!)
      .plus(event.rentLockedLamports!)
      .minus(event.rentReturnedLamports!);
  }
  return received;
}

// A completed swap flag alone does not prove the withdrawn tokens were sold.
// Reconcile receipts and finality without ever signing or broadcasting anything.
export async function verifiedPositionExitCompletion(
  input: Operation,
  d: PositionExitCompletionDependencies = defaults,
): Promise<boolean> {
  return (await positionExitCompletionProof(input, d)) === "proven";
}

/** What the receipts of an exit prove.
 * - `proven`: everything `verifiedPositionExitCompletion` asks for.
 * - `{ costsUnproven }`: the same proof of the withdrawal, of every token sold
 *   (exact amounts, by its own finalized swap) and of finality, but a
 *   receipt the SOL result is read from came without its costs (the account
 *   rent of an atomic exit's one transaction, or the costs of a swap), so
 *   the SOL received cannot be stated nor held to a minimum. Those receipts
 *   are verified and never read again: this cannot become `proven` later.
 *   It is no proof of the result, only of the sale: whoever ends an exit on
 *   it says so (position-exit). `solDelta` is what the wallet's SOL changed
 *   by in those receipts, costs and rent mixed in (SOL, as a decimal).
 *   `noSol`: in one of them it did not grow, so the sale may have yielded
 *   nothing; such an exit is not to be ended by itself (`signature`: that
 *   receipt's). `onlyRent`: the balance grew in the receipt of a sale, by
 *   no more than the rent of an account the transaction closed (where the
 *   receipt carries its rent amounts, `netOfRent`): what that receipt
 *   shows (SOL, as decimals), so that whoever ends the exit does not
 *   present returned rent as proceeds. It never changes `noSol`: such an
 *   exit ends like any other whose balance grew.
 * - `{ unprovable }`: the exit's own final records can never prove it. The
 *   withdrawal is completed and verified and its Zap Out completed, so what
 *   failed no longer changes: a token neither sold by a sale of its own nor
 *   done without one (doneWithoutSale) (`unsold`), or a linked sale the
 *   store does not have or made for something else or other limits, or
 *   amounts, counts or a minimum the verified receipts do not match
 *   (`records`). Whoever waits
 *   for the proof tells the owner instead of waiting in silence
 *   (position-exit). It is never a reason to sell or to end the exit.
 * - false: anything else, including everything that may still arrive. */
export type PositionExitCompletionProof =
  | "proven"
  | false
  | { unprovable: "unsold" | "records" }
  | {
      costsUnproven: {
        solDelta: string;
        noSol: boolean;
        signature?: string;
        onlyRent?: { solDelta: string; rentSol: string; signature: string };
        /** The SOL delta of a receipt (`signature`) is not a balance
         * change (not a number, a fraction of a lamport, an absurd size):
         * what the exit yielded cannot be read at all. `noSol` is true
         * and `solDelta` says nothing. */
        unreadable?: true;
      };
    };
/** What the wallet's SOL changed by in a receipt once the account rent it
 * locked and got back is taken out (lamports), wrapped SOL included; with
 * no tip known, that is the sale's proceeds minus its fee and tip, so a
 * value that is not positive is a sale that brought nothing. Undefined when
 * the receipt does not carry its rent: nothing is then inferred.
 *
 * A receipt without its costs may still carry them: receipt-costs writes
 * the two rent amounts only when it identified every rent movement of the
 * transaction, and leaves them out otherwise; `costsComplete` is false as
 * well when only the tip could not be told. This reading only words the
 * notice of an exit; it neither accepts a sale nor holds one back. */
function netOfRent(event: LedgerEvent) {
  if (!safe(event.rentLockedLamports) || !safe(event.rentReturnedLamports))
    return undefined;
  const native = new Decimal(event.solDelta).mul(1e9);
  const wrapped = event.tokens
    .filter((token) => token.mint === SOL)
    .reduce((sum, token) => sum.plus(token.delta), new Decimal(0));
  const net = native
    .plus(wrapped)
    .plus(event.rentLockedLamports)
    .minus(event.rentReturnedLamports);
  return net.isFinite() ? net : undefined;
}
export async function positionExitCompletionProof(
  input: Operation,
  d: PositionExitCompletionDependencies = defaults,
): Promise<PositionExitCompletionProof> {
  try {
    let unproven = false;
    // The receipts the SOL result would be read from that came without
    // their costs.
    const blind: LedgerEvent[] = [];
    // The receipts of the transactions that SOLD: each swap's own, and the
    // one transaction of an atomic exit. A withdrawal sells nothing.
    const sales = new Set<LedgerEvent>();
    const stored = await d.get("operation", input.id, input.wallet);
    if (
      !stored ||
      stored.network !== input.network ||
      stored.wallet !== input.wallet
    )
      return false;
    const parent = await d.hydrate(stored);
    if (
      parent.id !== input.id ||
      parent.wallet !== input.wallet ||
      parent.network !== input.network ||
      parent.cancelledAt ||
      parent.input.action !== "close" ||
      !parent.input.zapOut ||
      !parent.input.position ||
      !parent.input.pool ||
      parent.details.zapParentId ||
      parent.status !== "completed" ||
      parent.verified !== true ||
      parent.zapOut?.version !== 2 ||
      parent.zapOut.state !== "completed"
    )
      return false;
    const closing = receipts(parent);
    if (!closing) return false;
    // From here on the withdrawal and its Zap Out are final: a record that
    // does not prove the exit never will.
    const records = { unprovable: "records" } as const;
    // What the tokens were sold INTO: SOL, or USDC in the dollar world, where
    // the pool's USDC is the destination and the proceeds are read in USDC
    // (SOL there is only the network's cost and never gates the proof).
    const out = zapOutput(parent);
    const dollar = out.quote === "USDC";
    const received = tokenTotals(closing);
    const required = new Map(
      [...received].filter(
        ([mint, token]) => mint !== SOL && mint !== out.mint && token.raw.gt(0),
      ),
    );
    if (
      [...received].some(
        ([mint, token]) => mint !== SOL && mint !== out.mint && token.raw.lt(0),
      )
    )
      return records;
    // A token left in the wallet is accepted only by the decision written
    // on the operation itself (`input.keepMints`), recorded with the exact
    // amount of the receipts and never among the sales. Nothing is inferred:
    // a token that is merely unsold, or a kept record without the decision,
    // is an incomplete exit.
    const keep = keptMints(parent);
    const kept = parent.zapOut.kept ?? [];
    if (
      new Set(kept.map((token) => token.mint)).size !== kept.length ||
      kept.some((token) => !keep.has(token.mint))
    )
      return records;
    for (const [mint, expected] of [...required]) {
      if (!keep.has(mint)) continue;
      const record = kept.find((token) => token.mint === mint);
      if (
        !record ||
        record.decimals !== expected.decimals ||
        !new Decimal(record.amount)
          .mul(new Decimal(10).pow(record.decimals))
          .eq(expected.raw) ||
        parent.zapOut.tokens.some((token) => token.mint === mint)
      )
        return records;
      required.delete(mint);
    }
    if (kept.some((token) => !received.get(token.mint)?.raw.gt(0)))
      return records;
    if (parent.zapOut.tokens.length !== required.size) return records;

    const complete: { operation: Operation; events: LedgerEvent[] }[] = [
      { operation: parent, events: closing },
    ];
    const children = new Set<string>();
    const mints = new Set<string>();
    for (const token of parent.zapOut.tokens) {
      const expected = required.get(token.mint);
      if (
        !expected ||
        !token.completed ||
        token.paused ||
        mints.has(token.mint) ||
        token.decimals !== expected.decimals ||
        !new Decimal(token.amount)
          .mul(new Decimal(10).pow(token.decimals))
          .eq(expected.raw)
      )
        return records;
      mints.add(token.mint);
      // Done without a sale of its own: nothing else to prove for it (its
      // amount is the receipts', above). Without one and not that, it was
      // never sold, and nothing will sell it now: the Zap Out is completed.
      if (!token.operationId) {
        if (doneWithoutSale(token, out, parent.input.priorityFeeLamports))
          continue;
        return { unprovable: "unsold" };
      }
      if (children.has(token.operationId)) return records;
      children.add(token.operationId);
      const limits = zapAttemptLimits(parent, token);
      const record = await d.get("operation", token.operationId, parent.wallet);
      // Linked to a sale the store does not have (of this wallet): the Zap
      // Out completed on it, and none will appear.
      if (!record) return records;
      const child = await d.hydrate(record);
      // Where the sale stands may still change (its reconcile): waited for.
      if (
        child.cancelledAt ||
        child.status !== "completed" ||
        child.verified !== true
      )
        return false;
      // What it was made to sell, for whom and with which limits never
      // changes.
      if (
        child.id !== token.operationId ||
        child.wallet !== parent.wallet ||
        child.network !== parent.network ||
        child.input.action !== "swap" ||
        child.details.zapParentId !== parent.id ||
        child.input.inputMint !== token.mint ||
        child.input.outputMint !== out.mint ||
        child.input.quote !== parent.input.quote ||
        child.input.swapAmount !== token.amount ||
        // The limits of the attempt that sold: the operation's own, or the
        // step of a protective sale (which must belong to its frozen ladder).
        child.input.slippageBps !== limits.slippageBps ||
        child.input.priorityFeeLamports !== parent.input.priorityFeeLamports ||
        child.input.zapMaxPriceImpactBps !== limits.zapMaxPriceImpactBps ||
        (token.slippageBps !== undefined &&
          !token.ladder?.includes(token.slippageBps))
      )
        return records;
      const swaps = receipts(child);
      if (!swaps) return false;
      const sold = tokenTotals(swaps);
      if (
        sold.get(token.mint)?.decimals !== token.decimals ||
        !sold.get(token.mint)?.raw.eq(expected.raw.neg()) ||
        [...sold].some(
          ([mint, total]) =>
            mint !== token.mint &&
            mint !== SOL &&
            mint !== out.mint &&
            !total.raw.isZero(),
        )
      )
        return records;
      const minimum = new Decimal(token.minimumOutputSol || "0").mul(
        new Decimal(10).pow(out.decimals),
      );
      if (!minimum.isFinite() || minimum.isNegative() || !minimum.isInteger())
        return records;
      // The token left the wallet in the exact amount (above); what the
      // swap paid is read only from a receipt with its costs. In the dollar
      // world it paid USDC, read from the token delta itself: no SOL cost
      // proof is needed for it.
      if (dollar) {
        const output = sold.get(out.mint)?.raw || new Decimal(0);
        if (!output.gt(0) || output.lt(minimum)) return records;
      } else if (swaps.some(blindReceipt)) {
        unproven = true;
        blind.push(...swaps.filter(blindReceipt));
      } else {
        const output = grossSolReceived(
          swaps,
          sold.get(SOL)?.raw || new Decimal(0),
        );
        if (!output.gt(0) || output.lt(minimum)) return records;
      }
      for (const event of swaps) sales.add(event);
      complete.push({ operation: child, events: swaps });
    }

    const confirmed = complete.flatMap(({ operation, events }) =>
      operation.steps.map((step) => ({
        step,
        event: events.find((event) => event.signature === step.signature)!,
      })),
    );
    const signatures = new Set(confirmed.map(({ step }) => step.signature!));
    if (signatures.size !== confirmed.length) return records;
    const old: TxStep[] = complete
      .flatMap(({ operation }) => operation.previousAttempts || [])
      .filter((step) => !!step.signature);
    if (old.some((step) => signatures.has(step.signature!))) return records;
    const connection = d.connection();
    // A pruned historical null does not prove an older signed attempt failed.
    for (const { operation } of complete)
      if (operation.previousAttempts?.some((step) => !!step.signature))
        await assertPositionExitAttemptsResolved(operation, connection);
    if (!dollar) {
      // A protective exit sells without the rent proof of its withdrawal
      // (zap-out), and has to be able to end: the SOL the withdrawal itself
      // brought is then left out of the total (it cannot be told from returned
      // rent) instead of failing the proof forever. Nothing is lost by it:
      // that sale is on the ladder, bound by no minimum, and each of its
      // swaps was proven above from its own receipts (rent included). The
      // atomic exit, whose one transaction is also the sale, keeps the proof.
      const closingRentUnproven =
        isProtectiveSale(parent) &&
        !parent.details.atomicZap &&
        closing.some(receiptRentUnproven);
      const allReceipts = complete
        .slice(closingRentUnproven ? 1 : 0)
        .flatMap(({ events }) => events);
      const allTokens = tokenTotals(allReceipts);
      if (parent.details.atomicZap)
        for (const event of closing) sales.add(event);
      if (allReceipts.some(costsUnproven)) unproven = true;
      for (const event of allReceipts.filter(costsUnproven))
        if (!blind.includes(event)) blind.push(event);
      // A receipt with its costs and a SOL delta that is no balance change
      // matters only where the total would be read from it: with nothing
      // else unproven. (Beside a receipt without its costs no total is read,
      // and such an exit ends on those receipts alone, as it always did.)
      if (!unproven && allReceipts.some(solUnreadable)) {
        unproven = true;
        for (const event of allReceipts.filter(solUnreadable))
          if (!blind.includes(event)) blind.push(event);
      }
      const grossOutput = unproven
        ? new Decimal(0)
        : grossSolReceived(
            allReceipts,
            allTokens.get(SOL)?.raw || new Decimal(0),
          );
      const finalNetOutput = unproven
        ? new Decimal(0)
        : grossOutput.minus(
            Decimal.sum(
              0,
              ...allReceipts.map((event) =>
                new Decimal(event.feeLamports).plus(event.tipLamports!),
              ),
            ),
          );
      // The two-step sale on the ladder (a protective exit, and a take
      // profit since its sale is guaranteed too) is not bound by the minimum
      // recorded at the trigger (each attempt had its own fresh quote, checked
      // above against its step): selling below it in a dump is the ladder
      // working, not an incomplete exit. The atomic exit and every other sale
      // keep the approved minimum. An exit that sold nothing because every
      // token was kept by the owner's decision has no sale to hold to one
      // (it would have been sold on the ladder too).
      const onlyKept = kept.length > 0 && !parent.zapOut.tokens.length;
      const approvedMinimum = new Decimal(
        (isLadderSale(parent) || onlyKept) && !parent.details.atomicZap
          ? "0"
          : parent.input.zapMinOutputSol || "0",
      ).mul(1e9);
      if (
        !approvedMinimum.isFinite() ||
        !approvedMinimum.isInteger() ||
        approvedMinimum.isNegative()
      )
        return records;
      // Without the costs there is no SOL total to hold to the minimum.
      if (
        !unproven &&
        (grossOutput.isNegative() ||
          (parent.details.atomicZap && !grossOutput.gt(0)) ||
          Decimal.max(0, finalNetOutput).lt(approvedMinimum))
      )
        return records;
    } else {
      // The dollar world: the output is the USDC that arrived (the pool's
      // own and the sales'), judged by the token deltas of the receipts. A
      // ladder sale (every Zap Out) is bound by no minimum, as in SOL; the
      // owner's reviewed remainder keeps the one approved, in US$.
      const total =
        tokenTotals(complete.flatMap(({ events }) => events)).get(out.mint)
          ?.raw || new Decimal(0);
      const onlyKept = kept.length > 0 && !parent.zapOut.tokens.length;
      const approved = new Decimal(
        isLadderSale(parent) || onlyKept
          ? "0"
          : parent.input.zapMinOutputSol || "0",
      ).mul(new Decimal(10).pow(out.decimals));
      if (
        !approved.isFinite() ||
        !approved.isInteger() ||
        approved.isNegative() ||
        total.isNegative() ||
        total.lt(approved)
      )
        return records;
    }
    const all = [...confirmed.map(({ step }) => step), ...old];
    // Solana accepts up to 256 signatures per status call.
    const statuses: Awaited<
      ReturnType<Connection["getSignatureStatuses"]>
    >["value"] = [];
    for (let offset = 0; offset < all.length; offset += 256) {
      const batch = all.slice(offset, offset + 256);
      const response = await connection.getSignatureStatuses(
        batch.map((step) => step.signature!),
        { searchTransactionHistory: true },
      );
      if (
        !safe(response.context?.slot) ||
        response.value.length !== batch.length ||
        response.value.some(
          (status) =>
            status &&
            (!safe(status.slot) || status.slot > response.context.slot),
        )
      )
        return false;
      statuses.push(...response.value);
    }
    if (
      confirmed.some(({ event }, index) => {
        const status = statuses[index];
        return (
          !status ||
          status.err !== null ||
          status.confirmationStatus !== "finalized" ||
          status.slot !== event.slot
        );
      })
    )
      return false;
    if (old.length) {
      const height = await connection.getBlockHeight("finalized");
      if (!safe(height)) return false;
      for (let index = 0; index < old.length; index++) {
        const status = statuses[confirmed.length + index];
        if (status) {
          if (!status.err || status.confirmationStatus !== "finalized")
            return false;
        } else if (
          !safe(old[index].lastValidBlockHeight) ||
          height <= old[index].lastValidBlockHeight
        )
          return false;
      }
    }
    if (!unproven) return "proven";
    // A receipt whose SOL delta is no balance change says nothing of what
    // the exit yielded: never ended by itself, and said as what it is.
    const unreadable = blind.find(solUnreadable);
    if (unreadable)
      return {
        costsUnproven: {
          solDelta: "0",
          noSol: true,
          signature: unreadable.signature,
          unreadable: true,
        },
      };
    const deltas = blind.map((event) => new Decimal(event.solDelta));
    // The balance did not grow in the receipt: never ended by itself.
    const flat = blind.find((_, index) => !deltas[index].gt(0));
    // It grew, and all of it is rent the receipt itself says came back.
    // Only in a receipt of a sale: the rent a withdrawal returns says
    // nothing of a sale another transaction made. This changes what is
    // SAID of the exit, never whether it ends.
    const rent = flat
      ? undefined
      : blind.find(
          (event) => sales.has(event) && netOfRent(event)?.gt(0) === false,
        );
    return {
      costsUnproven: {
        solDelta: Decimal.sum(0, ...deltas).toFixed(),
        noSol: !!flat,
        ...(flat ? { signature: flat.signature } : {}),
        ...(rent
          ? {
              onlyRent: {
                solDelta: new Decimal(rent.solDelta).toFixed(),
                rentSol: new Decimal(rent.rentReturnedLamports!)
                  .minus(rent.rentLockedLamports!)
                  .div(1e9)
                  .toFixed(),
                signature: rent.signature,
              },
            }
          : {}),
      },
    };
  } catch {
    return false;
  }
}
