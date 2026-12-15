import Decimal from "decimal.js";
import { SOL } from "./tokens";
import { saleOutputOf } from "./sale-output";
import { KEPT_BY_OWNER } from "./kept-tokens";
import type { ExitPreview, Operation, Position } from "./types";


export const CLAIM_DUST_LAMPORTS = 500_000n;
/** The same threshold in the dollar world, in millionths of USDC (US$ 0.10):
 * a collected token whose sale is quoted below it stays in the wallet. The
 * swap's own cost is SOL and is paid apart. */
export const CLAIM_DUST_USDC_ATOMIC = 100_000n;
export const CLAIM_DUST_REASON = "valor pequeno";

export const isClaimSale = (op: Pick<Operation, "input">) =>
  op.input.action === "claim" && !!op.input.zapOut;

/** A "Coletar + vender" review nothing was sent from: closing it discards
 * the plan, so the TP/SL and follower it paused come back right away. */
export const unsentClaimReview = (
  op: Operation | null | undefined,
): op is Operation =>
  !!op &&
  isClaimSale(op) &&
  op.status === "review" &&
  !op.cancelledAt &&
  !op.steps.some((step) => step.signature || step.submittedAt);

/** Fees owned by the wallet or a reward to collect (the panel's "Coletar"
 * rule). */
export const hasClaimable = (
  position: Pick<Position, "feeX" | "feeY" | "feesOwnedByWallet" | "rewards">,
) =>
  !(
    (position.feesOwnedByWallet === false ||
      (Number(position.feeX) === 0 && Number(position.feeY) === 0)) &&
    !(position.rewards || []).some((reward) => Number(reward.amount) > 0)
  );

type PreviewToken = ExitPreview["tokens"][number];
/** Why a collected token is not sold, short ("valor pequeno"). */
export function keptReason(
  token: Pick<PreviewToken, "reason" | "keptByOwner">,
) {
  // The owner's "🔒 Não vender", as written on the plan (kept-tokens.ts).
  if (token.keptByOwner) return KEPT_BY_OWNER;
  const reason = token.reason || "";
  if (reason === CLAIM_DUST_REASON) return CLAIM_DUST_REASON;
  if (/impacto/i.test(reason)) return "impacto acima do limite";
  if (/limite de consultas/i.test(reason)) return "limite da Jupiter";
  if (/chave/i.test(reason)) return "chave Jupiter";
  return "sem rota";
}
export type ClaimSaleRow = {
  mint: string;
  symbol: string;
  /** Collected amount, in token units. */
  amount: string;
  /** "sol": collected SOL (kept); "sell": sold for SOL; "keep": stays. */
  kind: "sol" | "sell" | "keep";
  expectedSol?: string;
  /** The approved minimum of this sale, in SOL. */
  minimumSol?: string;
  reason?: string;
};
const units = (atomic: string, decimals: number) =>
  new Decimal(atomic).div(new Decimal(10).pow(decimals)).toFixed();
/** One row per collected token of the approved plan (SOL first). */
export function claimSaleRows(
  op: Pick<Operation, "exitPreview"> &
    Partial<Pick<Operation, "input" | "quote">>,
) {
  // The amounts of the `*Sol` fields are in the sale's output unit (SOL, or
  // US$ in the dollar world: the preview carries `quote`).
  const out = saleOutputOf(
    op.quote ?? op.input?.quote ?? op.exitPreview?.quote,
  );
  const rows = (op.exitPreview?.tokens ?? []).map((token): ClaimSaleRow => {
    const base = {
      mint: token.mint,
      symbol: token.mint === out.mint ? out.name : token.symbol,
      amount: units(token.amountAtomic, token.decimals),
    };
    if (token.status === "native") return { ...base, kind: "sol" };
    if (token.status === "ready")
      return {
        ...base,
        kind: "sell",
        expectedSol: token.expectedOutputSol,
        minimumSol:
          token.approvedMinimumOutputLamports !== undefined
            ? units(token.approvedMinimumOutputLamports, out.decimals)
            : token.minimumOutputSol,
      };
    return { ...base, kind: "keep", reason: keptReason(token) };
  });
  return [
    ...rows.filter((row) => row.kind === "sol"),
    ...rows.filter((row) => row.kind !== "sol"),
  ];
}
/** Net SOL a claim sale brought to the wallet: its own verified receipts and
 * those of its sales (native delta plus wrapped SOL). Undefined until every
 * confirmed step of each has one, or while a sale record is missing. In the
 * dollar world the figure is the USDC that arrived (US$), the token delta of
 * the claim and of its sales: SOL there is only network cost. */
export function claimSaleReceivedSol(op: Operation, operations: Operation[]) {
  const out = saleOutputOf(op.quote ?? op.input.quote);
  const children = (op.zapOut?.tokens ?? [])
    .map((token) => token.operationId)
    .filter((id): id is string => !!id)
    .map((id) => operations.find((candidate) => candidate.id === id));
  if (children.some((child) => !child)) return undefined;
  let total = new Decimal(0);
  for (const current of [op, ...(children as Operation[])]) {
    const confirmed = current.steps.filter(
      (step) => step.status === "confirmed" && step.signature,
    );
    if (!confirmed.length) return undefined;
    for (const step of confirmed) {
      const event = current.events?.find(
        (row) => row.signature === step.signature,
      );
      if (!event?.receiptVerified) return undefined;
      try {
        if (out.quote === "USDC") {
          for (const token of event.tokens)
            if (token.mint === out.mint && token.decimals === out.decimals)
              total = total.plus(
                new Decimal(token.delta).div(new Decimal(10).pow(out.decimals)),
              );
          continue;
        }
        total = total.plus(event.solDelta);
        for (const token of event.tokens)
          if (token.mint === SOL && token.decimals === 9)
            total = total.plus(new Decimal(token.delta).div(1e9));
      } catch {
        return undefined;
      }
    }
  }
  return total.isFinite() ? total.toNumber() : undefined;
}
