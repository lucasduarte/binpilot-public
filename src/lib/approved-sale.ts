import { RefusalError, UNQUOTED_SALE } from "./refusal";
import type { Operation } from "./types";

/** What is left of selling inside firm approved limits. Every Zap Out sells
 * its tokens on the ladder (protective-sale) until they are sold; a sale can
 * still stop (a failure no step fixes, the ladder exhausted, a record older
 * than the ladder), and the owner may then review the remaining tokens at
 * the current price. That review, and only it, binds the sale to a minimum
 * again: the one quoted there, never zero. */

/** A manual Zap Out whose conversion stopped: its remaining tokens can be
 * reviewed again at the current price with nothing stored before it is
 * confirmed. A rule's exit is taken over first (and stored then). */
export function zapOutReviewable(op: Operation) {
  return (
    !op.cancelledAt &&
    op.input.action === "close" &&
    !!op.input.zapOut &&
    !op.input.exitRuleId &&
    op.status === "completed" &&
    !!op.zapOut &&
    op.zapOut.state !== "completed" &&
    op.recovery?.state !== "running" &&
    op.zapOut.tokens.some((token) => !token.completed)
  );
}
/** A review to be executed from the bot sells every remaining token under
 * a minimum of its own: none without a quote, none at zero. */
export function assertReviewHasMinimum(review: Operation) {
  const positive = (value?: string) =>
    !!value && /^\d+(\.\d+)?$/.test(value) && Number(value) > 0;
  const pending = review.zapOut?.tokens.filter((token) => !token.completed);
  if (
    !pending?.length ||
    review.exitPreview?.blockedTokens ||
    !positive(review.exitPreview?.minimumOutputSol) ||
    pending.some((token) => token.paused || !positive(token.minimumOutputSol))
  )
    throw new RefusalError("unquoted", UNQUOTED_SALE);
}
