import { marketPriceLine } from "./opening-checks";
import type { Operation } from "./types";

/** Opening that failed because the price moved (Meteora 6004,
 * ExceededBinSlippageTolerance) before anything was deposited.
 *
 * The range of an opening is anchored to the active bin of the review. When
 * the price leaves the approved tolerance before the transaction lands, the
 * program refuses it: the position was not created and nothing left the
 * wallet. What the user approved (amount, width, distribution, "just below
 * the price") still holds at the new price, so the same command can be
 * planned again there and sent without a new confirmation, a few times and
 * within a bounded drift from the reviewed price. */
export const REANCHOR_MAX_ATTEMPTS = 5;
export const REANCHOR_WINDOW_MS = 30_000;
/** Beyond this move from the reviewed price the user reviews again. */
export const REANCHOR_MAX_DEVIATION_BPS = 2_000;
/** How long the notice of a refused attempt may stay held before it is told
 * without waiting for the follow-up any longer (opening-hold.ts).
 *
 * A hold only exists while a follow-up of the bot answers for the opening,
 * and every limit of that follow-up counts from the owner's tap: the redo
 * may only START inside REANCHOR_WINDOW_MS, at most REANCHOR_MAX_ATTEMPTS
 * times, and each attempt (they share the start of the first) is followed
 * for at most FOLLOW_UP_MAX_MS, 15 min, plus its last poll of 30 s
 * (telegram-bot.ts). A hold starts after the tap, so a follow-up that is
 * alive has always concluded before a hold is 15 min 30 s old. Twenty
 * minutes leaves the closing of the last attempt (a few store writes) more
 * than four minutes; past it the follow-up is taken for stuck. */
export const OPENING_HOLD_MAX_MS = 20 * 60_000;

const PRICE_MOVED =
  /"Custom"\s*:\s*6004\b|\b0x1774\b|ExceededBinSlippageTolerance/;
/** An error text (recorded on a step or thrown) is the price-moved refusal. */
export const priceMovedError = (text: string | undefined) =>
  PRICE_MOVED.test(text || "");
/** DLMM ExceededAmountSlippageTolerance (6003): the amounts the removal
 * returned or the deposit took fell outside the tolerance because the pool
 * moved between the build and the landing. */
const AMOUNT_SLIPPAGE =
  /"Custom"\s*:\s*6003\b|\b0x1773\b|ExceededAmountSlippageTolerance/;
export const amountSlippageError = (text: string | undefined) =>
  AMOUNT_SLIPPAGE.test(text || "");
/** The failure recorded on the operation is the price-moved refusal. */
export function priceMovedFailure(op: Pick<Operation, "steps">) {
  return op.steps.some(
    (step) => step.status === "failed" && priceMovedError(step.error),
  );
}
type Judged = Pick<
  Operation,
  "input" | "steps" | "status" | "cancelledAt" | "previousAttempts"
>;
/** Nothing of the opening reached the chain, for good: its first step (the
 * one that creates the position) failed definitively, no step confirmed and
 * none was sent and is still unresolved. "Definitively" means refused before
 * any broadcast (never sent), or failed on chain with that failure read as
 * finalized (`failureFinalizedAt`): until then another fork could still
 * carry the same transaction to success.
 *
 * The other steps of the batch were signed together and never sent. They
 * deposit into the position the first step would have created: without it
 * they cannot move capital, and cancelling the operation (which the caller
 * does before sending anything else) keeps the terminal from broadcasting
 * them at all.
 *
 * An operation that was renewed keeps earlier signatures in
 * `previousAttempts`: those are not judged here, so it is never this case. */
export function openingNotDeposited(op: Judged) {
  const first = op.steps[0];
  return (
    op.input.action === "open" &&
    !op.cancelledAt &&
    !op.previousAttempts?.length &&
    op.status === "failed" &&
    !!first &&
    first.status === "failed" &&
    (!first.submittedAt || !!first.failureFinalizedAt) &&
    !op.steps.some(
      (step, index) =>
        step.status === "confirmed" ||
        step.status === "submitted" ||
        step.status === "unknown" ||
        (index > 0 && !!step.submittedAt),
    )
  );
}
/** There is a transaction to look at behind this step's signature: it was
 * sent. A step signed with its batch, or refused or expired before any
 * send, has a signature and no transaction. */
