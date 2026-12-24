import {
  EXPIRY_UNPROVEN,
  expiryEntry,
  ExpiryUnproven,
  finalizedOutcomes,
  proveExpired,
} from "./transaction-rpc";
import {
  SALE_SHORTFALL_ALERT_BPS,
  saleShortfall,
  simulationRefusal,
} from "./protective-sale";
import { noteRefusal } from "./operation-log";
import { logSwallowed } from "./diagnostic-log";
import { transientRpcFailure } from "./transient-failure";
import {
  reportShortfall,
  SALE_DROPPED,
  ZapOutPause,
  type Dependencies,
} from "./zap-out";
import { ZapNext, type ZapAttempt } from "./zap-out-cycle";
import type { Operation } from "./types";
/** A confirmed sale on the finalized chain: true when every signature is
 * finalized without error; null while the network cannot say it yet (not
 * finalized, or a node behind the finalized slot). Otherwise the block it
 * was confirmed in was dropped: finalized with an error, or gone for good
 * (its blockhash lapsed and the history proves it never landed). That is
 * recorded on the child, which is returned and then goes down the failure
 * or expiry path like any other sale that did not sell. */
async function finalSale(
  child: Operation,
  d: Dependencies,
): Promise<true | null | Operation> {
  if (!child.steps.length || child.steps.some((step) => !step.signature))
    return null;
  let outcomes;
  try {
    outcomes = await finalizedOutcomes(
      d.connection(),
      child.steps.map(expiryEntry),
    );
  } catch (error) {
    if (error instanceof ExpiryUnproven) throw new ZapOutPause(error.message);
    throw error;
  }
  if (
    outcomes.every(
      (outcome) => outcome && outcome !== "expired" && !outcome.err,
    )
  )
    return true;
  const index = outcomes.findIndex(
    (outcome) => outcome === "expired" || !!outcome?.err,
  );
  if (index < 0) return null;
  const outcome = outcomes[index]!;
  const before = structuredClone(child);
  const step = child.steps[index];
  if (outcome === "expired") {
    step.status = "expired";
    step.error = SALE_DROPPED;
  } else {
    step.status = "failed";
    step.error = JSON.stringify(outcome.err);
    step.failureFinalizedAt ??= new Date(Date.now()).toISOString();
  }
  child.status = "failed";
  child.verified = false;
  // A receipt of the dropped block describes a sale that did not happen.
  if (child.events)
    child.events = child.events.filter(
      (event) =>
        event.signature !== step.signature ||
        (outcome !== "expired" && event.slot === outcome.slot),
    );
  if (!(await d.replace("operation", child.id, child.wallet, before, child)))
    return null;
  noteRefusal("zap-out", "sale-not-final", {
    operation: child.details.zapParentId,
    child: child.id,
    signature: step.signature,
    expected: { confirmationStatus: "finalized", err: null },
    read:
      outcome === "expired"
        ? { status: null, expired: true }
        : { slot: outcome.slot, err: outcome.err },
  });
  return child;
}
/** What the network says of the child (zap-out.ts, runZapOut): sold,
 * refused, expired, or to be broadcast again. ZAP_NEXT with the child and
 * its step when it is still to be signed. */
