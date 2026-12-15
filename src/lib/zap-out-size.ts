import { noteRefusal } from "./operation-log";
import {
  heldAtomic,
  withdrawalSlot,
  withdrawalStanding,
} from "./sale-at-confirmed";
import type { SaleOutput } from "./sale-output";
import {
  atomicAmount,
  PROVISIONAL_DOUBT_MS,
  RECEIPT_NOT_FINAL,
  ZapOutPause,
  zapOutAmounts,
  zapOutKept,
  type Dependencies,
} from "./zap-out";
import { zapOutSave } from "./zap-out-cycle";
import { planZapOutSale } from "./zap-out-size-plan";
import type { Operation } from "./types";
/** The sizing of a Zap Out (zap-out.ts, runZapOut), while it has no
 * `zapOut` of version 2: hydrates the closing receipts, waits for the
 * proof that they are the final ones (or, for the sale at `confirmed`,
 * that the chain bounds the sale) and hands the amounts to the plan
 * (zap-out-size-plan.ts). Always the end of the cycle. */
export async function sizeZapOut(
  op: Operation,
  d: Dependencies,
  {
    unfinalized,
    out,
    dollar,
  }: { unfinalized: boolean; out: SaleOutput; dollar: boolean },
): Promise<Operation> {
  const save = zapOutSave(d, () => op);
  op = await d.reconcile(op, false); // hydrate closing receipts before sizing
  const tokens = zapOutAmounts(op, { unfinalized })?.filter(
    // A claim sells only what its review quoted for sale: dust, tokens
    // without a route within the limits and unreviewed ones stay.
    (token) =>
      op.input.action !== "claim" ||
      !!op.exitPreview?.tokens.some(
        (row) => row.mint === token.mint && row.status === "ready",
      ),
  );
  // A receipt dropped below (not of the final slot) that does not come
  // back from the final one is not waited for in silence.
  // The wait is on the record (a restart does not restart it). The pause
  // takes its start off, so the first cycle after a resume starts it
  // again: the owner is told each time it runs out.
  const rereadOverdue = async () => {
    const reread = op.zapReceiptReread;
    if (!reread) return;
    const since = Date.parse(reread.since ?? "");
    if (Number.isFinite(since) && Date.now() - since < PROVISIONAL_DOUBT_MS)
      return;
    const before = structuredClone(op);
    op.zapReceiptReread = Number.isFinite(since)
      ? {}
      : { since: new Date(Date.now()).toISOString() };
    op = await save(before);
    if (!Number.isFinite(since)) return;
    throw new ZapOutPause(
      `${RECEIPT_NOT_FINAL}: em ${PROVISIONAL_DOUBT_MS / 1000} s o recibo do bloco em que a retirada foi finalizada não pôde ser lido. Nada foi vendido e os tokens estão na carteira. ▶️ Retomar tenta ler o recibo outra vez.`,
    );
  };
  if (!tokens) {
    await rereadOverdue();
    return op;
  }
  // Written on the operation when it was planned or triggered; the list
  // itself is not read here, so a later mark or release changes nothing.
  const kept = zapOutKept(op, { unfinalized }) ?? [];
  // Older records used human amounts where the ledger stored atomics. Never
  // resume a previously signed conversion using that ambiguous old sizing.
  if (op.zapOut?.tokens.some((t) => t.operationId)) {
    for (const previous of op.zapOut.tokens) {
      const child = previous.operationId
        ? await d.get("operation", previous.operationId, op.wallet)
        : null;
      if (child?.steps.some((step) => step.signature))
        throw new ZapOutPause(
          "Zap Out antigo com conversão assinada. Confira os saldos e prepare uma nova conversão.",
        );
      const corrected = tokens.find((t) => t.mint === previous.mint);
      if (corrected)
        corrected.attemptSequence = Math.max(
          previous.attemptSequence || 0,
          previous.attempts,
        );
    }
  }
  const statuses = await d.connection().getSignatureStatuses(
    op.steps.map((s) => s.signature!),
    { searchTransactionHistory: true },
  );
  if (unfinalized) {
    // Sized from `confirmed` receipts only while the chain itself bounds
    // the sale: every signature confirmed in the slot of its receipt, and
    // the wallet holding of each mint exactly what these receipts
    // brought, both read from a bank at or after the withdrawal. Then a
    // swap of that exact amount has nothing else to sell. Otherwise the
    // finalized proof is awaited, as always.
    const floor = withdrawalSlot(op);
    if (
      floor === undefined ||
      !Number.isSafeInteger(statuses.context?.slot) ||
      statuses.context.slot < floor ||
      !["confirmed", "final"].includes(withdrawalStanding(op, statuses.value))
    )
      return op;
    for (const token of tokens) {
      const held = await heldAtomic(
        d.connection(),
        op.wallet,
        token.mint,
        floor,
      );
      if (held === null || held.toString() !== atomicAmount(token)) {
        noteRefusal("zap-out", "sale-at-confirmed-not-provable", {
          operation: op.id,
          rule: op.input.exitRuleId,
          position: op.input.position,
          mint: token.mint,
          expected: { heldAtomic: atomicAmount(token), minSlot: floor },
          read: { heldAtomic: held === null ? null : held.toString() },
          tolerance: "none",
        });
        return op;
      }
    }
  } else {
    if (
      statuses.value.some(
        (s) => !s || s.err || s.confirmationStatus !== "finalized",
      )
    )
      return op;
    // The receipts are read at `confirmed` and never again once verified.
    // One read from a block the chain then dropped (the withdrawal landed
    // again in another slot, possibly bringing another amount) says
    // nothing of the final withdrawal: with a balance of the same token
    // already in the wallet, a sale sized from it could sell more than
    // the withdrawal brought. So each receipt must be of the slot its
    // signature is finalized in; one that is not is dropped and read
    // again (the reconciliation above, on the next cycle) before
    // anything is sized. Nothing is sold meanwhile.
    const stale = new Set(
      op.steps
        .filter((step, index) => {
          const receipt = op.events?.find(
            (event) => event.signature === step.signature,
          );
          return !!receipt && receipt.slot !== statuses.value[index]!.slot;
        })
        .map((step) => step.signature),
    );
    if (stale.size) {
      noteRefusal("zap-out", "receipt-not-of-final-slot", {
        operation: op.id,
        rule: op.input.exitRuleId,
        position: op.input.position,
        expected: {
          slots: op.steps
            .filter((step) => stale.has(step.signature))
            .map((step) => statuses.value[op.steps.indexOf(step)]!.slot),
        },
        read: {
          slots: (op.events || [])
            .filter((event) => stale.has(event.signature))
            .map((event) => event.slot),
        },
        tolerance: "none",
      });
      const before = structuredClone(op);
      op.zapReceiptReread ??= { since: new Date(Date.now()).toISOString() };
      op.events = (op.events || []).filter(
        (event) => !stale.has(event.signature),
      );
      // Where each one is final, for every later proof of this operation.
      op.steps.forEach((step, index) => {
        if (!stale.has(step.signature)) return;
        const slot = statuses.value[index]!.slot;
        step.metrics = { ...step.metrics, confirmedSlot: slot };
        op.executionMinContextSlot = Math.max(
          op.executionMinContextSlot ?? 0,
          slot,
        );
      });
      op = await save(before);
      await rereadOverdue();
      return op;
    }
  }
  return planZapOutSale(op, tokens, kept, save, { unfinalized, out, dollar });
}