export const stepSent = (
  step: Pick<
    Operation["steps"][number],
    "signature" | "submittedAt" | "status"
  >,
) =>
  !!step.signature &&
  (!!step.submittedAt ||
    ["submitted", "unknown", "confirmed"].includes(step.status));
/** No step (of this attempt or an earlier one) was ever signed or sent. */
export const nothingSigned = (
  op: Pick<Operation, "steps" | "previousAttempts">,
) =>
  ![...op.steps, ...(op.previousAttempts || [])].some(
    (step) =>
      !!step.signature ||
      !!step.submittedAt ||
      !!step.lastBroadcastAt ||
      !!step.broadcastAttempts ||
      !["ready", "failed"].includes(step.status),
  );
/** The plan of an opening exactly as reviewed: nothing signed, nothing sent.
 * A simulation that refuses it before the signature throws and leaves it
 * like this, so the proof that nothing can reach the chain is the record
 * itself (and the conditional close on it). */
export function openingUnsent(op: Judged) {
  return (
    op.input.action === "open" &&
    !op.cancelledAt &&
    !op.previousAttempts?.length &&
    ["review", "failed"].includes(op.status) &&
    op.steps.length > 0 &&
    nothingSigned(op)
  );
}
/** The opening can be planned again by itself: the bot stops waiting for it
 * (a batch with signed, unsent steps never looks settled otherwise). */
export const openingRefusedByPrice = (op: Judged) =>
  openingNotDeposited(op) && priceMovedFailure(op);
/** How the refusal by price is proven: "recorded" on the operation, or
 * "unsent" when the simulation before the signature threw it (`thrown` is
 * that error's text) and the plan was never signed. Undefined: not proven. */
export function openingRefusal(
  op: Judged,
  thrown?: string,
): "recorded" | "unsent" | undefined {
  if (openingRefusedByPrice(op)) return "recorded";
  return thrown !== undefined && priceMovedError(thrown) && openingUnsent(op)
    ? "unsent"
    : undefined;
}
export type ReanchorState = {
  /** Automatic re-sends already made. */
  attempt: number;
  /** When the user confirmed the first send. */
  firstAt: number;
  /** Active bin of the review the user confirmed. */
  activeId: number;
  /** Operations abandoned along the way (cancelled once provably idle). */
  previous: string[];
};
/** `firstAt` to `now` bounds when a re-send may START: one that began inside
 * the window runs to its end. A refusal in simulation takes a few seconds, so
 * five fit; one that failed on chain is only definitive when finalized, and
 * then one or two do. */
export function reanchorDecision(
  op: Judged,
  state: Pick<ReanchorState, "attempt" | "firstAt">,
  now: number,
  /** Text of the error thrown by a send that signed nothing. */
  thrown?: string,
): "retry" | "exhausted" | "not-applicable" {
  if (!openingRefusal(op, thrown)) return "not-applicable";
  return state.attempt < REANCHOR_MAX_ATTEMPTS &&
    now - state.firstAt <= REANCHOR_WINDOW_MS
    ? "retry"
    : "exhausted";
}
/** How far the price is from the reviewed one, in bps (either direction),
 * from the two active bins. */
export function binDeviationBps(
  reviewedActiveId: number,
  activeId: number,
  binStep: number,
) {
  if (
    !Number.isSafeInteger(reviewedActiveId) ||
    !Number.isSafeInteger(activeId) ||
    !(binStep > 0)
  )
    return Infinity;
  // The same number of bins is a smaller move down than up: 22 bins of 1%
  // are +24.5% above and -19.7% below.
  const bins = activeId - reviewedActiveId;
  const ratio = (1 + binStep / 10_000) ** Math.abs(bins);
  return Math.round((bins >= 0 ? ratio - 1 : 1 - 1 / ratio) * 10_000);
}
const toleranceText = (op: Pick<Operation, "input">) =>
  `${String(op.input.slippageBps / 100)}%`;
/** "O preço andou mais que a tolerância de 0,5% antes de a transação
 * chegar." (first sentence of every price-moved text). */
export const priceMovedHead = (op: Pick<Operation, "input">) =>
  `O preço andou mais que a tolerância de ${toleranceText(op)} antes de a transação chegar.`;
/** What happened, what is left and what it means, for the person reading
 * the notice on a phone: an opening or a deposit that was not made, or a
 * range (reposition, the follower's move) that was not moved. Undefined when
 * this is not that failure. */
