import { enforceExitQuote } from "./jupiter";
import { toAtomic } from "./math";
import { plainDecimal, outputAtomic } from "./sale-dust";
import { classifySaleFailure } from "./protective-sale";
import { keptMints } from "./kept-tokens";
import { noteRefusal } from "./operation-log";
import { ZapOutPause } from "./zap-out";
import { ZapNext, type ZapAttempt } from "./zap-out-cycle";
import type { Operation } from "./types";
/** The child of the attempt (zap-out.ts, runZapOut): read or quoted, tied
 * to its parent, checked against what was authorized, dust, and its quote
 * against the exit's limits. ZAP_NEXT with the child when it goes on. */
export async function quoteZapAttempt(
  a: ZapAttempt,
): Promise<Operation | ZapNext> {
  const { op, d, out, dollar, protective, save, token, limits, ladder } = a;
  const { leftTheWallet, nextAttempt, dustAgreed } = a;
  let child = await d.get("operation", token.operationId!, op.wallet);
  // Last line of defence: whatever put it among the tokens to sell, a mint
  // the operation says to keep is never quoted. It goes to the kept record.
  if (!child && keptMints(op).has(token.mint)) {
    const before = structuredClone(op);
    const mint = token.mint;
    op.zapOut.tokens = op.zapOut.tokens.filter((row) => row !== token);
    op.zapOut.kept = [
      ...(op.zapOut.kept ?? []).filter((row) => row.mint !== mint),
      { mint, amount: token.amount, decimals: token.decimals },
    ];
    return save(before);
  }
  if (!child) {
    try {
      child = await d.quote(
        {
          // The dollar world marks its sale (and only it): the swap is a
          // sale INTO USDC, accounted in dollars (jupiter.ts quoteSwap).
          ...(dollar ? { quote: "USDC" as const } : {}),
          action: "swap",
          inputMint: token.mint,
          outputMint: out.mint,
          swapAmount: token.amount,
          slippageBps: limits.slippageBps,
          priorityFeeLamports: op.input.priorityFeeLamports,
          zapMaxPriceImpactBps: limits.zapMaxPriceImpactBps,
          zapMinOutputSol: token.minimumOutputSol || "0",
        },
        op.wallet,
        token.operationId,
        protective ? { origin: "protective-exit" } : {},
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Cotação indisponível.";
      // Nothing was signed, so abandoning this attempt cannot sell twice.
      // No quote (Jupiter down, no route): dust only if the review and the
      // withdrawal's reference value both say so.
      const dust = dustAgreed();
      if (dust) return dust;
      if (ladder && classifySaleFailure(message) !== "fatal")
        return nextAttempt(message);
      const gone = await leftTheWallet(message);
      if (gone) return gone;
      const before = structuredClone(op);
      // No record was created for this attempt: keeping its id would make
      // a later manual review look for a conversion that never existed.
      token.operationId = undefined;
      token.paused = true;
      token.pauseReason = message;
      return save(before);
    }
  }
  if (
    !child.details.zapParentId &&
    child.input.inputMint === token.mint &&
    child.input.outputMint === out.mint &&
    child.input.swapAmount === token.amount &&
    !child.steps.some((s) => s.signature)
  ) {
    const before = structuredClone(child);
    child.details.zapParentId = op.id;
    if (!(await d.replace("operation", child.id, child.wallet, before, child)))
      return op;
  }
  if (
    child.input.inputMint !== token.mint ||
    child.input.outputMint !== out.mint ||
    child.input.quote !== op.input.quote ||
    child.input.swapAmount !== token.amount ||
    child.input.slippageBps !== limits.slippageBps ||
    child.input.priorityFeeLamports !== op.input.priorityFeeLamports ||
    child.wallet !== op.wallet ||
    child.network !== op.network ||
    child.details.zapParentId !== op.id
  ) {
    // Authorized against quoted, for the timeline (never throws).
    noteRefusal("zap-out", "swap-differs-from-authorized", {
      operation: op.id,
      child: child.id,
      rule: op.input.exitRuleId,
      position: op.input.position,
      expected: {
        inputMint: token.mint,
        outputMint: out.mint,
        swapAmount: token.amount,
        slippageBps: limits.slippageBps,
        priorityFeeLamports: op.input.priorityFeeLamports,
        wallet: op.wallet,
        network: op.network,
        zapParentId: op.id,
      },
      read: {
        inputMint: child.input.inputMint,
        outputMint: child.input.outputMint,
        swapAmount: child.input.swapAmount,
        slippageBps: child.input.slippageBps,
        priorityFeeLamports: child.input.priorityFeeLamports,
        wallet: child.wallet,
        network: child.network,
        zapParentId: child.details.zapParentId,
      },
      tolerance: "none",
    });
    // Permanent: stop for review instead of being retried as a failure.
    throw new ZapOutPause("O swap diverge do Zap Out autorizado.");
  }
  // Dust by its fresh quote AND the other valuations at hand (dustAgreed):
  // nothing signed, nothing sent, left in the wallet. A quote alone never
  // decides. (An attempt already signed goes on to its proof as any other.)
  if (!child.steps.some((s) => s.signature)) {
    const expected = outputAtomic(child.details.outAmount, out.decimals);
    const dust =
      expected === undefined ? undefined : await dustAgreed(expected);
    if (dust) return dust;
  }
  if (!child.steps[0]?.signature)
    try {
      enforceExitQuote(
        {
          outputMint: out.mint,
          ...(dollar ? { quote: "USDC" as const } : {}),
          zapMaxPriceImpactBps: limits.zapMaxPriceImpactBps,
          zapMinOutputSol: token.minimumOutputSol || "0",
        },
        {
          priceImpactPercent: Number(child.details.priceImpactPercent),
          // Plain decimal: a record written before jupiter.ts wrote
          // toFixed may hold "9.54e-7", which toAtomic refuses.
          minimumOutputAtomic: toAtomic(
            plainDecimal(child.details.minimumOutput || "0"),
            out.decimals,
          ),
        },
      );
    } catch (error) {
      // The quote against the limits of the exit (never throws).
      noteRefusal("zap-out", "swap-quote-outside-limits", {
        operation: op.id,
        child: child.id,
        rule: op.input.exitRuleId,
        position: op.input.position,
        mint: token.mint,
        expected: {
          maxPriceImpactBps: limits.zapMaxPriceImpactBps,
          minimumOutputSol: token.minimumOutputSol || "0",
        },
        read: {
          priceImpactPercent: child.details.priceImpactPercent,
          minimumOutputSol: child.details.minimumOutput,
        },
        message: error instanceof Error ? error.message : undefined,
      });
      const message =
        error instanceof Error
          ? error.message
          : "Limite da saída não respeitado.";
      // Unsigned: abandoning this quote cannot sell twice.
      if (ladder) return nextAttempt(message);
      const before = structuredClone(op);
      token.paused = true;
      token.pauseReason = message;
      return save(before);
    }
  return new ZapNext(child);
}
