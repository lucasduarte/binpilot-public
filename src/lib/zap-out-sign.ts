import { protectiveExitsSelling } from "./jupiter-budget";
import { isFeesAboveSale } from "./fees-above-policy";
import { confirmedSaleStands } from "./sale-at-confirmed";
import {
  swapLimits,
  SwapEffectUnverifiedError,
  UnauthorizedSwapError,
} from "./jupiter-swap-guard";
import { atomicAmount, feesGate } from "./zap-out";
import type { ZapAttempt, ZapStep } from "./zap-out-cycle";
import type { Operation } from "./types";
/** The last checks, the signature and the send of the child (zap-out.ts,
 * runZapOut). */
export async function signZapAttempt(
  a: ZapAttempt,
  child: Operation,
  step: ZapStep,
): Promise<Operation> {
  const { op, grant, d, save, dropKept, token, ladder, nextAttempt } = a;
  const latest = await d.get("operation", op.id, op.wallet);
  if (!latest || latest.cancelledAt || latest.recovery?.state !== "running")
    return latest || op;
  // A quote taken just before a protection started is not signed: it
  // expires unsigned and the next attempt waits its turn above. The owner's
  // list as it is now decides too: marked meanwhile, the token leaves the
  // sale unsigned; unreadable, nothing is signed until it is read.
  if (isFeesAboveSale(op)) {
    if (
      (d.protectiveSelling ?? ((at) => protectiveExitsSelling(at, op.id) > 0))(
        Date.now(),
      )
    )
      return op;
    const gate = await (d.feesGate ?? feesGate)(op, token.mint);
    if (gate.kept) return dropKept(token);
    if (gate.exiting || gate.kept === null) return op;
  }
  // Sale at `confirmed`: nothing is signed unless the network, read now,
  // still shows what the sale was sized from (the broadcast gate reads it
  // again). No verdict is not an error: the next cycle asks again.
  if (
    op.zapOut.provisional &&
    !(await confirmedSaleStands(
      d.connection(),
      op,
      token.mint,
      atomicAmount(token),
    ))
  )
    return op;
  d.assert(grant, op.wallet);
  try {
    // The child's stored bytes, checked again right before signing against
    // its reviewed quote (and its share of the approved SOL minimum).
    await d.verify(
      step.transaction,
      swapLimits(child.input, op.wallet, child.details),
    );
  } catch (error) {
    // The route's effect could not be verified (a read or simulation failed,
    // or the wallet's accounts moved meanwhile): no verdict, nothing signed.
    // A sale on the ladder drops this unsigned quote and asks for a fresh
    // one at the pace of its clock (backoff, and a notice if it stalls).
    if (error instanceof SwapEffectUnverifiedError && ladder)
      return nextAttempt(error.message);
    if (!(error instanceof UnauthorizedSwapError)) throw error;
    const before = structuredClone(op);
    token.paused = true;
    token.pauseReason = error.message;
    return save(before);
  }
  const signStartedAt = performance.now();
  const [signed] = await d.sign(
    grant,
    op.wallet,
    [step.transaction],
    undefined,
    { swap: true },
  );
  const signMs = performance.now() - signStartedAt;
  d.assert(grant, op.wallet);
  try {
    await d.submit(child.id, op.wallet, signed, false, {
      signMs,
      beforeBroadcast: () => d.assert(grant, op.wallet),
    });
  } catch (error) {
    // The simulation of the signed bytes refused them before any broadcast:
    // nothing was sent (the stored child has no signature), and the price
    // moving past this step's slippage is exactly what the next one is for.
    const message = error instanceof Error ? error.message : "";
    if (
      !ladder ||
      !message.startsWith("Swap recusado antes do envio") ||
      (await d.get("operation", child.id, op.wallet))?.steps.some(
        (s) => s.signature || s.submittedAt,
      )
    )
      throw error;
    // Judged on the whole message: the program's verdict is in the last
    // log lines, which a cut would remove.
    return nextAttempt(message);
  }
  return op;
}
