import Decimal from "decimal.js";
import { isComputeLimitError } from "./compute-limit";
import { dlmmError } from "./dlmm-error";
import { MinimumLiquidityError } from "./dlmm-minimum-liquidity";
import { InsufficientOperationFunds } from "./operation-funding";
import { lamportRefusal } from "./protective-priority";
import type { Quote } from "./quote";
import { SimulationRejected } from "./transaction-rpc";

/** Why a move of the follower could not be built, when the reason is one
 * the owner can act on (or the network may clear by itself) and is not the
 * price outrunning the build or the RPC failing (range-follow keeps those).
 * Read by type, program code and the texts this codebase and the runtime
 * write, never by a program's free words:
 * - "too-large": the move does not fit in one transaction (1232 bytes) or
 *   in the compute limit of one (1.4M units). The same move is the same
 *   size on the next build: confirmed quietly and the rule paused on the
 *   third refusal in a row, with one notice of what to do (range-follow
 *   tooLargeRefused).
 * - "below-minimum": some bin would hold less than Meteora's minimum
 *   liquidity (6068), by the plan's own check or by the simulation. What the
 *   position holds is split over too many bins: confirmed and paused like
 *   the one above, unless part of the rebalance is already on chain.
 * - "account-missing": an account the move uses is not initialized
 *   (Anchor's AccountNotInitialized, 3012), e.g. a node still behind the
 *   creation of a bin array. Retried in the episode.
 * - "sol-short": the wallet lacks SOL for the fees or the rent of the
 *   accounts the move creates. Retried in the episode: the balance may
 *   change by itself (an exit, a sale, fees claimed), and it says how much
 *   it needs and how much there is. */
export type FollowFailure =
  | { kind: "too-large"; cause: "size" | "compute" }
  | { kind: "below-minimum" }
  | { kind: "account-missing" }
  | {
      kind: "sol-short";
      /** From the refusal itself, when it says (lamports). */
      neededLamports?: bigint;
      availableLamports?: bigint;
    };

const TOO_LARGE =
  /excede 1232 bytes|excede o tamanho permitido|excede o tamanho de uma transação|Transaction too large|encoding overruns/i;
const COMPUTE =
  /exceeded CUs meter|ComputationalBudgetExceeded|exceeded maximum number of instructions allowed/i;
const ACCOUNT_MISSING = /AccountNotInitialized|"Custom"\s*:\s*3012\b/;
const SOL_SHORT =
  /InsufficientFundsForFee|InsufficientFundsForRent|insufficient lamports|Attempt to debit an account but found no record of a prior credit/i;
const TRANSFER_SHORT = /insufficient lamports (\d+), need (\d+)/;
const FUNDS_SHORT = /exigem ([\d.]+) SOL; disponível ([\d.]+) SOL/;

/** Why the same move is refused at every build: its size, its compute, or a
 * bin under the minimum liquidity. */
export type StandingRefusal = "size" | "compute" | "minimum";
/** Refusals for the minimum liquidity count together only when each comes
 * within this of the one before: the price may clear it meanwhile. */
export const BELOW_MINIMUM_RUN_MS = 10 * 60_000;
/** Meteora's 6068 in the owner's words. */
export const BELOW_MINIMUM =
  "pelo menos um bin ficaria abaixo da liquidez mínima da Meteora (erro 6068)";
function belowMinimum(error: unknown) {
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    if (error instanceof MinimumLiquidityError) return true;
    if (error instanceof SimulationRejected && dlmmError(error.message, 6068))
      return true;
    error = error.cause;
  }
  return false;
}

const textOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error ?? "");
const solLamports = (sol: string) => {
  try {
    return BigInt(new Decimal(sol).mul(1e9).ceil().toFixed(0));
  } catch {
    return undefined;
  }
};

export function classifyFollowFailure(
  error: unknown,
): FollowFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  if (belowMinimum(error)) return { kind: "below-minimum" };
  const text = textOf(error);
  const logs =
    error instanceof SimulationRejected && Array.isArray(error.logs)
      ? error.logs
      : [];
  const all = [text, ...logs].join("\n");
  if (TOO_LARGE.test(text)) return { kind: "too-large", cause: "size" };
  if (isComputeLimitError(text) || COMPUTE.test(all))
    return { kind: "too-large", cause: "compute" };
  if (
    error instanceof InsufficientOperationFunds ||
    (error instanceof SimulationRejected &&
      lamportRefusal(error.err, error.logs)) ||
    SOL_SHORT.test(all)
  ) {
    const transfer = TRANSFER_SHORT.exec(all);
    if (transfer)
      return {
        kind: "sol-short",
        availableLamports: BigInt(transfer[1]),
        neededLamports: BigInt(transfer[2]),
      };
    const funds = FUNDS_SHORT.exec(text);
    if (funds)
      return {
        kind: "sol-short",
        neededLamports: solLamports(funds[1]),
        availableLamports: solLamports(funds[2]),
      };
    return { kind: "sol-short" };
  }
  if (ACCOUNT_MISSING.test(all)) return { kind: "account-missing" };
  return undefined;
}

export const followSolText = (lamports: bigint | number) =>
  `${new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(4, Decimal.ROUND_UP).toFixed()} SOL`;

export function solShortText(input: {
  neededLamports: bigint;
  availableLamports?: bigint;
  atLeast?: boolean;
  /** The rule's world. In the dollar world the position is in USDC but the
   * fees and the rent of the accounts are still SOL: said, so a "falta SOL"
   * is not read as a USDC shortage. Absent = SOL, the text it always had. */
  quote?: Quote;
}) {
  const need = `${input.atLeast ? "pelo menos " : ""}${followSolText(input.neededLamports)}`;
  const text =
    input.availableLamports === undefined
      ? `o movimento precisa de ${need} e não consegui ler o saldo da carteira`
      : `a carteira tem ${followSolText(input.availableLamports)} e o movimento precisa de ${need}`;
  return input.quote === "USDC" ? `${text} (SOL para taxas e aluguel)` : text;
}