export function priceMovedOpeningText(
  op: Pick<Operation, "input" | "steps" | "status" | "cancelledAt"> &
    Partial<Pick<Operation, "reshapeContinuation">>,
) {
  const followed = followMoveRefusedText(op);
  if (followed) return followed;
  const action = op.input.action;
  if (!["open", "add", "reposition"].includes(action) || !priceMovedFailure(op))
    return undefined;
  const head = priceMovedHead(op);
  const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
  // A confirmed step may be a deposit or only the setup of accounts.
  if (confirmed)
    return `${head} ${confirmed} de ${op.steps.length} etapa(s) confirmaram antes da falha; o restante não foi enviado. Confira a posição.`;
  if (action === "reposition")
    return `${head} A faixa não foi movida e nada saiu da posição.`;
  // A transaction that failed on chain still paid its network fee.
  const left = op.steps.some((s) => s.status === "failed" && s.submittedAt)
    ? "da carteira saiu só a taxa de rede"
    : "nada saiu da carteira";
  return action === "open"
    ? `${head} A posição não foi criada; ${left}.`
    : `${head} Nada foi depositado; ${left}.`;
}
/** The same refusal thrown by the simulation before anything was signed
 * (nothing is recorded on the steps then). */
export const priceMovedUnsentText = (op: Pick<Operation, "input">) =>
  `O preço andou mais que a tolerância de ${toleranceText(op)} antes do envio. A posição não foi criada; nada saiu da carteira.`;
/** A reposition (the follower's move) refused by the price with nothing
 * moved: no step confirmed and none still on its way. Its text, or
 * undefined when this is not that case. */
export function priceMovedRangeText(
  op: Pick<Operation, "input" | "steps" | "status" | "cancelledAt"> &
    Partial<Pick<Operation, "reshapeContinuation">>,
) {
  // The Auto Grid's rebalance is a reshape (a rebalance cut in two sides may
  // have had one side land: followSidesHalfRefusedText).
  if (op.input.action === "reshape")
    return followMoveRefusedText(op) ?? followSidesHalfRefusedText(op);
  if (op.input.action !== "reposition") return undefined;
  if (
    !op.steps.some((s) =>
      ["confirmed", "submitted", "unknown"].includes(s.status),
    )
  )
    return priceMovedOpeningText(op);
  return moveRefusedAfterSetup(op)
    ? `${priceMovedHead(op)} As contas novas da pool que a faixa nova ocupa (bin arrays) foram criadas numa transação à parte, mas a faixa não foi movida e nada saiu da posição.`
    : undefined;
}
/** The sentence that promises a retry. Only told when the follower is
 * known to own it (followerReportsPause, operation-recovery): the text of
 * the failure itself never promises it. */
export const FOLLOW_RETRIES_TEXT =
  "O acompanhamento tenta de novo sozinho com leitura nova.";
/** The follower's reshape (the Auto Grid rebalance) that the
 * program refused on chain because the pool moved between the build and the
 * landing, with nothing of it confirmed or still on its way: the position
 * is as it was and only the network fee was paid. Refused by the value
 * tolerance (6003) or the bin tolerance (6004). A reshape may be split in
 * several block transactions; the refusal counts only while none of them
 * confirmed. A reposition refused by 6004 has its own texts above, and a
 * reposition refused by 6003 is not covered. The reshape builder puts no
 * swap in the transaction, so the bare code is the DLMM's (it is another
 * error in a Jupiter route). A confirmed step of a side that only prepared
 * accounts moved nothing (sideLiquidityLanded): still this case. Undefined:
 * not that case (a manual operation, a continuation of a larger reshape, a
 * step that moved liquidity or is unresolved, any other failure). */