export async function settleZapAttempt(
  a: ZapAttempt,
  child: Operation,
): Promise<Operation | ZapNext> {
  const { op, grant, d, save, token, limits, ladder, nextAttempt } = a;
  child = await d.reconcile(child, false);
  if (child.cancelledAt)
    // Permanent: stop for review instead of being retried as a failure.
    throw new ZapOutPause(
      "Conversão cancelada. Os tokens permanecem na carteira.",
    );
  // On a swap `verified` is its confirmation alone. The sale of a TP/SL is
  // proven final after the Zap Out (position-exit-completion), and the sale
  // at `confirmed` acts on purpose before that; any other sale counts as
  // sold (and the Zap Out as done) only once the finalized chain shows it.
  const final =
    child.status === "completed" && child.verified && !op.input.exitRuleId
      ? await finalSale(child, d)
      : true;
  if (final === null) return op;
  if (final !== true) child = final;
  if (child.status === "completed" && child.verified) {
    const before = structuredClone(op);
    token.completed = true;
    const paid = saleShortfall(child);
    if (paid) Object.assign(token, paid);
    const saved = await save(before);
    // Told once, after the sale is durably recorded as done.
    if (saved === op && paid && paid.shortfallBps >= SALE_SHORTFALL_ALERT_BPS)
      try {
        await (d.report ?? reportShortfall)(op, child, token);
      } catch (error) {
        logSwallowed("zap-out:runZapOut#1", error);
        /* monitoring never affects the sale */
      }
    return saved;
  }
  const step = child.steps[0];
  if (!step) throw new ZapOutPause("Cotação Jupiter sem transação.");
  if (step.signature) {
    if (["failed", "expired"].includes(step.status)) {
      // A failed or expired *observation* alone is not proof of non-execution.
      let verdict;
      try {
        [verdict] = await proveExpired(d.connection(), [expiryEntry(step)]);
      } catch (error) {
        // Permanent for this provider: the owner is told why it stopped.
        if (error instanceof ExpiryUnproven)
          throw new ZapOutPause(error.message);
        throw error;
      }
      const result = verdict === "expired" ? null : verdict;
      if (result && !result.err) return op;
      if (result?.err) {
        if (result.confirmationStatus !== "finalized") return op;
        // Finalized with an error: it did not sell and never will. On a
        // protective sale that is the slippage of this step being too tight
        // for the market, which the next step widens.
        if (ladder) {
          // The code alone does not say which program refused: the logs of
          // the finalized transaction do. Without them it stays a doubt.
          const signature = step.signature;
          const logs = await Promise.resolve()
            .then(() =>
              d.connection().getTransaction?.(signature, {
                commitment: "finalized",
                maxSupportedTransactionVersion: 1,
              }),
            )
            .then((tx) => tx?.meta?.logMessages)
            .catch(
              (error) => (logSwallowed("zap-out:runZapOut#2", error), null),
            );
          return nextAttempt(
            `Swap recusado na rede no degrau de ${limits.slippageBps / 100}% de slippage: ${simulationRefusal(result.err, logs)}`,
          );
        }
        const before = structuredClone(op);
        token.paused = true;
        token.pauseReason =
          "Swap Jupiter falhou na rede. Tokens preservados; confira a rota e retome.";
        return save(before);
      }
      if (verdict !== "expired") return op;
      if (op.input.exitRuleId || op.details.manualPositionExitRule) {
        if (!d.resolveExitAttempts)
          throw new ZapOutPause(
            "Falta prova das tentativas anteriores do swap.",
          );
        try {
          await d.resolveExitAttempts(child);
        } catch (error) {
          const { PositionExitResolutionPending } = await import(
            "./position-exit-resolution"
          );
          if (error instanceof PositionExitResolutionPending) return op;
          // The provider failed: nothing is known about the old signature,
          // and the recovery asks again.
          if (transientRpcFailure(error)) throw error;
          throw new ZapOutPause(
            error instanceof Error
              ? error.message
              : "Confira o histórico antes de repetir a conversão.",
          );
        }
      }
      const before = structuredClone(op);
      token.operationId = undefined;
      if (ladder) {
        // Signed and proven expired: it never reached a block, which says
        // nothing about the price. Same step again.
        token.idleSince = new Date(Date.now()).toISOString();
        token.lastRefusal = "Swap assinado expirou sem entrar em um bloco.";
        token.stalledSince ??= token.idleSince;
      }
      return save(before);
    }
    // Past its validity, but the provider's history cannot prove it never
    // landed (reconcile): no new sale can follow; the owner is told why.
    if (step.error === EXPIRY_UNPROVEN) throw new ZapOutPause(EXPIRY_UNPROVEN);
    await d.rebroadcast(child, () => d.assert(grant, op.wallet));
    return op;
  }
  if (Date.parse(child.expiresAt) <= Date.now()) {
    if (op.input.exitRuleId || op.details.manualPositionExitRule) {
      if (!d.resolveExitAttempts)
        throw new ZapOutPause("Falta prova das tentativas anteriores do swap.");
      try {
        await d.resolveExitAttempts(child);
      } catch (error) {
        const { PositionExitResolutionPending } = await import(
          "./position-exit-resolution"
        );
        if (error instanceof PositionExitResolutionPending) return op;
        if (transientRpcFailure(error)) throw error;
        throw new ZapOutPause(
          error instanceof Error
            ? error.message
            : "Confira as tentativas anteriores do swap.",
        );
      }
    }
    const before = structuredClone(op);
    token.operationId = undefined;
    if (ladder) {
      token.idleSince = new Date(Date.now()).toISOString();
      token.lastRefusal = "Cotação venceu antes de ser assinada.";
      token.stalledSince ??= token.idleSince;
    }
    return save(before);
  }
  return new ZapNext(child, step);
}
