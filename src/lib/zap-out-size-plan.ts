import Decimal from "decimal.js";
import { SOL } from "./tokens";
import { isProtectiveSale, protectiveLadder } from "./protective-sale";
import type { SaleOutput } from "./sale-output";
import {
  atomicAmount,
  keptSummary,
  receiptRentUnproven,
  RENT_UNPROVEN_NOTE,
  ZapOutPause,
  type ZapToken,
} from "./zap-out";
import type { Operation } from "./types";
/** The plan of a sale whose receipts are proven (zap-out-size.ts): the
 * rent proof, the approved minimum distributed among the tokens (none on
 * the ladder), and the `zapOut` of version 2 written. */
export async function planZapOutSale(
  op: Operation,
  tokens: ZapToken[],
  kept: NonNullable<NonNullable<Operation["zapOut"]>["kept"]>,
  save: (before: Operation) => Promise<Operation>,
  {
    unfinalized,
    out,
    dollar,
  }: { unfinalized: boolean; out: SaleOutput; dollar: boolean },
): Promise<Operation> {
  const before = structuredClone(op);
  // Of the final slot, every one: the wait for them is over.
  delete op.zapReceiptReread;
  const closingEvents = (op.events || []).filter((event) =>
    op.steps.some(
      (step) =>
        step.signature === event.signature && step.status === "confirmed",
    ),
  );
  // Manual and automatic alike: the native delta also holds returned rent
  // and unwrapped pre-existing WSOL, which would lower the approved floor.
  // Without complete rent evidence nothing is distributed (no raw delta);
  // with nothing to sell there is no floor to distribute. These receipts
  // are verified and never read again: the evidence cannot arrive later.
  //
  // A protective exit sells all the same (the owner's decision: a token
  // left in the wallet is worse). Its sale is on the ladder, which
  // distributes no minimum, so the native delta is not read at all; what
  // it sells is still only what the receipts prove arrived in tokens.
  // (In the dollar world nothing here is a SOL minimum: the rent of the
  // withdrawal does not enter the figure, so its proof is not asked.)
  const rentUnproven =
    !dollar && tokens.length > 0 && closingEvents.some(receiptRentUnproven);
  if (rentUnproven && !isProtectiveSale(op))
    throw new ZapOutPause(
      "Recibo da retirada sem aluguel comprovado: mínimo em SOL não distribuído. Tokens preservados na carteira.",
    );
  const counted = rentUnproven ? [] : closingEvents;
  // The part of the minimum the withdrawal itself already paid in the
  // output asset: the native SOL in the SOL world (rent and wrapped SOL
  // adjusted, as ever); the USDC of the pool's quote side (and fees) in the
  // dollar world, whose network costs are SOL and stay out of it.
  const outputPaid = (events: typeof closingEvents) =>
    events.reduce((total, event) => {
      let received = new Decimal(0);
      for (const token of event.tokens.filter((t) => t.mint === out.mint)) {
        const delta = new Decimal(token.delta);
        if (
          token.decimals !== out.decimals ||
          !delta.isFinite() ||
          !delta.isInteger()
        )
          throw new ZapOutPause(
            `Recibo de ${out.name} inválido. Confira o histórico.`,
          );
        received = received.plus(delta.div(new Decimal(10).pow(out.decimals)));
      }
      return total.plus(received);
    }, new Decimal(0));
  const nativeReceived = dollar
    ? outputPaid(tokens.length ? counted : [])
    : (tokens.length ? counted : []).reduce((total, event) => {
        // Account rent is capital released/allocated, not swap proceeds. Fees
        // and tips remain included as costs in the native balance delta.
        let received = new Decimal(event.solDelta).plus(
          new Decimal(event.rentLockedLamports!)
            .minus(event.rentReturnedLamports!)
            .div(1e9),
        );
        for (const token of event.tokens.filter(
          (token) => token.mint === SOL,
        )) {
          const delta = new Decimal(token.delta);
          if (token.decimals !== 9 || !delta.isFinite() || !delta.isInteger())
            throw new ZapOutPause(
              "Recibo de SOL encapsulado inválido. Confira o histórico.",
            );
          received = received.plus(delta.div(1e9));
        }
        if (!received.isFinite())
          throw new ZapOutPause("Recibo de SOL inválido.");
        return total.plus(received);
      }, new Decimal(0));
  const previewWeight = (mint: string) =>
    new Decimal(
      op.exitPreview?.tokens.find(
        (token) => token.mint === mint && token.status === "ready",
      )?.minimumOutputSol || "0",
    );
  // The approved minimum reserved one swap fee per token that quoted; a
  // token without a quote carries no share of it (it would land on the
  // others, above their own quote).
  const weighted = tokens.filter((token) =>
    previewWeight(token.mint).gt(0),
  ).length;
  // The swaps' fees are SOL: they come off a SOL minimum, never off one in
  // US$ (they are shown and accounted apart).
  const swapFees = dollar
    ? new Decimal(0)
    : new Decimal(
        (weighted || tokens.length) * (5000 + op.input.priorityFeeLamports),
      ).div(1e9);
  // The tokens of a closed position are sold on the ladder
  // (protective-sale), whoever asked for the Zap Out: a protective exit, a
  // take profit or the owner. Each attempt is bound by its own fresh
  // quote, slippage and impact limit, never by the price of the review or
  // of the trigger, so there is no minimum to distribute: a token left in
  // the wallet is worse than one sold lower. Only an explicit review of
  // the remaining tokens (exit-preview) binds a sale to a minimum again.
  // "Coletar + vender" is not an exit: it keeps its approved minimum.
  const laddered = op.input.action === "close";
  const approvedMinimum = new Decimal(op.input.zapMinOutputSol || "0");
  const needed = laddered
    ? new Decimal(0)
    : Decimal.max(0, approvedMinimum.plus(swapFees).minus(nativeReceived));
  const weights = Decimal.sum(
    0,
    ...tokens.map((token) => previewWeight(token.mint)),
  );
  // What arrived of a token against what its preview quoted. A Token-2022
  // transfer fee withholds part of a claim: the preview quotes the
  // position's pending fee as the program stores it, the receipt (what is
  // sold) has what reached the wallet. Its share of the minimum then keeps
  // the price per token the owner approved, for what arrived: never above
  // its approved share, never a lower price. Without a shortfall, 1.
  const arrived = (token: ZapToken) => {
    const previewed =
      op.exitPreview?.tokens.find(
        (row) => row.mint === token.mint && row.status === "ready",
      )?.amountAtomic ?? "";
    const received = atomicAmount(token);
    return /^\d+$/.test(previewed) &&
      BigInt(previewed) > 0n &&
      BigInt(received) < BigInt(previewed)
      ? new Decimal(received).div(previewed)
      : new Decimal(1);
  };
  for (const token of tokens) {
    // Frozen with the sale: later edits of the rule do not change a sale
    // already under way, and the record shows the steps that applied.
    if (laddered)
      token.ladder = protectiveLadder(
        op.input.slippageBps,
        Number(op.details.exitMaxSlippageBps) || undefined,
      );
    const previewToken = op.exitPreview?.tokens.find(
      (row) => row.mint === token.mint,
    );
    if (op.exitPreview && !previewToken) {
      token.paused = true;
      token.pauseReason = "Token não incluído na prévia aprovada.";
    }
    // A blocked preview is only a snapshot, not permanent proof of no route.
    // The fresh child quote still has to meet the limits of its attempt
    // (and, on a claim, its allocated minimum) before any signature.
    if (needed.gt(0) && weights.isZero()) {
      token.paused = true;
      token.pauseReason = `Não foi possível distribuir o mínimo líquido em ${out.name} aprovado.`;
    }
    token.minimumOutputSol =
      !laddered && weights.gt(0)
        ? needed
            .mul(previewWeight(token.mint))
            .div(weights)
            .mul(arrived(token))
            .toDecimalPlaces(out.decimals, Decimal.ROUND_UP)
            .toFixed()
        : "0";
  }
  op.zapOut = {
    version: 2,
    state: "swapping",
    message:
      op.input.action === "claim"
        ? `Coleta finalizada. Vendendo somente os tokens coletados para ${out.name}.`
        : unfinalized
          ? `Retirada confirmada, aguardando finalização. Convertendo somente os tokens recebidos desta posição para ${out.name}.`
          : `Retirada finalizada. Convertendo somente os tokens recebidos desta posição para ${out.name}.`,
    tokens,
    ...(kept.length ? { kept } : {}),
    ...(rentUnproven ? { rentUnproven: true as const } : {}),
    ...(unfinalized
      ? { provisional: { since: new Date(Date.now()).toISOString() } }
      : {}),
  };
  // Said from the start, where the panel shows the conversion's progress.
  const keptText = keptSummary(op);
  if (keptText) op.zapOut.message += ` ${keptText}.`;
  if (rentUnproven) op.zapOut.message += ` ${RENT_UNPROVEN_NOTE}`;
  return save(before);
}