export function followMoveRefusedText(
  op: Pick<Operation, "input" | "steps"> &
    Partial<Pick<Operation, "reshapeContinuation">>,
) {
  if (
    op.input.action !== "reshape" ||
    !op.input.followRuleId ||
    op.reshapeContinuation
  )
    return undefined;
  const refused = op.steps.find(
    (step) =>
      step.status === "failed" &&
      (amountSlippageError(step.error) || priceMovedError(step.error)),
  );
  if (
    !refused ||
    op.steps.some(
      (step) =>
        ["submitted", "unknown"].includes(step.status) ||
        sideLiquidityLanded(step),
    )
  )
    return undefined;
  const kind = amountSlippageError(refused.error) ? "valor" : "preço";
  // A transaction that failed on chain still paid its network fee.
  const left = refused.submittedAt
    ? "só a taxa de rede foi paga"
    : "nada saiu da carteira";
  return `O preço andou antes da transação entrar (tolerância de ${kind}). Nada foi movido; ${left}.`;
}
/** A side of a rebalance cut in its two sides landed: a step that moves
 * liquidity confirmed. A step that only prepares accounts (`kind: "setup"`,
 * split off when a side does not fit one transaction with them) moves
 * nothing, so its landing is not a side done. A step with no block (never
 * written for "sides") counts as before. */
export const sideLiquidityLanded = (step: Operation["steps"][number]) =>
  step.status === "confirmed" &&
  (step.reshapeBlock ? step.reshapeBlock.kind === "liquidity" : true);
/** The Auto Grid's rebalance cut in its two sides (each one an independent
 * transaction that withdraws and redeposits its own side) where one side
 * LANDED and the other was refused on chain by the price (DLMM 6003 or 6004:
 * the pool moved between the build and the landing), with nothing still on
 * its way. The liquidity is all in the pool and consistent, only half
 * rebalanced, and the follower builds the rebalance again from the position
 * as it stands, from a fresh read (a side that is already as it would be at
 * that price is not sent again; with the price moved, both sides may go:
 * up to two transactions per attempt). A transient
 * condition of the price, not a failure for the owner to resolve. Undefined:
 * not that case (one transaction, a manual operation, another failure). The
 * owner's "Rebalancear agora" is still this case: the text is the same, and
 * the follower does not repeat that request by itself. */
export function followSidesHalfRefusedText(
  op: Pick<Operation, "input" | "steps"> &
    Partial<Pick<Operation, "reshapeContinuation">>,
) {
  if (
    op.input.action !== "reshape" ||
    !op.input.followRuleId ||
    op.input.reshapeMode !== "sides" ||
    op.reshapeContinuation
  )
    return undefined;
  const refused = op.steps.find(
    (step) =>
      step.status === "failed" &&
      (amountSlippageError(step.error) || priceMovedError(step.error)),
  );
  if (
    !refused ||
    !op.steps.some(sideLiquidityLanded) ||
    op.steps.some((step) => ["submitted", "unknown"].includes(step.status))
  )
    return undefined;
  const kind = amountSlippageError(refused.error) ? "valor" : "preço";
  return `O preço andou antes da segunda transação entrar (tolerância de ${kind}). Um lado do rebalanceamento já entrou e o outro foi recusado; a liquidez está toda na pool, só a taxa de rede da recusada foi paga.`;
}
/** How long after its pause a move the price refused is the follower's to
 * settle: it takes it in its next evaluation, seconds away. A record older
 * than this that the follower has not taken is the owner's to resolve. */
export const FOLLOWER_SETTLES_MS = 120_000;
/** The record of the pause is recent. A missing or invalid stamp is OLD:
 * the owner keeps his own buttons when nothing says the follower just took
 * it (a locked vault, a stopped job). */
export function followerRecordFresh(
  op: Pick<Operation, "recovery">,
  now = Date.now(),
) {
  const at = Date.parse(op.recovery?.at ?? "");
  return Number.isFinite(at) && now - at < FOLLOWER_SETTLES_MS;
}
/** The same rebalance cut in two sides, one side LANDED and the other
 * failed for any definitive reason (the price, or another program error),
 * with nothing still on its way: the follower reads the position as it
 * stands and rebuilds the rebalance by itself (range-follow's halfRebalance),
 * so the pause of its operation is the follower's to report and needs
 * nothing from the owner. A failure not yet proven final (a signature that
 * may still land) is not this case. */
export function followSidesHalfStopped(
  op: Pick<Operation, "input" | "steps"> &
    Partial<Pick<Operation, "reshapeContinuation">>,
) {
  if (
    op.input.action !== "reshape" ||
    !op.input.followRuleId ||
    op.input.reshapeMode !== "sides" ||
    op.reshapeContinuation
  )
    return false;
  const failed = op.steps.filter((step) => step.status === "failed");
  return (
    failed.length > 0 &&
    op.steps.some(sideLiquidityLanded) &&
    !op.steps.some((step) => ["submitted", "unknown"].includes(step.status)) &&
    failed.every(
      (step) =>
        !(step.signature || step.submittedAt) || step.failureFinalizedAt,
    )
  );
}
/** The follower's move, built as the pool's new accounts (bin arrays) in
 * transactions of their own and then the move itself, always the last step
 * (follow-rebalance: the removal and the deposit never leave that one
 * transaction): every account step confirmed, and the move was refused by
 * the price. Nothing of the position moved; only the accounts exist. */
