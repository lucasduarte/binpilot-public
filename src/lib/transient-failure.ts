import { RpcRateLimitError } from "./rpc-scheduler";
import { isContextLag, SimulationRejected } from "./transaction-rpc";
import { PositionExitResolutionPending } from "./position-exit-resolution";

/** The provider failed, not the operation: the RPC refused for a while
 * (429), timed out, dropped the connection or answered 5xx, it answered
 * from behind (a node lagging, a blockhash or slot it does not have yet),
 * or the proof that an earlier signature cannot land is still pending.
 * The same step can succeed later; nothing about the plan was learned.
 *
 * Built on the classifiers each case already has (RpcRateLimitError,
 * isContextLag, PositionExitResolutionPending), plus the transport texts of
 * fetch/undici and the JSON-RPC errors of @solana/web3.js. Closed on
 * purpose: anything not recognized is permanent and pauses with its reason,
 * as before. */
export function transientRpcFailure(error: unknown): boolean {
  if (error instanceof SimulationRejected) return false;
  if (
    error instanceof RpcRateLimitError ||
    error instanceof PositionExitResolutionPending ||
    isContextLag(error)
  )
    return true;
  for (
    let cause: unknown = error, depth = 0;
    cause && depth < 4;
    cause = (cause as { cause?: unknown }).cause, depth++
  ) {
    const failure = cause as { name?: unknown; code?: unknown };
    const text = cause instanceof Error ? cause.message : String(cause);
    // A program refused it: no wait changes that, whatever words its logs
    // carry ("rate limit", a number that reads like a status).
    if (PROGRAM_REFUSAL.test(text)) return false;
    if (failure.name === "TimeoutError") return true;
    if (TRANSIENT_CODES.has(Number(failure.code))) return true;
    if (typeof failure.code === "string" && TRANSIENT_TEXT.test(failure.code))
      return true;
    if (TRANSIENT_TEXT.test(text) || HTTP_STATUS.test(text)) return true;
  }
  return false;
}
const PROGRAM_REFUSAL =
  /InstructionError|custom program error|Program log:|Error Code:|Program \w+ failed|insufficient (funds|lamports)/i;
/** JSON-RPC: block not available, node unhealthy or behind, slot skipped,
 * block status not available yet, minimum context slot not reached, and
 * the rate limit some providers answer with HTTP 200. */
const TRANSIENT_CODES = new Set([
  -32004, -32005, -32007, -32014, -32016, -32429,
]);
/** Transport texts of fetch/undici, the provider's own words, this
 * codebase's wrappers of an HTTP failure ("Provedor indisponível (HTTP
 * 503).", "Consulta de dados indisponível (429).") and of the rent that
 * web3.js answers with 0 when the provider refuses it (account-rent.ts). */
const TRANSIENT_TEXT =
  /fetch failed|socket hang up|other side closed|premature close|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+|timed out|aborted due to timeout|too many requests|rate.?limit|limitou as consultas|service unavailable|bad gateway|gateway time-?out|node is behind|node is unhealthy|blockhash not found|RPC ocupado|Aluguel da conta indisponível|\((HTTP )?(408|429|50[0234])\)|Tempo limite da consulta de dados/i;
/** A web3.js HTTP failure starts "<status> <text>: ", alone or after its
 * "failed to …: " prefix (case-sensitive: never a log line's number). */
const HTTP_STATUS = /^(?:[a-z][a-z ]*: )?(408|429|50[0234]) /;

/** A committed TP/SL exit that fails on these is never paused for it: the
 * same linked exit is tried again, ever more spaced (position-exit-policy
 * exitRetryDelayMs). A 429 waits seconds (rpc-scheduler rpcRetryDelay), a
 * blockhash lives some 32 s (150 blocks) and the proof that an attempt
 * expired takes longer; past this window the provider is failing for long:
 * the owner is told it still is, and the pace drops to a minute. Ten minutes
 * is also the deadline of the automatic recovery of a signed operation,
 * which bounds the same failures of a protective exit there
 * (operation-recovery startRecovery). */
export const TRANSIENT_WINDOW_MS = 10 * 60_000;
export type TransientStreak = { count: number; since: number };
export const nextTransientStreak = (
  streak: TransientStreak | undefined,
  now: number,
): TransientStreak => ({
  count: (streak?.count ?? 0) + 1,
  since: streak?.since ?? now,
});
