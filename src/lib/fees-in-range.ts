import Decimal from "decimal.js";
import { z } from "zod";
import type { FeesAboveRule } from "./types";

/** "Coletar taxas na faixa a partir de X", per position, off until the
 * owner sets X (the position card: panel and bot). With the price in the
 * range, when the pending fees (both tokens and the rewards, at the pool
 * price, as taxas ao sair por cima values them) reach X SOL, the engine
 * collects them and sells the token for SOL. It is the same rule record,
 * the same claim and the same sale as taxas ao sair por cima (fees-above.ts):
 * one claim per position at a time, the receipts, the ladder, the 🔒 list
 * (a marked token is collected and kept), the gates and the global pause.
 * Above the range nothing of this runs: that is taxas ao sair por cima's.
 * Constants, the setting and its texts, light enough for the panel (no
 * chain library: page imports stay free of it); the decisions are
 * fees-in-range-policy.ts and the service fees-above.ts. */

/** How the audit trail and the notices name it. */
export const FEES_IN_RANGE_ORIGIN = "taxas na faixa";
/** X is at least this many times the estimated cost of one claim + sale,
 * and so are the pending fees at each claim, with the sale's quoted impact.
 * The estimate is already an upper bound per attempt (the priority fee
 * ceiling, the tip's cap, one claim transaction per 70 bins); the margin
 * covers what it leaves out: a second claim transaction for rewards (the
 * SDK packs two claim instructions per transaction), sale attempts the
 * ladder repeats, the token account a claim may create. At 5× the estimate
 * is at most 20% of what is collected; at 3× a cost twice the estimate
 * would already take two thirds. */
export const FEES_IN_RANGE_COST_MULTIPLE = 5;
/** Between two collections of one position (any of its rule's, in or above
 * the range). Fees accrue all the time in range: without it a busy pool
 * would claim and sell every few minutes once past X. 6 h is at most 4
 * claims and sales a day per position, and leaves the fees time to grow
 * well past the cost. */
export const FEES_IN_RANGE_COOLDOWN_MS = 6 * 60 * 60_000;
/** The cost could not be estimated: looked at again after this. */
export const FEES_IN_RANGE_RETRY_MS = 5 * 60_000;
/** The cost was too high for X: looked at again after this. */
export const FEES_IN_RANGE_COSTLY_RETRY_MS = 30 * 60_000;
/** Highest X accepted, in SOL. */
export const FEES_IN_RANGE_MAX_SOL = 100;
/** The quote of the sale's cost answers within this or the claim waits. */
export const FEES_IN_RANGE_QUOTE_TIMEOUT_MS = 5_000;

/** X as the owner gives it: SOL, up to 9 decimals, above zero, at most
 * FEES_IN_RANGE_MAX_SOL. */
export const feesInRangeMinSolSchema = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,9})?$/, "Valor em SOL inválido.")
  .refine(
    (value) => Number(value) > 0 && Number(value) <= FEES_IN_RANGE_MAX_SOL,
    `Informe um valor entre 0 e ${FEES_IN_RANGE_MAX_SOL} SOL.`,
  )
  .transform((value) => new Decimal(value).toFixed());

/** The option is set on this rule. */
export const feesInRangeOn = (
  rule: Pick<FeesAboveRule, "inRange" | "endedAt">,
) => !!rule.inRange && !rule.endedAt;
/** The rule of this position has it set: its X, or undefined. */
export const feesInRangeOf = (
  rules: readonly Pick<FeesAboveRule, "position" | "inRange" | "endedAt">[],
  position: string,
) =>
  rules.find((rule) => rule.position === position && feesInRangeOn(rule))
    ?.inRange?.minSol;

/** SOL as typed, in lamports (cut, never rounded up). */
export const feesInRangeLamports = (sol: string) =>
  BigInt(
    new Decimal(sol).mul(1e9).toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(0),
  );
/** SOL for a phone, never below the real value (a minimum shown is a value
 * that passes): up to 6 decimals, rounded up. */
export function feesInRangeSolText(lamports: number | bigint) {
  return new Decimal(lamports.toString())
    .div(1e9)
    .toDecimalPlaces(6, Decimal.ROUND_UP)
    .toFixed();
}

export type FeesInRangeEstimate = {
  /** One claim and the sale of the token (none when it is on the 🔒
   * list), network only: the sale's impact is quoted when it happens. */
  costLamports: number;
  /** The lowest X the setting accepts. */
  minimumLamports: number;
  multiple: number;
};
/** `sol` (X when it is set, the pending fees at each claim) pays for this
 * cost FEES_IN_RANGE_COST_MULTIPLE times over. */
export const feesInRangeAffordable = (sol: string, costLamports: number) =>
  Number.isFinite(costLamports) &&
  costLamports >= 0 &&
  feesInRangeLamports(sol) >=
    BigInt(Math.ceil(costLamports)) * BigInt(FEES_IN_RANGE_COST_MULTIPLE);

/** The refusal of an X below the minimum. */
export const feesInRangeBelowMinimum = (estimate: FeesInRangeEstimate) =>
  `Abaixo do mínimo de ${feesInRangeSolText(estimate.minimumLamports)} SOL (${estimate.multiple}× o custo estimado).`;
export const FEES_IN_RANGE_NOT_SOL = "Só para pools cotadas em SOL.";
/** The claim and the sale use the slippage and the priority fee of the
 * bot's Ajustes: without a paired owner nothing runs. */
export const FEES_IN_RANGE_NO_OWNER =
  "Pareie o bot do Telegram: a coleta usa a slippage e a priority fee dos Ajustes.";

// What the rule says (services list, the panel).
export const feesInRangeWatching = (minSol: string, reinvest = false) =>
  `Coleta na faixa a partir de ${minSol} SOL${reinvest ? ", reinvestindo na posição" : ""}.`;
export const FEES_IN_RANGE_OUTSIDE = "Fora da faixa: a coleta na faixa espera.";
export const feesInRangeBelow = (minSol: string) =>
  `Na faixa: taxas abaixo de ${minSol} SOL.`;
export const FEES_IN_RANGE_COOLDOWN = `Na faixa: intervalo de ${FEES_IN_RANGE_COOLDOWN_MS / 3_600_000} h entre coletas.`;
export const FEES_IN_RANGE_NO_COST = `Na faixa: custo da coleta indisponível. Nova tentativa em ${FEES_IN_RANGE_RETRY_MS / 60_000} min.`;
export const feesInRangeCostly = (costLamports: number, valueSol: string) =>
  `Na faixa: custo estimado ${feesInRangeSolText(costLamports)} SOL, alto para ${valueSol} SOL de taxas (mínimo ${FEES_IN_RANGE_COST_MULTIPLE}×). Nova verificação em ${FEES_IN_RANGE_COSTLY_RETRY_MS / 60_000} min.`;