export function moveRefusedAfterSetup(op: Pick<Operation, "input" | "steps">) {
  const move = op.steps.at(-1);
  return (
    op.input.action === "reposition" &&
    !!op.input.followRuleId &&
    op.steps.length > 1 &&
    op.steps.slice(0, -1).every((s) => s.status === "confirmed") &&
    move?.status === "failed" &&
    priceMovedError(move.error)
  );
}

// ---- the attempt the bot is about to plan again -----------------------------
/** An opening refused by the price is paused by the recovery in the same
 * write that proves the refusal (`failureFinalizedAt`), which is exactly
 * what the bot's follow-up waits for before it plans the opening again: the
 * "Operação precisa de atenção" of that pause always came first, asking the
 * owner to resolve an attempt that was closed and replaced a second later.
 *
 * While the bot follows an opening with the grant of the owner's tap (the
 * only case in which it re-sends), that notice is held here instead of
 * sent. The follow-up always ends by releasing it: sent as it was when the
 * attempt is still open; sent with what became of the opening (`final`)
 * when it was given up, or when its result could not be shown; dropped
 * only once the opening that replaced it was delivered to the owner.
 *
 * What is held here lives in this process. The same hold is put on record
 * by who holds it (opening-hold.ts), so that it outlives the process and has
 * a deadline of its own. */
export type HeldOutcome = {
  title: string;
  details: string[];
  /** "info": good news (the position opened), not a call for attention. */
  level: "info" | "warning";
};
export type HeldNotice = (final?: HeldOutcome) => void | Promise<void>;
/** What the follow-up knows about the opening it watches, for the record of
 * a hold: its name on the card and the attempts made before this one. */
export type WatchedOpening = {
  label?: string;
  previous?: string[];
  /** The follow-up itself, as the bot saves it (opaque here): with it the
   * bot can follow the opening again when its own record of it was lost. */
  card?: unknown;
};
type Watch = WatchedOpening & { held?: HeldNotice };
const reanchorRuntime = globalThis as unknown as {
  binpilotReanchorWatch?: Map<string, Watch>;
};
const watches = () => (reanchorRuntime.binpilotReanchorWatch ??= new Map());
/** The bot follows this operation and may plan it again by itself. */
export function watchReanchor(id: string, about: WatchedOpening = {}) {
  if (!watches().has(id)) watches().set(id, { ...about });
}
/** What the follow-up said about the opening it watches. */
export const watchedOpening = (id: string): WatchedOpening => {
  const watch = watches().get(id);
  return {
    ...(watch?.label ? { label: watch.label } : {}),
    ...(watch?.previous ? { previous: [...watch.previous] } : {}),
    ...(watch?.card ? { card: watch.card } : {}),
  };
};
/** The pause of an opening refused by the price, of an operation the bot is
 * following: its notice (`send`) is kept for the follow-up to decide. Only
 * the exact case the bot plans again: an opening whose first step (the one
 * that creates the position) carries the 6004, refused for good, with no
 * other step sent and nothing confirmed. False: not that case, the caller
 * sends it. */
export function holdOpeningAttention(
  op: Pick<
    Operation,
    "id" | "input" | "steps" | "cancelledAt" | "previousAttempts"
  >,
  send: HeldNotice,
) {
  const watch = watches().get(op.id);
  if (
    !watch ||
    !priceMovedError(op.steps[0]?.error) ||
    !openingRefusedByPrice({ ...op, status: "failed" })
  )
    return false;
  watch.held = send;
  return true;
}
/** Take back a notice that is still held here (it could not be put on
 * record): true when it was, and the caller sends it. False: the follow-up
 * already took it, and tells what became of the opening. */
