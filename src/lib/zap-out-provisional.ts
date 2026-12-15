import { readWithdrawalStanding } from "./sale-at-confirmed";
import {
  PROVISIONAL_DOUBT_MS,
  WITHDRAWAL_NOT_KEPT,
  ZapOutPause,
  zapOutAmounts,
  type Dependencies,
} from "./zap-out";
import { ZAP_NEXT, type SizedOp, type ZapNext } from "./zap-out-cycle";
import type { Operation } from "./types";
/** The sale at `confirmed` (zap-out.ts, runZapOut): what the network says
 * now of the withdrawal it was sized from. ZAP_NEXT when the sale goes on. */
export async function settleProvisionalSale(
  op: SizedOp,
  d: Dependencies,
  save: (before: Operation) => Promise<Operation>,
): Promise<Operation | ZapNext> {
  // ---- Sale at `confirmed`: the sizing above is provisional until the
  // withdrawal is finalized exactly as its receipts say. ----
  if (op.zapOut.provisional) {
    const provisional = op.zapOut.provisional;
    /** Stopped for the owner, and said on every token: the automatic
     * resume does not press "Retomar" on it. */
    const needsOwner = async (what: string): Promise<never> => {
      const reason = `${WITHDRAWAL_NOT_KEPT}: ${what}`;
      const before = structuredClone(op);
      for (const t of op.zapOut!.tokens.filter((row) => !row.completed)) {
        t.paused = true;
        t.pauseReason = reason;
      }
      await save(before);
      throw new ZapOutPause(reason);
    };
    const waited = (since?: string) =>
      since === undefined ? 0 : Date.now() - Date.parse(since);
    const { standing, statuses } = await readWithdrawalStanding(
      d.connection(),
      op,
    );
    // A node behind the withdrawal says nothing: nothing is sent on it.
    if (standing === "stale") return op;
    if (standing === "failed")
      await needsOwner(
        "a transação da retirada falhou no bloco definitivo (a rede descartou o bloco em que ela tinha sido confirmada). Nenhuma nova venda será enviada. Confira no painel se a posição continua aberta; se continuar, cancele esta operação e feche a posição de novo.",
      );
    if (standing === "moved") {
      // Finalized without error in another slot: the receipts describe a
      // block the chain dropped. They are read again from the final one.
      const before = structuredClone(op);
      const stale = new Set(
        op.steps
          .filter((step, index) => {
            const receipt = op.events?.find(
              (event) => event.signature === step.signature,
            );
            return !!receipt && receipt.slot !== statuses[index]?.slot;
          })
          .map((step) => step.signature),
      );
      op.events = (op.events || []).filter(
        (event) => !stale.has(event.signature),
      );
      // Where each one is final, for every later proof of this operation.
      op.steps.forEach((step, index) => {
        const slot = statuses[index]?.slot;
        if (!stale.has(step.signature) || slot === undefined) return;
        step.metrics = { ...step.metrics, confirmedSlot: slot };
        op.executionMinContextSlot = Math.max(
          op.executionMinContextSlot ?? 0,
          slot,
        );
      });
      provisional.rereadSince ??= new Date(Date.now()).toISOString();
      delete provisional.doubtSince;
      return save(before);
    }
    if (standing === "unread") {
      if (!(waited(provisional.rereadSince) < PROVISIONAL_DOUBT_MS))
        await needsOwner(
          "a retirada foi finalizada em outro bloco e o recibo dela não pôde ser lido de novo. Nenhuma nova venda será enviada. Confira o saldo do token na carteira; ▶️ Retomar tenta ler o recibo outra vez.",
        );
      if (provisional.rereadSince === undefined) {
        const before = structuredClone(op);
        provisional.rereadSince = new Date(Date.now()).toISOString();
        return save(before);
      }
      // The reconciliation reads the missing receipts (nothing is sent).
      return d.reconcile(op, false);
    }
    if (standing === "doubt") {
      if (!(waited(provisional.doubtSince) < PROVISIONAL_DOUBT_MS))
        await needsOwner(
          "a rede deixou de mostrar a retirada como confirmada há mais de 90 s. Nenhuma nova venda será enviada. Confira no painel a posição e o saldo do token; ▶️ Retomar só volta a vender quando a rede mostrar a retirada como no recibo.",
        );
      if (provisional.doubtSince !== undefined) return op;
      const before = structuredClone(op);
      provisional.doubtSince = new Date(Date.now()).toISOString();
      return save(before);
    }
    // `confirmed` or `final`, as the receipts say.
    if (provisional.rereadSince !== undefined) {
      // Read again from the final block: the amounts must be the ones the
      // sale was sized from. With nothing ever attempted the sizing is
      // simply redone; with an attempt on record, a different amount is
      // the owner's to settle.
      const fresh = zapOutAmounts(op, { unfinalized: true });
      if (!fresh) return op;
      const sized = op.zapOut.tokens;
      const same =
        fresh.length === sized.length &&
        sized.every((t) =>
          fresh.some(
            (row) =>
              row.mint === t.mint &&
              row.decimals === t.decimals &&
              row.amount === t.amount,
          ),
        );
      const before = structuredClone(op);
      if (same) delete provisional.rereadSince;
      else if (
        sized.every(
          (t) => !t.operationId && !t.attempts && !t.completed && !t.isolated,
        )
      )
        (op as Operation).zapOut = undefined;
      else
        await needsOwner(
          "a retirada foi finalizada em outro bloco com quantidades diferentes das usadas numa venda já tentada. Nenhuma nova venda será enviada. Confira o histórico desta operação e o saldo do token; para vender o que restou, use 💱 Revisar conversões.",
        );
      return save(before);
    }
    if (provisional.doubtSince !== undefined) {
      const before = structuredClone(op);
      delete provisional.doubtSince;
      return save(before);
    }
    if (standing === "final" && op.verified) {
      const before = structuredClone(op);
      delete op.zapOut.provisional;
      return save(before);
    }
  }
  return ZAP_NEXT;
}