export function unholdOpeningAttention(id: string, send: HeldNotice) {
  const watch = watches().get(id);
  if (watch?.held !== send) return false;
  watch.held = undefined;
  return true;
}
/** A notice of this operation is being held. */
export const reanchorHeld = (id: string) => !!watches().get(id)?.held;
/** The follow-up ended: the held notice, for the caller to send or drop. */
export function releaseReanchor(id: string) {
  const held = watches().get(id)?.held;
  watches().delete(id);
  return held;
}
/** "↻ …": the line a result card carries when the opening it shows is not
 * the first attempt. */
export const reanchoredLine = (attempts: number) =>
  `↻ O preço andou antes de a 1ª tentativa chegar: nada foi criado nela e a abertura foi refeita no preço novo${attempts > 1 ? ` (${attempts} vezes)` : ""}. Este é o resultado da nova.`;

// ---- how an opening that was planned again ended ---------------------------------
/** What the owner is told about an opening, from the records of every
 * attempt of it as they stand NOW (the first one and each one planned
 * again), never from what a follow-up believed along the way: an error of
 * its own (Telegram refusing a message) says nothing about the operation.
 *
 * In this order, so that money in a position is never called a failure:
 * - "opened": an attempt completed. There is a position.
 * - "partial": a step of an attempt confirmed. There is a position, with
 *   part of the deposit; `live`: the rest of it may still confirm. A step
 *   counts wherever its confirmation is recorded: an operation that was
 *   renewed keeps the signatures it replaced in `previousAttempts`, and one
 *   of those may be the transaction that landed.
 * - "pending": nothing confirmed, but something of an attempt was signed or
 *   sent and nothing proves it cannot land.
 * - "unread": an attempt could not be read; nothing is claimed.
 * - "nothing": every attempt is proven to have created nothing (refused
 *   for good with no other step sent, or never signed). Only this one may
 *   say "nada foi depositado" and offer a new review. `priceMoved` is the
 *   attempt the price refused last; `closed`: the last attempt is closed. */
export type OpeningOutcome =
  | { kind: "opened"; op: Operation }
  | {
      kind: "partial";
      op: Operation;
      confirmed: number;
      total: number;
      live: boolean;
    }
  | { kind: "pending"; op: Operation }
  | { kind: "unread" }
  | {
      kind: "nothing";
      /** Attempts made (1: never planned again). */
      attempts: number;
      priceMoved?: Operation;
      closed: boolean;
      /** The last attempt was planned and never signed or sent. */
      lastUnsent: boolean;
    };
/** How many steps of the plan have a confirmed transaction, each step once:
 * by its current signature or by one the operation was renewed away from
 * (`previousAttempts` keeps those, under the step's own index). */
const confirmedSteps = (op: Operation) =>
  new Set([
    ...op.steps.flatMap((step, at) =>
      step.status === "confirmed" ? [at] : [],
    ),
    ...(op.previousAttempts ?? []).flatMap((step, at) =>
      step.status !== "confirmed"
        ? []
        : // A copy with no readable index is still a confirmed transaction.
          [Number.isSafeInteger(step.index) ? step.index : `earlier:${at}`],
    ),
  ]).size;
const onItsWay = (op: Operation) =>
  [...op.steps, ...(op.previousAttempts ?? [])].some((step) =>
    ["submitted", "unknown"].includes(step.status),
  );
/** A step of it is on its way, or its recovery is still sending. */
const mayStillLand = (op: Operation) =>
  onItsWay(op) ||
  (!op.cancelledAt &&
    op.status === "executing" &&
    op.recovery?.state !== "paused");
/** Nothing of this attempt exists on chain, proven on its record. */
export const attemptCreatedNothing = (op: Operation) =>
  !op.previousAttempts?.length &&
  (nothingSigned(op) ||
    openingNotDeposited({ ...op, cancelledAt: undefined, status: "failed" }));
export function openingOutcome(
  chain: readonly (Operation | null | undefined)[],
): OpeningOutcome {
  const read = chain.filter((op): op is Operation => !!op);
  const opened = read.find((op) => op.status === "completed");
  if (opened) return { kind: "opened", op: opened };
  const partial = [...read].reverse().find((op) => confirmedSteps(op) > 0);
  if (partial)
    return {
      kind: "partial",
      op: partial,
      confirmed: confirmedSteps(partial),
      total: Math.max(partial.steps.length, confirmedSteps(partial)),
      live: mayStillLand(partial),
    };
  const pending = [...read].reverse().find((op) => !attemptCreatedNothing(op));
  if (pending) return { kind: "pending", op: pending };
  if (!read.length || read.length !== chain.length) return { kind: "unread" };
  const last = read[read.length - 1];
  const priceMoved = [...read].reverse().find(priceMovedFailure);
  return {
    kind: "nothing",
    attempts: read.length,
    ...(priceMoved ? { priceMoved } : {}),
    closed: !!last.cancelledAt,
    lastUnsent: nothingSigned(last),
  };
}
const shortPosition = (op: Operation) =>
  op.input.position
    ? `${op.input.position.slice(0, 4)}…${op.input.position.slice(-4)}`
    : "endereço não lido";
/** "Acompanhar e TP/SL": what was asked for with the opening. */
const askedAutomations = (op: Operation) =>
  [
    op.input.followRange ? "Acompanhar" : "",
    op.input.exitTrigger ? "TP/SL" : "",
    op.input.feesAbove ? "Taxas ao sair por cima" : "",
  ].filter(Boolean);
/** The notice of an outcome, for the notifier (every channel): derived
 * from the outcome alone. `retryOnCard`: the card in the chat shows the
 * result with "🔁 Tentar de novo" (only then is that button named). */
export function openingOutcomeNotice(
  outcome: OpeningOutcome,
  label: string,
  retryOnCard = false,
): HeldOutcome {
  switch (outcome.kind) {
    case "opened": {
      const asked = askedAutomations(outcome.op);
      // No review saw the new price: the pool against the market goes here.
      const price = marketPriceLine(outcome.op.details ?? {});
      return {
        level: "info",
        title: `Abertura concluída: ${label}`,
        details: [
          "O preço andou mais que a tolerância na primeira tentativa (nada foi criado nela) e a abertura foi refeita no preço novo.",
          `A posição abriu em ${shortPosition(outcome.op)}.`,
          price && !price.muted ? price.text : "",
          asked.length
            ? `Pedido com a abertura e ligado nela: ${asked.join(", ")}.`
            : "",
          "Não abra de novo: a posição já existe.",
        ],
      };
    }
    case "partial":
      return {
        level: "warning",
        title: `Abertura parcial: ${label}`,
        details: [
          `Existe uma posição em ${shortPosition(outcome.op)}: ${outcome.confirmed} de ${outcome.total} etapa(s) confirmaram.`,
          outcome.live
            ? "O restante ainda pode confirmar."
            : "O restante não foi concluído.",
          "Não abra de novo antes de conferir a posição e a operação em ⏳ Operações.",
        ],
      };
    case "pending":
      return {
        level: "warning",
        title: `Abertura em andamento: ${label}`,
        details: [
          "Uma transação da abertura ainda pode confirmar: não está provado que nada foi criado.",
          "Não abra de novo antes de conferir em ⏳ Operações.",
        ],
      };
    case "unread":
      return {
        level: "warning",
        title: `Abertura sem resultado lido: ${label}`,
        details: [
          "Não consegui ler como a abertura terminou.",
          "Não abra de novo antes de conferir em ⏳ Operações.",
        ],
      };
    case "nothing": {
      // The last attempt was refused and nobody closed it: it is paused,
      // with its own notice and its own way out.
      const stillOpen = !outcome.closed && !outcome.lastUnsent;
      return {
        level: "warning",
        title: `Abertura não concluída: ${label}`,
        details: [
          outcome.priceMoved
            ? (priceMovedOpeningText(outcome.priceMoved) ??
              priceMovedHead(outcome.priceMoved))
            : "A abertura não chegou a ser enviada.",
          outcome.attempts > 1 && outcome.lastUnsent
            ? "A abertura foi planejada de novo no preço novo, mas a nova não chegou a ser enviada. Nada foi depositado."
            : outcome.attempts > 1
              ? // "Abandonada" only of an attempt that is closed.
                `A abertura foi tentada ${outcome.attempts} vezes (refeita ${outcome.attempts - 1} no preço novo)${stillOpen ? "" : " e abandonada"}. Nada foi depositado.`
              : "Nada foi depositado.",
          stillOpen
            ? 'A última tentativa continua aberta e pausada: resolva por ela (no aviso "Operação precisa de atenção" ou em ⏳ Operações) antes de abrir de novo.'
            : `Para abrir, revise de novo no preço atual${retryOnCard ? " (🔁 Tentar de novo no cartão da abertura)" : ""}.`,
        ],
      };
    }
  }
}
